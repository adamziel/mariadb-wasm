/**
 * test-innodb.mjs — Smoke test for MariaDB WASM with InnoDB and persistence.
 *
 * Run with Node.js:
 *   node --experimental-wasm-threads test-innodb.mjs
 *
 * Tests:
 *   1. Server initialization
 *   2. InnoDB table creation
 *   3. INSERT / SELECT
 *   4. Transactions (BEGIN / COMMIT / ROLLBACK)
 *   5. InnoDB-specific features (foreign keys, auto-increment)
 *   6. Complex queries (JOIN, subquery, aggregation)
 *   7. Persistence lifecycle (data survives within a session)
 *   8. Error handling
 */

import { MariaDB } from './mariadb-wasm.mjs';

const MODULE_PATH = process.env.MARIADB_MODULE_PATH || './output/mariadbd.mjs';

let db;
let passed = 0;
let failed = 0;

function assert(condition, message) {
    if (!condition) {
        console.error('  FAIL: ' + message);
        failed++;
    } else {
        console.log('  PASS: ' + message);
        passed++;
    }
}

function assertEq(actual, expected, message) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        console.error('  FAIL: ' + message);
        console.error('    Expected:', JSON.stringify(expected));
        console.error('    Actual:  ', JSON.stringify(actual));
        failed++;
    } else {
        console.log('  PASS: ' + message);
        passed++;
    }
}

function assertThrows(fn, message) {
    try {
        fn();
        console.error('  FAIL: ' + message + ' (did not throw)');
        failed++;
    } catch (e) {
        console.log('  PASS: ' + message + ' (threw: ' + e.message + ')');
        passed++;
    }
}

// -- Test Suite 1: Initialization -----------------------------------------

async function testInit() {
    console.log('\n--- Test Suite 1: Initialization ---');

    db = await MariaDB.create({ fs: 'memfs', modulePath: MODULE_PATH });
    assert(db !== null, 'MariaDB instance created');
    assert(db.fsType === 'memfs', 'FS type is memfs');
}

// -- Test Suite 2: InnoDB Table Creation ----------------------------------

function testCreateTable() {
    console.log('\n--- Test Suite 2: InnoDB Table Creation ---');

    let result = db.query(
        'CREATE TABLE users (' +
        '  id INT AUTO_INCREMENT PRIMARY KEY,' +
        '  name VARCHAR(100) NOT NULL,' +
        '  email VARCHAR(200),' +
        '  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP' +
        ') ENGINE=InnoDB'
    );
    assert(result.affectedRows !== undefined, 'CREATE TABLE returns affectedRows');

    // Verify the table engine is InnoDB via INFORMATION_SCHEMA
    result = db.query(
        "SELECT ENGINE FROM INFORMATION_SCHEMA.TABLES " +
        "WHERE TABLE_NAME = 'users' AND TABLE_SCHEMA = 'test'"
    );
    assertEq(result.rows[0][0], 'InnoDB', 'Table engine is InnoDB');

    // Create a second table with a foreign key referencing users
    result = db.query(
        'CREATE TABLE posts (' +
        '  id INT AUTO_INCREMENT PRIMARY KEY,' +
        '  user_id INT NOT NULL,' +
        '  title VARCHAR(200),' +
        '  body TEXT,' +
        '  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE' +
        ') ENGINE=InnoDB'
    );
    assert(result.affectedRows !== undefined, 'CREATE TABLE with foreign key succeeds');
}

// -- Test Suite 3: INSERT / SELECT ----------------------------------------
//
// Note on types: affectedRows, insertId, and rowCount are JSON numbers
// (the C code serializes them without quotes). Row data values are always
// JSON strings (the MySQL C API returns all column values as char*).

