"use client";

import {
  type ComposerEditorHandle,
  type ComposerMenuProps,
  type ComposerSegment,
  type ComposerTokenData,
  type ComposerTrigger,
  useComposerMenu,
  useNow,
  useTimeZone,
  useToast,
} from "@capybara-hq/design";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useEffect,
  useState,
} from "react";
import {
  type ConnectorPrompt,
  type ConnectorSummary,
  type MentionableConnector,
  renderConnectorPrompt,
} from "../../../lib/connectors";
import {
  connectorPromptsQuery,
  connectorResourcesQuery,
  connectorsQuery,
  mentionableConnectorsQuery,
} from "../../../lib/query/conversation";
import { libraryFileSearchQuery } from "../../../lib/query/library";
import { useAppMutation } from "../../../lib/query/mutation";
import { conversationMentionQuery } from "../../../lib/query/shell";
import type { InvocableSkill } from "../../../lib/skills";
import {
  type ChatTranslator,
  type DraftFilesController,
  distinctTokens,
  isToken,
  MAX_OF_KIND,
  MAX_TOKENS,
  tokenCount,
} from "./draft";
import {
  buildAddPanel,
  buildAtEmptyMessage,
  buildCommandGroup,
  buildComposerMenuProps,
  buildPanelMenuState,
  type MenuBuildersContext,
  type MenuState,
  selectContentGroups,
} from "./menu-builders";

/**
 * How long the `@` query rests before the kernel is asked (each text is its own cache entry, for
 * the resources, the library files and the conversations alike).
 */
const RESOURCE_SEARCH_DELAY_MS = 200;

