"use client";

import { SpanWaterfall, Stack, Text, TracePage } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { ErrorFrame } from "../../../../../../components/ErrorFrame";
import { NoAccess } from "../../../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../../../components/shell/path";
import {
  ParentTrajectoryLink,
  SpanDetail,
  useSpanLabels,
  useTrajectoryMetrics,
  useTrajectorySpan,
} from "../../../../../../components/TrajectoryParts";
import type { EvalCaseDetail } from "../../../../../../lib/evals";
import type { PersonRef } from "../../../../../../lib/people";
import { retryOnMountOf } from "../../../../../../lib/query/client";
import { evalCaseQuery, evalSetQuery } from "../../../../../../lib/query/evals";
import { useMemberNames } from "../../../../../../lib/query/member-names";
import { usePageQuery } from "../../../../../../lib/query/page-query";
import { useWorkspace } from "../../../../../../lib/query/workspace";
import { indexTrajectory } from "../../../../../../lib/trajectories";
import NotFound from "../../../../not-found";

/**
 * `/evals/[setId]/cases/[caseId]`: a case's snapshot trajectory (TracePage, reusing the trajectory
 * viewer's parts). The kernel rebuilds it from the case's snapshot (viewable after the source
 * conversation is deleted) and audits every view. Every run of the snapshot is in the waterfall;
 * the case's own run is selected by default. From the query cache (the layout prefetched it on a
 * first load): the case (required), the set's name for the path (a section: its id shows) and the
 * members for the starter's name (the id shows when the kernel refuses them: 403 / 404; any other
 * failure is the page's error state).
 */
export default function EvalCaseView({ setId, caseId }: { setId: string; caseId: string }) {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <EvalCase orgId={ws.orgId} setId={setId} caseId={caseId} />;
}

function EvalCase({ orgId, setId, caseId }: { orgId: string; setId: string; caseId: string }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const detail = usePageQuery(evalCaseQuery(orgId, setId, caseId));
  const setQ = evalSetQuery(orgId, setId);
  const set = useQuery({ ...setQ, retryOnMount: retryOnMountOf(setQ.queryKey) }).data;
  const names = useMemberNames(orgId);
  const parent = { label: set?.name ?? setId, href: `/evals/${encodeURIComponent(setId)}` };
  if (detail.kind === "notFound") return <NotFound />;
  if (detail.kind === "error") return <ErrorFrame reset={detail.retry} />;
  if (names.kind === "error") return <ErrorFrame reset={names.retry} />;
  if (detail.kind === "loading" || names.kind === "loading") {
    return (
      <TracePage
        header={{ path: [...scope, pw("evals", "/evals"), parent], title: "" }}
        waterfall={null}
        detail={null}
        loading={{}}
      />
    );
  }
  return <CaseTrajectory parent={parent} detail={detail.data} people={names.people} />;
}

function CaseTrajectory({
  parent,
  detail,
  people,
}: {
  parent: { label: string; href: string };
  detail: EvalCaseDetail;
  people: Record<string, string>;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const tt = useTranslations("trajectories.detail");
  const runs = detail.trajectory;
  const { spans, sources } = indexTrajectory(runs, useSpanLabels());
  const metrics = useTrajectoryMetrics(runs);
  // The open span is in the URL hash (`#span=<id>`): on compact it is its own screen (spec §5.11).
  const hashSpan = useTrajectorySpan();
  const selected = hashSpan.selected;
  const own = `run:${detail.case.sourceRunId}`;
  let selectedId: string | null;
  if (selected !== null && sources.has(selected)) {
    selectedId = selected;
  } else if (sources.has(own)) {
    selectedId = own;
  } else if (runs.length === 0) {
    selectedId = null;
  } else {
    selectedId = `run:${runs.at(-1)?.runId}`;
  }
  const source = selectedId === null ? undefined : sources.get(selectedId);
  return (
    <TracePage
      header={{
        path: [...scope, pw("evals", "/evals"), parent, { label: detail.case.title }],
        title: t("case.title", { title: detail.case.title }),
        metrics,
      }}
      open={hashSpan.id !== null && sources.has(hashSpan.id)}
      onBack={hashSpan.close}
      waterfall={
        <Stack gap={0}>
          {detail.parent !== undefined ? (
            <ParentTrajectoryLink conversationId={detail.parent.conversationId} />
          ) : null}
          <SpanWaterfall
            label={tt("waterfall")}
            spans={spans}
            selectedId={selectedId}
            onNavigate={hashSpan.navigate}
            onSelect={hashSpan.open}
            labels={{ empty: tt("empty") }}
          />
        </Stack>
      }
      detail={
        <section aria-label={tt("region")}>
          <Stack gap={12}>
            <Text variant="small" tone="muted">
              {tt("audited")}
            </Text>
            {source === undefined ? (
              <Text variant="prose" tone="muted">
                {tt("selectHint")}
              </Text>
            ) : (
              <SpanDetail source={source} people={asPeople(people)} />
            )}
          </Stack>
        </section>
      }
    />
  );
}

/** The members' names as people (the case read carries no `people`; the avatar is not drawn). */
const asPeople = (names: Record<string, string>): Record<string, PersonRef> =>
  Object.fromEntries(
    Object.entries(names).map(([id, name]) => [id, { id, name, avatarUrl: null }]),
  );