function testInsertSelect() {
    console.log('\n--- Test Suite 3: INSERT / SELECT ---');

    let result = db.query("INSERT INTO users (name, email) VALUES ('Alice', 'alice@example.com')");
    assertEq(result.affectedRows, 1, 'INSERT 1 row');
    assertEq(result.insertId, 1, 'Auto-increment ID is 1');

    result = db.query(
        "INSERT INTO users (name, email) VALUES " +
        "('Bob', 'bob@example.com'), ('Charlie', 'charlie@example.com')"
    );
    assertEq(result.affectedRows, 2, 'INSERT 2 rows');

    result = db.query('SELECT id, name, email FROM users ORDER BY id');
    assertEq(result.rowCount, 3, 'SELECT returns 3 rows');
    assertEq(result.columns, ['id', 'name', 'email'], 'Column names match');
    assertEq(result.rows[0][1], 'Alice', 'First row name is Alice');
    assertEq(result.rows[1][1], 'Bob', 'Second row name is Bob');
    assertEq(result.rows[2][1], 'Charlie', 'Third row name is Charlie');

    // Row data values are strings (MySQL C API behavior)
    assertEq(result.rows[0][0], '1', 'Row ID is string "1" (MySQL C API returns strings)');
}

// -- Test Suite 4: Transactions -------------------------------------------

function testTransactions() {
    console.log('\n--- Test Suite 4: Transactions ---');

    // Test COMMIT
    db.query('BEGIN');
    db.query("INSERT INTO users (name, email) VALUES ('Dave', 'dave@example.com')");
    db.query('COMMIT');
    let result = db.query("SELECT COUNT(*) AS cnt FROM users WHERE name = 'Dave'");
    assertEq(result.rows[0][0], '1', 'COMMIT preserves data');

    // Test ROLLBACK
    db.query('BEGIN');
    db.query("INSERT INTO users (name, email) VALUES ('Eve', 'eve@example.com')");
    db.query('ROLLBACK');
    result = db.query("SELECT COUNT(*) AS cnt FROM users WHERE name = 'Eve'");
    assertEq(result.rows[0][0], '0', 'ROLLBACK discards data');

    // Test SAVEPOINT
    db.query('BEGIN');
    db.query("INSERT INTO users (name, email) VALUES ('Frank', 'frank@example.com')");
    db.query('SAVEPOINT sp1');
    db.query("INSERT INTO users (name, email) VALUES ('Grace', 'grace@example.com')");
    db.query('ROLLBACK TO SAVEPOINT sp1');
    db.query('COMMIT');
    result = db.query("SELECT COUNT(*) AS cnt FROM users WHERE name = 'Frank'");
    assertEq(result.rows[0][0], '1', 'SAVEPOINT: Frank preserved after rollback to savepoint');
    result = db.query("SELECT COUNT(*) AS cnt FROM users WHERE name = 'Grace'");
    assertEq(result.rows[0][0], '0', 'SAVEPOINT: Grace rolled back');
}

// -- Test Suite 5: InnoDB Features ----------------------------------------

function testInnoDBFeatures() {
    console.log('\n--- Test Suite 5: InnoDB Features ---');

    // Foreign key enforcement (ON DELETE CASCADE)
    db.query("INSERT INTO posts (user_id, title, body) VALUES (1, 'Hello', 'World')");
    let result = db.query("SELECT COUNT(*) FROM posts WHERE user_id = 1");
    assertEq(result.rows[0][0], '1', 'Post inserted for user 1');

    db.query("DELETE FROM users WHERE id = 1");
    result = db.query("SELECT COUNT(*) FROM posts WHERE user_id = 1");
    assertEq(result.rows[0][0], '0', 'ON DELETE CASCADE: post deleted when user deleted');

    // Auto-increment continues correctly after deletes
    db.query("INSERT INTO users (name, email) VALUES ('Heidi', 'heidi@example.com')");
    result = db.query("SELECT id FROM users WHERE name = 'Heidi'");
    let heidiId = parseInt(result.rows[0][0]);
    assert(heidiId > 3, 'Auto-increment continues past deleted IDs (got ' + heidiId + ')');

    // Row format verification
    result = db.query(
        "SELECT ROW_FORMAT FROM INFORMATION_SCHEMA.TABLES " +
        "WHERE TABLE_NAME = 'users' AND TABLE_SCHEMA = 'test'"
    );
    let rowFormat = result.rows[0][0];
    assert(
        rowFormat === 'Dynamic' || rowFormat === 'Compact',
        'InnoDB row format is Dynamic or Compact (got ' + rowFormat + ')'
    );
}

// -- Test Suite 6: Complex Queries ----------------------------------------

