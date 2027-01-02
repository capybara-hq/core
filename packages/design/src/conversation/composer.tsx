import { type JSX, type ReactNode, useCallback, useId, useRef } from "react";
import { IconButton } from "../controls/button";
import { Icon } from "../icons/icon";
import { useHaptics } from "../native";
import { useDesignT } from "../provider";
import { isTouchPointer } from "../shell/pointer";
import {
  attachAriaProps,
  ComposerBar,
  type ComposerBoxProps,
  ComposerNotices,
  handleComposerKeyDown,
  renderComposerOptions,
  useTokenWarning,
  withoutTokenLike,
} from "./composer/parts";
import { useStopGuard } from "./composer/stop-guard";
import { ComposerEditor, type ComposerEditorHandle } from "./composer-editor/index";
import type { ComposerMenuCaret } from "./composer-menu";
import { useComposerSelection } from "./composer-options";
import { ComposerPlaceStrip } from "./composer-place";
import { Spinner } from "./prose";
import { findTokenLikeSpans } from "./token-like";
import { useComposerSuggestion } from "./use-composer-suggestion";

export type { ComposerBoxProps } from "./composer/parts";
export {
  isShortPickerValue,
  Picker,
  type PickerItem,
  type PickerProps,
  type PickerUnavailableItem,
} from "./composer/picker";

// The composer (spec §6.16.2): the place tray above the field, the floating box that holds the token
// warning, the attachment strip, the editor (text with inline tokens, composer inline tokens spec §2)
// and the control row with the pickers and send / stop.

/**
 * The composer (§6.16.2): what stands above the box (`top`: the open composer menu and the place
 * tray), then the box itself, the field (`raised`, 1px `line`, radius `md`, `shadow-float`, padding
 * `space.2`; accent + halo on focus). In the touch form the field draws nothing and its parts join
 * the frame's grid. `bare`: the same elements and parts without the box (no padding, border, ground
 * or shadow), for a plugin's frame drawn around the composer (client extensions spec §5.3).
 */
export function ComposerFrame({
  busy,
  bare,
  place,
  form,
  top,
  children,
}: {
  /** A send or stop is in flight: `aria-busy` on the field (UI part `composer`) for plugin CSS. */
  busy?: boolean;
  bare?: boolean;
  /** The frame holds the top strip (§6.16.2): the control row takes its `place` layout. */
  place?: boolean;
  /** The reference set and catalog only: draw the medium form in a wide window. */
  form?: "medium";
  /**
   * Drawn before the field, outside its box: the open composer menu and the place strip, which
   * shares a supporting tray with the field at every width.
   */
  top?: ReactNode;
  children?: ReactNode;
}): JSX.Element {
  return (
    <div
      className="cb-composer"
      data-part="composer"
      data-frame={bare ? "bare" : undefined}
      data-place={place ? "true" : undefined}
      data-form={form}
    >
      {top}
      {/* the UI part `composer` is the box a theme styles: the field, never the tray above it */}
      <div
        className="cb-composer-field"
        data-part="composer-field"
        data-cap-part="composer"
        aria-busy={busy ? true : undefined}
      >
        {children}
      </div>
    </div>
  );
}

function ComposerSendButton({
  send,
  onSendClick,
}: {
  send: ComposerBoxProps["send"];
  onSendClick(): void;
}): JSX.Element {
  const t = useDesignT();
  const { sent, canStop } = useStopGuard(send.mode === "stop");
  if (send.mode === "stop") {
    return (
      <IconButton
        className="cb-stop"
        part="stop"
        data-cap-part="button composer.send"
        variant="ghost"
        label={t("composer.stop")}
        icon={<Icon name="square" size={14} />}
        disabled={send.busy}
        aria-busy={send.busy ? true : undefined}
        onKeyDown={(e) => {
          if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
        }}
        onClick={(e) => {
          if (canStop(e.detail)) send.onClick();
        }}
      />
    );
  }
  return (
    <IconButton
      className="cb-send"
      part="send"
      data-cap-part="button composer.send"
      variant="ghost"
      label={t("composer.send")}
      icon={
        send.busy ? (
          <span aria-hidden="true">
            <Spinner size={16} />
          </span>
        ) : (
          <Icon name="arrow-up" size={16} />
        )
      }
      disabled={send.disabled || send.busy}
      aria-busy={send.busy ? true : undefined}
      onClick={(e) => {
        sent(e.detail);
        onSendClick();
      }}
    />
  );
}

/**
 * The composer (§6.16.2): the frame, the attachment strip, the editor (text with inline tokens,
 * grows to 8 lines then scrolls) and one control row, the same with or without `place`: + ·
 * agent · device (without `place`) · quick actions · agents chip · model (with the effort) ·
 * flexible space · context meter · mode · send / stop. In the touch form (`MOBILE_SIZE_QUERY`)
 * the model and effort share an options trigger in the same row. Quick actions and
 * the agents chip move to a secondary row inside the field.
 */