/** `value`, once it has not changed for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}

type QuerySlice = {
  isError: boolean;
  isFetching: boolean;
  error: unknown;
};

type AtMenuStatus = {
  libraryFailed: boolean;
  connectorsFailed: boolean;
  resourcesFailed: boolean;
  atLoading: boolean;
  failures: string[];
  everyFailed: boolean;
};

function computeAtMenuStatus(input: {
  showFiles: boolean;
  showConnectors: boolean;
  showConversations: boolean;
  level: MentionableConnector | undefined;
  resting: boolean;
  filesQ: QuerySlice;
  mentionableQ: QuerySlice;
  resourcesQ: QuerySlice;
  conversationsQ: QuerySlice;
  t: ChatTranslator;
  errorMessage: (e: unknown) => string;
}): AtMenuStatus {
  const { showFiles, showConnectors, showConversations, level, resting } = input;
  const libraryFailed = showFiles && input.filesQ.isError;
  const connectorsFailed = showConnectors && input.mentionableQ.isError;
  const resourcesFailed = level !== undefined && input.resourcesQ.isError;
  const conversationsFailed = showConversations && input.conversationsQ.isError;

  const filesBusy = showFiles && !input.filesQ.isError && (input.filesQ.isFetching || resting);
  const connectorsBusy = showConnectors && input.mentionableQ.isFetching;
  const convsBusy =
    showConversations &&
    !input.conversationsQ.isError &&
    (input.conversationsQ.isFetching || resting);
  const resBusy =
    level !== undefined && !input.resourcesQ.isError && (input.resourcesQ.isFetching || resting);
  const atLoading = filesBusy || connectorsBusy || convsBusy || resBusy;

  const failures: string[] = [];
  if (connectorsFailed) {
    failures.push(
      input.t("composerMenu.connectorsFailed", {
        reason: input.errorMessage(input.mentionableQ.error),
      }),
    );
  }
  if (libraryFailed) {
    failures.push(
      input.t("composerMenu.libraryFailed", { reason: input.errorMessage(input.filesQ.error) }),
    );
  }
  if (conversationsFailed) {
    failures.push(
      input.t("composerMenu.conversationsFailed", {
        reason: input.errorMessage(input.conversationsQ.error),
      }),
    );
  }

  const sources = (showConnectors ? 1 : 0) + (showFiles ? 1 : 0) + (showConversations ? 1 : 0);
  const everyFailed =
    level !== undefined ? resourcesFailed : sources > 0 && failures.length === sources;

  return { libraryFailed, connectorsFailed, resourcesFailed, atLoading, failures, everyFailed };
}

function checkTokenCap(
  token: ComposerTokenData,
  segments: readonly ComposerSegment[],
  drafts: DraftFilesController,
  attached: unknown,
  t: ChatTranslator,
): string | null {
  if (token.kind === "skill") return null;
  // the kernel caps the tokens array itself (one marker each): a repeat counts too
  if (tokenCount(segments) >= MAX_TOKENS) {
    return t("tokenTotalLimit", { max: MAX_TOKENS });
  }
  const already = segments.filter(isToken).some((x) => x.kind === token.kind && x.id === token.id);
  if (already) return null;
  const cap = MAX_OF_KIND[token.kind];
  const ofKind = distinctTokens(segments, token.kind);
  if (cap !== undefined && ofKind >= cap) {
    return t("tokenLimit", { max: cap });
  }
  // file tokens and uploads share the per-message file cap
  const max = drafts.limits.maxPerMessage;
  if (token.kind === "file" && attached === undefined && ofKind + drafts.files.length >= max) {
    return t("filesLimit", { max });
  }
  return null;
}

export type UseComposerMenusParams = {
  orgId: string;
  agentId: string | undefined;
  skillsHref: string | undefined;
  conversationId: string | undefined;
  project: { deviceId: string; name: string; path: string } | undefined;
  listUnsupported: string | null;
  segments: readonly ComposerSegment[];
  segmentsNow: MutableRefObject<ComposerSegment[]>;
  skillToken: ComposerTokenData | undefined;
  skills: readonly InvocableSkill[] | undefined;
  drafts: DraftFilesController;
  editor: MutableRefObject<ComposerEditorHandle | null>;
  fileInput: MutableRefObject<HTMLInputElement | null>;
  menu: MenuState | null;
  setMenu: Dispatch<SetStateAction<MenuState | null>>;
  setArgsFor: Dispatch<SetStateAction<ConnectorPrompt | null>>;
  menuScope: { key: string };
  liveScope: MutableRefObject<{ key: string }>;
  t: ChatTranslator;
  locale: string;
  errorMessage: (e: unknown) => string;
  loadSkills: (fresh?: boolean) => Promise<InvocableSkill[]>;
  onSelectSkill: (sk: InvocableSkill) => void;
  onConnect: MenuBuildersContext["onConnect"];
  onCompact: (() => Promise<void>) | undefined;
  runCompact: (from: ComposerSegment[]) => Promise<void>;
  dismissSuggestion: () => void;
  refocus: () => void;
  onPickProjectFiles: () => void;
};

function useMenuConnectors(
  orgId: string,
  agentId: string | undefined,
  menu: MenuState | null,
  addPanel: boolean,
) {
  const wantsConnectors =
    menu !== null && (menu.kind !== "slash" || addPanel) && agentId !== undefined;
  const mentionableQ = useQuery({
    ...mentionableConnectorsQuery(orgId, agentId ?? ""),
    enabled: wantsConnectors,
  });
  return { mentionableQ, connectorsLoading: wantsConnectors && mentionableQ.isLoading };
}

export function useComposerMenus(params: UseComposerMenusParams) {
  const {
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
    onSelectSkill,
    onCompact,
    runCompact,
    dismissSuggestion,
    refocus,
    onPickProjectFiles,
  } = params;

  const qc = useQueryClient();
  const toast = useToast();

  // The `/` menu's prompts, read when it opens (`openMenu`).
  const prompts = useQuery({ ...connectorPromptsQuery(orgId), enabled: false }).data;
  // The rendered text goes into the input: nothing cached changes.
  const { mutateAsync: renderPrompt } = useAppMutation({
    fn: (v: { p: ConnectorPrompt; values: Record<string, string> }) =>
      renderConnectorPrompt(orgId, v.p.connectorId, v.p.name, v.values),
    invalidates: () => [],
  });

  const [args, setArgs] = useState<Record<string, string>>({});
  const [rendering, setRendering] = useState(false);

  /** Opens a menu and reads what it lists. */
  function openMenu(next: MenuState) {
    setMenu(next);
    if (next.kind === "slash") {
      void loadSkills(true);
      qc.fetchQuery(connectorPromptsQuery(orgId)).catch((e) => toast.error(errorMessage(e)));
    }
  }

  /**
   * The editor's trigger at the caret (composer inline tokens spec §2): `/` or `@` typed at the
   * start or after whitespace opens its menu, the text after it is the query, and the menu goes
   * with the trigger. A menu opened without a trigger (+) is left to the edits (`onChange`).
   */
  function onTrigger(tr: ComposerTrigger | null) {
    if (tr === null) {
      setMenu((cur) => (cur?.trigger ? null : cur));
      return;
    }
    const kind = tr.trigger === "@" ? "at" : "slash";
    setMenu((cur) =>
      cur?.trigger && cur.kind === kind
        ? { ...cur, q: tr.query, atStart: tr.atStart }
        : { kind, trigger: true, q: tr.query, atStart: tr.atStart },
    );
    if (kind === "slash" && !(menu?.trigger && menu.kind === "slash")) {
      void loadSkills(true);
      qc.fetchQuery(connectorPromptsQuery(orgId)).catch((e) => toast.error(errorMessage(e)));
    }
  }

  // The footer opens an inline trigger. The add panels keep their searches out of the draft.
  function openInline(kind: "slash" | "at") {
    setMenu(null);
    editor.current?.openTrigger(kind === "slash" ? "/" : "@");
    refocus();
  }

  function openPanel(source: "skills" | "files" | MentionableConnector) {
    openMenu(buildPanelMenuState(source));
  }

  /**
   * Puts a token where the open trigger and its query stand (or at the caret for a menu opened
   * without one), the menu closing. A kind at its cap says so instead.
   */
  function insert(token: ComposerTokenData) {
    // An inline pick of a file in the strip moves that reference into the text.
    const attached =
      token.kind === "file" ? drafts.files.find((f) => f.library && f.id === token.id) : undefined;
    const capError = checkTokenCap(token, segmentsNow.current, drafts, attached, t);
    if (capError !== null) {
      toast.error(capError);
      return;
    }
    const m = menu;
    setMenu(null);
    dismissSuggestion();
    let triggerInfo: { trigger: "@" | "/"; length: number } | undefined;
    if (m?.trigger) {
      triggerInfo = { trigger: m.kind === "at" ? "@" : "/", length: m.q.length + 1 };
    }
    editor.current?.insertToken(token, triggerInfo);
    if (attached !== undefined) drafts.remove(attached.key);
    refocus();
  }

  /** Closes the menu (Esc, a pick that inserts nothing): a trigger's stays closed until retyped. */
  function closeMenu() {
    if (menu?.trigger) editor.current?.dismissTrigger();
    setMenu(null);
  }

  async function insertPrompt(p: ConnectorPrompt, values: Record<string, string>) {
    setRendering(true);
    try {
      const r = await renderPrompt({ p, values });
      if (liveScope.current !== menuScope) return;
      // where the `/` and its query stood; the rest of the draft stays
      editor.current?.insertText(r.text);
      setArgsFor(null);
      // the arguments dialog had the focus: the text box takes it back (never on touch)
      refocus();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setRendering(false);
    }
  }

  function pickPrompt(p: ConnectorPrompt) {
    // the typed `/` and its query leave the draft (the rendered prompt replaces it later)
    if (menu?.trigger) editor.current?.setTriggerQuery(menu.q.length + 1, "");
    closeMenu();
    if (p.arguments.length === 0) {
      void insertPrompt(p, {});
      return;
    }
    setArgs({});
    setArgsFor(p);
  }

  /** The `@` menu's second level: the connector's resources, its query typed after the `@`. */
  function drillInto(c: MentionableConnector) {
    if (menu === null || !menu.trigger) return;
    // the text after `@` that named the connector goes (the `@` stays): typing filters resources
    editor.current?.setTriggerQuery(menu.q.length, "");
    setMenu({ ...menu, q: "", level: c });
  }

  // What the menus list. The connectors give the `/` menu's prompt rows their icons; the `@` menu
  // lists the agent's connectors, and its files, conversations and a connector's resources are
  // searched on the kernel as the query rests.
  const query = menu?.q ?? "";
  const connectorList = useQuery({
    ...connectorsQuery(orgId),
    enabled: menu?.kind === "slash",
  }).data?.connectors;
  const addPanel = menu !== null && !menu.trigger && menu.kind !== "plus";
  const { mentionableQ, connectorsLoading } = useMenuConnectors(orgId, agentId, menu, addPanel);
  const atQuery = menu?.kind === "at" ? query.trim() : "";
  const searched = useDebounced(atQuery, RESOURCE_SEARCH_DELAY_MS);
  const level = menu?.kind === "at" ? menu.level : undefined;
  const firstLevel = menu?.kind === "at" && level === undefined;
  const showFiles = firstLevel && (menu.scope === undefined || menu.scope === "files");
  // the agent's connectors and the sender's conversations: only in the whole `@` menu
  const showConnectors = firstLevel && menu.scope === undefined;
  const showConversations = firstLevel && menu.scope === undefined;
  const resourcesQ = useQuery({
    ...connectorResourcesQuery(orgId, level?.id ?? "", searched),
    // A pending resource search must never reuse rows from a different connector or org.
    enabled: level !== undefined,
  });
  // The library's files matching the same rested query (composer menus §4), their own cache entry.
  const filesQ = useQuery({
    ...libraryFileSearchQuery(orgId, searched),
    enabled: showFiles,
    placeholderData: keepPreviousData,
  });
  // The sender's conversations whose title matches the same rested query, their own cache entry.
  const conversationsQ = useQuery({
    ...conversationMentionQuery(orgId, searched),
    enabled: showConversations,
    placeholderData: keepPreviousData,
  });
  // The query the shown files answer (placeholder rows are an earlier query's): it names the group.
  const [filesFor, setFilesFor] = useState("");
  const filesSettled = filesQ.data !== undefined && !filesQ.isPlaceholderData;
  useEffect(() => {
    if (filesSettled) setFilesFor(searched);
  }, [filesSettled, searched]);
  const timeZone = useTimeZone();
  const now = useNow();

  // The rows are an earlier query's (the query has not rested yet, or its answer is on its way):
  // the menu filters them by the query itself, so ↵ never picks a row the query no longer
  // matches.
  const resting = searched !== atQuery;
  const staleRows =
    resting ||
    (showFiles && filesQ.isPlaceholderData) ||
    (showConversations && conversationsQ.isPlaceholderData);
  const connectorById = new Map<string, ConnectorSummary>(
    (connectorList ?? []).map((c) => [c.id, c]),
  );

  const builderCtx: MenuBuildersContext = {
    t,
    locale,
    timeZone,
    now,
    errorMessage,
    toastError: (msg) => toast.error(msg),
    connectorById,
    skillToken,
    skills,
    prompts,
    mentionable: mentionableQ.data,
    connectorsLoading,
    resources: resourcesQ.data,
    filesData: filesQ.data?.files,
    filesFor,
    filesAvailable: drafts.limits.available,
    conversationsData: conversationsQ.data?.conversations,
    conversationId,
    segments,
    project,
    listUnsupported,
    atQuery,
    showFiles,
    showConnectors,
    showConversations,
    onSelectSkill,
    onPickPrompt: pickPrompt,
    onInsertToken: insert,
    onConnect: (connector) => {
      closeMenu();
      params.onConnect(connector);
    },
    onCloseMenu: closeMenu,
    onOpenPanel: openPanel,
    onDrillInto: drillInto,
    onUploadClick: () => {
      setMenu(null);
      fileInput.current?.click();
    },
    onPickProjectFiles: () => {
      setMenu(null);
      onPickProjectFiles();
    },
  };

  const contentGroups = selectContentGroups(menu, builderCtx);
  const commandGroup = buildCommandGroup(menu, segments, onCompact !== undefined, t, () => {
    const from = segmentsNow.current;
    closeMenu();
    void runCompact(from);
  });
  const groups = commandGroup !== null ? [...contentGroups, commandGroup] : contentGroups;
  const noInvocable = menu?.kind === "slash" && contentGroups.length === 0;
  const guidance = skillsHref !== undefined ? t("noInvocable") : t("noInvocableReadOnly");
  const guidanceAction =
    skillsHref !== undefined ? { label: t("noInvocableAction"), href: skillsHref } : undefined;

  let menuProps: ComposerMenuProps | null = null;
  if (menu !== null) {
    const status = computeAtMenuStatus({
      showFiles,
      showConnectors,
      showConversations,
      level,
      resting,
      filesQ,
      mentionableQ,
      resourcesQ,
      conversationsQ,
      t,
      errorMessage,
    });
    const panel = addPanel
      ? buildAddPanel(menu, level, builderCtx, () => {
          setMenu({ kind: "plus", trigger: false, q: "" });
          refocus();
        })
      : undefined;
    const atEmpty = buildAtEmptyMessage({
      menu,
      level,
      resourcesFailed: status.resourcesFailed,
      resourcesError: resourcesQ.error,
      everyFailed: status.everyFailed,
      connectorsFailed: status.connectorsFailed,
      connectorsError: mentionableQ.error,
      libraryFailed: status.libraryFailed,
      libraryError: filesQ.error,
      conversationsError: conversationsQ.error,
      t,
      errorMessage,
    });
    menuProps = buildComposerMenuProps({
      menu,
      groups,
      query,
      atQuery,
      staleRows,
      atLoading: status.atLoading,
      atEmpty,
      noInvocable,
      hasCommandGroup: commandGroup !== null,
      guidance,
      guidanceAction,
      level,
      everyFailed: status.everyFailed,
      failures: status.failures,
      panel,
      onLevelBack: () =>
        setMenu((cur) => {
          if (cur === null) return cur;
          const { level: _level, ...rest } = cur;
          return rest;
        }),
      onClose: closeMenu,
      onSwitch: openInline,
      onQueryChange: (q) => {
        if (!menu.trigger) {
          setMenu({ ...menu, q });
          return;
        }
        // the sheet's search field types into the query after the trigger
        editor.current?.setTriggerQuery(menu.q.length, q);
      },
      t,
    });
  }

  const menuController = useComposerMenu(menuProps);

  return {
    addPanel,
    args,
    setArgs,
    rendering,
    insertPrompt,
    openMenu,
    onTrigger,
    menuProps,
    menuController,
  };
}
