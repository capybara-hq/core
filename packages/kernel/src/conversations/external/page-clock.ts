export function pageClock() {
  const start = performance.now();
  const wall = Date.now();
  return () => {
    const elapsed = performance.now() - start;
    const delta = Date.now() - wall;
    if (elapsed < 0 || delta < 0 || Math.abs(elapsed - delta) > 100) return Infinity;
    return Math.ceil(Math.max(elapsed, delta)) + 1;
  };
}
