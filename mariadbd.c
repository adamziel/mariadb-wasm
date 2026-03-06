/*
 * mariadbd.c — C wrapper for MariaDB's embedded server, compiled to WASM.
 *
 * Exposes three functions to JavaScript via Emscripten's EXPORTED_FUNCTIONS:
 *   - mariadbd_init()  — start the embedded server with InnoDB configuration
 *   - mariadbd_query() — execute a SQL query and return results as JSON
 *   - mariadbd_close() — shut down the server cleanly
 *
 * InnoDB requires careful tuning for the WASM environment:
 *   - No native AIO (simulated AIO is used instead)
 *   - Small buffer pool (16MB — browsers have limited memory)
 *   - Minimal background threads (must fit in Emscripten's pthread pool)
 *   - No doublewrite buffer (unnecessary overhead on virtual FS)
 *
 * This file is designed to be compatible with the existing adamziel/mariadb-wasm
 * project. The upstream project exposes the same three C functions; this version
 * extends the server argument list to include InnoDB configuration and adds
 * system database initialization for first-run scenarios.
 */

#include <mysql.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <emscripten.h>

/* Global connection handle for the embedded server */
static MYSQL *g_mysql = NULL;

/*
 * JSON output buffer. We build JSON manually rather than using a library
 * to avoid additional dependencies. The buffer grows dynamically.
 */
static char *g_result_buf = NULL;
static size_t g_result_buf_size = 0;
static size_t g_result_buf_len = 0;

static void buf_init(void) {
    g_result_buf_len = 0;
    if (g_result_buf == NULL) {
        g_result_buf_size = 4096;
        g_result_buf = (char *)malloc(g_result_buf_size);
    }
    if (g_result_buf) {
        g_result_buf[0] = '\0';
    }
}

static void buf_ensure(size_t needed) {
    if (g_result_buf_len + needed >= g_result_buf_size) {
        while (g_result_buf_len + needed >= g_result_buf_size) {
            g_result_buf_size *= 2;
        }
        g_result_buf = (char *)realloc(g_result_buf, g_result_buf_size);
    }
}

static void buf_append(const char *s) {
    size_t len = strlen(s);
    buf_ensure(len + 1);
    memcpy(g_result_buf + g_result_buf_len, s, len);
    g_result_buf_len += len;
    g_result_buf[g_result_buf_len] = '\0';
}

/*
 * Append a JSON-escaped string value, or the JSON literal null.
 *
 * IMPORTANT: The null check comes BEFORE appending the opening quote.
 * This avoids the fragile pattern of appending a quote first and then
 * doing manual buffer pointer surgery to undo it for null values.
 */
static void buf_append_json_string(const char *s) {
    if (s == NULL) {
        buf_append("null");
        return;
    }
    buf_append("\"");
    for (const char *p = s; *p; p++) {
        switch (*p) {
            case '"':  buf_append("\\\""); break;
            case '\\': buf_append("\\\\"); break;
            case '\b': buf_append("\\b"); break;
            case '\f': buf_append("\\f"); break;
            case '\n': buf_append("\\n"); break;
            case '\r': buf_append("\\r"); break;
            case '\t': buf_append("\\t"); break;
            default:
                if ((unsigned char)*p < 0x20) {
                    char esc[8];
                    snprintf(esc, sizeof(esc), "\\u%04x", (unsigned char)*p);
                    buf_append(esc);
                } else {
                    buf_ensure(2);
                    g_result_buf[g_result_buf_len++] = *p;
                    g_result_buf[g_result_buf_len] = '\0';
                }
                break;
        }
    }
    buf_append("\"");
}

