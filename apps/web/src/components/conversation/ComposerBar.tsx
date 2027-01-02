"use client";

import {
  AttachmentStrip,
  ComposerBox,
  type ComposerEditorHandle,
  ComposerMenu,
  type ComposerPlace,
  type ComposerSegment,
  type ComposerSelection,
  type ComposerTokenData,
  type ComposerUsage,
  ConfirmDialog,
  FileDrop,
  isTouchPointer,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  type ChangeEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ConnectorPrompt } from "../../lib/connectors";
import { focusWhenPossible } from "../../lib/deferred-focus";
import { readDirectDraft, saveDirectDraft } from "../../lib/direct-draft";
import { invocableSkillsQuery } from "../../lib/query/conversation";
import type { InvocableSkill } from "../../lib/skills";
import type { PromptSuggestion } from "../../lib/stream";
import { acceptAttribute } from "../../lib/uploads";
import { useErrorMessage } from "../../lib/use-error-message";
import { useConnectConnector } from "../ConnectCard";
import { useRunStateValue } from "../client-ext/run-state";
import { ExtensionSlot } from "../extension-ui/ExtensionSlot";
import { useDraftFiles } from "../use-draft-files";
import {
  applyRefusalMarks,
  buildAttachmentStripItems,
  COMPOSER_INPUT,
  type ComposerControl,
  type ComposerDraft,
  type ComposerMessage,
  composerMessageParts,
  distinctTokens,
  isDraftEmpty,
  isToken,
  MAX_TOKENS,
  type RefusedToken,
  resolveComposerHint,
  resolveCurrentSkill,
  tokenCount,
  withoutTokens,
} from "./composer/draft";
import type { MenuState } from "./composer/menu-builders";
import { PromptArgsDialog } from "./composer/PromptArgsDialog";
import { useComposerMenus } from "./composer/use-composer-menus";
import { useComposerSubmit } from "./composer/use-composer-submit";
import { useObjectUrls } from "./composer/use-object-urls";
import { MAX_PROJECT_FILES, ProjectFilesPicker } from "./ProjectFilesPicker";
import type { SendResult } from "./useConversation";

export {
  type ComposerControl,
  type ComposerDraft,
  type ComposerMessage,
  composerMessageParts,
  draftKey,
  newClientMessageId,
  promptCommand,
  type RefusedToken,
  refusedTokens,
} from "./composer/draft";

/**
 * The composer (spec §5.2, §6.16.2): the editor (text with inline tokens), the attachment strip
 * (uploads), the pickers and send / stop.
 *
 * Keys: ↵ and ⌘↵ / Ctrl+↵ send; while a run is going the message is an interjection the run takes
 * in at its next step (run input spec 2026-11-07 D1, D2; there is no queue); Shift+↵ is a newline;
 * nothing happens while an IME is composing (the editor holds its triggers and ↵).
 *
 * Carried over from the old composer: each draft keeps one `clientMessageId` until it is sent or
 * changed (the kernel dedupes retries; {@link draftKey}); uploads come from +, drop or paste,
 * upload at once and block sending while uploading or failed; a send that fails keeps the draft.
 *
 * Tokens (composer inline tokens spec): everything picked through `/` or `@` is an inline token
 * where it was typed: a skill, a connector, a connector resource, a library file, a conversation;
 * + → Project files inserts project file tokens at the caret. Uploads stay cards in the strip. The
 * message goes out as `text` with one U+FFFC per token and the `tokens` in order; the skill token
 * leaves the text as `skill` (at most one per message). A refusal marks the tokens it names and
 * shows the Remove line.
 *
 * Menus (composer menus spec §1–§4, inline tokens §4): one `ComposerMenu` anchored to the
 * composer, the editor its combobox. + lists what can be added or used (upload, the file library,
 * project files, skills, the agent's connectors); `/` at the start or after whitespace lists the
 * agent's skills and the connectors' prompts, and the commands when the `/` is the whole draft;
 * `@` lists the agent's connectors (→ opens one's resources), the library's files and the
 * sender's conversations. The trigger stays in the text and what follows it is the query; a pick
 * replaces both with its token, Esc closes and keeps the text.
 *
 * A draft typed as `/name args` that names a listed skill is sent as its invocation; anything
 * else as text (a typed one the kernel refuses as an unknown skill, `skill.not_invocable`
 * `not_found`, from a stale list, is resent as text; any other refusal keeps the draft and shows
 * why). The list is read for `agentId` (with `conversationId` once the conversation exists, so
 * its trial drafts apply) when the menu opens or a typed `/name` is sent.
 */
