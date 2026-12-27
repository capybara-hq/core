import * as RM from "@radix-ui/react-dropdown-menu";
import {
  type JSX,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Badge, Kbd } from "../display/basic";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { NATIVE_MENU_ID, useNative, useNativeMenuTrigger } from "../native";
import { useDesignT } from "../provider";
import { useSizeClass } from "../shell/size-class";
import { SIZES } from "../tokens";
import { useEffortTrack } from "./effort-track";

// The menus of the conversation page (spec §6.7, §6.16.1, §6.16.3, §6.16.18): the title menu,
// More, the composer pickers and the right panel's switcher. Unlike the generic Menu they carry
// icons, group labels, tags and a closing note, and can be drawn open in place (the reference set).

/** A choosable row of a conversation menu (or a Select's option). */
export type ConvMenuItem = {
  kind: "item";
  id: string;
  label: string;
  /** An icon before the label, or a node (a type badge). */
  icon?: IconName | ReactNode;
  /** A tag after the label ("agent default"). */
  tag?: string;
  /** More text the filter matches besides the label (a model's provider name). */
  keywords?: string;
  /**
   * A sentence under the label and tag (a permission profile's explanation): the item grows
   * to two lines and takes it as its accessible description.
   */
  description?: string;
  /**
   * With a `description`: a button-styled label at the row's end naming what activating the row
   * does ("Ask to turn on", a picker's unavailable row, §6.16.3); drawn only, so give the item an
   * `accessibleName` that says it. The row stays the one control.
   */
  trail?: string;
  /**
   * The item's accessible name in place of its label and tag ("Ask to turn on · Northstar Vision":
   * an unavailable row named by what activating it does).
   */
  accessibleName?: string;
  /** An attention mark after the tag, as a `warn` Badge ("Open"). */
  badge?: string;
  /** The badge's tone: `fail` for a danger mark; default `warn`. */
  badgeTone?: "default" | "warn" | "fail";
  /** A choice of a set: a `menuitemradio` with `aria-checked` and a `check` at its end. */
  checked?: boolean;
  /** Draw the `check` at the end of the checked item (default true; the panel switcher omits it). */
  checkMark?: boolean;
  /** Draw a trailing chevron for an action that opens another screen. */
  chevron?: boolean;
  tone?: "fail";
  disabled?: boolean;
  onSelect(): void;
};

export type ConvMenuEntry =
  | ConvMenuItem
  | {
      kind: "label";
      label: string;
      /** Keycaps and accompanying text for a shortcut at the end of the label. */
      hint?: { keys: readonly string[]; text: string };
    }
  | {
      /**
       * A labelled row of choices drawn as segments (the model menu's effort, §6.16.3): each one a
       * `menuitemradio`; picking one keeps the menu open, ←/→ move between the segments.
       */
      kind: "segments";
      label: string;
      icon?: IconName;
      items: { id: string; label: string; checked?: boolean; disabled?: boolean }[];
      onSelect(id: string): void;
    }
  | {
      /**
       * A titled group of items (a Select's option group, spec §6.2): a `group` named by its
       * title, drawn as a group label over its items. The title is no item: the arrows and the
       * typeahead skip it; the filter keeps the whole group when its title matches.
       */
      kind: "group";
      label: string;
      items: ConvMenuItem[];
    }
  | { kind: "separator" }
  | { kind: "note"; text: string };

