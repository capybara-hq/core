import type { KeyboardEvent } from "react";
import type { IconName } from "../../icons/paths";

/** Which menu: +, `/` or `@`. */
export type ComposerMenuKind = "plus" | "slash" | "at";

/** One row: an icon (or a mark, or a file's type), the name, a muted line, a trailing badge. */
export type ComposerMenuItem = {
  /** Unique within its group. */
  id: string;
  /** The name, never with a leading `/` or `$`. */
  label: string;
  /** One muted line under the name (a skill's description, a connector's). */
  description?: string;
  /** The row's kind as an icon: `terminal` for a command, `skills` for a skill, a + row's own. */
  icon?: IconName;
  /** A thing a plugin brings (a connector, its prompt or resource): `ObjectMark`, image or initial. */
  mark?: { text: string; image?: string };
  /** A file: its type mark from the name's extension. */
  file?: { name: string };
  /** Faint text after the name (a skill's argument hint "[issue-number]"). */
  hint?: string;
  /** A trailing mark in `warn` (Needs setup on a connector waiting for setup). */
  badge?: string;
  /** Not choosable: drawn `disabled`, skipped by ↑↓, a click does nothing. */
  disabled?: boolean;
  /** More text the query matches, as `search` in `commandScore` ("superpowers:brainstorming"). */
  keywords?: string[];
  /**
   * A second level behind the row (a connector's resources): a trailing → button, named `label`
   * for assistive technology, and the → key on the active row; `onDrill` opens the level. The row's
   * own pick stays the row. Ignored on a disabled row.
   */
  drill?: { label: string; onDrill(): void };
  /** The pick. The caller closes the menu or switches it (Skills opens `/`); the menu does neither. */
  onSelect(): void;
};

export type ComposerMenuGroup = {
  id: string;
  /** The group label (`micro` `muted`); absent for a group without one. */
  label?: string;
  /** Reserve the group while its initial results are pending. */
  loading?: boolean;
  items: ComposerMenuItem[];
};

export type ComposerMenuProps = {
  kind: ComposerMenuKind;
  /** The rows by group, in the order shown; the groups keep this order whatever the query. */
  groups: ComposerMenuGroup[];
  /** The composer text after the trigger (`/fix` → "fix"); "" for +. */
  query: string;
  /**
   * Rank and hide rows by `query` with `commandScore` (default true); `false` when the caller
   * already searched (the `@` menu's server results): every row stays, in the caller's order.
   */
  filter?: boolean;
  /** Results are on their way: a loading row after the rows (and no empty line). */
  loading?: boolean;
  /** The line shown when no row matches. */
  empty: string;
  /** Esc, Backspace through the trigger, a space after `@` with no match, the sheet's dismissal. */
  onClose(): void;
  /** The footer's `@` and `/` hints become buttons switching to that menu. */
  onSwitch?(kind: "slash" | "at"): void;
  /**
   * A second level is open (a connector's resources): the head "‹ title" with a back button, ←
   * and Backspace on an empty query call `onBack`. On compact it is the sheet's in-sheet drill-in
   * (spec §6.59) with the search field. The caller supplies the level's `groups`.
   */
  level?: { title: string; onBack(): void };
  /** A picker entered from the add menu. Its own choices are the outer groups.
   * The original add actions stay beside it where space permits. */
  panel?: {
    title: string;
    activeId: string;
    groups: ComposerMenuGroup[];
    onBack(): void;
  };
  /** Update the sheet or add panel query without submitting the draft. */
  onQueryChange?(query: string): void;
  /** The sheet's search field label (default "Search"). */
  searchLabel?: string;
  /**
   * Guidance under the list, whatever it holds: a muted line and an optional next step, a link
   * (through the DesignProvider's `link`) that closes the menu as it navigates (the `/` menu of an
   * agent without invocable skills links an editor to the agent's skills).
   */
  notice?: { text?: string; action?: { label: string; href: string } };
};

/** A row as the menu shows it: its key, its DOM id, whether it is the active one. */
export type ComposerMenuShownItem = {
  item: ComposerMenuItem;
  /** Unique across the menu (`<group id>/<item id>`). */
  key: string;
  /** The option's element id (the combobox's `aria-activedescendant`). */
  domId: string;
  active: boolean;
};

export type ComposerMenuShownGroup = {
  id: string;
  label?: string;
  loading?: boolean;
  items: ComposerMenuShownItem[];
};

/**
 * Where the caret stands in the composer's text, for the keys that only act at an edge. A caller
 * whose field has no `selectionStart` (a contenteditable) passes it as `onKeyDown`'s second
 * argument; without it the menu reads the event target's selection.
 */
export type ComposerMenuCaret = { collapsed: boolean; atStart: boolean; atEnd: boolean };

/** The attributes the composer textarea takes as the menu's combobox (spec §6.16.30). */
export type ComposerMenuCombobox = {
  role: "combobox";
  "aria-expanded": boolean;
  "aria-autocomplete": "list";
  "aria-controls"?: string;
  "aria-activedescendant"?: string;
};

/**
 * A key the menu reads: a React handler's event, or the composer editor's own DOM event (with the
 * caret passed beside it).
 */
export type ComposerMenuKeyEvent = KeyboardEvent<HTMLElement> | globalThis.KeyboardEvent;

/** What `useComposerMenu` returns: the combobox's half for the composer, the list's for the menu. */
export type ComposerMenuController = {
  /** The listbox's id. */
  listboxId: string;
  /** The active row's item id; `undefined` while closed or with nothing choosable. */
  activeId: string | undefined;
  /** Spread on the composer textarea (`ComposerBox menu.combobox`). */
  combobox: ComposerMenuCombobox;
  /**
   * The composer textarea's keys: ↑↓ move, ↵ picks (with nothing to choose it closes the menu,
   * while results load it waits; it never sends), Esc closes, Backspace through the trigger (no
   * selection) and a space right after `@` or after `@…` with no match close (the key still
   * types). `true` when the menu took the key (the composer then stops); never during an IME
   * composition.
   */
  onKeyDown(e: ComposerMenuKeyEvent, caret?: ComposerMenuCaret): boolean;
  /** The rows after ranking, for `ComposerMenu`. */
  shown: ComposerMenuShownGroup[];
  /** The pointer moved onto a row. */
  hover(key: string): void;
  /** Picks a row (nothing for a disabled one). */
  pick(item: ComposerMenuItem): void;
  /** The compact sheet's search field keys: ↑↓, ↵ and Esc as in the composer. */
  onFieldKeyDown(e: KeyboardEvent<HTMLElement>): boolean;
};
