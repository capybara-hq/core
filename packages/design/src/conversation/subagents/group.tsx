import { type JSX, type ReactNode, useId, useState } from "react";
import { formatDuration } from "../../display/duration";
import { Icon } from "../../icons/icon";
import { useDesignLink, useDesignLocale, useDesignT } from "../../provider";
import { Spinner } from "../prose";
import { fillCopy } from "../tool-copy";
import { callState, SubagentRow } from "./row";
import { isSubagentActive, type SubagentRowData } from "./types";

// ── Group ───────────────────────────────────────────────────────────────────

export type SubagentGroupProps = {
  /** In child-creation order. */
  rows: SubagentRowData[];
  /** Opens a sub-agent (its row's button). */
  onOpen(id: string): void;
  /** Controlled open state of a finished group; a running group is always open. */
  open?: boolean;
  defaultOpen?: boolean;
  onToggle?(): void;
  /** Sub-agents whose prompt starts open (uncontrolled). */
  defaultExpanded?: string[];
  /** Opens the agent map (agent map spec §9.2): a link button at the end of the header. */
  onOpenMap?: () => void;
};

function rowEndTime(r: SubagentRowData): number[] {
  if (r.finishedAt !== undefined) return [r.finishedAt];
  if (r.startedAt !== undefined && r.durationMs !== undefined) return [r.startedAt + r.durationMs];
  return [];
}

function computeGroupSpan(rows: readonly SubagentRowData[]): number | undefined {
  const starts = rows.flatMap((r) => (r.startedAt === undefined ? [] : [r.startedAt]));
  const ends = rows.flatMap(rowEndTime);
  if (starts.length === 0 || ends.length === 0) return undefined;
  return Math.max(...ends) - Math.min(...starts);
}

function RunningSubagentGroup({
  running,
  finished,
  mapLink,
  calls,
}: {
  running: readonly SubagentRowData[];
  finished: number;
  mapLink: ReactNode;
  calls: ReactNode;
}): JSX.Element {
  const t = useDesignT();
  // every active row waits for a person: the header says so instead of the spinner and the verb
  const waitingFor = running.every((r) => r.status === "waiting") ? running[0]?.waiting : null;
  return (
    <div className="cb-tool-group" data-part="subagent-group">
      <div className="cb-tool-line" data-part="tool-line">
        {waitingFor === null ? <Spinner size={16} /> : null}
        <span className="cb-tool-label">
          {waitingFor === null ? (
            fillCopy(t("subagent.running"), { n: running.length })
          ) : (
            <span className="cb-accent-word" data-part="waiting-word">
              {t(`subagent.waiting.${waitingFor ?? "approval"}`)}
            </span>
          )}
          {finished > 0 ? (
            <span className="cb-faint">
              {` · ${fillCopy(t("subagent.finishedCount"), { n: finished })}`}
            </span>
          ) : null}
        </span>
        {mapLink}
      </div>
      {calls}
    </div>
  );
}

/**
 * The sub-agents of a turn (§6.16.15): a summary line like tool groups' over one row per
 * sub-agent.
 */
export function SubagentGroup({
  rows,
  onOpen,
  open,
  defaultOpen,
  onToggle,
  defaultExpanded,
  onOpenMap,
}: SubagentGroupProps): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const [own, setOwn] = useState(defaultOpen === true);
  const [animate, setAnimate] = useState(false);
  const id = useId();
  const running = rows.filter(isSubagentActive);
  // the header's link (§6.16.9: beside the toggle, never inside it)
  const mapLink = onOpenMap ? (
    <button
      type="button"
      className="cb-link-btn cb-tool-link"
      data-part="subagent-map-link"
      onClick={onOpenMap}
    >
      {t("agentMap.title")}
    </button>
  ) : null;
  const calls = (
    <div className="cb-agent-calls" data-part="agent-calls">
      {rows.map((r) => (
        <SubagentRow
          key={r.id}
          agentType={r.agentType}
          description={r.description}
          {...(r.prompt !== undefined ? { prompt: r.prompt } : {})}
          state={callState(r)}
          defaultExpanded={defaultExpanded?.includes(r.id) === true}
          {...(r.openable === false ? {} : { onOpen: () => onOpen(r.id) })}
        />
      ))}
    </div>
  );
  if (running.length > 0) {
    return (
      <RunningSubagentGroup
        running={running}
        finished={rows.length - running.length}
        mapLink={mapLink}
        calls={calls}
      />
    );
  }
  const failed = rows.filter((r) => r.status === "failed").length;
  const limited = rows.filter((r) => r.status === "limit").length;
  const totalCalls = rows.reduce((n, r) => n + r.toolCalls, 0);
  const span = computeGroupSpan(rows);
  const isOpen = open ?? own;
  const toggle = () => {
    setAnimate(true);
    if (open === undefined) setOwn((o) => !o);
    onToggle?.();
  };
  const label = (
    <span className="cb-tool-label">
      {fillCopy(t("subagent.done"), { n: rows.length })}
      {failed > 0 ? (
        <span className="cb-fail-word" data-part="fail-word">
          {fillCopy(t("tool.failedCount"), { n: failed })}
        </span>
      ) : null}
      {limited > 0 ? (
        <span className="cb-warn-word" data-part="limit-word">
          {fillCopy(t("subagent.limitCount"), { n: limited })}
        </span>
      ) : null}
      <span className="cb-faint">
        {` · ${[
          fillCopy(t("subagent.totalCalls"), { n: totalCalls }),
          ...(span === undefined ? [] : [formatDuration(span, locale)]),
        ].join(" · ")}`}
      </span>
    </span>
  );
  const chevron = <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />;
  return (
    <div className="cb-tool-group" data-part="subagent-group">
      {mapLink ? (
        <div className="cb-tool-line" data-part="tool-line" data-linked="true">
          <button
            type="button"
            className="cb-tool-toggle"
            aria-expanded={isOpen}
            aria-controls={isOpen ? id : undefined}
            onClick={toggle}
          >
            {label}
            {chevron}
          </button>
          {mapLink}
        </div>
      ) : (
        <button
          type="button"
          className="cb-tool-line"
          data-part="tool-line"
          aria-expanded={isOpen}
          aria-controls={isOpen ? id : undefined}
          onClick={toggle}
        >
          {label}
          {chevron}
        </button>
      )}
      {isOpen ? (
        <div id={id} className="cb-expand" data-animate={animate ? "true" : undefined}>
          {calls}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The task a sub-agent was given (gray block) and the "agent · Sub-agent · model · tools" line.
 * `agentHref`: an org agent's page; its name becomes a link (a template's name stays plain).
 */
export function SubagentTask({
  text,
  agent,
  agentHref,
  model,
  tools,
}: {
  text: string;
  agent: string;
  agentHref?: string;
  model: string;
  tools: string;
}): JSX.Element {
  const t = useDesignT();
  const Link = useDesignLink();
  const rest = [t("subagent.kind"), model, tools].filter((s) => s !== "").join(" · ");
  return (
    <>
      <div className="cb-subagent-task" data-part="subagent-task">
        <div className="cb-subagent-task-label">{t("subagent.taskLabel")}</div>
        {text}
      </div>
      <div className="cb-tool-line" data-part="subagent-meta">
        <span className="cb-tool-label">
          {agentHref && agent !== "" ? (
            <>
              <Link href={agentHref} className="cb-link-btn">
                {agent}
              </Link>
              {` · ${rest}`}
            </>
          ) : (
            [agent, rest].filter((s) => s !== "").join(" · ")
          )}
        </span>
      </div>
    </>
  );
}
