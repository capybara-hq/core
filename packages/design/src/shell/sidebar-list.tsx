import { Component, createRef, type ReactNode, type RefObject } from "react";
import { restoreWorkspaceFocus } from "./sidebar/work-scroll";

type Props = {
  scope: string | undefined;
  rechecking: boolean;
  children: ReactNode;
};

type Focus = {
  row: string;
  visibleAtHeight: number;
  part: "editor" | "link" | "menu";
  selection?: [number, number];
};

function focusIn(list: HTMLElement, scroller: HTMLElement): Focus | undefined {
  const el = document.activeElement;
  if (!el || !list.contains(el)) return;
  const row = el.closest<HTMLElement>("[data-conversation-id]")?.dataset.conversationId;
  if (!row) return;
  const box = scroller.getBoundingClientRect();
  const item = el.getBoundingClientRect();
  const visibleAtHeight = item.bottom > box.top && item.top < box.bottom ? box.height : 0;
  if (el instanceof HTMLInputElement)
    return {
      row,
      visibleAtHeight,
      part: "editor",
      selection: [el.selectionStart ?? 0, el.selectionEnd ?? 0],
    };
  return { row, visibleAtHeight, part: el.matches('[data-part="row-menu"]') ? "menu" : "link" };
}

// CSS moves scrolling to the workspace middle on short windows. The owner can change
// while the focused row is absent and the resize observer cannot follow it.
function scrollOwner(list: HTMLElement, middle: HTMLElement | null) {
  return middle && getComputedStyle(middle).overflowY === "auto" ? middle : list.parentElement;
}

function preservedScroller(list: HTMLElement, saved: Focus, position: Position) {
  const middle = list.closest<HTMLElement>(".cb-sidebar-work-scroll");
  const current = scrollOwner(list, middle);
  if (!middle || !current) return current;
  // The inactive container has display: contents or overflow: visible. A nonzero
  // offset on the new owner means the viewer scrolled after the CSS switch.
  if (current !== position.scroller) return current.scrollTop === 0 ? null : current;
  if (current !== middle || current.scrollTop !== position.top) return current;
  return current.getBoundingClientRect().height < saved.visibleAtHeight ? null : current;
}

function restoreFocus(list: HTMLElement, saved: Focus, position: Position) {
  if (document.activeElement !== document.body) return;
  const row = Array.from(list.querySelectorAll<HTMLElement>("[data-conversation-id]")).find(
    (el) => el.dataset.conversationId === saved.row,
  );
  if (!row || row.closest("[inert]")) return;
  const selector = {
    editor: "input",
    link: '[data-part="conversation"]',
    menu: '[data-part="row-menu"]',
  };
  const el = row.querySelector<HTMLElement>(selector[saved.part]);
  if (el) restoreWorkspaceFocus(el, preservedScroller(list, saved, position));
  if (el instanceof HTMLInputElement && saved.selection) el.setSelectionRange(...saved.selection);
}

type Position = { scroller: HTMLElement; height: number; top: number; focus: Focus | undefined };

/** Snapshot geometry before React removes unverified rows. Keep their space, never their
 * DOM or labels. Restore focus only if the viewer stayed here and the row came back. */
export class SidebarList extends Component<Props, object, Position | null> {
  private list = createRef<HTMLDivElement>();
  private position: Position | null = null;

  getSnapshotBeforeUpdate(previous: Props) {
    const list = this.list.current;
    if (
      !list ||
      !this.props.rechecking ||
      previous.rechecking ||
      this.props.scope !== previous.scope
    )
      return null;
    const scroller = scrollOwner(list, list.closest<HTMLElement>(".cb-sidebar-work-scroll"));
    if (!scroller) return null;
    return {
      scroller,
      height: list.getBoundingClientRect().height,
      top: scroller.scrollTop,
      focus: focusIn(list, scroller),
    };
  }

  componentDidUpdate(previous: Props, _state: object, position: Position | null) {
    const list = this.list.current;
    if (!list) return;
    if (position) {
      this.position = position;
      list.style.minHeight = `${position.height}px`;
      position.scroller.scrollTop = position.top;
    }
    if (previous.scope !== this.props.scope || !this.props.rechecking) {
      const saved = this.position;
      this.position = null;
      list.style.removeProperty("min-height");
      if (saved?.focus && previous.scope === this.props.scope)
        restoreFocus(list, saved.focus, saved);
    }
  }

  render() {
    return (
      <div
        ref={this.list}
        className="cb-sidebar-convs-body"
        data-part="conversation-list"
        aria-busy={this.props.rechecking || undefined}
      >
        {this.props.children}
      </div>
    );
  }
}

/** Only the active edit survives a recheck, including its in-flight save. */
export type RenameDraft = {
  id: string;
  buffer: RefObject<{ value: string; saving?: Promise<void> } | null>;
};

export const startRename = (id: string): RenameDraft => ({ id, buffer: createRef() });
