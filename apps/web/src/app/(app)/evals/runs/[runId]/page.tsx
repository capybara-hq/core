import { NO_FILTERS, pagedUrlOf } from "../../../../../lib/paged-url";
import EvalRunPageView from "./view";

/**
 * `/evals/runs/[runId]` (org admins): the run with the address's page of its results
 * (`?page=&size=`), and its set (for the case titles and the path). It reads nothing: the layout
 * prefetches them on a first load (`lib/query/routes.ts`); the polling while the run is active
 * continues in the browser.
 */
export default async function EvalRunPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <EvalRunPageView
      runId={decodeURIComponent((await params).runId)}
      initial={pagedUrlOf(await searchParams, NO_FILTERS)}
    />
  );
}
