/*
 * emscripten_compat.c — Weak stubs for libc functions that may not be
 * implemented in Emscripten's musl libc.
 *
 * These are only used if the system libc doesn't provide an implementation.
 * Using __attribute__((weak)) means:
 *   - If Emscripten's libc provides the function -> libc version is used
 *   - If Emscripten's libc doesn't provide it -> our stub is used
 *   - No duplicate symbol errors either way
 *
 * This file is compiled alongside mariadbd.c in the final emcc link step.
 * It is NOT a patch to MariaDB source code — it's an independent compilation
 * unit that provides missing symbols at link time.
 *
 * Why this approach instead of patching MariaDB source files:
 *
 *   1. No fragile line-number dependencies on specific MariaDB versions
 *   2. No risk of duplicate definitions or macro conflicts
 *   3. Easy to extend: just add more stubs as needed
 *   4. Weak symbols ensure no conflict with system implementations
 *   5. Clean separation between MariaDB code and Emscripten compatibility
 */

#ifdef __EMSCRIPTEN__

#include <stddef.h>
#include <string.h>
#include <errno.h>

/*
 * mincore() — check which pages of a memory mapping are resident in RAM.
 *
 * InnoDB uses mincore() in its buffer pool dump/load feature to determine
 * which buffer pool pages are currently in physical memory. This is used
 * for the "hot page" optimization: on shutdown, InnoDB can save a list of
 * pages that were in memory, and on restart, preload them.
 *
 * In WASM, all memory is in the linear memory space — it's effectively
 * always "resident" (there's no swap or paging). We report all pages as
 * resident, which means buffer pool dump will save all pages (conservative
 * but correct behavior).
 *
 * Emscripten's musl declares mincore() in <sys/mman.h> but may not
 * implement it. This weak stub fills the gap if needed.
 */
__attribute__((weak))
int mincore(void *addr, size_t length, unsigned char *vec) {
    (void)addr;
    size_t page_count = (length + 4095) / 4096;
    memset(vec, 1, page_count);
    return 0;
}

/*
 * sched_getcpu() — return the CPU core the calling thread is running on.
 *
 * InnoDB uses sched_getcpu() for NUMA-aware memory allocation. In WASM,
 * we run on whatever core the browser assigns — there's no NUMA topology.
 * Returning 0 means "CPU 0", which makes InnoDB treat all allocations
 * as local to the same NUMA node.
 *
 * Emscripten's musl may declare this but not implement it.
 */
__attribute__((weak))
int sched_getcpu(void) {
    return 0;
}

/*
 * fallocate() — preallocate disk space for a file.
 *
 * InnoDB uses fallocate() when extending tablespace files. Emscripten's
 * virtual FS doesn't support this — files grow dynamically. Returning
 * ENOSYS tells InnoDB to fall back to writing zeros (the traditional
 * extension method).
 */
__attribute__((weak))
int fallocate(int fd, int mode, long long offset, long long len) {
    (void)fd;
    (void)mode;
    (void)offset;
    (void)len;
    errno = ENOSYS;
    return -1;
}

#endif /* __EMSCRIPTEN__ */