export function ComposerBar({
  orgId,
  agentId,
  skillsHref,
  conversationId,
  running,
  delivering = false,
  waiting,
  stop,
  onSend,
  confirmLocalMode,
  selection,
  place,
  quickActions,
  agents,
  usage,
  placeholder,
  sendDisabled,
  suspended,
  draftStorageKey,
  initialDraft,
  onBlocked,
  onCompact,
  compactBusy,
  control,
  suggestion,
  project: binding,
  projectBlocked,
  textOnly,
}: {
  orgId: string;
  /** The conversation's agent (the `/` menu lists its skills); undefined while loading. */
  agentId?: string | undefined;
  /**
   * The agent's skills section, for someone who can edit the agent: the `/` menu with nothing to
   * invoke links it (spec §5 rule 11: an org skill must be selected on the agent). Undefined for
   * someone who cannot edit it (the menu only explains).
   */
  skillsHref?: string | undefined;
  /** The conversation, once it exists and is the caller's (its trial drafts apply). */
  conversationId?: string | undefined;
  /** A run is going (or waiting for a person): ↵ interjects, the hint says so, send becomes stop. */
  running: boolean;
  /** An idle cloud conversation is submitting or waiting for its run. Enter still sends a new draft. */
  delivering?: boolean;
  /**
   * The run waits for a person (`composerWait`): `"skip"`, a question the viewer can skip by
   * sending a message; `"hold"`, anything else (a message is taken in once the wait ends). The
   * hint says which; sending stays possible either way.
   */
  waiting?: "skip" | "hold" | null | undefined;
  stop?: { onStop(): void; stopping: boolean };
  onSend(m: ComposerMessage): Promise<SendResult>;
  /** Review an archived mode before taking the draft. Cancellation leaves it untouched. */
  confirmLocalMode?: (() => Promise<number | undefined>) | undefined;
  selection: ComposerSelection;
  /**
   * The top strip (composer menus spec §6, §7): the device, then its project (absent when the
   * device offers none); both locked on an existing conversation. Absent without a device choice.
   */
  place?: ComposerPlace | undefined;
  /** The selected agent's quick actions (`QuickActions`), after + in the control row. */
  quickActions?: ReactNode;
  /** The agent map's entry (`AgentsChip`, AC3), after the quick actions; a conversation's only. */
  agents?: ReactNode;
  usage?: ComposerUsage;
  placeholder: string;
  /** Nothing can be sent yet (a new conversation whose agent, or a thread, is still loading). */
  sendDisabled?: boolean;
  /** Keep the draft mounted while the deployment suspends direct chat. */
  suspended?: boolean | undefined;
  draftStorageKey?: string | undefined;
  /** A failed send's draft to start from (read at mount). */
  initialDraft?: ComposerDraft | undefined;
  /** ↵ with a draft while `sendDisabled` (the caller says why; the draft stays). */
  onBlocked?(): void;
  /**
   * The conversation can be compacted (context compaction spec §4.10): enables the built-in
   * `/compact` command and its `/` menu entry. Absent while there is no conversation to compact
   * (a new conversation, a sub-agent's) and for an eval conversation (never shown here).
   */
  onCompact?(): Promise<void>;
  /** Keep the slash command reserved while its endpoint is busy. */
  compactBusy?: boolean;
  /** Filled with {@link ComposerControl} while this composer is mounted. */
  control?: Ref<ComposerControl>;
  /**
   * The prompt suggestion to offer (prompt suggestions spec §5), already past the reader's rule; a
   * root conversation's only (never the new conversation page or a sub-agent's composer). Once
   * dismissed it stays away for that run.
   */
  suggestion?: Pick<PromptSuggestion, "runId" | "text"> | undefined;
  /**
   * Keep the owner's draft binding while blocked. Only a different binding drops its tokens.
   */
  project?: { deviceId: string; name: string; path: string } | undefined;
  projectBlocked?: boolean;
  /**
   * The conversation takes text only (a local agent's, external conversations): the + button is
   * disabled, pasted and dropped files are not taken, and `/` and `@` stay plain text.
   */
  textOnly?: boolean;
}) {
  const t = useTranslations("chat");
  const te = useTranslations("errors");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  /** The draft: text runs and tokens, the skill token among them. */
  const [segments, setSegments] = useState<ComposerSegment[]>(initialDraft?.segments ?? []);
  const segmentsNow = useRef(segments);
  segmentsNow.current = segments;
  /** The skill picked last, as listed (its argument hint); the skill token names it by id. */
  const [pickedSkill, setPickedSkill] = useState<InvocableSkill | null>(
    initialDraft?.skill ?? null,
  );
  /** The tokens the last send was refused for (composer inline tokens spec §3.4). */
  const [refused, setRefused] = useState<RefusedToken[]>(initialDraft?.refused ?? []);
  const editor = useRef<ComposerEditorHandle | null>(null);
  const [pickingFiles, setPickingFiles] = useState(false);
  /** The device cannot list its project files: the + row shows why, disabled. */
  const [listUnsupported, setListUnsupported] = useState<string | null>(null);
  const project = projectBlocked ? undefined : binding;
  /** The agent's invocable skills (read again when the menu opens once they are stale). */
  const skillsQ = invocableSkillsQuery(orgId, agentId ?? "", conversationId, project);
  // Read when the menu opens or a typed `/name` is sent (`loadSkills`), or prefetched with the page.
  const skills = useQuery({ ...skillsQ, enabled: false }).data;
  const drafts = useDraftFiles(orgId, initialDraft?.files);
  const { files, addLibrary } = drafts;
  const previews = useObjectUrls(files);
  const fileInput = useRef<HTMLInputElement>(null);
  /** The run whose suggestion was dismissed (Esc, Tab, an edit, a file): it sticks for that run. */
  const [dismissedRun, setDismissedRun] = useState<string | null>(null);
  const offered = suggestion !== undefined && suggestion.runId !== dismissedRun ? suggestion : null;
  const offeredRun = useRef<string | null>(null);
  offeredRun.current = offered?.runId ?? null;
  const dismissSuggestion = useCallback(() => {
    const run = offeredRun.current;
    if (run !== null) setDismissedRun(run);
  }, []);
  /** Files attached any way (a drop, a paste, the picker) count as typing. */
  const addFiles = (list: File[]) => {
    dismissSuggestion();
    // library file tokens count toward the per-message file cap
    drafts.add(list, distinctTokens(segmentsNow.current, "file"));
  };

  const [menu, setMenu] = useState<MenuState | null>(null);
  const { connect } = useConnectConnector(orgId);
  const [confirmConnection, setConfirmConnection] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [argsFor, setArgsFor] = useState<ConnectorPrompt | null>(null);
  // Results from a previous scope cannot insert text into the current draft.
  const projectKey = JSON.stringify([binding?.deviceId, binding?.name, binding?.path]);
  const menuKey = JSON.stringify([selection.scopeKey, project && projectKey]);
  const [menuScope, setMenuScope] = useState({ key: menuKey });
  const liveScope = useRef(menuScope);
  useLayoutEffect(() => {
    liveScope.current = menuScope;
  }, [menuScope]);
  if (menuScope.key !== menuKey) {
    setMenuScope({ key: menuKey });
    setPickingFiles(false);
    setMenu(null);
    setArgsFor(null);
    setConfirmConnection(null);
  }

  /** The draft's skill token (at most one counts), and the skill it names as listed. */
  const skillToken = segments.find((s): s is ComposerTokenData => isToken(s) && s.kind === "skill");
  const skill = resolveCurrentSkill(skillToken, pickedSkill, skills);

  /** Replaces the draft (the editor follows: a restore, a removal). */
  const putSegments = useCallback(
    (next: ComposerSegment[]) => {
      segmentsNow.current = next;
      setSegments(next);
      if (draftStorageKey) saveDirectDraft(draftStorageKey, next);
    },
    [draftStorageKey],
  );

  // The conversation is keyed by owner, organization and thread. Its row may
  // arrive after hydration. Never overwrite typing that beat that response.
  useLayoutEffect(() => {
    if (!draftStorageKey) return;
    if (segmentsNow.current.length > 0) {
      saveDirectDraft(draftStorageKey, segmentsNow.current);
      return;
    }
    const saved = readDirectDraft(draftStorageKey);
    if (saved.length) {
      segmentsNow.current = saved;
      setSegments(saved);
    }
  }, [draftStorageKey]);

  const projectAt = useRef(projectKey);
  useEffect(() => {
    if (projectAt.current === projectKey) return;
    projectAt.current = projectKey;
    const projectSkill = pickedSkill?.source === "project";
    const drop = (x: ComposerTokenData) =>
      x.kind === "projectFile" || (projectSkill && x.kind === "skill");
    if (segmentsNow.current.some((s) => isToken(s) && drop(s)))
      putSegments(withoutTokens(segmentsNow.current, drop));
    if (projectSkill) setPickedSkill(null);
    setListUnsupported(null);
  }, [projectKey, pickedSkill, putSegments]);

  // A new agent (a new conversation's picker) has other skills: the skill token goes.
  // (a change, not the mount: a given-back draft keeps its token)
  const agentAt = useRef(agentId);
  useEffect(() => {
    if (agentAt.current === agentId) return;
    agentAt.current = agentId;
    if (segmentsNow.current.some((s) => isToken(s) && s.kind === "skill"))
      putSegments(withoutTokens(segmentsNow.current, (x) => x.kind === "skill"));
    setPickedSkill(null);
  }, [agentId, putSegments]);

  const empty = isDraftEmpty(composerMessageParts(segments), files.length);

  const { loadSkills, runCompact, submit } = useComposerSubmit({
    orgId,
    agentId,
    conversationId,
    project,
    running: running || delivering,
    sendDisabled,
    textOnly,
    compactBusy,
    skills,
    skill,
    drafts,
    initialDraftId: initialDraft?.id,
    segmentsNow,
    editor,
    menuScope,
    liveScope,
    putSegments,
    setPickedSkill,
    setRefused,
    onSend,
    confirmLocalMode,
    onBlocked,
    onCompact,
    t,
    errorMessage,
  });

  // A pending composer frame hides the composer for up to 1.5 s (focus() is a no-op then): the
  // focus waits for the reveal or the winner's composer (client extensions spec §6.3)
  const cancelFocus = useRef<() => void>(() => {});
  const focusText = useCallback(() => {
    cancelFocus.current();
    cancelFocus.current = focusWhenPossible(() => {
      const handle = editor.current;
      if (handle === null) return null;
      handle.focus();
      const active = document.activeElement;
      return active instanceof HTMLElement && active.matches(COMPOSER_INPUT) ? active : null;
    });
  }, []);
  useEffect(() => () => cancelFocus.current(), []);
  /** The editor takes the focus again (a click moved it), never on a touch device (keyboard). */
  const refocus = () => {
    if (!isTouchPointer()) focusText();
  };

  useImperativeHandle(control, () => {
    const hasDraft = () => files.length > 0 || segmentsNow.current.some((s) => s !== "");
    // Quick actions and follow-ups are undoable edits. Avoid opening the touch keyboard.
    function fill(next: string) {
      dismissSuggestion();
      editor.current?.replace([next]);
      if (!isTouchPointer()) focusText();
    }
    return {
      fill,
      snapshot: () => ({ segments: segmentsNow.current, skill: pickedSkill, files: [...files] }),
      confirmIfDraft(id: string, name: string) {
        if (!hasDraft()) return false;
        setConfirmConnection({ id, name });
        return true;
      },
      prepareFollowUp(text: string) {
        if (!editor.current || hasDraft()) return false;
        fill(text);
        return true;
      },
      focus() {
        focusText();
      },
      addLibraryFiles(entries) {
        const inline = new Set(
          segmentsNow.current.flatMap((s) => (isToken(s) && s.kind === "file" ? [s.id] : [])),
        );
        addLibrary(
          entries.filter((file) => !inline.has(file.id)),
          inline.size,
        );
      },
    };
  }, [focusText, dismissSuggestion, addLibrary, files, pickedSkill]);

  const {
    addPanel,
    args,
    setArgs,
    rendering,
    insertPrompt,
    openMenu,
    onTrigger,
    menuProps,
    menuController,
  } = useComposerMenus({
    orgId,
    agentId,
    skillsHref,
    conversationId,
    project,
    listUnsupported,
    segments,
    segmentsNow,
    skillToken,
    skills,
    drafts,
    editor,
    fileInput,
    menu,
    setMenu,
    setArgsFor,
    menuScope,
    liveScope,
    t,
    locale,
    errorMessage,
    loadSkills,
    onSelectSkill: setPickedSkill,
    onConnect: (connector) => {
      // Browser OAuth and the personal credential page both leave this in-memory draft.
      const trigger = menu?.trigger ? `@${menu.q}` : "";
      const draft = segmentsNow.current;
      if (files.length > 0 || draft.some(isToken) || draft.join("").trim() !== trigger) {
        setConfirmConnection(connector);
        return;
      }
      void connect(connector.id);
    },
    onCompact,
    runCompact,
    dismissSuggestion,
    refocus,
    onPickProjectFiles: () => setPickingFiles(true),
  });

  const { refusalOf, shownSegments, refusedCount, firstRefused } = applyRefusalMarks(
    segments,
    refused,
    te,
  );
  const strip = buildAttachmentStripItems(files, previews, drafts);
  const hint = resolveComposerHint(waiting, running, t);
  const runState = useRunStateValue().state;

  if (suspended) return null;
  const refusedBanner =
    firstRefused !== undefined
      ? {
          label:
            refusedCount > 1 ? `${firstRefused.label} (+${refusedCount - 1})` : firstRefused.label,
          reason: firstRefused.reason ?? "",
          onRemove: () => {
            putSegments(withoutTokens(segmentsNow.current, (x) => refusalOf(x) !== undefined));
            setRefused([]);
          },
        }
      : undefined;

  const attachmentsNode =
    strip.length > 0 ? (
      // biome-ignore lint/a11y/useSemanticElements: a labelled group of draft files (no styles in web)
      <div role="group" aria-label={t("files")}>
        <AttachmentStrip items={strip} />
      </div>
    ) : undefined;

  const sendControl =
    running && stop
      ? { mode: "stop" as const, busy: stop.stopping, onClick: stop.onStop }
      : {
          mode: "send" as const,
          busy: delivering,
          disabled: sendDisabled === true || drafts.blocking || empty,
          onClick: () => void submit(),
        };

  // The built-in composer: framed, the frame slot's default; bare (`frame={false}`), the inputs a
  // replacement wraps in its own frame (the host checks after commit that the composer's text box
  // is in the document). A replacement renders one of the two.
  const composer = (frame: boolean) => (
    <ComposerBox
      frame={frame}
      segments={shownSegments}
      onChange={(next) => {
        // any edit ends the suggestion for this run, also one that empties the draft
        dismissSuggestion();
        putSegments(next);
        // a menu opened without a trigger (+) goes with any edit
        setMenu((cur) => (cur !== null && !cur.trigger ? null : cur));
      }}
      editorRef={editor}
      {...(textOnly ? {} : { onTrigger, onPasteFiles: addFiles })}
      {...(textOnly ? { attachDisabled: true } : {})}
      onSubmit={() => void submit()}
      placeholder={placeholder}
      {...(hint !== undefined ? { hint } : {})}
      {...(skill?.argumentHint !== undefined ? { skillHint: skill.argumentHint } : {})}
      {...(refusedBanner !== undefined ? { refused: refusedBanner } : {})}
      {...(attachmentsNode !== undefined ? { attachments: attachmentsNode } : {})}
      // + opens the + menu (its upload row is the file picker) and closes it again
      onAttach={() => {
        if (menu?.kind === "plus" || addPanel) {
          setMenu(null);
          return;
        }
        // an open `/` or `@` menu closes first (its trigger stays as typed text)
        if (menu?.trigger) editor.current?.dismissTrigger();
        openMenu({ kind: "plus", trigger: false, q: "" });
        refocus();
      }}
      attachOpen={menu?.kind === "plus" || addPanel}
      menu={{
        ...(menuProps !== null
          ? { node: <ComposerMenu {...menuProps} controller={menuController} /> }
          : {}),
        combobox: menuController.combobox,
        onKeyDown: menuController.onKeyDown,
      }}
      pickers={{}}
      selection={selection}
      {...(place !== undefined ? { place } : {})}
      {...(quickActions !== undefined ? { quickActions } : {})}
      {...(agents !== undefined ? { agents } : {})}
      {...(usage !== undefined ? { usage } : {})}
      send={sendControl}
      {...(offered !== null
        ? { suggestion: { text: offered.text, onDismiss: dismissSuggestion } }
        : {})}
    />
  );

  /** The project files already in the draft (the picker starts from none and adds tokens). */
  const projectTokens = segments.flatMap((s) =>
    isToken(s) && s.kind === "projectFile" ? [s.id] : [],
  );

  function handleConfirmProjectFiles(paths: string[]) {
    dismissSuggestion();
    // each picked path not in the draft yet becomes a token at the caret
    const kindRoom = MAX_PROJECT_FILES - new Set(projectTokens).size;
    const totalRoom = MAX_TOKENS - tokenCount(segmentsNow.current);
    const room = Math.max(Math.min(kindRoom, totalRoom), 0);
    const fresh = [...new Set(paths)].filter((p) => !projectTokens.includes(p));
    for (const path of fresh.slice(0, room))
      editor.current?.insertToken({ kind: "projectFile", id: path, label: path });
    if (fresh.length > room)
      toast.error(
        kindRoom <= totalRoom
          ? t("tokenLimit", { max: MAX_PROJECT_FILES })
          : t("tokenTotalLimit", { max: MAX_TOKENS }),
      );
  }

  return (
    <>
      <FileDrop
        label={t("dropFiles")}
        onFiles={addFiles}
        disabled={textOnly === true || !drafts.limits.available}
      >
        {/* a plugin may draw the frame around the composer (client extensions spec §6.2) */}
        <ExtensionSlot
          slot="conversation.composer.frame"
          args={{ orgId }}
          host={{
            builtin: composer(true),
            children: composer(false),
            conversationId: conversationId ?? null,
            runState,
          }}
        />
      </FileDrop>
      <input
        ref={fileInput}
        type="file"
        hidden
        multiple
        disabled={!drafts.limits.available}
        aria-label={t("addFiles")}
        accept={acceptAttribute(drafts.limits)}
        onChange={(e: ChangeEvent<HTMLInputElement>) => {
          const picked = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (picked.length > 0) addFiles(picked);
        }}
      />
      {project !== undefined ? (
        <ProjectFilesPicker
          key={projectKey}
          root={project.path}
          orgId={orgId}
          deviceId={project.deviceId}
          project={project.name}
          open={pickingFiles}
          initial={[]}
          onClose={() => {
            setPickingFiles(false);
            refocus();
          }}
          onConfirm={handleConfirmProjectFiles}
          onUnsupported={(e) => {
            const reason = errorMessage(e);
            setListUnsupported(reason);
            toast.error(reason);
          }}
        />
      ) : null}
      {confirmConnection && (
        <ConfirmDialog
          open
          danger
          title={t("composerMenu.connectTitle", { name: confirmConnection.name })}
          description={<Text variant="prose">{t("composerMenu.connectDraftWarning")}</Text>}
          confirmLabel={t("composerMenu.connectContinue")}
          onOpenChange={(open) => {
            if (!open) setConfirmConnection(null);
          }}
          onConfirm={async () => {
            await connect(confirmConnection.id);
            setConfirmConnection(null);
          }}
        />
      )}
      <PromptArgsDialog
        prompt={argsFor}
        args={args}
        rendering={rendering}
        onChangeArgs={setArgs}
        onClose={() => setArgsFor(null)}
        onInsert={(p, values) => void insertPrompt(p, values)}
      />
    </>
  );
}