export type ConvMenuProps = {
  trigger: ReactElement<Record<string, unknown>>;
  entries: ConvMenuEntry[];
  /** Accessible name of the menu. */
  label?: string;
  /**
   * The side it opens on. An `anchored` menu picks its side itself ({@link menuPlacement}); there
   * `side` only places a menu drawn open in place (`inline`).
   */
  side?: "top" | "bottom";
  /** Gap between the trigger and the menu (default 4, `space.1`). */
  sideOffset?: number;
  align?: "start" | "end";
  /** `touch`: 40 high items, the compact floating row's overflow menu (design spec §6.16.1). */
  size?: "narrow" | "default" | "wide" | "touch";
  /**
   * A menu anchored to its trigger (§6.16.3), at least the trigger's width, with its height
   * capped at `layout.menu-max-height` and the room on its chosen side. The list scrolls
   * inside under the filter field (more than {@link MENU_FILTER_THRESHOLD} items) and over the
   * notes; the checked item scrolled into view on open.
   */
  anchored?: boolean;
  /** The first side to try for an anchored menu. Defaults to bottom. */
  prefer?: MenuPlacementInput["prefer"];
  /** A composer mode menu docks at the bottom of the viewport on compact and touch layouts. */
  compactSheet?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  /**
   * As the menu closes, before focus returns to the trigger; `preventDefault()` keeps it where
   * an item's action put it (a quick action focuses the composer).
   */
  onCloseAutoFocus?(e: Event): void;
  /**
   * Draw the menu open in place (no portal, not modal, never closes): the reference set and the
   * catalog only.
   */
  inline?: boolean;
  /**
   * A form `Select`'s list (spec §6.2): with `anchored`, the content is a `listbox` and the items
   * are `option`s (`aria-selected`, `data-value` = the item id); without a filter the focus
   * starts on the selected option.
   */
  listbox?: boolean;
  /** The id of the element that names the menu, in place of `label`. */
  labelledBy?: string;
  /**
   * An anchored menu's own filter (the model menu, §6.16.3): shown above `threshold` items (in
   * place of {@link MENU_FILTER_THRESHOLD}), with its own field label and empty line.
   */
  filter?: MenuFilter;
};

/** A filter field of its own for an anchored menu: when it shows and what it says. */
export type MenuFilter = { threshold: number; label: string; empty: string };

/** An anchored menu with more items than this has a filter field at its top. */
export const MENU_FILTER_THRESHOLD = 10;

/** The space kept between an anchored menu and the viewport edge (px). */
export const MENU_COLLISION_PADDING = 8;

export type MenuPlacementInput = {
  /** The trigger's top and bottom edges in the viewport (px). */
  triggerTop: number;
  triggerBottom: number;
  viewportHeight: number;
  /** The menu's natural height: everything shown, nothing capped (px). */
  contentHeight: number;
  /** The first side to try, also preferred when neither fits and the room is equal. */
  prefer?: "top" | "bottom";
  /** The design cap (default `layout.menu-max-height`). */
  maxHeight?: number;
  /** Between the trigger and the menu (default 4). */
  gap?: number;
  /** Kept from the viewport edge (default {@link MENU_COLLISION_PADDING}). */
  padding?: number;
};

/**
 * Where an anchored menu opens and how tall it may be (spec §6.16.3): its height is the smaller of
 * the design cap and the room from the trigger to the viewport edge on its side, minus the gap and
 * the collision padding. It tries the preferred side first (top for the composer toolbar, bottom
 * by default), then the other side. If neither fits, it opens on the side with more room. The menu
 * takes `side` from it when it opens; its height is then CSS's (the same min, with Radix's live
 * room on that side), so `maxHeight` is what that CSS comes to at the moment of opening.
 */
export function menuPlacement(i: MenuPlacementInput): {
  side: "top" | "bottom";
  maxHeight: number;
} {
  const cap = i.maxHeight ?? SIZES.layout["menu-max-height"];
  const gap = i.gap ?? 4;
  const pad = i.padding ?? MENU_COLLISION_PADDING;
  const want = Math.min(i.contentHeight, cap);
  const room = {
    top: i.triggerTop - gap - pad,
    bottom: i.viewportHeight - i.triggerBottom - gap - pad,
  };
  const prefer = i.prefer ?? "bottom";
  const other = prefer === "top" ? "bottom" : "top";
  const side =
    room[prefer] >= want || (room[other] < want && room[prefer] >= room[other]) ? prefer : other;
  return { side, maxHeight: Math.max(0, Math.min(cap, room[side])) };
}

/**
 * The entries a filter query keeps (case-insensitive substring of the label or of the item's
 * `keywords`): the matching items, each group label that still heads a match, each `group` with
 * its matching items (all of them when its title matches), and the notes; separators drop while
 * filtering. An empty query keeps everything.
 */
export function filterMenuEntries(entries: ConvMenuEntry[], query: string): ConvMenuEntry[] {
  const q = query.trim().toLocaleLowerCase();
  if (q === "") return entries;
  const hit = (e: ConvMenuItem) =>
    e.label.toLocaleLowerCase().includes(q) ||
    (e.keywords?.toLocaleLowerCase().includes(q) ?? false);
  const out: ConvMenuEntry[] = [];
  let label: ConvMenuEntry | null = null;
  for (const e of entries) {
    if (e.kind === "label") label = e;
    else if (e.kind === "note") out.push(e);
    else if (e.kind === "group") {
      // a group whose title matches keeps all its items; otherwise its matching ones
      const items = e.label.toLocaleLowerCase().includes(q) ? e.items : e.items.filter(hit);
      if (items.length > 0) out.push({ ...e, items });
    } else if (e.kind === "item" && hit(e)) {
      if (label !== null) {
        out.push(label);
        label = null;
      }
      out.push(e);
    }
  }
  return out;
}