export function ComposerBox({
  segments,
  onChange,
  editorRef,
  onTrigger,
  onPasteFiles,
  onSubmit,
  placeholder,
  hint,
  skillHint,
  refused,
  attachments,
  onAttach,
  attachDisabled,
  attachOpen,
  menu,
  pickers,
  selection,
  usage,
  mode: hostMode,
  quickActions,
  agents,
  context: hostContext,
  send,
  autoFocus,
  suggestion,
  referenceTouch,
  place,
  referenceForm,
  frame = true,
}: ComposerBoxProps): JSX.Element {
  const t = useDesignT();
  const controlled = useComposerSelection(selection);
  const model = selection ? controlled.model : pickers.model;
  const effort = selection ? controlled.effort : pickers.effort;
  const mode = selection ? controlled.mode : hostMode;
  // A locked model still leaves an independently selectable effort reachable.
  const separateEffort = !model || Boolean(selection && (model.locked || effort?.locked));
  const permission = selection || mode ? undefined : pickers.permission;
  const device = place ? undefined : pickers.device;
  // The prompt suggestion shows only over an empty, idle draft (a skill token is not empty).
  const { touch, suggested, handlers, dismissSuggestion } = useComposerSuggestion(
    suggestion,
    segments.length === 0 && !hint,
  );
  const { spans, warning, setWarn, gate } = useTokenWarning(segments);
  const id = useId();
  const suggestionHintId = `${id}-suggestion`;
  const inner = useRef<ComposerEditorHandle | null>(null);
  // the caller's ref and ours on the same editor
  const setRef = useCallback(
    (handle: ComposerEditorHandle | null) => {
      inner.current = handle;
      if (typeof editorRef === "function") editorRef(handle);
      else if (editorRef) (editorRef as { current: ComposerEditorHandle | null }).current = handle;
    },
    [editorRef],
  );
  /**
   * Fills the draft with the suggestion (one undo step) and ends it for this run. The caret goes
   * to the end only while the editor has the focus (Tab); the touch button never focuses it.
   */
  const takeSuggestion = (text: string) => {
    inner.current?.replace([text]);
    dismissSuggestion();
  };
  const keyDown = (e: KeyboardEvent, caret: ComposerMenuCaret): boolean =>
    handleComposerKeyDown({
      e,
      caret,
      menu,
      suggested,
      mode,
      takeSuggestion,
      dismissSuggestion,
    });
  const refocusText = () => {
    // a tap on a touch device never pops the keyboard
    if (!isTouchPointer()) inner.current?.focus();
  };
  // a send plays the `light` haptic (a native shell's)
  const haptics = useHaptics();
  // The settings chip (the touch form): "<model> · <effort>", the device only without the top
  // strip, the permission only without the mode button.
  const options = renderComposerOptions({
    selectionError: controlled.error,
    device,
    permission,
    model,
    effort,
  });
  return (
    <ComposerFrame
      busy={send.busy === true}
      bare={!frame}
      place={place !== undefined}
      {...(referenceForm ? { form: referenceForm } : {})}
      top={
        <>
          {menu?.node ?? null}
          {place ? <ComposerPlaceStrip {...place} /> : null}
        </>
      }
    >
      <ComposerNotices
        warning={warning}
        spans={spans}
        refused={refused}
        selectionError={controlled.error}
        onRemoveTokens={() => {
          setWarn(false);
          inner.current?.replace(withoutTokenLike(segments));
          refocusText();
        }}
        onSendAnyway={() => {
          setWarn(false);
          haptics("light");
          onSubmit();
        }}
        onRemoveRefused={() => {
          refused?.onRemove();
          refocusText();
        }}
      />
      {attachments}
      <div
        {...handlers}
        className="cb-composer-box"
        data-part="composer-box"
        data-cap-part="composer.box"
      >
        <ComposerEditor
          ref={setRef}
          segments={segments}
          onChange={(next) => {
            onChange(next);
            // any edit that leaves text ends the suggestion for this run
            if (next.length > 0) dismissSuggestion();
          }}
          placeholder={suggested ? suggested.text : (hint ?? placeholder)}
          {...(skillHint ? { hint: skillHint } : {})}
          {...(onTrigger ? { onTrigger } : {})}
          onKeyDown={keyDown}
          onPasteFiles={(files) => {
            // a pasted file counts as typing (it changes no text)
            if (suggested) dismissSuggestion();
            onPasteFiles?.(files);
          }}
          onPasteText={(text) => {
            if (findTokenLikeSpans(text).length > 0) setWarn(true);
            if (suggested) dismissSuggestion();
          }}
          onSubmit={() => {
            if (gate()) onSubmit();
          }}
          {...(menu ? { combobox: menu.combobox } : {})}
          {...(suggested ? { describedBy: suggestionHintId, suggestion: true } : {})}
          {...(autoFocus ? { autoFocus } : {})}
          {...(referenceForm ? { referenceForm } : {})}
        />
        {suggested ? (
          <span id={suggestionHintId} className="cb-sr-only" data-part="composer-suggestion-hint">
            {t("composer.suggestion.hint")}
          </span>
        ) : null}
        <IconButton
          label={t("composer.attach")}
          className="cb-composer-attach"
          icon={<Icon name="plus" size={16} />}
          disabled={attachDisabled}
          {...attachAriaProps(attachOpen, menu?.combobox["aria-controls"])}
          onClick={() => {
            // attaching a file counts as typing
            if (suggested) dismissSuggestion();
            onAttach();
          }}
        />
        <ComposerBar
          scopeKey={selection?.scopeKey}
          pickers={pickers}
          place={place}
          quickActions={quickActions}
          agents={agents}
          model={model}
          effort={effort}
          separateEffort={separateEffort}
          options={options}
          usage={usage}
          hostContext={hostContext}
          mode={mode}
          permission={permission}
          suggested={suggested}
          showTouchSuggestion={Boolean(touch || referenceTouch)}
          onTakeSuggestion={takeSuggestion}
        />
        <ComposerSendButton
          send={send}
          onSendClick={() => {
            if (!gate()) return;
            haptics("light");
            send.onClick();
          }}
        />
      </div>
    </ComposerFrame>
  );
}
