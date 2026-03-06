/**
 * Demo: Run MariaDB SQL queries in WebAssembly.
 *
 * This uses the embedded server (libmysqld) compiled to WASM. There is no
 * TCP server, no daemon — the SQL engine runs in-process. You call the
 * mysql_* C API functions directly through Emscripten's ccall/cwrap layer.
 *
 * Usage:
 *   node demo.mjs
 */

import createMariaDB from "../dist/mariadb.js";

async function main() {
  const db = await createMariaDB();

  // Wrap the C API functions for convenient JS calls.
  const mysql_server_init = db.cwrap("mysql_server_init", "number", ["number", "number", "number"]);
  const mysql_server_end = db.cwrap("mysql_server_end", null, []);
  const mysql_init = db.cwrap("mysql_init", "number", ["number"]);
  const mysql_real_connect = db.cwrap("mysql_real_connect", "number",
    ["number", "string", "string", "string", "string", "number", "string", "number"]);
  const mysql_close = db.cwrap("mysql_close", null, ["number"]);
  const mysql_query = db.cwrap("mysql_query", "number", ["number", "string"]);
  const mysql_store_result = db.cwrap("mysql_store_result", "number", ["number"]);
  const mysql_fetch_row = db.cwrap("mysql_fetch_row", "number", ["number"]);
  const mysql_num_fields = db.cwrap("mysql_num_fields", "number", ["number"]);
  const mysql_num_rows = db.cwrap("mysql_num_rows", "number", ["number"]);
  const mysql_free_result = db.cwrap("mysql_free_result", null, ["number"]);
  const mysql_error = db.cwrap("mysql_error", "string", ["number"]);
  const mysql_fetch_field = db.cwrap("mysql_fetch_field", "number", ["number"]);

  // Initialize the embedded server. The null arguments mean "use defaults."
  const initResult = mysql_server_init(0, 0, 0);
  if (initResult !== 0) {
    console.error("mysql_server_init failed:", initResult);
    process.exit(1);
  }

  // Create a connection handle and connect to the embedded server.
  // For the embedded server, host/user/password/port are ignored —
  // everything runs in-process.
  const conn = mysql_init(0);
  if (conn === 0) {
    console.error("mysql_init failed");
    process.exit(1);
  }

  const connected = mysql_real_connect(conn, null, null, null, null, 0, null, 0);
  if (connected === 0) {
    console.error("mysql_real_connect failed:", mysql_error(conn));
    process.exit(1);
  }

  console.log("MariaDB embedded server initialized.\n");

  // Helper to run a query and print results as a table.
  function exec(sql) {
    console.log(`> ${sql}`);
    const rc = mysql_query(conn, sql);
    if (rc !== 0) {
      console.error(`  Error: ${mysql_error(conn)}\n`);
      return;
    }

    const result = mysql_store_result(conn);
    if (result === 0) {
      console.log("  OK\n");
      return;
    }

    const numFields = mysql_num_fields(result);
    const numRows = mysql_num_rows(result);
    const rows = [];

    let rowPtr;
    while ((rowPtr = mysql_fetch_row(result)) !== 0) {
      const row = [];
      for (let i = 0; i < numFields; i++) {
        // Each row is a char**, so we read pointer-sized values.
        const strPtr = db.getValue(rowPtr + i * 4, "i32");
        row.push(strPtr ? db.UTF8ToString(strPtr) : "NULL");
      }
      rows.push(row);
    }

    // Print column headers.
    const headers = [];
    for (let i = 0; i < numFields; i++) {
      // mysql_fetch_field returns a MYSQL_FIELD struct; the first member is
      // a char* pointing to the column name.
      const fieldPtr = mysql_fetch_field(result);
      if (fieldPtr) {
        const namePtr = db.getValue(fieldPtr, "i32");
        headers.push(namePtr ? db.UTF8ToString(namePtr) : `col${i}`);
      } else {
        headers.push(`col${i}`);
      }
    }

    console.log(`  ${headers.join(" | ")}`);
    console.log(`  ${headers.map(h => "-".repeat(h.length)).join("-+-")}`);
    for (const row of rows) {
      console.log(`  ${row.join(" | ")}`);
    }
    console.log(`  (${numRows} row${numRows !== 1 ? "s" : ""})\n`);

    mysql_free_result(result);
  }

  // Run some SQL.
  exec("CREATE DATABASE test");
  exec("USE test");
  exec("CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100), email VARCHAR(200)) ENGINE=MEMORY");
  exec("INSERT INTO users (name, email) VALUES ('Alice', 'alice@example.com')");
  exec("INSERT INTO users (name, email) VALUES ('Bob', 'bob@example.com')");
  exec("INSERT INTO users (name, email) VALUES ('Charlie', 'charlie@example.com')");
  exec("SELECT * FROM users");
  exec("SELECT name, email FROM users WHERE id > 1 ORDER BY name");
  exec("UPDATE users SET email = 'alice@newdomain.com' WHERE name = 'Alice'");
  exec("SELECT * FROM users WHERE name = 'Alice'");

  // Clean up.
  mysql_close(conn);
  mysql_server_end();
  console.log("Done.");
}

main().catch(console.error);
