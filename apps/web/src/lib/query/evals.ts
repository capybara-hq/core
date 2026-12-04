import type { QueryClient } from "@tanstack/react-query";
import {
  type EvalRun,
  estimateEvalRun,
  getEvalCase,
  getEvalResult,
  getEvalRun,
  getEvalSet,
  listEvalResultRows,
  listEvalRuns,
  listEvalSets,
  runActive,
} from "../evals";
import type { NoFilters, PagedArgs } from "../paged-url";
import { defineQuery } from "./define";
import { keys } from "./keys";

/** The org's eval sets (`{ sets }`). */
export const evalSetsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).evalSets(),
    fn: () => listEvalSets(orgId),
    freshness: "orgConfig",
  });

/** One eval set with its cases (a 404 is the page's not-found). */
export const evalSetQuery = (orgId: string, setId: string) =>
  defineQuery({
    key: keys.org(orgId).evalSet(setId),
    fn: () => getEvalSet(orgId, setId).then((r) => r.set),
    freshness: "orgConfig",
  });

/** A page of an eval set's runs on a time snapshot (`usePagedQuery`): they move on their own. */
export const evalRunsQuery = (orgId: string, setId: string, args: PagedArgs<NoFilters>) =>
  defineQuery({
    key: keys.org(orgId).evalRunsPage(setId, args),
    fn: () => listEvalRuns(orgId, setId, args),
    freshness: "live",
  });

/** One eval case's snapshot trajectory (each read is audited by the kernel). */
export const evalCaseQuery = (orgId: string, setId: string, caseId: string) =>
  defineQuery({
    key: keys.org(orgId).evalCase(setId, caseId),
    fn: () => getEvalCase(orgId, setId, caseId),
    freshness: "orgConfig",
  });

/** The input an estimate is read for (a run's input and its optional token cap). */
export type EstimateBody = Parameters<typeof estimateEvalRun>[2];

/** The estimate of a run's input (a POST that reads: nothing changes on the kernel). */
export const evalEstimateQuery = (orgId: string, setId: string, body: EstimateBody) =>
  defineQuery({
    key: keys.org(orgId).evalEstimate(setId, JSON.stringify(body)),
    fn: () => estimateEvalRun(orgId, setId, body),
    freshness: "live",
  });

/** An eval run as its page polls it. */
export interface EvalRunState {
  run: EvalRun;
  /** Polls in a row that changed nothing (the polling slows down while it grows). */
  quiet: number;
}

/**
 * An eval run (a 404 is the page's not-found). With `qc` (the browser's client) a read on top of a
 * cached run is a poll: `quiet` counts the polls that changed nothing, and the results page shown
 * is read again with it ({@link evalResultsQuery}; only the page on screen is active, so only it
 * is read), so the page polls one timer, the run's. The page polls it with `refetchInterval`
 * while the run is active ({@link evalRunPollMs}); the poll that sees the run end reads the
 * results page once more, and polling stops.
 */
export const evalRunQuery = (orgId: string, runId: string, qc?: QueryClient) => {
  const key = keys.org(orgId).evalRun(runId);
  return defineQuery({
    key,
    fn: async (): Promise<EvalRunState> => {
      const { run } = await getEvalRun(orgId, runId);
      const prev = qc?.getQueryData<EvalRunState>(key);
      if (prev === undefined) return { run, quiet: 0 };
      // A slow read of the page from the last poll is not cancelled: it lands, this one follows.
      void qc?.invalidateQueries(
        { queryKey: keys.org(orgId).evalResultsAll(runId) },
        { cancelRefetch: false },
      );
      const changed =
        prev.run.status !== run.status ||
        prev.run.casesDone !== run.casesDone ||
        prev.run.tokensUsed !== run.tokensUsed;
      return { run, quiet: changed ? 0 : prev.quiet + 1 };
    },
    freshness: "live",
  });
};

/** How often an active run is polled: 5 s after a change, doubling up to 30 s while quiet. */
export const evalRunPollMs = (state: EvalRunState | undefined): number | false =>
  state === undefined || !runActive(state.run.status)
    ? false
    : Math.min(5_000 * 2 ** state.quiet, 30_000);

/**
 * A page of a run's light result rows by number (`usePagedQuery`; no snapshot). While the run is
 * active each poll of the run reads the page shown again ({@link evalRunQuery}; no merging: the
 * page is the kernel's as it is now).
 */
export const evalResultsQuery = (orgId: string, runId: string, args: PagedArgs<NoFilters>) =>
  defineQuery({
    key: keys.org(orgId).evalResults(runId, args),
    fn: () => listEvalResultRows(orgId, runId, args),
    freshness: "live",
  });

/** One result's full row as of its light row's `updatedAt` (a newer one is another read). */
export const evalResultQuery = (
  orgId: string,
  runId: string,
  resultId: string,
  updatedAt: string,
) =>
  defineQuery({
    key: keys.org(orgId).evalResult(runId, resultId, updatedAt),
    fn: () => getEvalResult(orgId, runId, resultId).then((r) => r.result),
    freshness: "live",
  });
