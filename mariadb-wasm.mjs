/**
 * mariadb-wasm.mjs — JavaScript wrapper for MariaDB WASM with persistence.
 *
 * Provides a high-level API for creating a MariaDB instance with optional
 * filesystem persistence. Supports three Emscripten FS backends:
 *
 *   - IDBFS  (browser) — backed by IndexedDB, survives page reloads
 *   - NODEFS (Node.js) — pass-through to the host filesystem
 *   - MEMFS  (any)     — in-memory, data lost on reload (default)
 *
 * This wrapper is designed to be compatible with the existing adamziel/mariadb-wasm
 * project. The upstream project exposes the same three C functions; this version
 * extends the server argument list to include InnoDB configuration and adds
 * system database initialization for first-run scenarios.
 *
 * Usage:
 *
 *   import { MariaDB } from './mariadb-wasm.mjs';
 *
 *   const db = await MariaDB.create({
 *     fs: 'auto',           // 'idbfs' | 'nodefs' | 'memfs' | 'auto'
 *     nodefsDir: './data',  // for NODEFS: host directory
 *     modulePath: './mariadbd.js',
 *   });
 *
 *   const result = db.query('SELECT 1 + 1 AS answer');
 *   console.log(result.rows); // [["2"]]
 *
 *   await db.syncFs();  // persist to IndexedDB (IDBFS only)
 *   await db.close();   // clean shutdown
 */

const isBrowser = typeof window !== 'undefined' && typeof window.document !== 'undefined';
const isNode = typeof process !== 'undefined' && process.versions != null && process.versions.node != null;

/**
 * Determine which FS backend to use.
 *
 * 'auto' picks the best available:
 *   - Browser -> IDBFS (persistent via IndexedDB)
 *   - Node.js -> NODEFS (persistent via host filesystem)
 *   - Other   -> MEMFS (in-memory, no persistence)
 */
function resolveFs(fsOption) {
    if (fsOption && fsOption !== 'auto') {
        return fsOption.toLowerCase();
    }
    if (isBrowser) return 'idbfs';
    if (isNode) return 'nodefs';
    return 'memfs';
}

/**
 * Mount the chosen FS backend at /var/lib/mysql (MariaDB's data directory).
 *
 * For IDBFS:
 *   FS.mount(IDBFS, {}, '/var/lib/mysql') sets up IndexedDB-backed storage.
 *   After mounting, FS.syncfs(true, cb) populates the virtual FS from IndexedDB.
 *   The `true` argument means "read from persistent store into memory."
 *
 * For NODEFS:
 *   FS.mount(NODEFS, { root: hostDir }, '/var/lib/mysql') creates a
 *   pass-through mount to the host filesystem. No sync needed — reads and
 *   writes go directly to disk.
 *
 * For MEMFS:
 *   No mount needed — MEMFS is the default Emscripten filesystem.
 *   We just ensure the directory exists.
 *
 * Error messages are already in the Emscripten FS via --embed-file in the
 * Dockerfile. They live at /usr/share/mysql/ and don't overlap with the
 * data directory mount point at /var/lib/mysql/.
 */
async function mountFs(Module, fsType, options) {
    const FS = Module.FS;
    const dataDir = '/var/lib/mysql';

    try {
        FS.stat(dataDir);
    } catch (e) {
        FS.mkdirTree(dataDir);
    }

    if (fsType === 'idbfs') {
        if (!Module.IDBFS) {
            throw new Error(
                'IDBFS is not available. Ensure the WASM module was built with -lidbfs.js ' +
                'and IDBFS is in EXPORTED_RUNTIME_METHODS.'
            );
        }
        FS.mount(Module.IDBFS, {}, dataDir);
        await new Promise((resolve, reject) => {
            FS.syncfs(true, (err) => {
                if (err) reject(new Error('IDBFS populate failed: ' + err));
                else resolve();
            });
        });
    } else if (fsType === 'nodefs') {
        if (!Module.NODEFS) {
            throw new Error(
                'NODEFS is not available. Ensure the WASM module was built with -lnodefs.js ' +
                'and NODEFS is in EXPORTED_RUNTIME_METHODS.'
            );
        }
        const hostDir = options.nodefsDir || './mariadb-data';
        if (isNode) {
            const fs = await import('fs');
            if (!fs.existsSync(hostDir)) {
                fs.mkdirSync(hostDir, { recursive: true });
            }
        }
        FS.mount(Module.NODEFS, { root: hostDir }, dataDir);
    }

    // Create subdirectories that MariaDB expects within the data directory.
    // InnoDB auto-creates ibdata1 and redo logs, but the directory structure
    // must exist for database directories (mysql, test, tmp).
    const subdirs = ['mysql', 'test', 'tmp'];
    for (const sub of subdirs) {
        const path = dataDir + '/' + sub;
        try {
            FS.stat(path);
        } catch (e) {
            FS.mkdir(path);
        }
    }
}

