import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDesignT } from "../../provider";
import type { PickerItem, PickerProps, PickerUnavailableItem } from "../composer";
import type { ModeMenuProps } from "../mode-menu";

/**
 * A model's name for the options button: without a vendor path ("deepseek/…") and a date or
 * "latest" suffix; the CSS cuts what is still too long with an ellipsis.
 */
export function shortModelLabel(label: string): string {
  const s = label
    .replace(/^.*\//, "")
    .replace(/[-_ ]?(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/i, "")
    .trim();
  return s || label;
}

/** A device's name for the options button: without a trailing device suffix. */
export function shortDeviceLabel(label: string): string {
  const s = label.replace(/\s*(设备|device)$/i, "").trim();
  return s || label;
}

/** The host applies changes. A successful request alone never changes the displayed value. */
export type ComposerSelectionResult =
  | { status: "applied" }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

type Choice = Pick<
  PickerItem,
  "providerIcon" | "id" | "label" | "icon" | "tag" | "pinned" | "detail"
> & {
  hint?: string;
  disabledReason?: string;
  /** Provider heading for a model. Keep adjacent options under the same heading. */
  group?: string;
};

export type ComposerSelector<Option extends Choice = Choice> = {
  label: string;
  selectedId: string | null;
  /** A recorded value absent from refreshed choices, or the host's unselected placeholder. */
  selectedLabel?: string;
  options: readonly Option[];
  /** Host-owned menu affordances. Unavailable rows can be requested but never selected. */
  menu?: Pick<PickerProps, "note" | "notice" | "action" | "onOpen">;
  unavailable?: readonly (PickerUnavailableItem & { group?: string })[];
  disabledReason?: string;
  onSelect(id: string): Promise<ComposerSelectionResult>;
};

type ModePolicy = {
  tier: "read-only" | "ask" | "edits" | "auto" | "full";
  requiresOwnerReview: boolean;
  canSwitch: boolean;
  restarts: boolean;
};

type ModeChoice = Choice &
  ({ policy: ModePolicy; tierLabel: string } | { policy?: never; tierLabel?: never });

type ModeSelector = ComposerSelector<ModeChoice> &
  Pick<ModeMenuProps, "hint" | "manage"> &
  ({ kind: "cloud" | "launch" } | { kind: "session"; unavailableReason: string });

/** One controlled target. Bind scope to org, target, device and draft or conversation. */
export type ComposerSelection = {
  scopeKey: string;
  model?: ComposerSelector;
  effort?: ComposerSelector;
  /** The host owns restart confirmation, owner review and revision checks. */
  mode?: ModeSelector;
};

/** Context and account limits are independent. A zero remaining ratio means depleted. */
export type ComposerUsage = {
  context?:
    | { pct: number; over: boolean }
    | { used: number; total: number; over?: boolean; lastResponse?: true };
  onCompact?(): Promise<void>;
  accountWindows?: readonly {
    id: string;
    label: string;
    remainingRatio: number;
    /** An ISO instant with an explicit time zone. */
    resetsAt?: string;
  }[];
};

function switchReason(selector: ModeSelector, option: ModeChoice) {
  if (option.disabledReason !== undefined || selector.kind !== "session")
    return option.disabledReason;
  const p = option.policy;
  if (
    p?.canSwitch !== true ||
    typeof p.restarts !== "boolean" ||
    typeof p.requiresOwnerReview !== "boolean" ||
    !["read-only", "ask", "edits", "auto", "full"].includes(p.tier) ||
    !option.tierLabel
  )
    return selector.unavailableReason;
  return undefined;
}

function selectedLabel(selector: ComposerSelector) {
  return (
    selector.options.find((o) => o.id === selector.selectedId)?.label ??
    selector.selectedLabel ??
    selector.label
  );
}

/** Project each render from the host. Only the pending request and the recovery line are local. */
export function useComposerSelection(selection?: ComposerSelection) {
  const t = useDesignT();
  const scopeKey = selection?.scopeKey;
  // A return to the same device creates a fresh scope. Native menu callbacks may outlive a render.
  const scope = useMemo(() => ({ scopeKey }), [scopeKey]);
  const active = useRef<{ scope: typeof scope; pending: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    active.current = { scope, pending: false };
    setPending(false);
    setError(undefined);
    return () => {
      active.current = null;
    };
  }, [scope]);

  async function pick(selector: ComposerSelector, id: string) {
    const request = active.current;
    if (
      request?.scope !== scope ||
      request.pending ||
      selector.disabledReason !== undefined ||
      selector.selectedId === id
    )
      return;
    request.pending = true;
    setPending(true);
    setError(undefined);
    try {
      const result = await selector.onSelect(id);
      if (active.current === request && result.status === "failed") {
        setError(result.message || t("overlay.actionFailed"));
      }
    } catch {
      if (active.current === request) setError(t("overlay.actionFailed"));
    } finally {
      if (active.current === request) {
        request.pending = false;
        setPending(false);
      }
    }
  }

  function picker(selector: ComposerSelector): PickerProps {
    const groups: PickerProps["groups"] = [];
    for (const { group, hint, disabledReason, ...option } of selector.options) {
      let last = groups.at(-1);
      if (!last || last.label !== group) {
        last = { ...(group !== undefined ? { label: group } : {}), items: [] };
        groups.push(last);
      }
      last.items.push({
        ...option,
        checked: selector.selectedId === option.id,
        ...(hint ? { description: hint } : {}),
        ...(disabledReason !== undefined ? { disabled: true, tag: disabledReason } : {}),
      });
    }
    for (const { group, ...row } of selector.unavailable ?? []) {
      const target = groups.find((g) => g.label === group);
      if (target) {
        target.unavailable ??= [];
        target.unavailable.push(row);
      } else {
        groups.push({
          ...(group !== undefined ? { label: group } : {}),
          items: [],
          unavailable: [row],
        });
      }
    }
    return {
      ...selector.menu,
      label: selector.label,
      value: selectedLabel(selector),
      groups,
      disabled: pending,
      ...(selector.disabledReason !== undefined
        ? { locked: { hint: selector.disabledReason } }
        : {}),
      onPick(id) {
        const choice = selector.options.find((o) => o.id === id);
        if (choice && choice.disabledReason === undefined) void pick(selector, id);
      },
    };
  }

  function modes(selector: ModeSelector): ModeMenuProps {
    return {
      ...selector.menu,
      ...(selector.kind === "session" && selector.selectedId === null
        ? { explicitChoice: true }
        : {}),
      ...(selector.hint ? { hint: selector.hint } : {}),
      ...(selector.manage ? { manage: selector.manage } : {}),
      label: selector.label,
      status: selectedLabel(selector),
      disabled: pending,
      ...(selector.disabledReason !== undefined ? { locked: selector.disabledReason } : {}),
      modes: selector.options.map((option) => {
        const reason = switchReason(selector, option);
        return {
          id: option.id,
          label: option.label,
          checked: option.id === selector.selectedId,
          icon: option.icon ?? "shield-check",
          description: [option.tierLabel, option.hint].filter(Boolean).join(" · "),
          disabled: pending || reason !== undefined,
          ...(reason !== undefined || option.tag ? { tag: reason ?? option.tag } : {}),
          ...(option.detail ? { detail: option.detail } : {}),
        };
      }),
      onPickMode(id) {
        const choice = selector.options.find((o) => o.id === id);
        if (choice && switchReason(selector, choice) === undefined) void pick(selector, id);
      },
    };
  }

  return {
    model: selection?.model && picker(selection.model),
    effort: selection?.effort && picker(selection.effort),
    mode: selection?.mode && modes(selection.mode),
    error,
  };
}
