import * as RM from "@radix-ui/react-dropdown-menu";
import { type JSX, type ReactNode, useId } from "react";
import { Badge, Kbd } from "../../display/basic";
import { Icon, type IconSize } from "../../icons/icon";
import type { IconName } from "../../icons/paths";
import { moveEffortFocus, useEffortTrack } from "../effort-track";
import type { ConvMenuEntry, ConvMenuItem } from "./types";

const isIconName = (x: unknown): x is IconName => typeof x === "string";

function renderEntryIcon(icon: IconName | ReactNode | undefined, size: IconSize): ReactNode {
  if (icon === undefined) return null;
  if (isIconName(icon)) return <Icon name={icon} size={size} />;
  return icon;
}

function selectionAriaProps(
  e: ConvMenuItem,
  listbox: boolean | undefined,
): Record<string, unknown> {
  if (listbox) {
    return { role: "option", "aria-selected": e.checked === true, "data-value": e.id };
  }
  if (e.checked !== undefined) {
    return { role: "menuitemradio", "aria-checked": e.checked };
  }
  return {};
}

export function Entry({
  e,
  i,
  noteId,
  title,
  listbox,
}: {
  e: ConvMenuEntry;
  i: number;
  noteId: string;
  /** The full label on hover (an anchored menu cuts long ones). */
  title?: boolean;
  /** An option of a listbox (a Select) rather than a menu item. */
  listbox?: boolean;
}): JSX.Element {
  switch (e.kind) {
    case "label":
      return (
        <RM.Label className="cb-cmenu-label" data-part="menu-label">
          {e.hint === undefined ? (
            e.label
          ) : (
            <>
              <span className="cb-cmenu-text">{e.label}</span>
              <span className="cb-cmenu-grow" />
              <span className="cb-cmenu-hint" data-part="menu-hint">
                <span className="cb-sr-only">
                  {e.hint.keys.map((key) => (key === "⇧" ? "Shift" : key)).join("+")}{" "}
                </span>
                <span className="cb-cmenu-keys" aria-hidden="true">
                  {e.hint.keys.map((key, idx) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a chord is an ordered sequence
                    <Kbd key={idx}>{key}</Kbd>
                  ))}
                </span>
                <span>{e.hint.text}</span>
              </span>
            </>
          )}
        </RM.Label>
      );
    case "segments":
      return <Segments e={e} />;
    case "group":
      return <Group e={e} noteId={noteId} title={title} listbox={listbox} />;
    case "separator":
      return <RM.Separator className="cb-cmenu-sep" />;
    case "note":
      return (
        <div id={`${noteId}-${i}`} className="cb-cmenu-note" data-part="menu-note">
          {e.text}
        </div>
      );
    default:
      if (e.description !== undefined) return <DescribedItem e={e} listbox={listbox} />;
      return (
        <RM.Item
          className="cb-cmenu-item"
          data-part="menu-item"
          data-tone={e.tone}
          disabled={e.disabled}
          onSelect={() => e.onSelect()}
          {...(title ? { title: e.label } : {})}
          {...selectionAriaProps(e, listbox)}
        >
          {renderEntryIcon(e.icon, 14)}
          <span className="cb-cmenu-text">{e.label}</span>
          {e.tag ? (
            <span className="cb-cmenu-tag" data-part="menu-tag">
              {e.tag}
            </span>
          ) : null}
          {e.badge ? <Badge tone={e.badgeTone ?? "warn"}>{e.badge}</Badge> : null}
          {e.checked !== undefined ? (
            <>
              <span className="cb-cmenu-grow" />
              {e.checked && e.checkMark !== false ? <Icon name="check" size={14} /> : null}
            </>
          ) : null}
          {e.chevron ? (
            <>
              <span className="cb-cmenu-grow" />
              <Icon name="chevron-right" size={16} />
            </>
          ) : null}
        </RM.Item>
      );
  }
}

/**
 * A titled group of items: a `group` (Radix's) named by its title, the title a menu label (not an
 * item: the roving focus and the typeahead skip it), then its items.
 */
