import { type JSX, type ReactNode, useState } from "react";
import { Button } from "../../controls/button";
import type { Density } from "../../controls/density";
import { Icon } from "../../icons/icon";
import type { IconName } from "../../icons/paths";
import { useDesignT } from "../../provider";
import { ConvMenu, type ConvMenuEntry } from "../menu";
import { ModelMark, selectedModel } from "../model-mark";
import { arrangePickerGroups, LONG_PICKER_THRESHOLD } from "../picker-groups";

// ── Pickers and the control row (§6.16.2, §6.16.3) ──────────────────────────

export type PickerItem = {
  /** Trusted provider or plugin mark supplied by the host for model choices. */
  providerIcon?: { light: string; dark?: string };
  id: string;
  label: string;
  /** A tag after the label ("agent default"). */
  tag?: string;
  checked?: boolean;
  /**
   * Kept at the top of a long list, after the checked item, in a group of its own (the agent's
   * default model; §6.16.2, §6.16.3).
   */
  pinned?: boolean;
  /** Not choosable; its `tag` then says why ("Not configured"). */
  disabled?: boolean;
  /** An attention mark after the tag, as a `warn` Badge (a device's "Open"). */
  badge?: string;
  /** The badge's tone: `fail` for a danger mark; default `warn`. */
  badgeTone?: "default" | "warn" | "fail";
  /** An icon before the label, in the item's own neutral color (a permission profile's). */
  icon?: IconName;
  /**
   * A sentence under the label explaining the choice (a permission profile's); the item's
   * accessible description, its name staying the label and tag.
   */
  description?: string;
  /** A muted line right under the item (the mode menu's: the scope the current mode covers). */
  detail?: string;
};

/**
 * Something the person cannot choose but may ask about (§6.16.3 "Unavailable rows"): a model the
 * org turned off that an org admin can turn on. Drawn after the choices, never choosable.
 */
export type PickerUnavailableItem = {
  id: string;
  label: string;
  /**
   * Why it cannot be chosen, under the label ("Off in this organization"; "Request sent to
   * organization admins" once asked).
   */
  status: string;
  /**
   * The one thing the person can do about it ("Ask to turn on"); absent: the row only explains.
   * `loading` while it runs (the sheet's button shows its spinner; the menu has closed).
   */
  action?: { label: string; onSelect(): void; loading?: boolean };
};

export type PickerProps = {
  /** What the picker chooses, its accessible name ("Switch model"). */
  label: string;
  /** The current choice, shown on the button. */
  value: string;
  /**
   * An icon before the value on the button, in the chip's own muted ink (the device chip's
   * `cpu` while the conversation will run without a device: "No device").
   */
  icon?: IconName;
  /**
   * Locked (the agent after the first message): plain `muted` text with no chevron and this hint
   * as its tooltip.
   */
  locked?: { hint: string; warning?: { label: string; onInspect(): void } };
  disabled?: boolean;
  /**
   * The choices by group. A group's `unavailable` rows (§6.16.3 "Unavailable rows") follow its
   * items under the same label (a provider's models the org turned off): in the menu a two-line
   * item (name, status) ending in the action's button-styled label, which activating the row runs,
   * named "<action> · <name>"; without an action the row is disabled and named "<name> · <status>".
   * In the phone sheet a row with a real button. Never choosable; the search keeps them under their
   * group and never counts them for its threshold.
   */
  groups: { label?: string; items: PickerItem[]; unavailable?: PickerUnavailableItem[] }[];
  /** The note that closes the menu ("Takes effect from the next message"). */
  note?: string;
  /** One muted line at the top of the mode menu (why something does not work now), not a choice. */
  notice?: string;
  /**
   * One plain action after the items, not a choice ("Set the review model" for an org admin): a menu item
   * that closes the menu, a ghost button in the phone sheet.
   */
  action?: { label: string; icon?: IconName; onSelect(): void };
  /** A closing link after the action (the mode menu's "Manage this device's permissions"). */
  manage?: { label: string; icon?: IconName; onSelect(): void };
  /**
   * Called as the menu (or the phone sheet holding it) opens: a picker whose list other people
   * change reads it again.
   */
  onOpen?(): void;
  onPick(id: string): void;
  /** The reference set only: the menu drawn open in place. */
  referenceOpen?: boolean;
  /**
   * The reference set and catalog only: the side the open-in-place menu is drawn on (default
   * `top`, as above the composer; `bottom` for a picker at the top of a page, so the menu never
   * covers the page's head or the shell's back).
   */
  referenceSide?: "top" | "bottom";
};

