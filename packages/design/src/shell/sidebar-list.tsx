import { Component, createRef, type ReactNode, type RefObject } from "react";

type Props = {
  scope: string | undefined;
  rechecking: boolean;
  children: ReactNode;
};

type Focus = {
  row: string;
  part: "editor" | "link" | "menu";
  selection?: [number, number];
};

function focusIn(list: HTMLElement): Focus | undefined {
  const el = document.activeElement;
  if (!el || !list.contains(el)) return;
  const row = el.closest<HTMLElement>("[data-conversation-id]")?.dataset.conversationId;
  if (!row) return;
  if (el instanceof HTMLInputElement)
    return { row, part: "editor", selection: [el.selectionStart ?? 0, el.selectionEnd ?? 0] };
  return { row, part: el.matches('[data-part="row-menu"]') ? "menu" : "link" };
}

function restoreFocus(list: HTMLElement, saved: Focus) {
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
  el?.focus({ preventScroll: true });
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
      !list?.parentElement ||
      !this.props.rechecking ||
      previous.rechecking ||
      this.props.scope !== previous.scope
    )
      return null;
    // CSS moves scrolling to the workspace middle on short windows. Read the current
    // layout on each recheck so resizing never requires a second breakpoint in JS.
    const middle = list.closest<HTMLElement>(".cb-sidebar-work-scroll");
    const scroller =
      middle && getComputedStyle(middle).overflowY === "auto" ? middle : list.parentElement;
    return {
      scroller,
      height: list.getBoundingClientRect().height,
      top: scroller.scrollTop,
      focus: focusIn(list),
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
      if (saved?.focus && previous.scope === this.props.scope) restoreFocus(list, saved.focus);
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
