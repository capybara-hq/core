import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import type { SidebarConversation } from "./sidebar-conversations";

const stoppedHints = {
  attempt: "sidebar.stoppedAttempt",
  new_conversation: "sidebar.stoppedNew",
  unknown: "sidebar.stoppedUnknown",
} as const;

export function useSidebarStatus({ activity, localProcess, suppressRunning }: SidebarConversation) {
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
  if (suppressRunning && activity === "running") {
    return { description: undefined, hint: undefined, mark: null };
  }
  const description =
    activity && t(activity === "running" ? "sidebar.stateRunning" : "sidebar.stateWaiting");
  return {
    description,
    hint: undefined,
    mark: description ? (
      <span
        className="cb-sidebar-dot"
        data-part="state-dot"
        data-activity={activity}
        role="img"
        aria-label={description}
      />
    ) : null,
  };
}