/**
 * A value this short (an effort, "High") never gives way in a short row: its button keeps its width
 * and the long labels (the model's) take the ellipsis, so one glyph is never cut in half.
 */
export function isShortPickerValue(value: string): boolean {
  return [...value].length <= 3;
}

function pickerLeadingNode(
  searchable: boolean | undefined,
  groups: PickerProps["groups"],
  icon: IconName | undefined,
): ReactNode {
  if (searchable) return <ModelMark item={selectedModel(groups)} size={16} />;
  if (icon) return <Icon name={icon} size={14} />;
  return null;
}

function pickerItemIcon(
  it: PickerItem,
  searchable: boolean | undefined,
): { icon: IconName | ReactNode } | Record<string, never> {
  if (searchable) return { icon: <ModelMark item={it} /> };
  if (it.icon) return { icon: it.icon };
  return {};
}

function buildPickerItemEntry(
  it: PickerItem,
  searchable: boolean | undefined,
  onPick: (id: string) => void,
): ConvMenuEntry {
  const keywords = "keywords" in it && typeof it.keywords === "string" ? it.keywords : "";
  return {
    kind: "item",
    id: it.id,
    label: it.label,
    ...(keywords ? { keywords } : {}),
    ...(it.tag ? { tag: it.tag } : {}),
    ...(it.badge ? { badge: it.badge } : {}),
    ...(it.badgeTone ? { badgeTone: it.badgeTone } : {}),
    ...pickerItemIcon(it, searchable),
    ...(it.description ? { description: it.description } : {}),
    checked: it.checked === true,
    ...(it.disabled ? { disabled: true } : {}),
    onSelect: () => onPick(it.id),
  };
}

function buildUnavailableEntry(
  u: PickerUnavailableItem,
  groupLabel: string | undefined,
): ConvMenuEntry {
  return {
    kind: "item",
    id: `unavailable:${u.id}`,
    label: u.label,
    ...(groupLabel ? { keywords: groupLabel } : {}),
    description: u.status,
    ...(u.action
      ? {
          trail: u.action.label,
          accessibleName: `${u.action.label} · ${u.label}`,
          onSelect: u.action.onSelect,
        }
      : {
          accessibleName: `${u.label} · ${u.status}`,
          disabled: true,
          onSelect: () => {},
        }),
  };
}

function buildPickerEntries({
  groups,
  searchable,
  pinnedLabel,
  onPick,
  action,
  effort,
  efforts,
  note,
}: {
  groups: PickerProps["groups"];
  searchable: boolean | undefined;
  pinnedLabel: string;
  onPick: (id: string) => void;
  action: PickerProps["action"];
  effort: PickerProps | undefined;
  efforts: PickerItem[];
  note: string | undefined;
}): ConvMenuEntry[] {
  const entries: ConvMenuEntry[] = [];
  const shown = searchable ? arrangePickerGroups(groups, pinnedLabel) : groups;
  for (const g of shown) {
    if (g.label) entries.push({ kind: "label", label: g.label });
    for (const it of g.items) {
      entries.push(buildPickerItemEntry(it, searchable, onPick));
    }
    // after the group's choices, under its label: what can only be asked for
    for (const u of g.unavailable ?? []) {
      entries.push(buildUnavailableEntry(u, g.label));
    }
  }
  if (action) {
    entries.push(
      // the line parts the action from the items; with no items the action stands alone
      ...(entries.length > 0 ? [{ kind: "separator" as const }] : []),
      {
        kind: "item",
        id: "picker-action",
        label: action.label,
        ...(action.icon ? { icon: action.icon } : {}),
        onSelect: action.onSelect,
      },
    );
  }
  if (effort && efforts.length > 0) {
    entries.push({
      kind: "segments",
      label: effort.label,
      icon: "lightbulb",
      items: efforts.map((it) => ({
        id: it.id,
        label: it.label,
        checked: it.checked === true,
        ...(it.disabled || effort.disabled ? { disabled: true } : {}),
      })),
      onSelect: effort.onPick,
    });
  }
  if (note) entries.push({ kind: "note", text: note });
  return entries;
}

/**
 * A composer picker (§6.16.3): a ghost button opening a grouped menu above it. `searchable` (the
 * model picker): a long list (more than {@link LONG_PICKER_THRESHOLD} items) gets a search field
 * matching the item and group labels, and the checked and pinned items lead in a group of their
 * own.
 */
