import { EVAL_RUNS_PREFIX } from "../../../../lib/evals";
import { NO_FILTERS, pagedUrlOf } from "../../../../lib/paged-url";
import EvalSetView from "./view";

/**
 * `/evals/[setId]` (org admins): the set with its cases, the address's page of its runs
 * (`?runsPage=&runsSize=&runsAsOf=`) and its agent. It reads nothing: the layout prefetches them
 * on a first load (`lib/query/routes.ts`).
 */
export default async function EvalSetPage({
  params,
  searchParams,
}: {
  params: Promise<{ setId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <EvalSetView
      setId={decodeURIComponent((await params).setId)}
      runsInitial={pagedUrlOf(await searchParams, NO_FILTERS, EVAL_RUNS_PREFIX)}
    />
  );
}
