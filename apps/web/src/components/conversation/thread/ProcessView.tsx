"use client";

import {
  type IconName,
  MAX_PROCESS_CHIPS,
  ProcessBlock,
  type RailRow,
  RailSection,
  RailStep,
  RailText,
  Stack,
  ThinkingRow,
  useNow,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { Fragment, type ReactNode, useContext, useMemo, useState } from "react";
import {
  type ProcessEntry,
  type RailItem,
  type RailSection as RailSectionData,
  railItems,
  sectionRail,
} from "../../../lib/process";
import type { TimelineTool } from "../../../lib/timeline";
import { DividerView } from "./DividerView";
import { usePinnedSummary, useThrottled } from "./hooks";
import { DecidedStep, ExtraStep, SubagentStep } from "./ProcessSteps";
import {
  ANNOUNCE_MS,
  callOfDecided,
  type Kind,
  kindLabelOf,
  LIVE_STEPS,
  STREAM_ANNOUNCE_MS,
  stepIconOf,
  summarizeProcessItems,
  toolKind,
} from "./process-helpers";
import { ToolStep } from "./ToolStep";
import { type BlockUi, clockMs, type EntryCallbacks, type EntryContext } from "./types";
import { WorkspaceActions } from "./WorkspaceActions";

function renderStepBody(
  it: RailItem,
  c: EntryContext,
  recentTools: ReadonlySet<string>,
  byCall: ReadonlyMap<string, Extract<RailItem, { kind: "tool" }>>,
  renderCard: EntryCallbacks["renderCard"],
): ReactNode {
  switch (it.kind) {
    case "thinking":
      return <ThinkingRow seconds={it.e.seconds} text={it.e.text} live={it.e.live} inRail />;
    case "narration":
      return <RailText>{it.text}</RailText>;
    case "tool":
      return (
        <>
          <ToolStep recent={recentTools.has(it.key) && !it.extras.length} tools={it.tools} c={c} />
          {it.extras.map((x) => (
            <Fragment key={x.key}>
              <ExtraStep extra={x} c={c} renderCard={renderCard} />
            </Fragment>
          ))}
        </>
      );
    case "subagent":
      return <SubagentStep row={it.row} c={c} />;
    case "note":
      return <DividerView e={{ kind: "divider", key: it.key, ...it.step.divider }} c={c} />;
    case "decided":
      return <DecidedStep e={it.e} c={c} call={callOfDecided(it.e, byCall)} />;
    case "extra":
      return <ExtraStep extra={it.extra} c={c} renderCard={renderCard} />;
  }
}

function buildRailRows(params: {
  sections: readonly RailSectionData[];
  blockKey: string;
  c: EntryContext;
  ui: BlockUi | undefined;
  from: number;
  until: number;
  held: number;
  focused: string | null | undefined;
  kindOf: (r: TimelineTool) => Kind;
  byCall: ReadonlyMap<string, Extract<RailItem, { kind: "tool" }>>;
  recentTools: ReadonlySet<string>;
  renderCard: EntryCallbacks["renderCard"];
}): RailRow[] {
  const {
    sections,
    blockKey,
    c,
    ui,
    from,
    until,
    held,
    focused,
    kindOf,
    byCall,
    recentTools,
    renderCard,
  } = params;
  // the rail's rows: each section's header (when it ran under a task list item) and, while the
  // section is open, its visible steps plus any row still holding focus
  const rows: RailRow[] = [];
  for (const sec of sections) {
    const end = sec.start + sec.items.length;
    const hasFocus = held >= sec.start && held < end;
    if ((end <= from || sec.start >= until) && !hasFocus && sec.key !== focused) continue;
    const task = sec.task;
    const secOpen = task === null || (ui?.sections?.[sec.key] ?? (hasFocus || !task.done));
    if (task !== null) {
      const steps = sec.items.length;
      rows.push({
        key: sec.key,
        render: () => (
          <RailSection
            title={task.label}
            done={task.done}
            steps={steps}
            open={secOpen}
            onToggle={() =>
              c.setBlockUi(blockKey, (u) => ({
                ...u,
                sections: { ...u.sections, [sec.key]: !secOpen },
              }))
            }
          />
        ),
      });
    }
    if (!secOpen) continue;
    for (const [index, it] of sec.items.entries()) {
      // History prepends and run completion must not evict a focused row.
      const position = sec.start + index;
      if ((position < from || position >= until) && position !== held) continue;
      rows.push({
        key: it.key,
        render: () => (
          <RailStep icon={stepIconOf(it, kindOf, byCall)}>
            {renderStepBody(it, c, recentTools, byCall, renderCard)}
          </RailStep>
        ),
      });
    }
  }
  return rows;
}

/**
 * A run's process as one block (spec §1.3): open while running or waiting (its first four
 * steps and a count of remaining steps), closed once finished, open on its last steps when
 * stopped or failed; a person's toggle holds until the block's state changes. The pinned cards sit
 * under the head while the run goes; finished, the first one's title and badge join the summary.
 */
export function ProcessView({ b, c }: { b: ProcessEntry; c: EntryContext }): ReactNode {
  const t = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const live = b.state === "running" || b.state === "waiting";
  // the run's working clock (its latest block only): ticks while the run works, stops at a wait
  const now = useNow(live && b.clock?.resumedAt != null ? 1000 : 0);
  const ui = c.blockUi.get(b.key);
  // The fold button has focus inside the rail too, even though it has no row key.
  const [focused, setFocused] = useState<string | null>();

  const open =
    ui?.open !== undefined && ui.open.state === b.state
      ? ui.open.value
      : b.state !== "finished" || focused !== undefined;
  const { renderCard } = c.cb.current;

  const { items, byCall } = useMemo(() => railItems(b, c.reasoningOf), [b, c.reasoningOf]);
  const kindLabel = (name: IconName) => kindLabelOf(name, t);
  const kindOf = (r: TimelineTool) =>
    toolKind(c.info.get(r.toolKey), r.row.kind, c.orgId, kindLabel, locale);

  const workspace = useContext(WorkspaceActions);
  const first = items[0];
  const single =
    first?.kind === "tool" && first.tools.length === 1 && items.length === 1
      ? first.tools[0]?.row
      : undefined;
  const summary = summarizeProcessItems(items, kindOf, t, locale);
  const label = useThrottled(
    summary.current,
    summary.currentStreaming ? STREAM_ANNOUNCE_MS : ANNOUNCE_MS,
  );
  const announced = useThrottled(summary.current, ANNOUNCE_MS);
  const pinnedSummary = usePinnedSummary(c.orgId, c.conversationId, b.pinned[0]);

  // Keep a stable live prefix while the head reports current work. Completed blocks
  // open on recent steps, so a failure or stop remains easy to find.
  const foldedSteps = Math.max(0, items.length - LIVE_STEPS);
  const from = ui?.all || live ? 0 : foldedSteps;
  const until = ui?.all || !live ? items.length : LIVE_STEPS;
  const held = focused == null ? -1 : items.findIndex((item) => item.key === focused);
  const sections = useMemo(() => sectionRail(items, b.taskLists), [items, b.taskLists]);
  const recentTools = new Set(items.slice(-LIVE_STEPS).map((item) => item.key));

  const rows = buildRailRows({
    sections,
    blockKey: b.key,
    c,
    ui,
    from,
    until,
    held,
    focused,
    kindOf,
    byCall,
    recentTools,
    renderCard,
  });

  const toggle = () =>
    c.setBlockUi(b.key, (u) => ({ ...u, open: { value: !open, state: b.state } }));
  const pinned =
    live && b.pinned.length > 0 ? (
      <Stack gap={8}>
        {b.pinned.map((p) => (
          <Fragment key={p.key}>{renderCard?.(p) ?? null}</Fragment>
        ))}
      </Stack>
    ) : undefined;

  return (
    <ProcessBlock
      workspace={workspace?.conversationId === c.conversationId}
      singleTool={single}
      state={b.state}
      completion={b.completion ?? "pending"}
      {...(label !== null ? { current: label } : {})}
      {...(announced !== null ? { announce: announced } : {})}
      {...(b.state === "waiting" ? { waiting: summary.waitingWords ?? t("process.waiting") } : {})}
      elapsedMs={live ? clockMs(b.clock, now) : b.durationMs}
      summary={{
        thoughts: summary.thoughts,
        tools: summary.tools,
        allDone: summary.allDone,
        errors: summary.errors,
        needsComputer: items.some(
          (item) => item.kind === "tool" && item.tools.some((tool) => tool.needsComputer),
        ),
        ...(pinnedSummary !== undefined ? { pinned: pinnedSummary } : {}),
      }}
      kinds={summary.kinds.slice(0, MAX_PROCESS_CHIPS)}
      open={open}
      onToggle={toggle}
      foldedSteps={foldedSteps}
      allStepsOpen={ui?.all === true}
      onRailFocusChange={setFocused}
      onToggleSteps={() => c.setBlockUi(b.key, (u) => ({ ...u, all: !u.all }))}
      {...(pinned !== undefined ? { pinned } : {})}
      backgroundRunning={b.backgroundRunning}
      rows={rows}
      planning={b.planning === true}
    />
  );
}

const noop = () => {};

/**
 * A planning block of its own (spec §1.3): a message only this view knows of (sent, not logged,
 * no run yet) gets the block's head and the planning row right away, after its bubble; the logged
 * run's block takes over at the same place.
 */
export function PlanningBlock(): ReactNode {
  return (
    <ProcessBlock
      state="running"
      elapsedMs={null}
      summary={{ thoughts: 0, tools: 0, errors: 0 }}
      kinds={[]}
      open
      onToggle={noop}
      rows={[]}
      planning
    />
  );
}
