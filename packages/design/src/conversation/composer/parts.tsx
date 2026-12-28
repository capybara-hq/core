import { type JSX, type ReactNode, type Ref, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../controls/button";
import { Callout } from "../../display/callout";
import { Icon } from "../../icons/icon";
import { BoxScope } from "../../layout/box";
import { useDesignT } from "../../provider";
import type {
  ComposerEditorHandle,
  ComposerSegment,
  ComposerTrigger,
} from "../composer-editor/index";
import type { ComposerMenuCaret, ComposerMenuCombobox } from "../composer-menu";
import { ComposerOptions, type ComposerSelection, type ComposerUsage } from "../composer-options";
import type { ComposerPlace } from "../composer-place";
import { ComposerUsageButton, ContextMeter } from "../context-meter";
import { ModeMenu, type ModeMenuProps, nextMode } from "../mode-menu";
import {
  findTokenLikeSpans,
  removeSpans,
  type TokenLikeKind,
  type TokenLikeSpan,
} from "../token-like";
import { Picker, type PickerProps } from "./picker";

export type ComposerBoxProps = {
  /**
   * The draft (composer inline tokens spec §1): text and inline tokens in order; an invoked skill
   * is a `skill` token leading it. A draft the page sets (a restore, a quick action) replaces the
   * editor's content; echoing what `onChange` reported changes nothing.
   */
  segments: ComposerSegment[];
  onChange(segments: ComposerSegment[]): void;
  /**
   * The editor's handle: `value`, `focus`, `insertToken` (a menu pick), `replace` (one undo
   * step), `clear` (after a send) and `dismissTrigger` (the page closed its menu with Esc).
   */
  editorRef?: Ref<ComposerEditorHandle>;
  /** The open `@` / `/` trigger at the caret and its query; null when there is none. */
  onTrigger?(t: ComposerTrigger | null): void;
  /**
   * Files pasted into the text: the one route for pasted files (the page adds them to the
   * attachment strip). A drop goes to the page's `FileDrop` around the composer, never here.
   */
  onPasteFiles?(files: File[]): void;
  /**
   * Sends the draft: ↵ (no Shift, not composing, a fine pointer) and the token warning's "Send
   * anyway" (setup guides v2 spec §12.1), also while a run is going and the button is Stop.
   * A draft holding token-like text raises the warning first; the next ↵ sends.
   */
  onSubmit(): void;
  placeholder: string;
  /** Replaces the placeholder while a run is going (messages sent then reach the agent later). */
  hint?: string;
  /** The skill's argument hint: muted ghost text after a lone skill token (state `skill`). */
  skillHint?: string;
  /**
   * A send refused tokens of the draft (spec §3.4): one fail line at the top of the field, where
   * the token warning stands, "<label> can't be used: <reason>" with "Remove" (`onRemove` takes
   * the refused tokens out of the draft). The token warning, while it shows, stands in its place.
   */
  refused?: { label: string; reason: string; onRemove(): void };
  /** The attachment strip (uploads), above the text. */
  attachments?: ReactNode;
  /** The + button: the file picker, or (with `attachOpen`) the + menu (§6.16.30). */
  onAttach(): void;
  attachDisabled?: boolean;
  /**
   * The + menu is open: the + button then carries `aria-haspopup="menu"` and this as
   * `aria-expanded`. Absent: + is a plain button (the file picker).
   */
  attachOpen?: boolean;
  /**
   * The composer's menu host (§6.16.30): `node` is the open `ComposerMenu` (drawn above the frame;
   * absent while none is open), `combobox` the attributes the editor takes as its combobox, and
   * `onKeyDown` the menu's keys with where the caret stands, offered before the composer's own (a
   * `true` return stops them). Both from `useComposerMenu`.
   */
  menu?: {
    node?: ReactNode;
    combobox: ComposerMenuCombobox;
    onKeyDown(e: KeyboardEvent, caret: ComposerMenuCaret): boolean;
  };
  /**
   * The pickers. `agent` is absent on the new conversation page, whose agents row chooses the
   * agent (agent profile design §4.2). `device` sits after the agent (absent from the row with
   * `place`) and is `locked` after the first message. `effort` (only when the selected model
   * declares efforts) is never a picker of its own: its segments end the model's menu and its
   * value follows the model's on the button. `permission` without `mode` stands where the mode
   * button would; with `mode` it is not drawn.
   */
  pickers: {
    agent?: PickerProps;
    device?: PickerProps;
    permission?: PickerProps;
    model?: PickerProps;
    effort?: PickerProps;
  };
  /**
   * The top strip (§6.16.2 "Top strip"): where the conversation runs, the device then its project
   * (absent when the device offers none). Both share a tray above the field. A locked
   * value keeps its place. When the tray is present, the control row omits its device.
   */
  place?: ComposerPlace;
  /** Replaces model, effort, permission and mode together. Agent and device remain host pickers. */
  selection?: ComposerSelection;
  /** A supplied usage group replaces the percentage-only context input. */
  usage?: ComposerUsage;
  /** The reference set and catalog only: draw the medium form (600 to 840) in a wide window. */
  referenceForm?: "medium";
  /**
   * The mode menu (§6.16.3a): one button at the end of the row, after the context meter and
   * before send, holds the permission profiles, so the row draws no `pickers.permission`. Shift+Tab
   * in the text moves to the next choosable mode. On touch it is an icon button
   * in the same position, opening a sheet.
   */
  mode?: ModeMenuProps;
  /**
   * The selected agent's quick actions (`QuickActions`, §6.16.27): a `zap` button after + (and
   * the device picker), given only when the agent has some.
   */
  quickActions?: ReactNode;
  /**
   * The agent map's entry (`AgentsChip`, §6.16.29): after the quick actions and
   * before the model picker for an eligible root, including an empty map.
   */
  agents?: ReactNode;
  /**
   * The context meter: a ring after the row's flexible space, before the mode button,
   * `pct` of the context window used (0-100), `over`
   * once past the compaction threshold. Absent: no ring.
   */
  context?: { pct: number; over: boolean };
  send: { mode: "send" | "stop"; disabled?: boolean; busy?: boolean; onClick(): void };
  /** The reference set only: draw the focused frame (`:focus-within` is forced there). */
  autoFocus?: boolean;
  /**
   * `false`: the composer's inputs without the frame's box (`ComposerFrame bare`): what a plugin's
   * `conversation.composer.frame` replacement wraps in its own frame. Default `true`.
   */
  frame?: boolean;
  /**
   * A prompt suggestion (state `suggestion`): the person's likely next message after a completed
   * run. It is the placeholder while the draft is empty (no skill token either) and no `hint`
   * shows;
   * Tab (no modifier) fills the draft with it, and on a touch device a "Use suggestion" button
   * before send does.
   */
  suggestion?: {
    text: string;
    /** Esc, typing, paste or attaching ended it for this run; the caller stops passing it. */
    onDismiss(): void;
  };
  /** The reference set and catalog only: draw the suggestion's touch button with a fine pointer. */
  referenceTouch?: boolean;
};

/** The order the warning names kinds in (the vendor ones before the entropy guess). */
const TOKEN_KINDS: TokenLikeKind[] = [
  "slack-token",
  "slack-app-token",
  "github-token",
  "api-key",
  "aws-key",
  "google-key",
  "private-key",
  "jwt",
  "high-entropy",
];

/** The token-like spans in the draft's text (a token holds none). */
function tokenLikeSpans(segments: readonly ComposerSegment[]): TokenLikeSpan[] {
  return segments.flatMap((s) => (typeof s === "string" ? findTokenLikeSpans(s) : []));
}

/** The draft without its token-like text; the tokens stay. */
export function withoutTokenLike(segments: readonly ComposerSegment[]): ComposerSegment[] {
  return segments.map((s) => (typeof s === "string" ? removeSpans(s, findTokenLikeSpans(s)) : s));
}

const plainTab = (e: KeyboardEvent) =>
  e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;

const shiftTab = (e: KeyboardEvent) =>
  e.key === "Tab" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;

export function handleComposerKeyDown({
  e,
  caret,
  menu,
  suggested,
  mode,
  takeSuggestion,
  dismissSuggestion,
}: {
  e: KeyboardEvent;
  caret: ComposerMenuCaret;
  menu: ComposerBoxProps["menu"] | undefined;
  suggested: { text: string } | undefined;
  mode: ModeMenuProps | undefined;
  takeSuggestion(text: string): void;
  dismissSuggestion(): void;
}): boolean {
  // an open menu takes its keys first (↑↓ ↵ Esc ← →): its ↵ picks, it never sends
  if (menu?.onKeyDown(e, caret)) return true;
  if (suggested) {
    // Tab is taken only here (an empty draft showing a suggestion), so focus navigation is
    // unchanged everywhere else; Shift+Tab and Tab with a modifier never are.
    if (plainTab(e)) {
      takeSuggestion(suggested.text);
      return true;
    }
    if (e.key === "Escape") dismissSuggestion();
  }
  // Shift+Tab moves to the next mode (§6.16.3a); with no other mode to choose it stays focus
  // navigation
  if (mode && shiftTab(e)) {
    const next = nextMode(mode);
    if (next !== undefined) {
      mode.onPickMode(next);
      return true;
    }
  }
  return false;
}

export function renderComposerOptions({
  selectionError,
  device,
  permission,
  model,
  effort,
}: {
  selectionError: string | undefined;
  device: PickerProps | undefined;
  permission: PickerProps | undefined;
  model: PickerProps | undefined;
  effort: PickerProps | undefined;
}): ReactNode {
  if (!model && !effort && !device && !permission) return null;
  return (
    <ComposerOptions
      {...(selectionError ? { selectionError } : {})}
      {...(device ? { device } : {})}
      {...(permission ? { permission } : {})}
      {...(model ? { model } : {})}
      {...(effort ? { effort } : {})}
    />
  );
}

export function attachAriaProps(
  attachOpen: boolean | undefined,
  ariaControls: string | undefined,
): Record<string, unknown> {
  if (attachOpen === undefined) return {};
  return {
    "aria-haspopup": "menu" as const,
    "aria-expanded": attachOpen,
    // the open + menu's list (the editor's combobox controls the same one)
    ...(attachOpen && ariaControls ? { "aria-controls": ariaControls } : {}),
  };
}

/**
 * The token paste warning (setup guides v2 spec §12.1): raised by a paste holding token-like
 * text or by a send whose draft holds some; a guard against a slip, never a block. The draft is
 * scanned here in the browser only: nothing is logged or sent anywhere.
 */
export function useTokenWarning(segments: readonly ComposerSegment[]) {
  const [warn, setWarn] = useState(false);
  const spans = useMemo(() => (warn ? tokenLikeSpans(segments) : []), [warn, segments]);
  const warning = warn && spans.length > 0;
  // An edit that leaves no token-like text clears it (a paste raises it before its text arrives,
  // so only a change of the draft can clear it).
  const warnNow = useRef(warn);
  warnNow.current = warn;
  useEffect(() => {
    if (warnNow.current && tokenLikeSpans(segments).length === 0) setWarn(false);
  }, [segments]);
  /** A send: the first one with token-like text shows the warning instead; one while it shows sends. */
  const gate = (): boolean => {
    if (warning) {
      setWarn(false);
      return true;
    }
    if (tokenLikeSpans(segments).length > 0) {
      setWarn(true);
      return false;
    }
    return true;
  };
  return { spans, warning, setWarn, gate };
}

export function ComposerNotices({
  warning,
  spans,
  refused,
  selectionError,
  onRemoveTokens,
  onSendAnyway,
  onRemoveRefused,
}: {
  warning: boolean;
  spans: readonly TokenLikeSpan[];
  refused: ComposerBoxProps["refused"] | undefined;
  selectionError: string | undefined;
  onRemoveTokens(): void;
  onSendAnyway(): void;
  onRemoveRefused(): void;
}): JSX.Element {
  const t = useDesignT();
  const kinds = TOKEN_KINDS.filter((k) => spans.some((s) => s.kind === k));
  const tokenWarning = warning ? (
    <BoxScope kind="composer">
      <Callout
        tone="warn"
        actions={[
          { label: t("composer.tokenWarning.remove"), onSelect: onRemoveTokens },
          { label: t("composer.tokenWarning.sendAnyway"), onSelect: onSendAnyway },
        ]}
      >
        {t("composer.tokenWarning").replace(
          "{kinds}",
          kinds
            .map((k) => t(`composer.tokenWarning.kind.${k}`))
            .join(t("composer.tokenWarning.join")),
        )}
        {t("composer.tokenHint")}
      </Callout>
    </BoxScope>
  ) : null;
  // The refusal line (inline tokens spec §1, §3.4): the fail Callout where the token warning
  // stands; the warning, a moment's question before a send, takes the line while it shows.
  const refusal =
    refused && !warning ? (
      <BoxScope kind="composer">
        <Callout
          tone="fail"
          actions={[{ label: t("composer.refusedRemove"), onSelect: onRemoveRefused }]}
        >
          {t("composer.refused")
            .replace("{name}", () => refused.label)
            .replace("{reason}", () => refused.reason)}
        </Callout>
      </BoxScope>
    ) : null;
  return (
    <>
      {tokenWarning ?? refusal}
      {selectionError ? (
        <BoxScope kind="composer">
          <Callout tone="fail">{selectionError}</Callout>
        </BoxScope>
      ) : null}
    </>
  );
}

function ComposerUsageSlot({
  usage,
  scopeKey,
  hostContext,
}: {
  usage: ComposerUsage | undefined;
  scopeKey: string | undefined;
  hostContext: ComposerBoxProps["context"] | undefined;
}): JSX.Element | null {
  if (usage) return <ComposerUsageButton key={scopeKey} usage={usage} />;
  if (hostContext) return <ContextMeter {...hostContext} />;
  return null;
}

function ComposerModeSlot({
  mode,
  permission,
}: {
  mode: ModeMenuProps | undefined;
  permission: PickerProps | undefined;
}): JSX.Element | null {
  if (mode) {
    return (
      <span className="cb-composer-mode" data-part="composer-mode">
        <ModeMenu {...mode} named />
      </span>
    );
  }
  if (permission) {
    return (
      <span className="cb-composer-pickers" data-part="composer-permission">
        <Picker {...permission} align="end" />
      </span>
    );
  }
  return null;
}

export function ComposerBar({
  scopeKey,
  pickers,
  place,
  quickActions,
  agents,
  model,
  effort,
  separateEffort,
  options,
  usage,
  hostContext,
  mode,
  permission,
  suggested,
  showTouchSuggestion,
  onTakeSuggestion,
}: {
  scopeKey: string | undefined;
  pickers: ComposerBoxProps["pickers"];
  place: ComposerPlace | undefined;
  quickActions: ReactNode | undefined;
  agents: ReactNode | undefined;
  model: PickerProps | undefined;
  effort: PickerProps | undefined;
  separateEffort: boolean | undefined;
  options: ReactNode;
  usage: ComposerUsage | undefined;
  hostContext: ComposerBoxProps["context"] | undefined;
  mode: ModeMenuProps | undefined;
  permission: PickerProps | undefined;
  suggested: { text: string } | undefined;
  showTouchSuggestion: boolean;
  onTakeSuggestion(text: string): void;
}): JSX.Element {
  const t = useDesignT();
  return (
    <div key={scopeKey} className="cb-composer-bar" data-part="composer-bar">
      {pickers.agent ? <Picker {...pickers.agent} /> : null}
      {pickers.device && !place ? (
        <span className="cb-composer-pickers" data-part="composer-device">
          <Picker {...pickers.device} />
        </span>
      ) : null}
      {quickActions || agents ? (
        <span className="cb-composer-extras" data-part="composer-extras">
          {quickActions ?? null}
          {agents ?? null}
        </span>
      ) : null}
      {model || effort ? (
        <span className="cb-composer-pickers" data-part="composer-pickers">
          {model ? (
            <Picker
              {...model}
              titled
              searchable
              {...(effort && !separateEffort ? { effort } : {})}
            />
          ) : null}
          {effort && separateEffort ? <Picker {...effort} titled /> : null}
        </span>
      ) : null}
      {options}
      <span className="cb-grow" />
      <ComposerUsageSlot usage={usage} scopeKey={scopeKey} hostContext={hostContext} />
      <ComposerModeSlot mode={mode} permission={permission} />
      {suggested && showTouchSuggestion ? (
        <Button
          variant="ghost"
          density="dense"
          part="composer-suggestion-use"
          className="cb-composer-suggestion-use"
          aria-label={t("composer.suggestion.useNamed").replace("{text}", () => suggested.text)}
          // fills the draft without focusing it: a tap never pops the keyboard
          onClick={() => onTakeSuggestion(suggested.text)}
        >
          <Icon name="corner-down-left" size={14} />
          {t("composer.suggestion.use")}
        </Button>
      ) : null}
    </div>
  );
}
