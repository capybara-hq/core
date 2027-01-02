import * as RD from "@radix-ui/react-dialog";
import {
  createContext,
  type JSX,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { overlayKeys } from "../../controls/activation";
import { Button, IconButton } from "../../controls/button";
import { formatDuration } from "../../display/duration";
import { Icon } from "../../icons/icon";
import { BoxScope } from "../../layout/box";
import { useFocusReturn } from "../../overlays/focus-return";
import { useDesignLocale, useDesignT } from "../../provider";
import { type AgentMapStatus, agentMapTokens, StatusDot } from "../agent-status";
import type { BackgroundTaskStatus } from "../subagents";
import { fillCopy } from "../tool-copy";
import type { AgentMapBackground, AgentMapNode, Spawner } from "./types";

/**
 * The dialog width of each level (agent-map.css): all three the conversation's column
 * (`layout.chat`) plus the dialog's own padding (`chat`).
 */
const LEVEL_SIZE = { tree: "chat", detail: "chat", transcript: "chat" } as const;

/** A background task's status as a dot. */
function taskDot(s: BackgroundTaskStatus): AgentMapStatus {
  switch (s) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "timed_out":
      return "failed";
    case "stopped":
    case "lost":
    case "end_unknown":
      return "aborted";
  }
}

export type AgentMapDialogProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  /**
   * The level shown (every level the conversation's column plus the dialog's padding wide). The
   * tree's head (title, close) is the frame's; levels 2 and 3 draw their own
   * (`AgentDetail`, `TranscriptFrame`).
   */
  level: "tree" | "detail" | "transcript";
  /** Drawn in place, without the portal and the scrim (the reference blocks of `/dev/ui`). */
  inline?: boolean;
  /**
   * Back one level (levels 2 and 3): Esc calls it instead of closing the dialog. Absent (the
   * tree): Esc closes.
   */
  onBack?: () => void;
  /**
   * What the dialog shows (e.g. `detail:<id>`): when it changes while the dialog stays open, focus
   * moves to the new content's back button, else the head's title (the old focus is gone).
   */
  view?: string;
  children: ReactNode;
};

/** Inside the portal dialog the head's title is the Radix title (the dialog's name). */
const RadixFrame = createContext(false);

/**
 * The head of every level (§6.16.28): an optional back button and status dot, the title and
 * close, then the meta lines (levels 2 and 3), indented past the back button.
 */
export function AgentMapHead({
  title,
  status,
  onBack,
  onClose,
  meta,
}: {
  title: string;
  status?: AgentMapStatus | undefined;
  onBack?: (() => void) | undefined;
  onClose(): void;
  meta?: ReactNode;
}): JSX.Element {
  const t = useDesignT();
  const radix = useContext(RadixFrame);
  const Title = radix ? RD.Title : "h2";
  return (
    <div
      className="cb-amap-head"
      data-part="agent-map-head"
      data-back={onBack ? "true" : undefined}
    >
      <div className="cb-amap-head-line">
        {onBack ? (
          <IconButton
            label={t("agentMap.back")}
            icon={<Icon name="arrow-left" size={14} />}
            density="dense"
            onClick={onBack}
          />
        ) : null}
        {status ? <StatusDot status={status} /> : null}
        {/* focusable from script only: a level change puts focus here when there is no back */}
        <Title className="cb-amap-title" data-part="agent-map-title" tabIndex={-1}>
          {title}
        </Title>
        <IconButton
          label={t("overlay.close")}
          icon={<Icon name="x" size={14} />}
          density="dense"
          onClick={onClose}
        />
      </div>
      {meta}
    </div>
  );
}

/**
 * The agent map's dialog frame (§6.16.28): the ordinary dialog ground, border, radius and shadow
 * (§6.7) at the conversation column's width, the tree's head (title, close) at level 1, and the level's content.
 * Esc closes the tree and goes back one level from levels 2 and 3 (`onBack`); focus is trapped and
 * returned, and moves to the head when the view changes.
 */