const isIconName = (x: unknown): x is IconName => typeof x === "string";
/** The items of the entries, those inside groups included. */
const itemsOf = (entries: ConvMenuEntry[]): ConvMenuItem[] =>
  entries.flatMap((e) => (e.kind === "item" ? [e] : e.kind === "group" ? e.items : []));
const itemCount = (entries: ConvMenuEntry[]) => itemsOf(entries).length;

function Entry({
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
                  {e.hint.keys.map((key, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a chord is an ordered sequence
                    <Kbd key={i}>{key}</Kbd>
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
          {...(listbox
            ? { role: "option", "aria-selected": e.checked === true, "data-value": e.id }
            : e.checked !== undefined
              ? { role: "menuitemradio", "aria-checked": e.checked }
              : {})}
        >
          {e.icon === undefined ? null : isIconName(e.icon) ? (
            <Icon name={e.icon} size={14} />
          ) : (
            e.icon
          )}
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
      {...(listbox
        ? { role: "option", "aria-selected": e.checked === true, "data-value": e.id }
        : e.checked !== undefined
          ? { role: "menuitemradio", "aria-checked": e.checked }
          : {})}
    >
      {e.icon === undefined ? null : isIconName(e.icon) ? <Icon name={e.icon} size={20} /> : e.icon}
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
  const move = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const row = ev.currentTarget.parentElement;
    if (!row) return;
    const all = [
      ...row.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not([data-disabled])'),
    ];
    const at = all.indexOf(ev.currentTarget);
    const next = all[at + (ev.key === "ArrowRight" ? 1 : -1)];
    ev.preventDefault();
    ev.stopPropagation();
    next?.focus();
  };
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
            onKeyDown={move}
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

/**
 * Whether a conversation menu can open as the platform's action sheet: it has an item, every item
 * is a plain action (no choice of a set) and nothing else is in it but separators (a group label,
 * a note or segments would be lost there).
 */
export function isPlainConvMenu(entries: readonly ConvMenuEntry[]): boolean {
  return (
    entries.some((e) => e.kind === "item") &&
    entries.every((e) => e.kind === "separator" || (e.kind === "item" && e.checked === undefined))
  );
}

const entryKey = (e: ConvMenuEntry, i: number) =>
  e.kind === "item"
    ? e.id
    : e.kind === "label" || e.kind === "segments" || e.kind === "group"
      ? `${e.kind[0]}${i}:${e.label}`
      : `${e.kind[0]}${i}`;

export function ConvMenu({
  trigger,
  entries,
  label,
  side = "bottom",
  sideOffset = 4,
  align = "start",
  size = "default",
  anchored,
  prefer = "bottom",
  compactSheet,
  open,
  onOpenChange,
  onCloseAutoFocus,
  inline,
  listbox,
  labelledBy,
  filter,
}: ConvMenuProps): JSX.Element {
  // Notes are not items, so screen readers skip them inside a menu: they describe the menu (m14).
  const noteId = useId();
  const notes = entries.flatMap((e, i) => (e.kind === "note" ? [`${noteId}-${i}`] : []));
  const [own, setOwn] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const touchOpen = useRef(false);
  // A listbox left with Tab / Shift+Tab: where the focus goes once it has closed.
  const tabOut = useRef<1 | -1 | 0>(0);
  const isOpen = open ?? own;
  const setOpen = (o: boolean) => {
    if (open === undefined) setOwn(o);
    onOpenChange?.(o);
  };
  // On the compact class inside a shell with `menu@1`, a plain menu is the platform's action
  // sheet (mobile app spec §6.3), anchored to the trigger; a failure opens this one instead.
  const native = useNative();
  const compact = useSizeClass() === "compact";
  const nativeMenu =
    native?.menu && compact && !inline && !listbox && isPlainConvMenu(entries)
      ? native.menu
      : undefined;
  const nativeTrigger = useNativeMenuTrigger(
    nativeMenu,
    () => {
      const ids = new Set<string>();
      const actions = entries.flatMap((e, i) => {
        if (e.kind !== "item") return [];
        const id = NATIVE_MENU_ID.test(e.id) && !ids.has(e.id) ? e.id : `item-${i}`;
        ids.add(id);
        return [
          {
            id,
            label: e.label,
            ...(e.tone === "fail" ? { destructive: true } : {}),
            ...(e.disabled ? { disabled: true } : {}),
            run: () => e.onSelect(),
          },
        ];
      });
      return { title: label, actions };
    },
    () => setOpen(true),
  );
  const closeAutoFocus = (e: Event) => {
    const dir = tabOut.current;
    tabOut.current = 0;
    const from = triggerRef.current;
    if (dir !== 0 && from) {
      // as from a native select: the field after (or before) the trigger in the tab order
      e.preventDefault();
      (tabbableFrom(from, dir) ?? from).focus();
      return;
    }
    onCloseAutoFocus?.(e);
  };
  const shared = {
    "data-part": "menu",
    "data-compact-sheet": compactSheet ? "true" : undefined,
    "aria-label": label,
    // a menu is named by its trigger (Radix's aria-labelledby); a listbox by its field's label
    ...(listbox || labelledBy ? { "aria-labelledby": labelledBy } : {}),
    ...(notes.length > 0 ? { "aria-describedby": notes.join(" ") } : {}),
    align,
    sideOffset,
    onCloseAutoFocus: closeAutoFocus,
  } as const;
  const content = anchored ? (
    <AnchoredContent
      shared={shared}
      entries={entries}
      noteId={noteId}
      inline={inline === true}
      inlineSide={side}
      prefer={prefer}
      size={size}
      sideOffset={sideOffset}
      triggerRef={triggerRef}
      touchOpen={touchOpen}
      listbox={listbox === true}
      filter={filter}
      onClose={() => setOpen(false)}
      onTabOut={(dir) => {
        tabOut.current = dir;
        setOpen(false);
      }}
    />
  ) : (
    <RM.Content
      className="cb-cmenu"
      data-cap-part="menu"
      data-size={size === "default" ? undefined : size}
      side={side}
      avoidCollisions={!inline}
      {...shared}
    >
      {entries.map((e, i) => (
        <Entry key={entryKey(e, i)} e={e} i={i} noteId={noteId} />
      ))}
    </RM.Content>
  );
  return (
    <RM.Root
      {...(inline
        ? { open: true, modal: false, onOpenChange: () => {} }
        : { open: isOpen, onOpenChange: setOpen })}
    >
      <RM.Trigger
        ref={triggerRef}
        asChild
        {...nativeTrigger}
        onPointerDownCapture={(event) => {
          touchOpen.current = event.pointerType === "touch";
        }}
        onKeyDownCapture={() => {
          touchOpen.current = false;
        }}
      >
        {trigger}
      </RM.Trigger>
      {inline ? content : <RM.Portal>{content}</RM.Portal>}
    </RM.Root>
  );
}

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

/** The element before or after `from` in the document's tab order (tabindex ≥ 0, enabled). */
function tabbableFrom(from: HTMLElement, dir: 1 | -1): HTMLElement | null {
  const all = [...from.ownerDocument.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) =>
      el === from ||
      (el.tabIndex >= 0 &&
        !(el as HTMLButtonElement).disabled &&
        (el as HTMLInputElement).type !== "hidden" &&
        el.closest("[hidden], [inert]") === null),
  );
  return all[all.indexOf(from) + dir] ?? null;
}

/** The items of an anchored menu: menu items, or a Select's options. */
const ITEM_SELECTOR = '[role^="menuitem"], [role="option"]';
const ENABLED_ITEM_SELECTOR =
  '[role^="menuitem"]:not([data-disabled]), [role="option"]:not([data-disabled])';
/** The chosen item: a checked menu item or a selected option. */
const CHECKED_SELECTOR = '[aria-checked="true"], [aria-selected="true"]';

/**
 * Printable keys and Backspace: typing that belongs in the filter field. Space on a focused item
 * is not typing: it activates the item, as Enter does.
 */
const typesIntoFilter = (e: KeyboardEvent): boolean =>
  !e.ctrlKey &&
  !e.metaKey &&
  !e.altKey &&
  (e.key.length === 1 || e.key === "Backspace") &&
  !(e.key === " " && e.target instanceof Element && e.target.matches(ITEM_SELECTOR));

function useMenuPadding(inline: boolean) {
  const [padding, setPadding] = useState<
    number | Record<"top" | "right" | "bottom" | "left", number>
  >(MENU_COLLISION_PADDING);
  useLayoutEffect(() => {
    if (inline) return;
    // Custom properties can contain max(env(...), ...). Measure their resolved lengths only
    // while the menu is open, including when the shell moves its strip without resizing.
    const probe = document.createElement("div");
    probe.className = "cb-cmenu-insets";
    document.body.append(probe);
    const measure = () => {
      const style = getComputedStyle(probe);
      const edge = (value: string) => MENU_COLLISION_PADDING + (Number.parseFloat(value) || 0);
      setPadding({
        top: edge(style.paddingTop),
        right: edge(style.paddingRight),
        bottom: edge(style.paddingBottom),
        left: edge(style.paddingLeft),
      });
    };
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(document.documentElement, { attributeFilter: ["style"] });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      probe.remove();
    };
  }, [inline]);
  return padding;
}

/** The content of an anchored menu: placement, the height cap, the filter and the scrolling list. */
function AnchoredContent({
  shared,
  entries,
  noteId,
  inline,
  inlineSide,
  prefer,
  sideOffset,
  triggerRef,
  touchOpen,
  listbox,
  onClose,
  onTabOut,
  size,
  filter,
}: {
  size: "narrow" | "default" | "wide" | "touch";
  filter: MenuFilter | undefined;
  shared: Record<string, unknown>;
  entries: ConvMenuEntry[];
  noteId: string;
  inline: boolean;
  inlineSide: "top" | "bottom";
  prefer: "top" | "bottom";
  sideOffset: number;
  triggerRef: RefObject<HTMLButtonElement | null>;
  touchOpen: RefObject<boolean>;
  listbox: boolean;
  onClose(): void;
  /** A listbox's Tab / Shift+Tab: close without a pick, the focus moving on from the trigger. */
  onTabOut(dir: 1 | -1): void;
}): JSX.Element {
  const t = useDesignT();
  const ref = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const countId = useId();
  const collisionPadding = useMenuPadding(inline);
  const [query, setQuery] = useState("");
  // The side it opens on (menuPlacement, once); the height is CSS's, from Radix's live room on
  // that side, so it stays right after a resize, a zoom or a phone keyboard.
  const [side, setSide] = useState<"top" | "bottom">(inline ? inlineSide : prefer);
  const filterable = itemCount(entries) > (filter?.threshold ?? MENU_FILTER_THRESHOLD);
  const filterLabel = filter?.label ?? t("menu.filter");
  const noMatch = filter?.empty ?? t("menu.noMatch");
  const shown = filterable ? filterMenuEntries(entries, query) : entries;
  // notes and segments (the model menu's effort) stay in view under the scrolling list; a note
  // before the first item (the mode menu's notice) leads the list instead
  const firstEntryItem = entries.findIndex((e) => e.kind === "item" || e.kind === "group");
  const leading = (e: ConvMenuEntry) =>
    e.kind === "note" && firstEntryItem >= 0 && entries.indexOf(e) < firstEntryItem;
  const body = shown.filter((e) => leading(e) || (e.kind !== "note" && e.kind !== "segments"));
  const footer = entries
    .map((e, i) => [e, i] as const)
    .filter(([e]) => (e.kind === "note" && !leading(e)) || e.kind === "segments");
  const matches = itemsOf(body);
  const segmentsOnly = firstEntryItem < 0 && footer.some(([e]) => e.kind === "segments");

  // Before the first paint: measure the natural height, pick the side, and scroll the list to
  // the checked item.
  useLayoutEffect(() => {
    const el = ref.current;
    const list = listRef.current;
    if (!el || !list) return;
    const r = inline ? undefined : triggerRef.current?.getBoundingClientRect();
    if (r)
      setSide(
        menuPlacement({
          triggerTop: r.top,
          triggerBottom: r.bottom,
          viewportHeight: window.innerHeight,
          // the list's whole height in place of its capped one
          contentHeight: el.offsetHeight - list.clientHeight + list.scrollHeight,
          gap: sideOffset,
          prefer,
        }).side,
      );
    const item = list.querySelector<HTMLElement>(CHECKED_SELECTOR);
    if (item && item.offsetTop + item.offsetHeight > list.clientHeight)
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
  }, [inline, prefer, sideOffset, triggerRef]);
  // After Radix moves focus, a tap starts on an option so the soft keyboard
  // stays out of the way. Keyboard users can immediately type into the filter.
  useEffect(() => {
    if (inline || (!listbox && !filterable)) return;
    const id = setTimeout(() => {
      if (filterable && !(listbox && touchOpen.current)) {
        filterRef.current?.focus();
        return;
      }
      const list = listRef.current;
      const start =
        list?.querySelector<HTMLElement>('[aria-selected="true"]:not([data-disabled])') ??
        list?.querySelector<HTMLElement>(ENABLED_ITEM_SELECTOR);
      start?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(id);
  }, [listbox, filterable, inline, touchOpen]);

  const focusFilter = () => {
    const f = filterRef.current;
    if (!f) return;
    f.focus();
    f.setSelectionRange(f.value.length, f.value.length);
  };
  const firstItem = () =>
    listRef.current?.querySelector<HTMLElement>(ENABLED_ITEM_SELECTOR) ?? null;

  const onFilterKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // an IME composition owns its keys (Enter confirms the text, it never picks)
    if (e.nativeEvent.isComposing) {
      e.stopPropagation();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      firstItem()?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const first = matches.find((m) => !m.disabled);
      if (first) {
        first.onSelect();
        onClose();
      }
    } else if (e.key !== "Escape" && e.key !== "Tab") {
      // the menu's own typeahead would take the focus from the field
      e.stopPropagation();
    }
  };
  // Radix moves the focus to an item on hover and to the menu when the pointer leaves: typing
  // and Backspace from there go back to the filter, and ↑ on the first item returns to it.
  const onContentKeyCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    // A Select's list does not trap Tab (Radix menus do): it closes, the value unchanged, and the
    // focus moves on to the next field (Shift+Tab: the previous one), as a native select.
    if (listbox && e.key === "Tab" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      onTabOut(e.shiftKey ? -1 : 1);
      return;
    }
    if (!filterable || e.target === filterRef.current || e.nativeEvent.isComposing) return;
    if (typesIntoFilter(e)) {
      e.stopPropagation();
      // a character lands in the field once it has the focus; Backspace has no such second
      // event everywhere, so it edits the query here
      if (e.key === "Backspace") {
        e.preventDefault();
        setQuery((q) => q.slice(0, -1));
      }
      focusFilter();
    } else if (e.key === "ArrowUp" && e.target === firstItem()) {
      e.preventDefault();
      e.stopPropagation();
      focusFilter();
    }
  };

  return (
    <RM.Content
      ref={ref}
      className="cb-cmenu"
      data-cap-part="menu"
      data-anchored="true"
      data-size={size === "default" ? undefined : size}
      {...(inline ? { "data-inline": "true" } : {})}
      side={side}
      avoidCollisions={!inline}
      collisionPadding={collisionPadding}
      onKeyDownCapture={onContentKeyCapture}
      {...(listbox ? { role: "listbox" } : {})}
      {...shared}
    >
      {filterable ? (
        <input
          ref={filterRef}
          className="cb-cmenu-filter"
          data-part="menu-filter"
          type="text"
          value={query}
          placeholder={filterLabel}
          aria-label={filterLabel}
          aria-controls={listId}
          aria-describedby={countId}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onFilterKey}
        />
      ) : null}
      {filterable ? (
        // always mounted, so a change of the count is announced
        <div id={countId} className="cb-sr-only" role="status" data-part="menu-count">
          {query.trim() === ""
            ? ""
            : matches.length === 0
              ? noMatch
              : t("menu.count").replace("{n}", String(matches.length))}
        </div>
      ) : null}
      <div ref={listRef} id={listId} className="cb-cmenu-list" data-part="menu-list">
        {body.map((e, i) => (
          <Entry
            key={entryKey(e, i)}
            e={e}
            i={e.kind === "note" ? entries.indexOf(e) : i}
            noteId={noteId}
            title
            listbox={listbox}
          />
        ))}
        {matches.length === 0 && !segmentsOnly ? (
          <div className="cb-cmenu-empty" data-part="menu-empty">
            {noMatch}
          </div>
        ) : null}
      </div>
      {footer.map(([e, i]) => (
        <Entry key={entryKey(e, i)} e={e} i={i} noteId={noteId} />
      ))}
    </RM.Content>
  );
}
