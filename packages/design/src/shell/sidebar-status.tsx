import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import type { SidebarConversation } from "./sidebar-conversations";

const stateLabels = {
  running: "sidebar.stateRunning",
  waiting: "sidebar.stateWaiting",
  idle: "sidebar.stateIdle",
} as const;

const stoppedHints = {
  attempt: "sidebar.stoppedAttempt",
  new_conversation: "sidebar.stoppedNew",
  unknown: "sidebar.stoppedUnknown",
} as const;

export function useActionLabels(actions?: SidebarConversation["pendingActions"]) {
  const t = useDesignT();
  const labels: string[] = [];
  if (actions?.includes("approval")) labels.push(t("sidebar.needsApproval"));
  if (actions?.includes("question")) labels.push(t("sidebar.needsReply"));
  if (actions?.includes("unknown")) labels.push(t("sidebar.pending"));
  return labels;
}

export function SidebarTitle({ text, unread }: { text: string; unread: string | undefined }) {
  const label = <span className="cb-sidebar-label">{text}</span>;
  if (!unread) return label;
  return (
    <span className="cb-sidebar-unread">
      {label}
      <span className="cb-sidebar-unread-dot" title={unread} aria-hidden="true" />
    </span>
  );
}

export function useSidebarStatus(
  { activity, localProcess, suppressRunning, pendingActions }: SidebarConversation,
  archived: boolean,
) {
  const t = useDesignT();
  if (localProcess?.state === "stopped") {
    const hint = t(stoppedHints[localProcess.resume]);
    return {
      hint,
      description: hint,
      mark: (
        <span className="cb-sidebar-stopped">
          <Icon name="power" size={12} />
        </span>
      ),
    };
  }
  const pending = !archived && Boolean(pendingActions?.length);
  const observed = archived || pending || activity === "waiting" ? undefined : localProcess?.state;
  const hideRunning = (suppressRunning || localProcess) && activity === "running";
  const state = observed ?? (hideRunning ? null : activity);
  if (!state) return { description: undefined, hint: undefined, mark: null };
  const label = t(stateLabels[state]);
  return {
    description: pending && state === "waiting" ? undefined : label,
    hint: observed ? label : undefined,
    mark: (
      <span
        className="cb-sidebar-dot"
        data-part="state-dot"
        data-activity={state}
        data-observation={observed}
        role="img"
        aria-label={label}
      />
    ),
  };
}
