import { pagedUrlOf } from "../../../lib/paged-url";
import { TRAJECTORY_BLANK } from "../../../lib/trajectories";
import Trajectories from "./view";

/**
 * `/trajectories` (members; the kernel shows an agent owner only their agents' conversations): the
 * address's page under its filters (`?page=&size=&asOf=&agentId=&status=`) and the agents for the
 * filter. It reads nothing: the layout prefetches them on a first load (`lib/query/routes.ts`);
 * each set of filters is its own cache entry.
 */
export default async function TrajectoriesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <Trajectories initial={pagedUrlOf(await searchParams, TRAJECTORY_BLANK)} />;
}