/*
 * mariadbd_init — Initialize the embedded MariaDB server with InnoDB.
 *
 * The server arguments are carefully chosen to make InnoDB work within
 * Emscripten's constraints:
 *
 *   --innodb-buffer-pool-size=16M
 *       Keep the buffer pool small. Browsers typically limit WASM memory
 *       to 1-4 GB, and we start with 256 MB. 16 MB is enough for small
 *       databases and leaves room for other allocations.
 *
 *   --innodb-use-native-aio=0
 *       Disable Linux native AIO (io_setup/io_submit). Emscripten doesn't
 *       have these syscalls. InnoDB falls back to "simulated AIO" which
 *       uses synchronous reads/writes dispatched from helper threads.
 *
 *   --innodb-doublewrite=0
 *       Skip the doublewrite buffer. On a virtual filesystem partial page
 *       writes can't happen (there's no physical disk), so doublewrite
 *       protection is unnecessary overhead.
 *
 *   --innodb-flush-log-at-trx-commit=2
 *       Don't fsync the redo log on every commit. On MEMFS fsync is a no-op
 *       anyway; on IDBFS actual persistence happens via JS syncFs() calls;
 *       on NODEFS the OS handles buffering.
 *
 *   --innodb-flush-method=fsync
 *       Use simple fsync() instead of O_DIRECT or O_DSYNC. Emscripten's FS
 *       doesn't support these open flags.
 *
 *   --innodb-log-file-size=4M
 *       Small redo log to conserve memory and storage.
 *
 *   --innodb-purge-threads=1
 *       Minimal purge threads. Each thread consumes a slot in Emscripten's
 *       pthread pool (PTHREAD_POOL_SIZE=8).
 *
 *   --innodb-read-io-threads=1, --innodb-write-io-threads=1
 *       Minimal I/O threads. Same pthread pool constraint.
 *
 *   --innodb-page-cleaners=1
 *       Single page cleaner thread.
 *
 *   --innodb-buffer-pool-instances=1
 *       Single buffer pool instance (matches the small pool size).
 *
 *   --innodb-file-per-table=1
 *       Each InnoDB table gets its own .ibd file. This is the modern default
 *       and works well with virtual filesystems.
 *
 *   --innodb-log-buffer-size=1M
 *       Small log buffer to conserve memory.
 *
 *   --skip-innodb-adaptive-hash-index
 *       Disable adaptive hash index to save memory and threads.
 *
 * System database initialization:
 *   On first run with an empty data directory, InnoDB automatically creates
 *   its system tablespace (ibdata1) and redo log files. With --skip-grant-tables,
 *   the server doesn't require the mysql.user/mysql.db system tables. After
 *   connecting, we create the mysql and test databases (idempotent, safe to
 *   run on both first and subsequent starts).
 *
 * Returns 0 on success, nonzero on failure.
 */
EMSCRIPTEN_KEEPALIVE
int mariadbd_init(void) {
    static const char *server_args[] = {
        "mariadbd",
        "--datadir=/var/lib/mysql",
        "--language=/usr/share/mysql/english",
        "--character-sets-dir=/usr/share/mysql/charsets",
        "--skip-grant-tables",
        "--skip-networking",
        "--skip-log-bin",
        "--default-storage-engine=InnoDB",

        /* InnoDB tuning for WASM environment */
        "--innodb-buffer-pool-size=16M",
        "--innodb-use-native-aio=0",
        "--innodb-doublewrite=0",
        "--innodb-flush-log-at-trx-commit=2",
        "--innodb-flush-method=fsync",
        "--innodb-log-file-size=4M",
        "--innodb-purge-threads=1",
        "--innodb-read-io-threads=1",
        "--innodb-write-io-threads=1",
        "--innodb-page-cleaners=1",
        "--innodb-buffer-pool-instances=1",
        "--innodb-file-per-table=1",
        "--innodb-log-buffer-size=1M",
        "--skip-innodb-adaptive-hash-index",

        /* Thread and memory limits */
        "--max-connections=1",
        "--thread-cache-size=0",
        "--table-open-cache=64",
        "--tmp-table-size=1M",
        "--max-heap-table-size=1M",

        /* Disable features we don't need */
        "--performance-schema=OFF",
        "--skip-name-resolve",
        NULL
    };

    static const char *server_groups[] = {
        "mariadbd",
        "server",
        NULL
    };

    int argc = 0;
    while (server_args[argc] != NULL) argc++;

    if (mysql_library_init(argc, (char **)server_args, (char **)server_groups)) {
        return -1;
    }

    g_mysql = mysql_init(NULL);
    if (g_mysql == NULL) {
        mysql_library_end();
        return -2;
    }

    if (mysql_real_connect(g_mysql, NULL, NULL, NULL, NULL, 0, NULL, 0) == NULL) {
        mysql_close(g_mysql);
        g_mysql = NULL;
        mysql_library_end();
        return -3;
    }

    /*
     * System database initialization. On first run, InnoDB auto-creates ibdata1
     * and redo logs. We create the mysql and test databases (idempotent).
     *
     * With --skip-grant-tables, the server doesn't require mysql.user or mysql.db.
     * With PLUGIN_INNOBASE=STATIC, the server doesn't need the mysql.plugin table.
     * This means we can operate without running mysql_install_db or bootstrap SQL.
     */
    mysql_query(g_mysql, "CREATE DATABASE IF NOT EXISTS mysql");
    mysql_query(g_mysql, "CREATE DATABASE IF NOT EXISTS test");
    mysql_query(g_mysql, "USE test");

    return 0;
}

