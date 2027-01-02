import * as RD from "@radix-ui/react-dialog";
import { Command, useCommandState } from "cmdk";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { activationKeys, overlayKeys } from "../controls/activation";
import { movedOverList } from "../controls/active-option";
import { Kbd } from "../display/basic";
import { useDesignLink, useDesignT } from "../provider";
import { useFocusReturn } from "./focus-return";

/** One palette item (§6.7). */
export type CommandItem = {
  id: string;
  label: string;
  /** Muted text after the tags, one line with an ellipsis (a skill's description). */
  description?: string;
  /** Small tags after the hint ("manual", "sub-agent"). */
  tags?: string[];
  /** Faint text right after the label (a skill's argument hint "[issue-number]"). */
  hint?: string;
  /**
   * A secondary label at the end of the line, before the shortcut: the plugin a skill comes from
   * ("superpowers"). Shown only; the filter matches `search`.
   */
  source?: string;
  /** More text the filter matches like the label, not shown ("superpowers:brainstorming"). */
  search?: string;
  shortcut?: string;
  /** A desktop-only page's command: `data-desktop-only`, hidden under the touch query. */
  desktopOnly?: boolean;
  onSelect(): void;
};

export type CommandGroup = {
  label: string;
  items: CommandItem[];
};

const norm = (s: string) => s.trim().toLowerCase().replace(/^\//, "");

/**
 * The palette's ranking (§6.7): a label prefix (a leading "/" ignored) before a `search` prefix
 * (or of a name after its "<plugin>:"), before a label substring, before a `search` substring,
 * before a description substring; anything else is filtered out. Pure, for the filter and tests.
 */
export function commandScore(
  item: Pick<CommandItem, "label" | "search" | "description">,
  query: string,
): number {
  const q = norm(query);
  if (q === "") return 1;
  const label = norm(item.label);
  const search = (item.search ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((s) => s !== "");
  if (label.startsWith(q)) return 1;
  if (search.some((s) => norm(s).startsWith(q) || norm(s.slice(s.indexOf(":") + 1)).startsWith(q)))
    return 0.9;
  if (label.includes(q)) return 0.8;
  if (search.some((s) => s.includes(q))) return 0.7;
  if ((item.description ?? "").toLowerCase().includes(q)) return 0.3;
  return 0;
}

/** cmdk's filter over the keywords each item passes: [label, search, description]. */
const filter = (_value: string, query: string, keywords?: string[]): number => {
  const [label = "", search = "", description = ""] = keywords ?? [];
  return commandScore({ label, search, description }, query);
};

type PaletteProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  groups: CommandGroup[];
  /** The reference set and `/dev/ui` only: draw the palette in place, without the dialog. */
  inline?: boolean;
  /** The query the palette opens with (`/dev/ui` and the reference set). */
  defaultSearch?: string;
  /** What the list says when nothing matches (default: "No matches"). */
  emptyText?: string;
  /**
   * The next step under the empty text (spec §6.7): a link (through the DesignProvider's `link`)
   * that closes the palette, such as the agent's skills section when it has none to invoke.
   */
  emptyAction?: { label: string; href: string };
  /**
   * Guidance under the list, whatever it offers (spec §5 rule 11): a note and an optional next-step
   * link. Unlike {@link emptyText} it stays while items are listed, so a command entry and the
   * "no skills to invoke" guidance can stand together.
   */
  notice?: { text: string; action?: { label: string; href: string } };
};

export function CommandPalette(props: PaletteProps) {
  return <Palette {...props} />;
}

// Focus alone puts a contenteditable caret at the start. Keep the original DOM
// endpoints (including backward selections and positions on either side of tokens).
function rememberDraftSelection(shell: HTMLElement | null | undefined) {
  const editor = document.activeElement;
  if (!shell || !editor?.matches('[data-part="composer-input"]') || !shell.contains(editor)) return;
  const selection = document.getSelection();
  if (selection?.rangeCount !== 1) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!anchorNode || !focusNode || !editor.contains(anchorNode) || !editor.contains(focusNode))
    return;
  const route = location.href;
  let changed = false;
  const observer = new MutationObserver(() => {
    changed = true;
  });
  observer.observe(editor, { subtree: true, childList: true, characterData: true });
  return (escaped: boolean) => {
    const pending = observer.takeRecords().length;
    observer.disconnect();
    if (!escaped || changed || pending || location.href !== route) return;
    if (editor !== document.activeElement || !shell.contains(editor)) return;
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  };
}