function testComplexQueries() {
    console.log('\n--- Test Suite 6: Complex Queries ---');

    db.query(
        "INSERT INTO posts (user_id, title, body) VALUES " +
        "(2, 'Post A', 'Body A'), (2, 'Post B', 'Body B')"
    );
    db.query("INSERT INTO posts (user_id, title, body) VALUES (3, 'Post C', 'Body C')");

    // JOIN query
    let result = db.query(
        'SELECT u.name, p.title FROM users u ' +
        'INNER JOIN posts p ON u.id = p.user_id ORDER BY p.title'
    );
    assert(result.rowCount >= 2, 'JOIN returns results');

    // Subquery
    result = db.query(
        'SELECT name FROM users WHERE id IN ' +
        '(SELECT DISTINCT user_id FROM posts) ORDER BY name'
    );
    assert(result.rowCount >= 1, 'Subquery returns results');

    // Aggregate query
    result = db.query(
        'SELECT u.name, COUNT(p.id) AS post_count FROM users u ' +
        'LEFT JOIN posts p ON u.id = p.user_id ' +
        'GROUP BY u.id HAVING post_count > 0 ORDER BY post_count DESC'
    );
    assert(result.rowCount >= 1, 'GROUP BY + HAVING works');

    // INFORMATION_SCHEMA query
    result = db.query(
        "SELECT TABLE_NAME, ENGINE FROM INFORMATION_SCHEMA.TABLES " +
        "WHERE TABLE_SCHEMA = 'test' ORDER BY TABLE_NAME"
    );
    assert(result.rowCount >= 2, 'INFORMATION_SCHEMA lists our tables');
}

// -- Test Suite 7: Persistence Lifecycle (MEMFS) --------------------------

function testPersistenceLifecycle() {
    console.log('\n--- Test Suite 7: Persistence Lifecycle (MEMFS) ---');

    // In MEMFS mode, data persists within a single session but not across restarts.
    // Verify that data created earlier in the session is still accessible.
    let result = db.query('SELECT COUNT(*) FROM users');
    assert(parseInt(result.rows[0][0]) > 0, 'Data from earlier tests still exists in MEMFS session');

    // Create a table, insert data, verify — all in one session
    db.query(
        'CREATE TABLE IF NOT EXISTS persistence_test ' +
        '(id INT PRIMARY KEY, val VARCHAR(50)) ENGINE=InnoDB'
    );
    db.query("INSERT INTO persistence_test VALUES (1, 'persist_me')");
    result = db.query("SELECT val FROM persistence_test WHERE id = 1");
    assertEq(result.rows[0][0], 'persist_me', 'Data survives within MEMFS session');
}

// -- Test Suite 8: Error Handling -----------------------------------------

function testErrorHandling() {
    console.log('\n--- Test Suite 8: Error Handling ---');

    assertThrows(() => db.query('SELEC * FROM users'), 'Syntax error throws');

    assertThrows(() => db.query('SELECT * FROM nonexistent_table'), 'Missing table throws');

    assertThrows(
        () => db.query("INSERT INTO posts (user_id, title, body) VALUES (99999, 'Bad', 'FK violation')"),
        'Foreign key violation throws'
    );

    db.query('CREATE TABLE IF NOT EXISTS dup_test (id INT PRIMARY KEY) ENGINE=InnoDB');
    db.query('INSERT INTO dup_test VALUES (1)');
    assertThrows(() => db.query('INSERT INTO dup_test VALUES (1)'), 'Duplicate PK throws');
}

// -- Run all tests --------------------------------------------------------

async function main() {
    console.log('=== MariaDB WASM InnoDB Smoke Tests ===');

    try {
        await testInit();
        testCreateTable();
        testInsertSelect();
        testTransactions();
        testInnoDBFeatures();
        testComplexQueries();
        testPersistenceLifecycle();
        testErrorHandling();

        await db.close();

        console.log('\n=== Results ===');
        console.log('Passed: ' + passed);
        console.log('Failed: ' + failed);
        console.log(failed === 0 ? 'ALL TESTS PASSED' : 'SOME TESTS FAILED');

        process.exit(failed > 0 ? 1 : 0);
    } catch (e) {
        console.error('FATAL: ' + e.message);
        console.error(e.stack);
        process.exit(1);
    }
}

main();
