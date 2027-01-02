import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import {
  $addUpdateTag,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isNodeSelection,
  $isRangeSelection,
  $isTextNode,
  CLEAR_HISTORY_COMMAND,
  HISTORY_MERGE_TAG,
  HISTORY_PUSH_TAG,
  type LexicalEditor,
  SKIP_DOM_SELECTION_TAG,
} from "lexical";
import {
  type ForwardRefExoticComponent,
  forwardRef,
  type Ref,
  type RefAttributes,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { activationKeys } from "../../controls/activation";
import { useDesignT } from "../../provider";
import { useMobileSizes } from "../../shell/touch";
import { useHydrated } from "../../shell/use-media-query";
import type { ComposerMenuCaret, ComposerMenuCombobox } from "../composer-menu";
import {
  $replaceSelectedTokens,
  type ComposerCommandProps,
  type ComposerTrigger,
  PROGRAMMATIC_TAG,
  registerComposerCommands,
} from "./commands";
import { followDraftEnd } from "./follow-end";
import {
  $plainWithCaret,
  $readSegments,
  $writeSegments,
  type ComposerSegment,
  type ComposerTokenData,
  normalizeSegments,
  sameSegments,
  stripPastedText,
} from "./segments";
import { InlineToken } from "./token";
import { $createTokenNode, $isTokenNode, TokenNode } from "./token-node";

// The composer's text box on Lexical (composer inline tokens spec §2): plain text with inline
// tokens, one paragraph with line breaks. The Lexical editor stays inside this module; the page
// passes and receives segments.

/** What the page holds on to: the draft, focus, a token pick, a replace, a clear. */
export type ComposerEditorHandle = {
  value(): ComposerSegment[];
  focus(): void;
  /**
   * Inserts a token at the caret (one undo step), a space after it, the caret after the space.
   * `replaceQuery`: the typed trigger and query (`length` characters before the caret) go first.
   */
  insertToken(t: ComposerTokenData, replaceQuery?: { trigger: "@" | "/"; length: number }): void;
  /** Replaces the draft (one undo step), the caret at its end. */
  replace(segments: ComposerSegment[]): void;
  /**
   * Inserts plain text at the caret (one undo step; at the end without a caret), cleaned as a
   * paste is: a rendered connector prompt where its `/` stood.
   */
  insertText(text: string): void;
  /** Empties the draft and its undo history (after a send). */
  clear(): void;
  /**
   * The page closed its menu (Esc): the open trigger closes and is not reported again until a
   * new trigger character is typed.
   */
  dismissTrigger(): void;
  /**
   * Types `trigger` at the caret as a keystroke would (a space first when the character before
   * it is not whitespace), so its menu opens and what is typed next is its query: the + menu's
   * rows that open `@` or `/`.
   */
  openTrigger(trigger: "@" | "/"): void;
  /**
   * Replaces the `length` characters before the caret (the open trigger's query) with `query`,
   * the trigger staying open: the `@` menu's drill into a connector's resources (an empty query)
   * and the compact sheet's search field. A `length` that covers the trigger too removes it, and
   * its menu closes (a pick that inserts no token).
   */
  setTriggerQuery(length: number, query: string): void;
};

export type ComposerEditorProps = {
  segments: ComposerSegment[];
  onChange(segments: ComposerSegment[]): void;
  placeholder: string;
  /** Ghost text after a lone skill token (the skill's argument hint). */
  hint?: string;
  /** The open trigger at the caret; null when there is none. */
  onTrigger?(t: ComposerTrigger | null): void;
  /**
   * The menu's keys, offered first with where the caret stands (`useComposerMenu().onKeyDown`
   * takes both); `true` stops the editor's own handling. Never called during an IME composition.
   */
  onKeyDown?(e: KeyboardEvent, caret: ComposerMenuCaret): boolean;
  onPasteFiles?(files: File[]): void;
  /** The raw pasted text (the token warning's hook). */
  onPasteText?(text: string): void;
  /** ↵ without Shift, not composing, with a fine pointer. */
  onSubmit(): void;
  /** The combobox attributes while the page hosts a menu (`useComposerMenu().combobox`). */
  combobox?: ComposerMenuCombobox;
  autoFocus?: boolean;
  disabled?: boolean;
  /** The id of an element that further describes the text box (the suggestion's Tab hint). */
  describedBy?: string;
  /**
   * The placeholder is a prompt suggestion (§6.16.2 state `suggestion`): one line cut with an
   * ellipsis on a phone.
   */
  suggestion?: boolean;
  /** The reference set and catalog only: draw the medium or compact form in a wide window. */
  referenceForm?: "medium" | "compact";
};

/** The ghost line's parts: the lone skill token and the whitespace after it, or nothing. */
function ghostOf(segments: ComposerSegment[]): { token: ComposerTokenData; space: string } | null {
  const [first, second, ...rest] = segments;
  if (first === undefined || typeof first === "string" || first.kind !== "skill") return null;
  if (rest.length > 0) return null;
  if (second === undefined) return { token: first, space: "" };
  if (typeof second === "string" && /^[^\S\n]*$/.test(second))
    return { token: first, space: second };
  return null;
}

/** Programmatic updates move the DOM caret only while the editor has the focus (no keyboard pops up). */
function $programmatic(editor: LexicalEditor): void {
  $addUpdateTag(HISTORY_PUSH_TAG);
  $addUpdateTag(PROGRAMMATIC_TAG);
  const root = editor.getRootElement();
  if (root === null || !root.contains(root.ownerDocument.activeElement)) {
    $addUpdateTag(SKIP_DOM_SELECTION_TAG);
  }
}

function Bridge({
  props,
  handle,
  setShown,
}: {
  props: ComposerEditorProps;
  handle: Ref<ComposerEditorHandle>;
  setShown(s: ComposerSegment[]): void;
}): null {
  const [editor] = useLexicalComposerContext();
  const touch = useMobileSizes();
  useEffect(() => {
    if (!touch || typeof ResizeObserver === "undefined") return;
    const root = editor.getRootElement();
    if (root) return followDraftEnd(root);
  }, [editor, touch]);
  const latest = useRef(props);
  latest.current = props;
  const emitted = useRef<ComposerSegment[]>(normalizeSegments(props.segments));
  const dismiss = useRef<() => void>(() => {});

  useEffect(() => {
    const commandProps = (): ComposerCommandProps => latest.current;
    const commands = registerComposerCommands(editor, commandProps);
    dismiss.current = commands.dismissTrigger;
    const offChange = editor.registerUpdateListener(({ editorState }) => {
      const next = editorState.read($readSegments);
      if (JSON.stringify(next) === JSON.stringify(emitted.current)) return;
      const changed = !sameSegments(next, emitted.current);
      emitted.current = next;
      setShown(next);
      // only text or tokens moving make a new draft; redrawn token data is the page's own
      if (changed) latest.current.onChange(next);
    });
    return () => {
      commands.dispose();
      offChange();
    };
  }, [editor, setShown]);

  // A draft the page sets (a restore, a quick action) replaces the editor's content; a page that
  // only echoes what the editor reported changes nothing, and one that only redraws tokens (a
  // label fetched later, a refusal mark) patches them in place: no caret move, no undo step.
  const incoming = JSON.stringify(normalizeSegments(props.segments));
  useEffect(() => {
    const next = JSON.parse(incoming) as ComposerSegment[];
    if (JSON.stringify(next) === JSON.stringify(emitted.current)) return;
    if (sameSegments(next, emitted.current)) {
      emitted.current = next;
      setShown(next);
      const data = next.filter((x): x is ComposerTokenData => typeof x !== "string");
      editor.update(
        () => {
          $addUpdateTag(PROGRAMMATIC_TAG);
          $addUpdateTag(HISTORY_MERGE_TAG);
          $addUpdateTag(SKIP_DOM_SELECTION_TAG);
          let i = 0;
          for (const block of $getRoot().getChildren()) {
            if (!$isElementNode(block)) continue;
            for (const node of block.getChildren()) {
              if (!$isTokenNode(node)) continue;
              const token = data[i++];
              if (token) node.setToken(token);
            }
          }
        },
        { discrete: true },
      );
      return;
    }
    emitted.current = next;
    setShown(next);
    editor.update(
      () => {
        $programmatic(editor);
        $writeSegments(next);
      },
      { discrete: true },
    );
  }, [editor, incoming, setShown]);

  useEffect(() => {
    editor.setEditable(props.disabled !== true);
  }, [editor, props.disabled]);

  useEffect(() => {
    if (latest.current.autoFocus) editor.focus();
  }, [editor]);

  useImperativeHandle(
    handle,
    () => ({
      value: () => editor.getEditorState().read($readSegments),
      focus: () => {
        editor.focus();
        // the DOM selection Lexical sets focuses the text in a browser, not everywhere (jsdom)
        const root = editor.getRootElement();
        if (root !== null && !root.contains(root.ownerDocument.activeElement)) {
          root.focus({ preventScroll: true });
        }
      },
      insertToken: (t, replaceQuery) => {
        editor.update(
          () => {
            $programmatic(editor);
            // a selected token gives its place to the pick
            let selection = $isNodeSelection($getSelection())
              ? $replaceSelectedTokens()
              : $getSelection();
            if (!$isRangeSelection(selection)) {
              $getRoot().selectEnd();
              selection = $getSelection();
            }
            if (!$isRangeSelection(selection)) return;
            if (!selection.isCollapsed()) selection.removeText();
            if (replaceQuery && replaceQuery.length > 0) {
              const anchor = selection.anchor;
              const node = anchor.getNode();
              if ($isTextNode(node) && anchor.offset >= replaceQuery.length) {
                node.spliceText(anchor.offset - replaceQuery.length, replaceQuery.length, "", true);
              } else {
                for (let i = 0; i < replaceQuery.length; i++) selection.deleteCharacter(true);
              }
              selection = $getSelection();
              if (!$isRangeSelection(selection)) return;
            }
            const token = $createTokenNode(t);
            selection.insertNodes([token]);
            const next = token.getNextSibling();
            if ($isTextNode(next) && /^\s/.test(next.getTextContent())) next.select(1, 1);
            else {
              const space = $createTextNode(" ");
              token.insertAfter(space);
              space.select(1, 1);
            }
          },
          { discrete: true },
        );
      },
      replace: (segments) => {
        editor.update(
          () => {
            $programmatic(editor);
            $writeSegments(segments);
          },
          { discrete: true },
        );
      },
      insertText: (text) => {
        const clean = stripPastedText(text);
        if (clean === "") return;
        editor.update(
          () => {
            $programmatic(editor);
            let selection = $isNodeSelection($getSelection())
              ? $replaceSelectedTokens()
              : $getSelection();
            if (!$isRangeSelection(selection)) {
              $getRoot().selectEnd();
              selection = $getSelection();
            }
            if ($isRangeSelection(selection)) selection.insertRawText(clean);
          },
          { discrete: true },
        );
      },
      clear: () => {
        editor.update(
          () => {
            $programmatic(editor);
            $writeSegments([]);
          },
          { discrete: true },
        );
        editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      },
      dismissTrigger: () => dismiss.current(),
      openTrigger: (trigger) => {
        const before = editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
          const { text, caret } = $plainWithCaret(selection);
          return caret === null || caret === 0 ? "" : (text[caret - 1] ?? "");
        });
        // a space first, as its own update: the trigger must be the one character typed
        if (before === null || (before !== "" && !/\s/.test(before))) {
          editor.update(
            () => {
              $programmatic(editor);
              let selection = $getSelection();
              if (!$isRangeSelection(selection)) {
                $getRoot().selectEnd();
                selection = $getSelection();
              }
              if (!$isRangeSelection(selection)) return;
              if (!selection.isCollapsed()) selection.removeText();
              const { text, caret } = $plainWithCaret(selection);
              const c = caret === null || caret === 0 ? "" : (text[caret - 1] ?? "");
              if (c !== "" && !/\s/.test(c)) selection.insertText(" ");
            },
            { discrete: true },
          );
        }
        // no programmatic tag: the trigger listener reads it as typed
        editor.update(
          () => {
            $addUpdateTag(HISTORY_PUSH_TAG);
            const selection = $getSelection();
            if ($isRangeSelection(selection)) selection.insertText(trigger);
            else $getRoot().selectEnd().insertText(trigger);
          },
          { discrete: true },
        );
      },
      setTriggerQuery: (length, query) => {
        editor.update(
          () => {
            $programmatic(editor);
            const selection = $getSelection();
            if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
            const anchor = selection.anchor;
            const node = anchor.getNode();
            if (length > 0) {
              if ($isTextNode(node) && anchor.offset >= length) {
                node.spliceText(anchor.offset - length, length, "", true);
              } else {
                for (let i = 0; i < length; i++) selection.deleteCharacter(true);
              }
            }
            const now = $getSelection();
            if (query !== "" && $isRangeSelection(now)) now.insertText(query);
          },
          { discrete: true },
        );
      },
    }),
    [editor],
  );
  return null;
}

