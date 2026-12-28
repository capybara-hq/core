import type { JSX } from "react";
import { Button } from "../controls/button";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import { StatusDot } from "./agent-status";
import { fillCopy } from "./tool-copy";

export type AgentsChipProps = {
  /** Every sub-agent of the conversation's tree (the root not counted). */
  count: number;
  /** Listed root tasks, including finished work. */
  taskCount?: number;
  /** How many of them run (queued included): the dot is the `accent` pulse while any does. */
  running: number;
  /** How many wait for a person: the dot is `warn` while any does and none runs (else `faint`). */
  waiting?: number;
  /** Opens the agent map at its root level. */
  onOpen(): void;
};

/** `text` with `{n}` drawn as the emphasized number (the copy keeps its own word order). */
function withNumber(text: string, n: number, part: string): JSX.Element {
  const [before = "", after = ""] = text.split("{n}");
  return (
    <>
      {before}
      <span className="cb-agents-chip-number" data-part={part}>
        {n}
      </span>
      {after}
    </>
  );
}

/** The root map remains reachable even before a first run. */
export function AgentsChip({
  count,
  taskCount = 0,
  running,
  waiting = 0,
  onOpen,
}: AgentsChipProps): JSX.Element {
  const t = useDesignT();
  const agents = count > 0;
  const tasks = taskCount > 0;
  const agentCopy = t(count === 1 ? "agentsChip.one" : "agentsChip.many");
  const taskCopy = t(taskCount === 1 ? "agentsChip.task" : "agentsChip.tasks");
  const name = [
    t("agentMap.title"),
    ...(agents ? [fillCopy(agentCopy, { n: count })] : []),
    ...(tasks ? [fillCopy(taskCopy, { n: taskCount })] : []),
    ...(agents ? [fillCopy(t("agentsChip.running"), { n: running })] : []),
    ...(agents && waiting > 0 ? [fillCopy(t("agentsChip.waiting"), { n: waiting })] : []),
  ].join(t("agentsChip.separator"));
  let status: "running" | "waiting" | undefined;
  if (agents) {
    if (running > 0) status = "running";
    else if (waiting > 0) status = "waiting";
  }
  return (
    <Button
      variant="ghost"
      className="cb-picker cb-agents-chip"
      part="agents-chip"
      aria-label={name}
      aria-haspopup="dialog"
      title={name}
      data-status={status}
      onClick={onOpen}
    >
      {agents &&
        (status ? (
          <StatusDot status={status} />
        ) : (
          <span className="cb-amap-dot" data-part="agent-dot" aria-hidden="true" />
        ))}
      <Icon name="agent" size={16} />
      {agents || tasks ? (
        <>
          <span className="cb-agents-chip-label" data-part="agents-chip-label">
            {agents && withNumber(agentCopy, count, "agents-chip-number")}
            {agents && tasks && " · "}
            {tasks && withNumber(taskCopy, taskCount, "agents-chip-number")}
          </span>
          <span className="cb-agents-chip-count" data-part="agents-chip-count" aria-hidden="true">
            {agents && count}
            {tasks && (
              <>
                <Icon name="list-checks" size={14} />
                {taskCount}
              </>
            )}
          </span>
        </>
      ) : null}
    </Button>
  );
}
