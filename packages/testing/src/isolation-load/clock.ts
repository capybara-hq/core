/**
 * Wall-clock milliseconds with sub-millisecond resolution. The fixtures stamp their handler start
 * with the same expression inside the sandbox, which shares the host's clock, so the harness can
 * split a call into dispatch (replica acceptance to handler start) and handler time.
 */
export const now = (): number => performance.timeOrigin + performance.now();