/** Only the app shell supplies a replacement for a search trigger lost on resize. */
export function Palette({
  open,
  onOpenChange,
  groups,
  inline,
  defaultSearch,
  emptyText,
  emptyAction,
  notice,
  escapeFallback,
  draftShell,
}: PaletteProps & { escapeFallback?: () => void; draftShell?: RefObject<HTMLDivElement | null> }) {
  const restoreDraft = useRef<ReturnType<typeof rememberDraftSelection>>(undefined);
  const fallback = useRef<(() => void) | undefined>(undefined);
  const escaped = useRef(false);
  const t = useDesignT();
  // A responsive shell knows which search trigger replaced the old one.
  const focusReturn = useFocusReturn(!escapeFallback);
  const body = (
    <PaletteBody
      groups={groups}
      onOpenChange={onOpenChange}
      {...(defaultSearch !== undefined ? { defaultSearch } : {})}
      {...(emptyText !== undefined ? { emptyText } : {})}
      {...(emptyAction !== undefined ? { emptyAction } : {})}
      {...(notice !== undefined ? { notice } : {})}
    />
  );
  if (inline) {
    return (
      <div className="cb-palette" data-part="palette" data-inline="true">
        {body}
      </div>
    );
  }
  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="cb-scrim" />
        <RD.Content
          className="cb-palette"
          data-part="palette"
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            focusReturn.capture();
            restoreDraft.current?.(false);
            restoreDraft.current = rememberDraftSelection(draftShell?.current);
            escaped.current = false;
            fallback.current = escapeFallback;
          }}
          {...overlayKeys}
          onEscapeKeyDown={(e) => {
            overlayKeys.onEscapeKeyDown(e);
            if (e.defaultPrevented) return;
            escaped.current = true;
          }}
          onCloseAutoFocus={(event) => {
            focusReturn.restore(event);
            restoreDraft.current?.(escaped.current);
            restoreDraft.current = undefined;
            if (escaped.current && fallback.current && document.activeElement === document.body) {
              event.preventDefault();
              fallback.current();
            }
            fallback.current = undefined;
          }}
        >
          <RD.Title className="cb-sr-only">{t("palette.title")}</RD.Title>
          {body}
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