/**
 * MariaDB — main class wrapping the WASM embedded server.
 */
export class MariaDB {
    constructor() {
        this._module = null;
        this._fsType = 'memfs';
        this._closed = false;
        this._initFn = null;
        this._queryFn = null;
        this._closeFn = null;
    }

    /**
     * Create and initialize a new MariaDB instance.
     *
     * @param {Object} options
     * @param {string} options.fs        - 'idbfs', 'nodefs', 'memfs', or 'auto' (default: 'auto')
     * @param {string} options.nodefsDir - Host directory for NODEFS (default: './mariadb-data')
     * @param {string} options.modulePath - Path to mariadbd.js (default: './mariadbd.js')
     * @returns {Promise<MariaDB>}
     */
    static async create(options = {}) {
        const db = new MariaDB();
        const fsType = resolveFs(options.fs);
        db._fsType = fsType;

        const modulePath = options.modulePath || './output/mariadbd.mjs';
        const { default: createMariaDB } = await import(modulePath);

        db._module = await createMariaDB({
            locateFile: (path) => {
                const dir = modulePath.substring(0, modulePath.lastIndexOf('/') + 1);
                return dir + path;
            },
            print: (text) => { if (options.verbose) console.log('[mariadbd]', text); },
            printErr: (text) => { if (options.verbose) console.error('[mariadbd]', text); },
        });

        // Mount the persistence filesystem BEFORE initializing MariaDB.
        // MariaDB reads/writes the data directory during mysql_library_init().
        await mountFs(db._module, fsType, options);

        db._initFn = db._module.cwrap('mariadbd_init', 'number', []);
        db._queryFn = db._module.cwrap('mariadbd_query', 'string', ['string']);
        db._closeFn = db._module.cwrap('mariadbd_close', null, []);

        const rc = db._initFn();
        if (rc !== 0) {
            throw new Error('MariaDB initialization failed with code: ' + rc +
                ' (-1: library init failed, -2: mysql_init failed, -3: connect failed)');
        }

        return db;
    }

    /**
     * Execute a SQL query.
     *
     * Returns the parsed JSON result object:
     *   - SELECT: { columns: string[], rows: (string|null)[][], rowCount: number }
     *   - DML:    { affectedRows: number, insertId: number }
     *
     * Row data values are always strings (MySQL C API returns char*).
     * NULL values become JavaScript null.
     * Metadata fields (affectedRows, insertId, rowCount) are numbers.
     *
     * @param {string} sql - SQL query
     * @returns {Object} Parsed result
     * @throws {Error} On SQL error
     */
    query(sql) {
        if (this._closed) {
            throw new Error('MariaDB instance is closed');
        }

        const jsonStr = this._queryFn(sql);
        const result = JSON.parse(jsonStr);

        if (result.error) {
            const err = new Error(result.error);
            err.errno = result.errno;
            throw err;
        }

        return result;
    }

    /**
     * Sync the virtual filesystem to persistent storage.
     *
     * Only meaningful for IDBFS. For NODEFS, writes go directly to disk.
     * For MEMFS, there is no persistent storage.
     *
     * IDBFS batches writes in memory and only flushes to IndexedDB when
     * syncfs() is called. Call this after important writes to ensure data
     * survives page reloads.
     *
     * @returns {Promise<void>}
     */
    async syncFs() {
        if (this._fsType !== 'idbfs') {
            return;
        }

        const FS = this._module.FS;
        return new Promise((resolve, reject) => {
            FS.syncfs(false, (err) => {
                if (err) reject(new Error('IDBFS sync failed: ' + err));
                else resolve();
            });
        });
    }

    /**
     * Shut down the MariaDB server cleanly.
     *
     * This flushes InnoDB's buffer pool and redo log, closes file handles,
     * and frees memory. For IDBFS, it automatically syncs the filesystem
     * to persist InnoDB's final state to IndexedDB.
     */
    async close() {
        if (this._closed) return;
        this._closed = true;

        this._closeFn();

        if (this._fsType === 'idbfs') {
            await this.syncFs();
        }
    }

    /**
     * @returns {string} Current FS backend: 'idbfs', 'nodefs', or 'memfs'
     */
    get fsType() {
        return this._fsType;
    }
}
