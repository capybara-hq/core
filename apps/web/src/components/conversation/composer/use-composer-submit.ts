"use client";

import {
  type ComposerEditorHandle,
  type ComposerSegment,
  typeBadge,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { type Dispatch, type MutableRefObject, type SetStateAction, useRef } from "react";
import { ApiClientError } from "../../../lib/api";
import type { MessageToken } from "../../../lib/conversations";
import { invocableSkillsQuery } from "../../../lib/query/conversation";
import { keys } from "../../../lib/query/keys";
import {
  findInvocable,
  type InvocableSkill,
  parseSlashCommand,
  skillChipLabel,
} from "../../../lib/skills";
import { fileContentType } from "../../../lib/uploads";
import type { DraftFile } from "../../use-draft-files";
import type { SendResult } from "../useConversation";
import {
  blank,
  type ChatTranslator,
  type ComposerMessage,
  composerMessageParts,
  type DraftFilesController,
  draftKey,
  dropCommand,
  isDraftEmpty,
  isToken,
  newClientMessageId,
  normalize,
  type RefusedToken,
  refusedTokens,
  withoutTokens,
} from "./draft";

export type UseComposerSubmitParams = {
  orgId: string;
  agentId: string | undefined;
  conversationId: string | undefined;
  project: { deviceId: string; name: string; path: string } | undefined;
  running: boolean;
  sendDisabled: boolean | undefined;
  textOnly: boolean | undefined;
  compactBusy: boolean | undefined;
  skills: readonly InvocableSkill[] | undefined;
  skill: InvocableSkill | null;
  drafts: DraftFilesController;
  initialDraftId: { key: string; id: string } | undefined;
  segmentsNow: MutableRefObject<ComposerSegment[]>;
  editor: MutableRefObject<ComposerEditorHandle | null>;
  menuScope: { key: string };
  liveScope: MutableRefObject<{ key: string }>;
  putSegments: (next: ComposerSegment[]) => void;
  setPickedSkill: Dispatch<SetStateAction<InvocableSkill | null>>;
  setRefused: Dispatch<SetStateAction<RefusedToken[]>>;
  onSend: (m: ComposerMessage) => Promise<SendResult>;
  confirmLocalMode: (() => Promise<number | undefined>) | undefined;
  onBlocked: (() => void) | undefined;
  onCompact: (() => Promise<void>) | undefined;
  t: ChatTranslator;
  errorMessage: (e: unknown) => string;
};

type SentParts = ReturnType<typeof composerMessageParts>;

type ShownFileDisplay = { name: string; kind: "image" | "file"; type?: string };

type ResolvedSkillSend = {
  invoke: string | undefined;
  args: string;
  shown: ComposerSegment[];
  typedInvoke: boolean;
};

function buildShownFiles(files: readonly DraftFile[]): ShownFileDisplay[] {
  return files
    .filter((f) => f.id !== undefined)
    .map((f) => ({
      name: f.name,
      kind:
        f.file && fileContentType(f.file).startsWith("image/")
          ? ("image" as const)
          : ("file" as const),
      // a library file has no local blob: its chip shows the type badge
      ...(f.library ? { type: typeBadge(f.name, f.contentType ?? "") } : {}),
    }));
}

function isStaleSkillNotFound(r: SendResult): boolean {
  return (
    !r.ok &&
    r.error instanceof ApiClientError &&
    r.error.code === "skill.not_invocable" &&
    (r.error.rawDetails[0] as { reason?: unknown } | undefined)?.reason === "not_found"
  );
}

/** Detects a built-in `/compact` command synchronously (null when not a `/compact` command). */
function detectCompactCommand(sent: SentParts, hasCompact: boolean): { args: string } | null {
  // The built-in /compact command (context compaction spec §4.10), before the skill lookup: no
  // arguments, no user message. A skill token owns the text after it, so it is not a command then.
  if (!hasCompact || sent.skill !== undefined || sent.tokens.length > 0) return null;
  const command = parseSlashCommand(sent.text);
  if (command === null || command.name !== "compact") return null;
  return { args: command.args };
}

/** Matches a typed `/name args` command synchronously against the agent's invocable skills. */
function matchTypedSkill(
  list: readonly InvocableSkill[],
  typed: { name: string; args: string },
  sent: SentParts,
): ResolvedSkillSend {
  const found = findInvocable(list, typed.name);
  if (found === undefined) {
    return {
      invoke: undefined,
      args: sent.text,
      shown: sent.shown,
      typedInvoke: false,
    };
  }
  // a project skill typed by its bare name is invoked as `project:<name>`
  return {
    invoke: found.source === "project" ? found.name : typed.name,
    args: typed.args,
    shown: dropCommand(sent.shown, sent.text.length - typed.args.length),
    typedInvoke: true,
  };
}

export function useComposerSubmit(params: UseComposerSubmitParams) {
  const {
    orgId,
    agentId,
    conversationId,
    project,
    running,
    sendDisabled,
    textOnly,
    compactBusy,
    skills,
    skill,
    drafts,
    initialDraftId,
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
  } = params;

  const qc = useQueryClient();
  const toast = useToast();
  const draft = useRef<{ key: string; id: string } | undefined>(initialDraftId);
  /** Ignore a second submission during a skill lookup or owner review. */
  const resolving = useRef<typeof menuScope | null>(null);

  /**
   * The agent's invocable skills. A conversation that is not the caller's (404) lists without it.
   * Failures read as no skills (typed `/name` is then sent as text).
   */
  async function loadSkills(fresh = false): Promise<InvocableSkill[]> {
    if (agentId === undefined) return [];
    const q = invocableSkillsQuery(orgId, agentId, conversationId, project);
    try {
      // The menu opening and a refusal read the list again (a person's action, not a view).
      return await qc.fetchQuery(fresh ? { ...q, staleTime: 0 } : q);
    } catch (e) {
      toast.error(errorMessage(e));
      return [];
    }
  }

  /**
   * Runs the built-in `/compact` (shared by the typed command and the `/` menu entry): the
   * composer clears the draft it ran from and gives it back if the kernel refuses (a busy
   * conversation read from another tab).
   */
  async function runCompact(from: ComposerSegment[]) {
    if (onCompact === undefined) return;
    if (running || compactBusy) {
      toast.error(t("compactBusy"));
      return;
    }
    if (draftKey(segmentsNow.current, [], undefined) === draftKey(from, [], undefined)) {
      editor.current?.clear();
      putSegments([]);
    }
    try {
      await onCompact();
    } catch (e) {
      if (blank(segmentsNow.current)) putSegments(from);
      toast.error(errorMessage(e));
    }
  }

  function releaseResolving() {
    if (resolving.current === menuScope) resolving.current = null;
  }

  function isModeConfirmationStale(
    revision: number | undefined,
    sentSegments: ComposerSegment[],
  ): boolean {
    return (
      revision === undefined ||
      liveScope.current !== menuScope ||
      draftKey(segmentsNow.current, [], undefined) !== draftKey(sentSegments, [], undefined)
    );
  }

  function restoreDraft(
    sentSegments: ComposerSegment[],
    sentPicked: InvocableSkill | null,
    taken: DraftFile[],
    marks: RefusedToken[],
  ) {
    // a skill picked while the send was out gives way to the sent one: one skill per message
    const sentSkill = sentSegments.some((x) => isToken(x) && x.kind === "skill");
    const cur = sentSkill
      ? withoutTokens(segmentsNow.current, (x) => x.kind === "skill")
      : segmentsNow.current;
    const separator = blank(sentSegments) || blank(cur) ? [] : ["\n"];
    putSegments(normalize([...sentSegments, ...separator, ...cur]));
    if (sentSkill) setPickedSkill(sentPicked);
    setRefused(marks);
    drafts.restore(taken);
  }

  function handleRejectedSend(
    error: unknown,
    sentSegments: ComposerSegment[],
    restore: (marks: RefusedToken[]) => void,
  ) {
    const marks = refusedTokens(error, sentSegments);
    restore(marks);
    // the agent's connectors changed under the menu: read them again
    if (
      agentId !== undefined &&
      marks.some((x) => x.kind === "connector" || x.kind === "resource")
    ) {
      void qc.invalidateQueries({ queryKey: keys.org(orgId).mentionableConnectors(agentId) });
    }
    drafts.markFailed(error);
  }

  /**
   * Clears the composer synchronously (same tick as Enter) and dispatches the message via `onSend`,
   * handling stale typed-skill fallback and failure restoration.
   */
  async function dispatchMessage(input: {
    sentSegments: ComposerSegment[];
    sentPicked: InvocableSkill | null;
    sent: SentParts;
    uploads: { key: string; id: string }[];
    shownFiles: ShownFileDisplay[];
    resolved: ResolvedSkillSend;
    expectedLocalModeRevision: number | undefined;
  }) {
    const {
      sentSegments,
      sentPicked,
      sent,
      uploads,
      shownFiles,
      resolved,
      expectedLocalModeRevision,
    } = input;
    const fileIds = uploads.map((f) => f.id);

    // The composer clears now, with the pending bubble in the same render (conversation send
    // spec §2.1; a typed `/name` first resolves, review fix 4): the message shows where it was
    // sent and comes back here if the kernel refuses it. Only the draft that was sent is cleared
    // (the person may have typed on while the skills were read).
    if (draftKey(segmentsNow.current, [], undefined) === draftKey(sentSegments, [], undefined)) {
      editor.current?.clear();
      putSegments([]);
    }
    setRefused([]);
    const taken = drafts.take(uploads.map((f) => f.key));
    const restore = (marks: RefusedToken[]) => restoreDraft(sentSegments, sentPicked, taken, marks);
    const buildMessage = (
      text: string,
      tokens: MessageToken[],
      name: string | undefined,
      bubble: ComposerSegment[],
    ): ComposerMessage => {
      const key = draftKey(sentSegments, fileIds, name);
      if (draft.current?.key !== key) draft.current = { key, id: newClientMessageId() };
      return {
        text,
        clientMessageId: draft.current.id,
        ...(expectedLocalModeRevision !== undefined && { expectedLocalModeRevision }),
        ...(tokens.length > 0 ? { tokens } : {}),
        files: fileIds,
        ...(name !== undefined ? { skill: { name } } : {}),
        // the chip shows the bare name, as the thread's bubble does
        display: {
          files: shownFiles,
          ...(tokens.length > 0 ? { segments: bubble } : {}),
          ...(name !== undefined ? { skill: skillChipLabel(name) } : {}),
        },
        draft: {
          segments: sentSegments,
          skill: sentPicked,
          files: taken,
          id: draft.current,
        },
      };
    };

    try {
      let r = await onSend(
        buildMessage(resolved.args, sent.tokens, resolved.invoke, resolved.shown),
      );
      if (liveScope.current === menuScope && resolved.typedInvoke && isStaleSkillNotFound(r)) {
        // A typed `/name` from a stale list (the skill was deselected since it was read): an
        // unknown name is sent as text (spec §3.2), and the list is read again. Any other refusal
        // (a project skill the project cannot serve now, ...) keeps the draft and says why.
        void loadSkills(true);
        r = await onSend(buildMessage(sent.text, sent.tokens, undefined, sent.shown));
      }
      if (r.ok || r.unconfirmed) {
        draft.current = undefined;
      } else {
        handleRejectedSend(r.error, sentSegments, restore);
      }
    } catch (e) {
      restore([]);
      throw e;
    }
  }

  async function submit() {
    // the editor's latest draft: its change may not have rendered yet (a paste right before ↵)
    const sentSegments = segmentsNow.current;
    const sentPicked = skill;
    const sent = composerMessageParts(sentSegments);
    const { files } = drafts;
    const nothing = isDraftEmpty(sent, files.length);
    if (sendDisabled && !nothing) onBlocked?.();
    if (drafts.blocking || sendDisabled || resolving.current === menuScope || nothing) return;

    const compact = detectCompactCommand(sent, onCompact !== undefined);
    if (compact !== null) {
      if (compact.args !== "") toast.error(t("compactNoArgs"));
      else await runCompact(sentSegments);
      return;
    }

    const uploads = files.flatMap((f) => (f.id !== undefined ? [{ key: f.key, id: f.id }] : []));
    const shownFiles = buildShownFiles(files);

    // the skill token, else a typed `/name args` naming a listed skill (spec §3.2)
    let resolved: ResolvedSkillSend = {
      invoke: sent.skill,
      args: sent.text,
      shown: sent.shown,
      typedInvoke: false,
    };
    const typed = !textOnly && sent.skill === undefined ? parseSlashCommand(sent.text) : null;
    if (typed !== null) {
      let list = skills;
      if (list === undefined) {
        resolving.current = menuScope;
        try {
          list = await loadSkills();
        } finally {
          releaseResolving();
        }
      }
      if (liveScope.current !== menuScope) return;
      resolved = matchTypedSkill(list, typed, sent);
    }

    let expectedLocalModeRevision: number | undefined;
    if (confirmLocalMode) {
      resolving.current = menuScope;
      try {
        expectedLocalModeRevision = await confirmLocalMode();
      } finally {
        releaseResolving();
      }
      if (isModeConfirmationStale(expectedLocalModeRevision, sentSegments)) return;
    }

    // No `await` has occurred on the common path before `dispatchMessage` runs its synchronous
    // clear + `onSend` call, preserving same-tick instant send semantics.
    await dispatchMessage({
      sentSegments,
      sentPicked,
      sent,
      uploads,
      shownFiles,
      resolved,
      expectedLocalModeRevision,
    });
  }

  return { loadSkills, runCompact, submit };
}