export function AgentMapDialog({
  open,
  onOpenChange,
  level,
  inline,
  onBack,
  view,
  children,
}: AgentMapDialogProps): JSX.Element | null {
  const t = useDesignT();
  const focusReturn = useFocusReturn();
  const content = useRef<HTMLDivElement>(null);
  const shown = useRef(view ?? level);
  const current = view ?? level;
  useEffect(() => {
    if (shown.current === current) return;
    shown.current = current;
    const head = content.current?.querySelector('[data-part="agent-map-head"]');
    const back = head?.querySelector<HTMLElement>(`button[aria-label="${t("agentMap.back")}"]`);
    const title = head?.querySelector<HTMLElement>('[data-part="agent-map-title"]');
    (back ?? title)?.focus();
  }, [current, t]);
  // Levels 1 and 2 are a dialog box (spec §1); level 3's thread is a pane (TranscriptFrame).
  // The tree level pads what it shows (the list, or a page's loading bars or error line).
  const body = (
    <BoxScope kind="dialog">
      {level === "tree" ? (
        <>
          <AgentMapHead title={t("agentMap.title")} onClose={() => onOpenChange(false)} />
          <div className="cb-amap-content" data-part="agent-map-content">
            {children}
          </div>
        </>
      ) : (
        children
      )}
    </BoxScope>
  );
  if (inline) {
    if (!open) return null;
    return (
      <div
        ref={content}
        className="cb-dialog cb-amap-dialog"
        data-part="agent-map-dialog"
        data-size={LEVEL_SIZE[level]}
        data-level={level}
        data-inline="true"
        role="dialog"
        aria-label={t("agentMap.title")}
      >
        {body}
      </div>
    );
  }
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="cb-scrim" />
        <RD.Content
          {...overlayKeys}
          ref={content}
          className="cb-dialog cb-amap-dialog"
          data-part="agent-map-dialog"
          data-size={LEVEL_SIZE[level]}
          data-level={level}
          aria-describedby={undefined}
          onOpenAutoFocus={() => focusReturn.capture()}
          onCloseAutoFocus={focusReturn.restore}
          onEscapeKeyDown={(e) => {
            overlayKeys.onEscapeKeyDown(e);
            if (e.defaultPrevented || !onBack) return;
            e.preventDefault();
            onBack();
          }}
        >
          <RadixFrame.Provider value={true}>{body}</RadixFrame.Provider>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

/** Background task rows (level 1 under the root column, level 2 in its section). */
export function TaskRows({
  tasks,
  now,
  onOpenTask,
}: {
  tasks: AgentMapBackground[];
  now: number;
  onOpenTask: ((id: string) => void) | undefined;
}): JSX.Element {
  const locale = useDesignLocale();
  return (
    <ul className="cb-amap-background-list">
      {tasks.map((b) => {
        const body = (
          <>
            <StatusDot status={taskDot(b.status)} />
            <span className="cb-amap-task-tag" data-part="agent-task-tag">
              Bash
            </span>
            <span className="cb-amap-task-name">{b.description}</span>
            <span className="cb-amap-task-time" data-part="agent-task-time">
              {formatDuration(
                (b.status === "running" ? now : (b.finishedAt ?? now)) - b.startedAt,
                locale,
                { live: b.status === "running" },
              )}
            </span>
          </>
        );
        return (
          <li key={b.id}>
            {onOpenTask ? (
              <button
                type="button"
                className="cb-amap-task"
                data-part="agent-task"
                onClick={() => onOpenTask(b.id)}
              >
                {body}
                <Icon name="chevron-right" size={14} />
              </button>
            ) : (
              <div className="cb-amap-task" data-part="agent-task">
                {body}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A template with one `{parent}` slot, the slot filled with a node. */
export function withParent(template: string, parent: ReactNode): ReactNode {
  const at = template.indexOf("{parent}");
  if (at < 0) return template;
  return (
    <>
      {template.slice(0, at)}
      {parent}
      {template.slice(at + "{parent}".length)}
    </>
  );
}

/** The spawning agent: a link to its node, plain text when nothing opens it. */
export function ParentLink({
  spawnedBy,
  onOpen,
}: {
  spawnedBy: Spawner;
  onOpen?: ((id: string) => void) | undefined;
}): JSX.Element {
  if (!onOpen) return <>{spawnedBy.label}</>;
  return (
    <button
      type="button"
      className="cb-amap-parent"
      data-part="agent-parent"
      onClick={() => onOpen(spawnedBy.id)}
    >
      {spawnedBy.label}
    </button>
  );
}

/**
 * Status, agent type, model, and background label, plus duration and token cost; a foreground
 * agent (a fork skill's child) omits the background label.
 */
export function useMeta(
  node: AgentMapNode,
  agentType: string,
  inBackground: boolean,
): { kind: string; cost: string } {
  const t = useDesignT();
  const locale = useDesignLocale();
  return {
    kind: [
      t(`agentMap.status.${node.status}`),
      agentType,
      node.model,
      inBackground ? t("agentMap.inBackground") : "",
    ]
      .filter((s) => s !== "")
      .join(" · "),
    cost: [formatDuration(node.durationMs, locale), agentMapTokens(node.tokens, locale)].join(
      " · ",
    ),
  };
}

/** A collapsible section of level 2: chevron, title, count. */
export function DetailSection({
  title,
  count,
  defaultOpen,
  children,
}: {
  title: string;
  count?: number;
  defaultOpen: boolean;
  children: ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const name = count === undefined ? title : `${title} ${count}`;
  return (
    <div
      className="cb-amap-section"
      data-part="agent-section"
      data-open={open ? "true" : undefined}
    >
      <button
        type="button"
        className="cb-amap-section-head"
        data-part="agent-section-head"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
        <span>{title}</span>
        {count !== undefined ? <span className="cb-amap-section-count">{count}</span> : null}
      </button>
      {open ? (
        <section id={id} className="cb-amap-section-body" aria-label={name}>
          {children}
        </section>
      ) : null}
    </div>
  );
}

/**
 * Stop (`danger`) while the agent runs; while a stop is under way the Button's loading state
 * (spinner, disabled, `aria-busy`), so it cannot be pressed again and does not disappear.
 */
export function StopButton({
  name,
  onStop,
  stopping,
  density,
}: {
  name: string;
  onStop: (() => void) | undefined;
  stopping: boolean;
  density?: "dense" | undefined;
}): JSX.Element | null {
  const t = useDesignT();
  if (!onStop && !stopping) return null;
  return (
    <Button
      variant="danger"
      title={fillCopy(t("background.stopSubtree"), { name })}
      aria-description={fillCopy(t("background.stopSubtree"), { name })}
      {...(density ? { density } : {})}
      loading={stopping}
      {...(onStop && !stopping ? { onClick: onStop } : {})}
    >
      {t("agentMap.stop")}
    </Button>
  );
}