/*
 * mariadbd_query — Execute a SQL query and return results as JSON.
 *
 * For SELECT queries, returns a JSON object:
 *   { "columns": ["col1","col2"], "rows": [["val1","val2"], ...], "rowCount": N }
 *
 * For non-SELECT queries (INSERT, UPDATE, DELETE, DDL), returns:
 *   { "affectedRows": N, "insertId": N }
 *
 * On error, returns:
 *   { "error": "error message", "errno": N }
 *
 * Note: affectedRows, insertId, and rowCount are JSON numbers (not strings).
 * Row data values are always JSON strings (the MySQL C API returns all values
 * as char*), except NULL which becomes JSON null.
 *
 * The returned pointer is to a static buffer that is overwritten on the
 * next call. JavaScript should copy the string before calling again.
 */
EMSCRIPTEN_KEEPALIVE
const char *mariadbd_query(const char *sql) {
    buf_init();

    if (g_mysql == NULL) {
        buf_append("{\"error\":\"Server not initialized\",\"errno\":-1}");
        return g_result_buf;
    }

    if (mysql_query(g_mysql, sql)) {
        buf_append("{\"error\":");
        buf_append_json_string(mysql_error(g_mysql));
        buf_append(",\"errno\":");
        char errnum[16];
        snprintf(errnum, sizeof(errnum), "%u", mysql_errno(g_mysql));
        buf_append(errnum);
        buf_append("}");
        return g_result_buf;
    }

    MYSQL_RES *result = mysql_store_result(g_mysql);

    if (result == NULL) {
        /* Non-SELECT query (INSERT, UPDATE, DELETE, CREATE, etc.) */
        buf_append("{\"affectedRows\":");
        char num[32];
        snprintf(num, sizeof(num), "%llu",
                 (unsigned long long)mysql_affected_rows(g_mysql));
        buf_append(num);
        buf_append(",\"insertId\":");
        snprintf(num, sizeof(num), "%llu",
                 (unsigned long long)mysql_insert_id(g_mysql));
        buf_append(num);
        buf_append("}");
        return g_result_buf;
    }

    /* SELECT query — serialize column names and row data as JSON */
    unsigned int num_fields = mysql_num_fields(result);
    MYSQL_FIELD *fields = mysql_fetch_fields(result);

    buf_append("{\"columns\":[");
    for (unsigned int i = 0; i < num_fields; i++) {
        if (i > 0) buf_append(",");
        buf_append_json_string(fields[i].name);
    }
    buf_append("],\"rows\":[");

    MYSQL_ROW row;
    unsigned long long row_count = 0;
    while ((row = mysql_fetch_row(result)) != NULL) {
        if (row_count > 0) buf_append(",");
        buf_append("[");
        for (unsigned int i = 0; i < num_fields; i++) {
            if (i > 0) buf_append(",");
            buf_append_json_string(row[i]); /* NULL handled by buf_append_json_string */
        }
        buf_append("]");
        row_count++;
    }

    buf_append("],\"rowCount\":");
    char countstr[32];
    snprintf(countstr, sizeof(countstr), "%llu", row_count);
    buf_append(countstr);
    buf_append("}");

    mysql_free_result(result);
    return g_result_buf;
}

/*
 * mariadbd_close — Shut down the embedded server cleanly.
 *
 * This flushes InnoDB's buffer pool and redo log, closes all file handles,
 * and frees memory. After this call, no more queries can be executed.
 *
 * IMPORTANT: If using IDBFS for persistence, call syncFs() from JavaScript
 * AFTER this function returns to ensure all data is flushed to IndexedDB.
 */
EMSCRIPTEN_KEEPALIVE
void mariadbd_close(void) {
    if (g_mysql != NULL) {
        mysql_close(g_mysql);
        g_mysql = NULL;
    }
    mysql_library_end();

    if (g_result_buf != NULL) {
        free(g_result_buf);
        g_result_buf = NULL;
        g_result_buf_size = 0;
        g_result_buf_len = 0;
    }
}