/**
 * The composer's editor (composer inline tokens spec §2): plain text with inline tokens (§1),
 * one line when empty growing to 8 lines, then scrolling. ↵ sends (a line break with Shift, and
 * on a touch device), paste and copy are plain text, a token is deleted, selected and undone as
 * one unit, and nothing reacts during an IME composition. `role="textbox"`, or `combobox`
 * while the suggestions are open, without replacing the editable node.
 */
export const ComposerEditor: ForwardRefExoticComponent<
  ComposerEditorProps & RefAttributes<ComposerEditorHandle>
> = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(props, ref) {
  const t = useDesignT();
  const id = useId();
  const [shown, setShown] = useState<ComposerSegment[]>(() => normalizeSegments(props.segments));
  const [initial] = useState(() => normalizeSegments(props.segments));
  const hydrated = useHydrated();
  // Lexical may read the empty committed state before its initial draft is committed.
  const showPlaceholder = initial.length === 0 || hydrated;
  const ghost = props.hint ? ghostOf(shown) : null;
  const hintId = `${id}-hint`;
  const menu = props.combobox?.["aria-expanded"] ? props.combobox : undefined;
  const placeholder = () =>
    showPlaceholder ? (
      <div className="cb-composer-editor-placeholder" aria-hidden="true">
        {props.placeholder}
      </div>
    ) : null;
  const describedBy = [ghost ? hintId : undefined, props.describedBy].filter(Boolean).join(" ");
  return (
    <LexicalComposer
      initialConfig={{
        namespace: "cap-composer",
        nodes: [TokenNode],
        theme: { paragraph: "cb-composer-editor-paragraph" },
        // A browser edit before Lexical attaches would be lost when it binds the draft.
        editable: hydrated && props.disabled !== true,
        editorState: () => {
          $writeSegments(initial, false);
        },
        onError: (error: Error) => {
          throw error;
        },
      }}
    >
      <div
        className="cb-composer-editor"
        data-part="composer-editor"
        data-form={props.referenceForm}
        data-suggestion={props.suggestion ? "true" : undefined}
      >
        <PlainTextPlugin
          contentEditable={
            <ContentEditable
              {...activationKeys}
              className="cb-composer-input"
              data-part="composer-input"
              {...(menu ?? {
                role: "textbox",
                ariaMultiline: true,
                "aria-placeholder": props.placeholder,
                placeholder,
              })}
              ariaLabel={t("composer.message")}
              autoCapitalize="sentences"
              autoCorrect="on"
              {...(describedBy ? { ariaDescribedBy: describedBy } : {})}
            />
          }
          // Keep the visual hint in an empty editor without attaching textbox attributes to a combobox.
          placeholder={menu ? placeholder : null}
          ErrorBoundary={LexicalErrorBoundary}
        />
        {ghost ? (
          <div className="cb-composer-editor-ghost" aria-hidden="true">
            <InlineToken token={ghost.token} hidden />
            {ghost.space}
            <span id={hintId} className="cb-composer-editor-hint">
              {props.hint}
            </span>
          </div>
        ) : null}
        <HistoryPlugin />
        <Bridge props={props} handle={ref} setShown={setShown} />
      </div>
    </LexicalComposer>
  );
});

export type { ComposerTrigger };