export function Picker({
  label,
  value,
  icon,
  locked,
  disabled,
  groups,
  note,
  action,
  onOpen,
  onPick,
  referenceOpen,
  referenceSide,
  searchable,
  titled,
  density,
  effort,
  align = "start",
}: PickerProps & {
  searchable?: boolean;
  /**
   * The reasoning effort the model menu holds (§6.16.3, the composer's model picker): its value
   * follows the model's on the button in `muted` ("opus 5.5 Medium"), and unless it is locked its
   * items (only what the selected model declares, in the given order) are segments at the
   * menu's bottom, after a hairline and before the note. Picking one keeps the menu open.
   */
  effort?: PickerProps;
  /** The trigger edge to align with. Right-side pickers use end alignment. */
  align?: "start" | "end";
  /**
   * The tray's pickers (§6.16.2): `dense` (control.dense high) so the tray shows 32 above the
   * field; elsewhere the surrounding density (the control row's `default`).
   */
  density?: Density;
  /**
   * Include a locked value in its tooltip when the tray or toolbar may truncate it.
   */
  titled?: boolean;
}): JSX.Element {
  const t = useDesignT();
  const [open, setOpen] = useState(false);
  // the effort's word after the model's, in muted: part of the name and the tooltip
  const detail = effort?.value;
  const full = detail ? `${value} ${detail}` : value;
  const detailNode = detail ? (
    <span className="cb-picker-detail" data-part="picker-detail">
      {detail}
    </span>
  ) : null;
  const leading = pickerLeadingNode(searchable, groups, icon);
  if (locked?.warning) {
    return (
      <Button
        variant="ghost"
        density="dense"
        className="cb-picker"
        // a locked value with a warning: plain muted text like any locked one (no hover pill)
        data-warning="true"
        aria-label={`${label}: ${value} · ${locked.warning.label}`}
        title={locked.hint}
        onClick={locked.warning.onInspect}
      >
        {leading}
        <span className="cb-picker-value" data-locked="true">
          {value}
        </span>
        <span className="cb-picker-warning" data-part="picker-warning">
          <Icon name="circle-alert" size={12} />
          {locked.warning.label}
        </span>
      </Button>
    );
  }
  const summary = (
    <span className="cb-model-summary">
      <span className="cb-picker-value" data-part="picker-value">
        {value}
      </span>
      {detailNode}
    </span>
  );
  if (locked) {
    return (
      <span
        className="cb-picker"
        data-part="picker"
        data-locked="true"
        title={titled ? `${full}: ${locked.hint}` : locked.hint}
      >
        {leading}
        {summary}
      </span>
    );
  }
  // the effort's segments: only a choosable effort the model declares (a locked one is shown on
  // the button alone)
  const efforts = effort && !effort.locked ? effort.groups.flatMap((g) => g.items) : [];
  const entries = buildPickerEntries({
    groups,
    searchable,
    pinnedLabel: t("composer.models.pinned"),
    onPick,
    action,
    effort,
    efforts,
    note,
  });
  const asks = groups.reduce((n, g) => n + (g.unavailable?.length ?? 0), 0);
  return (
    <ConvMenu
      inline={referenceOpen === true}
      label={label}
      anchored
      // the effort's label and segments beside the models need the wide menu
      {...(efforts.length > 0 ? { size: "wide" as const } : {})}
      prefer="top"
      // drawn open in place (the reference set): above, as on the conversation page, unless the
      // catalog draws it at the top of a page
      side={referenceSide ?? "top"}
      align={align}
      open={open}
      onOpenChange={(o) => {
        if (o && disabled) return;
        setOpen(o);
        if (o) onOpen?.();
      }}
      {...(searchable && groups.length > 0
        ? {
            filter: {
              // the action and the unavailable rows are items too, but no choices
              threshold: LONG_PICKER_THRESHOLD + (action ? 1 : 0) + asks,
              label: t("composer.models.search"),
              empty: t("composer.models.noMatch"),
            },
          }
        : {})}
      trigger={
        <Button
          variant="ghost"
          {...(density ? { density } : {})}
          className="cb-picker"
          part="picker"
          aria-label={`${label}: ${full}`}
          title={full}
          disabled={disabled}
          data-short={isShortPickerValue(full) ? "true" : undefined}
        >
          {leading}
          {summary}
          <Icon name="chevron-down" size={12} />
        </Button>
      }
      entries={entries}
    />
  );
}
