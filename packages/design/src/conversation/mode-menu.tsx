import { type JSX, useState } from "react";
import { Button } from "../controls/button";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { ConvMenu, type ConvMenuEntry } from "./menu";

// The composer's mode menu (spec §6.16.3a): one button at the end of the control row, before
// send, showing the current permission profile and opening a menu with the profiles only (the
// reasoning effort is the model menu's, §6.16.3). It replaces the separate permission picker.

/** One mode (a permission profile) of the mode menu. */
export type ModeMenuMode = {
  id: string;
  label: string;
  icon: IconName;
  /** One line under the label saying what the mode does. */
  description: string;
  /** A muted line right under the mode, a fact about its current state (the scope Auto covers). */
  detail?: string;
  checked?: boolean;
  /** Not choosable now; `tag` says why ("Choose a device first"). */
  disabled?: boolean;
  tag?: string;
};

export type ModeMenuProps = {
  /** What the menu chooses, its accessible name and the head of the menu ("Permissions"). */
  label: string;
  /** The key hint in the head ("⇧Tab to switch"); absent when the modes cannot change. */
  hint?: Extract<ConvMenuEntry, { kind: "label" }>["hint"];
  /** Status in place of a selected mode when none is active. */
  status?: string;
  modes: ModeMenuMode[];
  /** Require a specific menu choice when cycling would implicitly authorize a mode. */
  explicitChoice?: boolean;
  onPickMode(id: string): void;
  /**
   * Read-only modes (a recorded or inherited profile): every mode is shown disabled, there is no
   * key hint, and this sentence closes the modes as the menu's note.
   */
  locked?: string;
  /**
   * One muted line right after the head, before the profiles: a standing fact about the choice
   * ("This device's runtime can't enforce its sandbox"). Not focusable; `note` still closes the menu.
   */
  notice?: string;
  /**
   * A transient fact closing the modes ("Checked when this device starts"), never a standing explanation; a locked
   * menu's reason comes first.
   */
  note?: string;
  /** One plain action after the modes ("Set up the review model" for an org admin); it closes the menu. */
  action?: { label: string; icon?: IconName; onSelect(): void };
  /** A closing link after the action ("Manage this device's permissions"); it closes the menu. */
  manage?: { label: string; icon?: IconName; onSelect(): void };
  /** The reference set and catalog only: the menu drawn open in place. */
  referenceOpen?: boolean;
  disabled?: boolean;
};

/** The modes as menu entries: the head, the notice, the described rows, the note, the action. */
export function modeMenuEntries(p: ModeMenuProps): ConvMenuEntry[] {
  const entries: ConvMenuEntry[] = [
    {
      kind: "label",
      label: p.label,
      ...(p.locked === undefined && p.hint !== undefined ? { hint: p.hint } : {}),
    },
  ];
  if (p.notice !== undefined && p.notice !== "") entries.push({ kind: "note", text: p.notice });
  for (const m of p.modes) {
    const disabled = p.locked !== undefined || m.disabled === true;
    entries.push({
      kind: "item",
      id: m.id,
      label: m.label,
      icon: m.icon,
      description: m.description,
      ...(m.tag !== undefined && p.locked === undefined ? { tag: m.tag } : {}),
      checked: m.checked === true,
      ...(disabled ? { disabled: true } : {}),
      onSelect: () => p.onPickMode(m.id),
    });
    if (m.detail !== undefined && m.detail !== "") entries.push({ kind: "note", text: m.detail });
  }
  const note = [p.locked, p.note].filter((x) => x !== undefined).join(" ");
  if (note !== "") entries.push({ kind: "note", text: note });
  const tail = [
    ...(p.action ? [{ id: "mode-action", ...p.action }] : []),
    ...(p.manage ? [{ id: "mode-manage", ...p.manage }] : []),
  ];
  if (tail.length > 0) entries.push({ kind: "separator" });
  for (const a of tail)
    entries.push({
      kind: "item",
      id: a.id,
      label: a.label,
      chevron: true,
      ...(a.icon !== undefined ? { icon: a.icon } : {}),
      onSelect: a.onSelect,
    });
  return entries;
}

/**
 * The mode button and its menu (§6.16.3a): a ghost picker-styled button with the current mode's
 * icon and label and a `chevron-down`, opening above the composer, aligned with its end. Arrow
 * keys move through the modes and the action, Enter or Space picks, Escape closes; focus returns
 * to the button.
 */
export function ModeMenu(
  p: ModeMenuProps & {
    /**
     * The tooltip names the mode before its sentence (the composer, where the button shows its
     * icon alone on medium and in the touch form, §6.16.2).
     */
    named?: boolean;
  },
): JSX.Element {
  const [open, setOpen] = useState(false);
  const current = p.modes.find((m) => m.checked);
  const value = p.status ?? current?.label;
  const name = [p.label, value].filter((x) => x !== undefined).join(": ");
  return (
    <ConvMenu
      inline={p.referenceOpen === true}
      label={p.label}
      anchored
      prefer="top"
      compactSheet
      side="top"
      align="end"
      size="wide"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button
          variant="ghost"
          className="cb-picker cb-mode-button"
          part="mode-button"
          aria-label={name}
          // locked: the reason on hover, as a locked picker's
          title={
            p.named && value
              ? [value, p.locked ?? current?.description].filter(Boolean).join(": ")
              : (p.locked ?? current?.description)
          }
          data-locked={p.locked !== undefined ? "true" : undefined}
          disabled={p.disabled}
        >
          <Icon name={current?.icon ?? "shield-check"} size={14} />
          <span className="cb-picker-value" data-part="picker-value">
            {value}
          </span>
          <Icon name="chevron-down" size={12} />
        </Button>
      }
      entries={modeMenuEntries(p)}
    />
  );
}

/**
 * The next mode Shift+Tab moves to from the checked one: the following choosable mode, wrapping
 * around; undefined when no other mode can be chosen (or the modes are locked).
 */
export function nextMode(
  p: Pick<ModeMenuProps, "modes" | "locked" | "explicitChoice">,
): string | undefined {
  if (p.locked !== undefined || p.explicitChoice) return undefined;
  const at = p.modes.findIndex((m) => m.checked);
  for (let i = 1; i <= p.modes.length; i++) {
    const m = p.modes[(at + i + p.modes.length) % p.modes.length];
    if (m !== undefined && m.disabled !== true && !m.checked) return m.id;
  }
  return undefined;
}
