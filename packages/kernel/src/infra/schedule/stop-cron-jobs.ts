import type { INestApplicationContext } from "@nestjs/common";
import { SchedulerRegistry } from "@nestjs/schedule";

/**
 * Test seam: stops the named cron jobs (`@LockedCron` / `@Cron` names) of a running kernel, for
 * tests that run those jobs themselves. Returns the names it stopped; a name the app does not
 * have (a replica without the `worker` role, or without a scheduler at all) is skipped. Production code never calls it.
 */
export function stopCronJobs(app: INestApplicationContext, names: readonly string[]): string[] {
  let registry: SchedulerRegistry;
  try {
    registry = app.get(SchedulerRegistry, { strict: false });
  } catch {
    // No scheduler in this app (no worker role): it runs none of the jobs.
    return [];
  }
  return names.filter((name) => {
    if (!registry.doesExist("cron", name)) return false;
    const job = registry.getCronJob(name);
    job.stop();
    return !job.isActive;
  });
}