function Group({
  e,
  noteId,
  title,
  listbox,
}: {
  e: Extract<ConvMenuEntry, { kind: "group" }>;
  noteId: string;
  title?: boolean | undefined;
  listbox?: boolean | undefined;
}): JSX.Element {
  const id = useId();
  return (
    <RM.Group className="cb-cmenu-group" data-part="menu-group" aria-labelledby={id}>
      <RM.Label id={id} className="cb-cmenu-label" data-part="menu-label">
        {e.label}
      </RM.Label>
      {e.items.map((it, i) => (
        <Entry
          key={it.id}
          e={it}
          i={i}
          noteId={noteId}
          {...(title ? { title } : {})}
          {...(listbox ? { listbox } : {})}
        />
      ))}
    </RM.Group>
  );
}

/**
 * An item with a description under its label: named by its label and tag, described by the
 * sentence; the same neutral colors as every other item.
 */
function DescribedItem({
  e,
  listbox,
}: {
  e: Extract<ConvMenuEntry, { kind: "item" }>;
  listbox?: boolean | undefined;
}): JSX.Element {
  const id = useId();
  return (
    <RM.Item
      className="cb-cmenu-item"
      data-part="menu-item"
      data-described="true"
      data-tone={e.tone}
      disabled={e.disabled}
      onSelect={() => e.onSelect()}
      {...(e.accessibleName !== undefined
        ? { "aria-label": e.accessibleName }
        : { "aria-labelledby": e.tag ? `${id}-label ${id}-tag` : `${id}-label` })}
      aria-describedby={`${id}-desc`}
      {...selectionAriaProps(e, listbox)}
    >
      {renderEntryIcon(e.icon, 20)}
      <span className="cb-cmenu-body">
        <span className="cb-cmenu-head">
          <span className="cb-cmenu-text" id={`${id}-label`}>
            {e.label}
          </span>
          {e.tag ? (
            <span className="cb-cmenu-tag" data-part="menu-tag" id={`${id}-tag`}>
              {e.tag}
            </span>
          ) : null}
          {e.badge ? <Badge tone={e.badgeTone ?? "warn"}>{e.badge}</Badge> : null}
        </span>
        <span className="cb-cmenu-desc" data-part="menu-desc" id={`${id}-desc`}>
          {e.description}
        </span>
      </span>
      {e.trail ? (
        <span className="cb-cmenu-trail" data-part="menu-trail" aria-hidden="true">
          {e.trail}
        </span>
      ) : null}
      {e.checked && e.checkMark !== false ? <Icon name="check" size={16} /> : null}
    </RM.Item>
  );
}

/**
 * A row of segment items beside its label: a `group` named by the label, each segment a
 * `menuitemradio` the menu's roving focus reaches with ↑/↓ like any item, and ←/→ between them.
 * Picking one does not close the menu (the person may still change the model above it).
 */
function Segments({ e }: { e: Extract<ConvMenuEntry, { kind: "segments" }> }): JSX.Element {
  const id = useId();
  const track = useEffortTrack(e.items.find((it) => it.checked)?.id);
  return (
    <div ref={track} className="cb-cmenu-segments" data-part="menu-segments">
      <div className="cb-cmenu-effort-label" data-part="menu-effort-label" id={`${id}-label`}>
        {e.icon ? <Icon name={e.icon} size={20} /> : null}
        {e.label}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a labelled group of menu items, not a fieldset */}
      <div className="cb-cmenu-segment-row" role="group" aria-labelledby={`${id}-label`}>
        {e.items.map((it) => (
          <RM.Item
            key={it.id}
            className="cb-cmenu-segment"
            data-part="menu-segment"
            role="menuitemradio"
            aria-checked={it.checked === true}
            disabled={it.disabled}
            onKeyDown={moveEffortFocus}
            onSelect={(ev) => {
              ev.preventDefault();
              e.onSelect(it.id);
            }}
          >
            {it.label}
          </RM.Item>
        ))}
      </div>
    </div>
  );
}
