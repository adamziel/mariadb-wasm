# MariaDB WASM with InnoDB — Deployment Guide

## Integration with upstream adamziel/mariadb-wasm

This implementation is designed to integrate with the existing
[adamziel/mariadb-wasm](https://github.com/adamziel/mariadb-wasm/) project.
The C API surface is the same three functions (`mariadbd_init`, `mariadbd_query`,
`mariadbd_close`), extended with InnoDB configuration. The Dockerfile replaces
the upstream one, adding InnoDB support. The `mariadb-wasm.mjs` wrapper adds
persistence lifecycle management on top of the existing WASM module.

**Note:** The Dockerfile is a self-contained alternative to `build.sh`. It
downloads MariaDB 10.11.6 source and builds with InnoDB support. The existing
`build.sh` path (using the MariaDB 11.4 submodule without InnoDB) remains
available for builds that don't need InnoDB.

## SharedArrayBuffer Requirement

InnoDB requires pthreads (background threads for purge, page cleaning, I/O).
Emscripten implements pthreads via Web Workers + SharedArrayBuffer.

**SharedArrayBuffer is only available when the page is cross-origin isolated.**
Your web server MUST set these HTTP headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Without these headers, the browser blocks SharedArrayBuffer and the WASM
module will fail to initialize.

### Nginx

```nginx
server {
    location / {
        add_header Cross-Origin-Opener-Policy "same-origin";
        add_header Cross-Origin-Embedder-Policy "require-corp";
    }

    types {
        application/wasm wasm;
    }
}
```

### Apache (.htaccess)

```apache
Header set Cross-Origin-Opener-Policy "same-origin"
Header set Cross-Origin-Embedder-Policy "require-corp"
AddType application/wasm .wasm
```

### Express (Node.js)

```javascript
app.use((req, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    next();
});
```

## Browser Usage

```html
<script type="module">
import { MariaDB } from './mariadb-wasm.mjs';

const db = await MariaDB.create({
    fs: 'idbfs',  // persist to IndexedDB
});

db.query('CREATE TABLE IF NOT EXISTS notes (id INT AUTO_INCREMENT PRIMARY KEY, text TEXT) ENGINE=InnoDB');
db.query("INSERT INTO notes (text) VALUES ('Hello from MariaDB WASM!')");

const result = db.query('SELECT * FROM notes');
console.log(result.rows);

// Persist to IndexedDB (survives page reload)
await db.syncFs();

await db.close();
</script>
```

## Node.js Usage

```javascript
import { MariaDB } from './mariadb-wasm.mjs';

const db = await MariaDB.create({
    fs: 'nodefs',
    nodefsDir: './my-database',
});

db.query('CREATE TABLE IF NOT EXISTS items (id INT PRIMARY KEY, name VARCHAR(100)) ENGINE=InnoDB');
db.query("INSERT INTO items VALUES (1, 'Widget')");
console.log(db.query('SELECT * FROM items'));

await db.close();
```

## Persistence Backends

| Backend | Environment | Persistent | Mechanism | Sync Required |
|---------|------------|------------|-----------|---------------|
| IDBFS   | Browser    | Yes        | IndexedDB | Yes — call `db.syncFs()` |
| NODEFS  | Node.js    | Yes        | Host filesystem | No |
| MEMFS   | Any        | No         | In-memory | N/A |

### IDBFS Notes

- `syncFs()` flushes writes from Emscripten's in-memory FS to IndexedDB
- `close()` automatically calls `syncFs()` before shutting down
- If the page crashes before `syncFs()`, unsaved changes are lost
- Consider adding a `beforeunload` event listener for critical data

### NODEFS Notes

- Writes go directly to the host filesystem — no sync needed
- InnoDB files (ibdata1, ib_logfile*, *.ibd) appear in the `nodefsDir` directory
- Only one MariaDB instance can use a data directory at a time

## InnoDB Configuration

The embedded server is pre-configured for the WASM environment:

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| innodb-buffer-pool-size | 16 MB | Browser memory is limited |
| innodb-use-native-aio | OFF | No Linux AIO in Emscripten |
| innodb-doublewrite | OFF | No partial writes on virtual FS |
| innodb-flush-log-at-trx-commit | 2 | fsync semantics vary by backend |
| innodb-flush-method | fsync | No O_DIRECT in Emscripten |
| innodb-log-file-size | 4 MB | Small redo log to save storage |
| innodb-purge-threads | 1 | Conserve pthread pool slots |
| innodb-read-io-threads | 1 | Conserve pthread pool slots |
| innodb-write-io-threads | 1 | Conserve pthread pool slots |
| innodb-page-cleaners | 1 | Conserve pthread pool slots |
| innodb-file-per-table | ON | Standard layout |

**Total InnoDB background threads: ~5** (master, purge, page cleaner, read I/O, write I/O).
PTHREAD_POOL_SIZE=8 leaves 3 spare slots for the server's own threads.

## Build Instructions

```bash
docker build -t mariadb-wasm .

mkdir -p output
docker run --rm -v $(pwd)/output:/out mariadb-wasm

# output/ now contains:
#   mariadbd.js       (ES module)
#   mariadbd.wasm
#   mariadbd.worker.js
#   mariadb-wasm.mjs  (persistence wrapper)
```

## System Database Initialization

On first run with an empty data directory, InnoDB automatically creates its
system tablespace (ibdata1) and redo log files. The embedded server uses
`--skip-grant-tables`, so MySQL's system tables (mysql.user, mysql.db) are
not required. InnoDB is statically linked (`PLUGIN_INNOBASE=STATIC`), so the
mysql.plugin table is also not needed.

The C wrapper creates the `mysql` and `test` databases after initialization
(idempotent — safe for both first run and subsequent starts with persistence).

## Error Messages

MariaDB's error message file (errmsg.sys) is embedded into the WASM binary
via Emscripten's `--embed-file` flag during the Docker build. It appears at
`/usr/share/mysql/english/errmsg.sys` in the Emscripten virtual filesystem
and is always available regardless of which persistence backend is used.

This is critical: without errmsg.sys, `mysql_library_init()` fails during
`init_errmessage()` and the server cannot start.

## Troubleshooting

**"SharedArrayBuffer is not defined"**
-> Your page is not cross-origin isolated. Add the COOP/COEP headers.

**"pthread_create failed"**
-> The pthread pool is exhausted. Check that no other pthreads are active.

**"InnoDB: Unable to lock ./ibdata1"**
-> Multiple instances are accessing the same data directory. Only one at a time.

**"MariaDB initialization failed with code: -1"**
-> mysql_library_init() failed. Most likely errmsg.sys is missing. Verify
  the --embed-file path in the Dockerfile.

**"MariaDB initialization failed with code: -3"**
-> mysql_real_connect() failed. Check server stderr for details.

**IDBFS: Data not persisting across page reloads**
-> Call `db.syncFs()` or `db.close()` before the page unloads.

**"IDBFS is not available" or "NODEFS is not available"**
-> The WASM module was not built with `-lidbfs.js` or `-lnodefs.js`.
  Rebuild using the Dockerfile provided, which includes these flags.
