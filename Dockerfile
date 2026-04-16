# =============================================================================
# MariaDB WASM Build — with InnoDB support and filesystem persistence
# =============================================================================
#
# This Dockerfile produces a WebAssembly build of MariaDB's embedded server
# with InnoDB statically linked in. It uses Emscripten's pthread emulation
# (Web Workers + SharedArrayBuffer) to support InnoDB's background threads.
#
# Build:
#   docker build -t mariadb-wasm .
#   docker run --rm -v $(pwd)/output:/out mariadb-wasm
#
# The output directory will contain:
#   mariadbd.js         — JS glue (ES module)
#   mariadbd.wasm       — WebAssembly binary
#   mariadbd.worker.js  — pthread Web Worker script
#   mariadb-wasm.mjs    — JS persistence wrapper
#
# NOTE: This is an alternative to build.sh for Docker-based builds. It adds
# InnoDB support and persistence that are not available in the build.sh path.
# The JS API (mariadbd_init, mariadbd_query, mariadbd_close) is a higher-level
# wrapper around the same mysql_* C API that build.sh exposes.
#
# =============================================================================

# ---------------------------------------------------------------------------
# Stage 1: Build native helper tools (required by MariaDB's build system)
# ---------------------------------------------------------------------------
# MariaDB's build generates error messages and system tables at compile time
# using host-native executables (comp_err, comp_sql, etc.). These cannot be
# cross-compiled to WASM, so we build them natively first, then import them
# during the Emscripten cross-compile via IMPORT_EXECUTABLES.
FROM emscripten/emsdk:3.1.51 AS native-tools

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake bison libncurses5-dev gnutls-dev \
    && rm -rf /var/lib/apt/lists/*

ARG MARIADB_VERSION=10.11.6
ARG MARIADB_URL=https://archive.mariadb.org/mariadb-${MARIADB_VERSION}/source/mariadb-${MARIADB_VERSION}.tar.gz

WORKDIR /src
RUN curl -sL "${MARIADB_URL}" | tar xz --strip-components=1

# Build native import_executables (comp_err, comp_sql, etc.)
# We disable all storage engines and the server since we only need the tools.
RUN mkdir /native-build && cd /native-build && \
    cmake /src \
      -DWITHOUT_SERVER=ON \
      -DWITH_UNIT_TESTS=OFF \
      -DPLUGIN_INNOBASE=NO \
      -DPLUGIN_TOKUDB=NO \
      -DPLUGIN_ROCKSDB=NO \
      -DPLUGIN_MROONGA=NO \
      -DPLUGIN_SPIDER=NO \
      -DPLUGIN_SPHINX=NO \
      -DPLUGIN_FEDERATED=NO \
      -DPLUGIN_FEDERATEDX=NO \
      -DPLUGIN_CONNECT=NO \
      -DPLUGIN_OQGRAPH=NO \
      -DPLUGIN_PERFSCHEMA=NO \
      && make -j$(nproc) import_executables

# ---------------------------------------------------------------------------
# Stage 2: Cross-compile MariaDB for WebAssembly (Emscripten)
# ---------------------------------------------------------------------------
FROM emscripten/emsdk:3.1.51 AS wasm-build

RUN apt-get update && apt-get install -y --no-install-recommends \
    bison cmake \
    && rm -rf /var/lib/apt/lists/*

ARG MARIADB_VERSION=10.11.6
ARG MARIADB_URL=https://archive.mariadb.org/mariadb-${MARIADB_VERSION}/source/mariadb-${MARIADB_VERSION}.tar.gz

WORKDIR /src
RUN curl -sL "${MARIADB_URL}" | tar xz --strip-components=1

# Copy native tools from stage 1
COPY --from=native-tools /native-build /native-build

# Apply Emscripten compatibility patches.
#
# The only source-level patch is a CMake safety net for InnoDB that
# force-disables Linux-specific features when building for Emscripten.
# Most compatibility is handled by:
#   1. CMake flags passed below (-DHAVE_LINUX_NATIVE_AIO=OFF, etc.)
#   2. Emscripten not defining __linux__ (so #ifdef __linux__ blocks are skipped)
#   3. emscripten_compat.c (weak stubs for any missing libc functions)
COPY patches/ /patches/
RUN for p in /patches/*.patch; do \
      [ -f "$p" ] || continue; \
      echo "Applying $(basename $p)..."; \
      patch -p1 -d /src --fuzz=3 < "$p" || exit 1; \
    done

# Cross-compile with Emscripten.
#
# Key flags:
#
#   -DPLUGIN_INNOBASE=STATIC — statically link InnoDB. This is the core change.
#       InnoDB becomes part of the binary; no plugin table lookup at runtime.
#
#   -DHAVE_LINUX_NATIVE_AIO=OFF — disable kernel AIO (io_setup/io_submit).
#       InnoDB falls back to simulated AIO (synchronous I/O + helper threads).
#
#   -DHAVE_LINUX_LARGE_PAGES=OFF — disable hugepage support.
#       InnoDB falls back to regular malloc/mmap.
#
#   -DHAVE_MADVISE=OFF, -DHAVE_FALLOCATE=OFF — disable memory/FS hints.
#       These are optimizations with no meaning on Emscripten's virtual FS.
#
#   -pthread — Emscripten's pthread emulation via Web Workers + SharedArrayBuffer.
#       InnoDB requires threads for purge, page cleaner, I/O helpers, master thread.
#
# Emscripten 3.1.51 does NOT define __linux__, so most Linux-specific code in
# InnoDB (futex, /proc access, CPU affinity) is excluded at the preprocessor
# level without any source patches.
#
RUN mkdir /wasm-build && cd /wasm-build && \
    emcmake cmake /src \
      -DCMAKE_CROSSCOMPILING=ON \
      -DIMPORT_EXECUTABLES=/native-build/import_executables.cmake \
      -DCMAKE_INSTALL_PREFIX=/wasm-install \
      \
      -DWITHOUT_SERVER=OFF \
      -DWITH_EMBEDDED_SERVER=ON \
      -DWITH_UNIT_TESTS=OFF \
      -DWITH_SAFEMALLOC=OFF \
      -DWITH_MARIABACKUP=OFF \
      -DWITH_WSREP=OFF \
      -DPLUGIN_INNOBASE=STATIC \
      -DPLUGIN_ARIA=STATIC \
      -DPLUGIN_MYISAM=STATIC \
      -DPLUGIN_MYISAMMRG=NO \
      -DPLUGIN_TOKUDB=NO \
      -DPLUGIN_ROCKSDB=NO \
      -DPLUGIN_MROONGA=NO \
      -DPLUGIN_SPIDER=NO \
      -DPLUGIN_SPHINX=NO \
      -DPLUGIN_FEDERATED=NO \
      -DPLUGIN_FEDERATEDX=NO \
      -DPLUGIN_CONNECT=NO \
      -DPLUGIN_OQGRAPH=NO \
      -DPLUGIN_PERFSCHEMA=NO \
      \
      -DHAVE_LINUX_LARGE_PAGES=OFF \
      -DHAVE_LINUX_NATIVE_AIO=OFF \
      -DHAVE_MADVISE=OFF \
      -DHAVE_FALLOCATE=OFF \
      -DHAVE_POSIX_FALLOCATE=OFF \
      -DHAVE_LIBNUMA=OFF \
      \
      -DCMAKE_C_FLAGS="-pthread -O2" \
      -DCMAKE_CXX_FLAGS="-pthread -O2" \
      && emmake make -j$(nproc) mysqlserver

# ---------------------------------------------------------------------------
# Stage 3: Final link — produce .wasm + .js output
# ---------------------------------------------------------------------------
# The --embed-file flag bakes MariaDB's error message file (errmsg.sys) and
# charset definitions into the WASM binary. They appear in Emscripten's
# in-memory filesystem at /usr/share/mysql/ on startup. Without errmsg.sys,
# mysql_library_init() fails during init_errmessage().
#
# emscripten_compat.c is compiled alongside mariadbd.c to provide weak stubs
# for any libc functions that Emscripten may not implement (e.g., mincore).
#
# Emscripten link flags:
#   -sPTHREAD_POOL_SIZE=8   — 8 Web Workers for InnoDB's ~5 background threads
#   -sINITIAL_MEMORY=256MB  — enough for InnoDB buffer pool + server
#   -sMAXIMUM_MEMORY=1GB    — cap memory growth for browser safety
#   -sMODULARIZE=1          — factory function pattern (createMariaDB())
#   -sEXPORT_ES6=1          — ES module output
#   -sFORCE_FILESYSTEM=1    — always include FS API (needed for IDBFS/NODEFS)
#   -lidbfs.js              — include IDBFS backend (IndexedDB persistence)
#   -lnodefs.js             — include NODEFS backend (host FS pass-through)

COPY mariadbd.c /wasm-build/mariadbd.c
COPY emscripten_compat.c /wasm-build/emscripten_compat.c

# Prepare the share directory for embedding into the WASM binary.
# errmsg.sys is generated by comp_err during the MariaDB build.
# charsets come from the MariaDB source tree.
RUN mkdir -p /embed/usr/share/mysql/english && \
    find /wasm-build -name "errmsg.sys" -path "*/english/*" \
      -exec cp {} /embed/usr/share/mysql/english/ \; && \
    cp -r /src/sql/share/charsets /embed/usr/share/mysql/ && \
    echo "Verifying errmsg.sys was found:" && \
    ls -la /embed/usr/share/mysql/english/errmsg.sys

# Verify the built library exists before linking. The CMake target is
# "mysqlserver" but the output filename is libmysqld.a (MariaDB sets
# OUTPUT_NAME mysqld on the target). We use the explicit path to avoid
# any ambiguity with -l flag library search.
RUN ls -la /wasm-build/libmysqld/libmysqld.a

RUN cd /wasm-build && \
    emcc mariadbd.c emscripten_compat.c \
      -I/src/include \
      -I/wasm-build/include \
      /wasm-build/libmysqld/libmysqld.a \
      -lz \
      -pthread \
      -sUSE_PTHREADS=1 \
      -sPTHREAD_POOL_SIZE=8 \
      -sALLOW_MEMORY_GROWTH=1 \
      -sINITIAL_MEMORY=268435456 \
      -sMAXIMUM_MEMORY=1073741824 \
      -sMODULARIZE=1 \
      -sEXPORT_ES6=1 \
      -sEXPORT_NAME=createMariaDB \
      -sFORCE_FILESYSTEM=1 \
      -sEXPORTED_FUNCTIONS='["_mariadbd_init","_mariadbd_query","_mariadbd_close","_malloc","_free"]' \
      -sEXPORTED_RUNTIME_METHODS='["ccall","cwrap","FS","UTF8ToString","stringToUTF8","lengthBytesUTF8","IDBFS","NODEFS"]' \
      -sENVIRONMENT=web,worker,node \
      -lidbfs.js \
      -lnodefs.js \
      --embed-file /embed/usr/share/mysql@/usr/share/mysql \
      -O2 \
      -o mariadbd.mjs

# ---------------------------------------------------------------------------
# Stage 4: Copy output artifacts
# ---------------------------------------------------------------------------
FROM alpine:3.19 AS output
COPY --from=wasm-build /wasm-build/mariadbd.mjs /output/mariadbd.js
COPY --from=wasm-build /wasm-build/mariadbd.wasm /output/mariadbd.wasm
COPY --from=wasm-build /wasm-build/mariadbd.worker.js /output/mariadbd.worker.js
COPY mariadb-wasm.mjs /output/mariadb-wasm.mjs

CMD ["cp", "-r", "/output/.", "/out/"]
