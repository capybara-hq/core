/** Run every teardown in dependency order, then surface the first failure to the suite. */
export async function cleanupInOrder(...steps: Array<() => void | Promise<void>>) {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}