/** The palette's content; mounted on each open, so the query starts empty (or `defaultSearch`). */
function PaletteBody({
  groups,
  onOpenChange,
  defaultSearch,
  emptyText,
  emptyAction,
  notice,
}: {
  groups: CommandGroup[];
  onOpenChange(open: boolean): void;
  defaultSearch?: string;
  emptyText?: string;
  emptyAction?: { label: string; href: string };
  notice?: { text: string; action?: { label: string; href: string } };
}) {
  const t = useDesignT();
  const [query, setQuery] = useState(defaultSearch ?? "");
  return (
    <Command className="cb-palette-cmd" label={t("palette.title")} loop filter={filter}>
      <div className="cb-palette-input" data-part="palette-input">
        <span aria-hidden="true">&gt;</span>
        <PaletteInput query={query} setQuery={setQuery} groups={groups} />
      </div>
      <Command.List className="cb-palette-list">
        <Command.Empty className="cb-palette-empty" data-part="palette-empty">
          <span>{emptyText ?? t("palette.empty")}</span>
          {emptyAction ? <PaletteAction action={emptyAction} onOpenChange={onOpenChange} /> : null}
        </Command.Empty>
        {groups.map((g) => (
          <Command.Group key={g.label} heading={g.label} className="cb-palette-group">
            {g.items.map((it) => (
              <Command.Item
                key={it.id}
                value={it.id}
                keywords={[it.label, it.search ?? "", it.description ?? ""]}
                className="cb-palette-item"
                data-part="palette-item"
                onPointerMoveCapture={(event) => {
                  if (!movedOverList(event)) event.stopPropagation();
                }}
                data-desktop-only={it.desktopOnly ? "" : undefined}
                onSelect={() => {
                  it.onSelect();
                  onOpenChange(false);
                }}
              >
                <span className="cb-palette-label">{it.label}</span>
                {it.hint ? (
                  <span className="cb-palette-hint" data-part="palette-hint">
                    {it.hint}
                  </span>
                ) : null}
                {(it.tags ?? []).map((tag) => (
                  <span key={tag} className="cb-palette-tag" data-part="palette-tag">
                    {tag}
                  </span>
                ))}
                {it.description ? (
                  <span className="cb-palette-desc" data-part="palette-desc">
                    {it.description}
                  </span>
                ) : null}
                {it.source ? (
                  <span className="cb-palette-source" data-part="palette-source">
                    {it.source}
                  </span>
                ) : null}
                {it.shortcut ? <Kbd>{it.shortcut}</Kbd> : null}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
      </Command.List>
      {notice !== undefined ? (
        <div className="cb-palette-notice" data-part="palette-notice">
          <span>{notice.text}</span>
          {notice.action !== undefined ? (
            <PaletteAction action={notice.action} onOpenChange={onOpenChange} />
          ) : null}
        </div>
      ) : null}
      <div className="cb-palette-hints">
        <span>
          <Kbd>↑↓</Kbd> {t("palette.hintMove")}
        </span>
        <span>
          <Kbd>↵</Kbd> {t("palette.hintRun")}
        </span>
        <span>
          <Kbd>esc</Kbd> {t("palette.hintClose")}
        </span>
      </div>
    </Command>
  );
}

// cmdk moves selection as soon as an item unmounts. A background removal
// must not turn the Enter meant for that command into a different action.
function PaletteInput({
  query,
  setQuery,
  groups,
}: {
  query: string;
  setQuery(value: string): void;
  groups: CommandGroup[];
}) {
  const t = useDesignT();
  const selected = useCommandState((state) => state.value);
  const previous = useRef({ selected, query });
  const replaced = useRef(false);
  useLayoutEffect(() => {
    const old = previous.current;
    if (old.query !== query) replaced.current = false;
    else if (old.selected && !groups.some((g) => g.items.some((item) => item.id === old.selected)))
      replaced.current = true;
    else if (old.selected !== selected && old.selected) replaced.current = false;
    previous.current = { selected, query };
  }, [groups, selected, query]);
  return (
    <Command.Input
      {...activationKeys}
      placeholder={t("palette.placeholder")}
      value={query}
      onValueChange={setQuery}
      onKeyDown={(e) => {
        // A navigation key confirms the replacement even when cmdk wraps to the same row.
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) replaced.current = false;
        if (e.key === "Enter" && replaced.current) {
          replaced.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    />
  );
}

/** The next-step link under the empty text or the notice: it closes the palette as it navigates. */
function PaletteAction({
  action,
  onOpenChange,
}: {
  action: { label: string; href: string };
  onOpenChange(open: boolean): void;
}) {
  const Link = useDesignLink();
  return (
    // The link (a keyboard Enter clicks it too) closes the palette as it navigates
    // biome-ignore lint/a11y/noStaticElementInteractions: the click comes from the link inside
    // biome-ignore lint/a11y/useKeyWithClickEvents: the link handles the keyboard itself
    <span className="cb-palette-empty-action" onClick={() => onOpenChange(false)}>
      <Link href={action.href} className="cb-text-link" data-part="palette-empty-action">
        {action.label}
      </Link>
    </span>
  );
}
