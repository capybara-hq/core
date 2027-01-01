import * as RM from "@radix-ui/react-dropdown-menu";
import {
  type JSX,
  type KeyboardEvent,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { overlayKeys } from "../controls/activation";
import { useActiveOption } from "../controls/active-option";
import { NATIVE_MENU_ID, useNative, useNativeMenuTrigger } from "../native";
import { useTriggerFallback } from "../overlays/focus-return";
import { useDesignT } from "../provider";
import { useSizeClass } from "../shell/size-class";
import {
  CHECKED_SELECTOR,
  ENABLED_ITEM_SELECTOR,
  formatMatchCount,
  moveSelectFocus,
  splitAnchoredEntries,
  tabbableFrom,
  typesIntoFilter,
  useAnchoredOpenFocus,
  useMenuPadding,
} from "./menu/anchored-helpers";
import { Entry } from "./menu/entries";
import { followSelectKeyboard, guardSelectRotation } from "./menu/select-landscape";
import {
  type ConvMenuEntry,
  type ConvMenuProps,
  entryKey,
  filterMenuEntries,
  isPlainConvMenu,
  itemCount,
  MENU_FILTER_THRESHOLD,
  type MenuFilter,
  menuPlacement,
} from "./menu/types";

export {
  type ConvMenuEntry,
  type ConvMenuItem,
  type ConvMenuProps,
  filterMenuEntries,
  isPlainConvMenu,
  MENU_COLLISION_PADDING,
  MENU_FILTER_THRESHOLD,
  type MenuFilter,
  type MenuPlacementInput,
  menuPlacement,
} from "./menu/types";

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
  const { body, footer, matches, segmentsOnly } = splitAnchoredEntries(entries, shown);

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

  const cancelOpenFocus = useAnchoredOpenFocus({
    inline,
    listbox,
    filterable,
    touchOpen,
    filterRef,
    listRef,
  });

  // Preserve focus and composition history across changes to the collision padding.
  useLayoutEffect(() => {
    const input = filterRef.current;
    const list = listRef.current;
    if (listbox && !inline && filterable && input && list) return guardSelectRotation(input, list);
  }, [listbox, inline, filterable]);

  // Insets update on rotation, so remember the layout across observer restarts.
  const wasSplit = useRef(false);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const input = filterRef.current;
    if (listbox && !inline && filterable && trigger && input)
      return followSelectKeyboard(trigger, input, collisionPadding, sideOffset, wasSplit);
    wasSplit.current = false;
  }, [listbox, inline, filterable, triggerRef, collisionPadding, sideOffset]);

  const focusFilter = () => {
    const f = filterRef.current;
    if (!f) return;
    f.focus();
    f.setSelectionRange(f.value.length, f.value.length);
  };
  const firstItem = () =>
    listRef.current?.querySelector<HTMLElement>(ENABLED_ITEM_SELECTOR) ?? null;

  // The filter always targets the first match. If that implicit target
  // changes without an edit, require a fresh Enter before picking it.
  const first = matches.find((m) => !m.disabled);
  const filterTarget = useActiveOption(query, first ? [first.id] : []);
  const onFilterKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      if (listbox) cancelOpenFocus();
      if (first) filterTarget.choose(first.id);
      firstItem()?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (first && filterTarget.accept()) {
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
    // Safari can clear isComposing before the confirmation key. Leave IME keys to the
    // browser before either the menu or Radix can move focus or pick an item.
    overlayKeys.onKeyDownCapture(e);
    if (e.isPropagationStopped()) return;
    // A Select's list does not trap Tab (Radix menus do): it closes, the value unchanged, and the
    // focus moves on to the next field (Shift+Tab: the previous one), as a native select.
    if (listbox && e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      onTabOut(e.shiftKey ? -1 : 1);
      return;
    }
    if (listbox && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      moveSelectFocus(e, listRef.current, focusFilter, cancelOpenFocus);
      return;
    }
    if (!filterable || e.target === filterRef.current) return;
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

  const filterInput = filterable ? (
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
      onChange={(e) => {
        if (wasSplit.current && listRef.current) listRef.current.scrollLeft = 0;
        setQuery(e.target.value);
      }}
      onKeyDown={onFilterKey}
    />
  ) : null;

  return (
    <RM.Content
      {...overlayKeys}
      ref={ref}
      className="cb-cmenu"
      data-cap-part="menu"
      data-anchored="true"
      data-size={size === "default" ? undefined : size}
      {...(inline ? { "data-inline": "true" } : {})}
      side={side}
      avoidCollisions={!inline}
      collisionPadding={collisionPadding}
      {...(listbox ? { role: "listbox" } : {})}
      {...shared}
      onKeyDownCapture={onContentKeyCapture}
    >
      {listbox && filterInput ? <div className="cb-select-filter">{filterInput}</div> : filterInput}
      {filterable ? (
        // always mounted, so a change of the count is announced
        <div id={countId} className="cb-sr-only" role="status" data-part="menu-count">
          {formatMatchCount(query, matches.length, noMatch, t)}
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
  const pendingTap = useRef(false);
  // A listbox left with Tab / Shift+Tab: where the focus goes once it has closed.
  const tabOut = useRef<1 | -1 | 0>(0);
  const isOpen = open ?? own;
  const fallback = useTriggerFallback(triggerRef, isOpen);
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
    fallback.restore(e);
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
      {...overlayKeys}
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
        onClick={(event) => {
          const tap = pendingTap.current;
          pendingTap.current = false;
          if (tap && event.detail > 0 && !event.defaultPrevented) setOpen(!isOpen);
        }}
        {...nativeTrigger}
        onPointerDownCapture={(event) => {
          touchOpen.current = event.pointerType === "touch";
          pendingTap.current =
            touchOpen.current && !nativeMenu && event.button === 0 && !event.ctrlKey;
          // A sheet can cover its trigger. Skip Radix's down handler until the tap
          // clicks the trigger. Preventing default here also loses the click in WebKit.
          if (pendingTap.current) event.stopPropagation();
        }}
        onPointerCancel={() => {
          pendingTap.current = false;
        }}
        onKeyDownCapture={(e) => {
          overlayKeys.onKeyDownCapture(e);
          pendingTap.current = false;
          touchOpen.current = false;
        }}
      >
        {trigger}
      </RM.Trigger>
      {inline ? content : <RM.Portal>{content}</RM.Portal>}
    </RM.Root>
  );
}
