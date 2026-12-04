import type { PagedArgs } from "../paged-url";
import { getTrajectory, listTrajectories, type TrajectoryFilters } from "../trajectories";
import { defineQuery } from "./define";
import { keys } from "./keys";

/**
 * A page of the trajectory list by number under its filters, on a time snapshot (`usePagedQuery`;
 * each set of filters its own entry, so one filter's rows never show under another).
 */
export const trajectoriesQuery = (orgId: string, args: PagedArgs<TrajectoryFilters>) =>
  defineQuery({
    key: keys.org(orgId).trajectories(args),
    fn: () => listTrajectories(orgId, args),
    freshness: "live",
  });

/** How many runs the trajectory page reads at a time (by run, never the whole conversation). */
export const TRAJECTORY_RUN_PAGE = 10;

/**
 * A conversation's trajectory: the latest {@link TRAJECTORY_RUN_PAGE} runs, or those before a
 * cursor (a 404 is the page's not-found: the kernel answers it to whoever may not see it). The
 * kernel writes a `trajectory.viewed` audit row per read.
 */
export const trajectoryQuery = (orgId: string, conversationId: string, before?: string) =>
  defineQuery({
    key: keys.org(orgId).trajectory(conversationId, before),
    fn: () =>
      getTrajectory(orgId, conversationId, {
        limit: TRAJECTORY_RUN_PAGE,
        ...(before !== undefined && { before }),
      }),
    freshness: "live",
  });
