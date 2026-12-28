import { type JSX, useId } from "react";
import { formatDuration } from "../../display/duration";
import { Tooltip } from "../../display/tooltip";
import { Icon } from "../../icons/icon";
import { useDesignLocale, useDesignT } from "../../provider";
import { type AgentMapStatus, agentMapTokens, StatusDot } from "../agent-status";
import { useClock } from "../clock";
import { fillCopy } from "../tool-copy";
import { TaskRows } from "./shared";
import type { AgentMapBackground, AgentMapNode } from "./types";

const STATUSES: AgentMapStatus[] = [
  "running",
  "waiting",
  "completed",
  "limit",
  "failed",
  "aborted",
];

export type AgentMapTreeProps = {
  onOpenTask?: (id: string) => void;
  unstarted?: boolean;
  root: AgentMapNode;
  /** The root's own background tasks, drawn under the root column. */
  background: AgentMapBackground[];
  /** The node open at level 2 (drawn with the `selected` ground). */
  selectedId?: string;
  onOpen(id: string): void;
  /** The clock for running background tasks (default: the time now, ticking while one runs). */
  now?: number;
};

const countNodes = (n: AgentMapNode): number =>
  1 + n.children.reduce((s, c) => s + countNodes(c), 0);

/**
 * Level 1 of the agent map (§6.16.28): the count line, the agents as an indented vertical list
 * (the root row, each sub-agent a two-line button row under its parent on elbow rules, newest
 * first), the root's background tasks under the list; the status legend is a tooltip on the count
 * line.
 */
export function AgentMapTree({
  onOpenTask,
  unstarted,
  root,
  background,
  selectedId,
  onOpen,
  now,
}: AgentMapTreeProps): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const clock = useClock(
    background.some((b) => b.status === "running"),
    now,
  );
  // the sub-agents only, the root (the conversation) not counted: the same number as the
  // composer's agents chip (§6.16.29, AC3 ruling 4)
  const agents = countNodes(root) - 1;
  // no running count: the dots say it, as the chip (maintainer decision 2026-11-28)
  const count = [
    fillCopy(t(agents === 1 ? "agentsChip.one" : "agentsChip.many"), { n: agents }),
    t("agentMap.hint"),
  ].join(" · ");

  const rootMeta = fillCopy(t("agentMap.rootMeta"), {
    model: root.model,
    tokens: agentMapTokens(root.tokens, locale),
  });

  // The root is the conversation itself: its title, then "main agent · model · context". It has no
  // summary to open: not a button, no hover, no chevron, never selected.
  const rootRow = (
    <div
      className="cb-amap-row"
      data-part="agent-node"
      data-id={root.id}
      data-depth={0}
      data-root="true"
      title={`${root.description}\n${rootMeta}`}
    >
      <span className="cb-amap-row-dot">{!unstarted && <StatusDot status={root.status} />}</span>
      <span className="cb-amap-row-name" data-part="agent-node-name">
        {root.description}
      </span>
      <span className="cb-amap-row-sub" data-part="agent-node-meta">
        {rootMeta}
      </span>
    </div>
  );

  // A sub-agent: name and time on line 1, the action and the tokens on line 2. The model shows
  // (before the action) only where it differs from the root's (maintainer decision 2026-11-28).
  const row = (n: AgentMapNode, depth: number): JSX.Element => {
    const time = formatDuration(n.durationMs, locale);
    const tokens = agentMapTokens(n.tokens, locale);
    const showModel = n.model !== root.model;
    const title = [
      n.description,
      [showModel ? n.model : "", n.action ?? ""].filter(Boolean).join(" · "),
    ]
      .filter(Boolean)
      .join("\n");
    return (
      <button
        type="button"
        className="cb-amap-row"
        data-part="agent-node"
        data-id={n.id}
        data-depth={depth}
        aria-current={n.id === selectedId ? "true" : undefined}
        title={`${title}\n${time} · ${tokens}`}
        onClick={() => onOpen(n.id)}
      >
        <span className="cb-amap-row-dot">
          <StatusDot status={n.status} />
        </span>
        <span className="cb-amap-row-name" data-part="agent-node-name">
          {n.description}
        </span>
        {/* the model and the action give way first: the tokens always stay whole */}
        <span className="cb-amap-row-sub" data-part="agent-node-meta">
          {showModel ? (
            <span className="cb-amap-row-model" data-part="agent-node-model">
              {n.model}
            </span>
          ) : null}
          {showModel && n.action ? <span className="cb-amap-row-sep"> · </span> : null}
          {n.action ? (
            <span className="cb-amap-row-action" data-part="agent-node-action">
              {n.action}
            </span>
          ) : null}
        </span>
        <span className="cb-amap-stats">
          <span className="cb-amap-row-end" data-part="agent-node-time">
            {time}
          </span>
          <span className="cb-amap-row-end" data-part="agent-node-tokens">
            {tokens}
          </span>
        </span>
        <span className="cb-amap-row-chevron" aria-hidden="true">
          <Icon name="chevron-right" size={14} />
        </span>
      </button>
    );
  };

  const branch = (nodes: AgentMapNode[], depth: number): JSX.Element => (
    <ul
      className="cb-amap-branch"
      data-part="agent-branch"
      data-deep={depth > 2 ? "true" : undefined}
    >
      {/* newest first: the agent dispatched last is on top */}
      {nodes.toReversed().map((n) => (
        <li key={n.id} className="cb-amap-item">
          {row(n, depth)}
          {n.children.length > 0 ? branch(n.children, depth + 1) : null}
        </li>
      ))}
    </ul>
  );

  const backgroundId = useId();
  const backgroundLabel = fillCopy(t("agentMap.background"), { n: background.length });
  return (
    <div className="cb-amap" data-part="agent-map-body">
      {agents > 0 && (
        <div className="cb-amap-count-line">
          <p className="cb-amap-count" data-part="agent-map-count">
            {count}
          </p>
          {/* the status colours, on demand: every dot also carries its word as its label */}
          <Tooltip
            side="bottom"
            content={
              <ul
                className="cb-amap-legend"
                data-part="agent-legend"
                aria-label={t("agentMap.legend")}
              >
                {STATUSES.map((s) => (
                  <li key={s} className="cb-amap-legend-item">
                    <span className="cb-amap-dot" data-status={s} aria-hidden="true" />
                    {t(`agentMap.status.${s}`)}
                  </li>
                ))}
              </ul>
            }
          >
            <button
              type="button"
              className="cb-amap-legend-trigger"
              data-part="agent-legend-trigger"
            >
              {t("agentMap.legend")}
            </button>
          </Tooltip>
        </div>
      )}
      <section
        className="cb-amap-canvas"
        data-part="agent-map"
        aria-label={t("agentMap.canvas")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region the keyboard must reach
        tabIndex={0}
      >
        {rootRow}
        {root.children.length > 0 ? branch(root.children, 1) : null}
        {background.length > 0 ? (
          <section
            className="cb-amap-background"
            data-part="agent-background"
            aria-labelledby={backgroundId}
          >
            <h3 className="cb-amap-background-head" id={backgroundId}>
              {backgroundLabel}
            </h3>
            <TaskRows onOpenTask={onOpenTask} tasks={background} now={clock} />
          </section>
        ) : null}
      </section>
    </div>
  );
}
