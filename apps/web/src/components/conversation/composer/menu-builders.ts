import {
  type ComposerMenuGroup,
  type ComposerMenuItem,
  type ComposerMenuKind,
  type ComposerMenuProps,
  type ComposerSegment,
  type ComposerTokenData,
  commandScore,
  formatDateTime,
  formatRelative,
  typeBadge,
} from "@capybara-hq/design";
import {
  type ConnectorPrompt,
  type ConnectorResource,
  type ConnectorSummary,
  type ConnectorUnavailable,
  type MentionableConnector,
  mentionableDescriptionOf,
} from "../../../lib/connectors";
import { MAX_CONVERSATION_REFS } from "../../../lib/conversations";
import type { LibraryFileView } from "../../../lib/library-files";
import { CONVERSATION_MENTION_ROWS } from "../../../lib/query/shell";
import { type InvocableSkill, skillShownName } from "../../../lib/skills";
import {
  type ChatTranslator,
  CONNECTOR_ROWS,
  invokeName,
  isToken,
  MAX_RESOURCE_ROWS,
  resourceId,
  SKILL_SOURCES,
} from "./draft";

/**
 * The open composer menu (composer menus spec §1–§4, composer inline tokens spec §4): its kind;
 * whether it follows a trigger typed in the text (`@` or `/`; its query is the text typed after
 * it) or came from + (the panel search never changes the draft); where
 * a `/` trigger stands (`atStart`); what an `@` menu lists (everything, or the library's files
 * only: + → File library); and the connector whose resources it lists (its second level).
 */
export type MenuState = {
  kind: ComposerMenuKind;
  trigger: boolean;
  q: string;
  atStart?: boolean;
  scope?: "files";
  level?: MentionableConnector;
};

export type MenuConversationSummary = {
  id: string;
  title: string | null;
  updatedAt: string;
  agent?: { name: string } | null | undefined;
};

export type MenuBuildersContext = {
  t: ChatTranslator;
  locale: string;
  timeZone: string | undefined;
  now: number;
  errorMessage: (e: unknown) => string;
  toastError: (msg: string) => void;
  connectorById: ReadonlyMap<string, ConnectorSummary>;
  skillToken: ComposerTokenData | undefined;
  skills: readonly InvocableSkill[] | undefined;
  prompts: { prompts: ConnectorPrompt[]; unavailable?: ConnectorUnavailable[] } | undefined;
  connectorsLoading?: boolean;
  mentionable: readonly MentionableConnector[] | undefined;
  resources: { resources: ConnectorResource[] } | undefined;
  filesData: readonly LibraryFileView[] | undefined;
  filesFor: string;
  filesAvailable: boolean;
  conversationsData: readonly MenuConversationSummary[] | undefined;
  conversationId: string | undefined;
  segments: readonly ComposerSegment[];
  project: { deviceId: string; name: string; path: string } | undefined;
  listUnsupported: string | null;
  atQuery: string;
  showFiles: boolean;
  showConnectors: boolean;
  showConversations: boolean;
  onSelectSkill: (sk: InvocableSkill) => void;
  onPickPrompt: (p: ConnectorPrompt) => void;
  onInsertToken: (token: ComposerTokenData) => void;
  onConnect: (connector: MentionableConnector) => void;
  onCloseMenu: () => void;
  onOpenPanel: (source: "skills" | "files" | MentionableConnector) => void;
  onDrillInto: (c: MentionableConnector) => void;
  onUploadClick: () => void;
  onPickProjectFiles: () => void;
};

/** Builds the state object for a `+` panel menu. */
export function buildPanelMenuState(source: "skills" | "files" | MentionableConnector): MenuState {
  if (source === "skills") {
    return { kind: "slash", trigger: false, q: "" };
  }
  if (source === "files") {
    return { kind: "at", trigger: false, q: "", scope: "files" };
  }
  return { kind: "at", trigger: false, q: "", level: source };
}

function markOf(
  connectorById: ReadonlyMap<string, ConnectorSummary>,
  connectorId: string,
  name: string,
): NonNullable<ComposerMenuItem["mark"]> {
  const icon = connectorById.get(connectorId)?.icon;
  return { text: name, ...(icon ? { image: icon } : {}) };
}

function buildUnavailableGroup(
  list: ConnectorUnavailable[] | undefined,
  ctx: MenuBuildersContext,
): ComposerMenuGroup[] {
  if (!list || list.length === 0) return [];
  return [
    {
      id: "unavailable",
      label: ctx.t("unavailableConnectors"),
      items: list.map((u) => ({
        id: u.connectorId,
        label: u.connectorName,
        mark: markOf(ctx.connectorById, u.connectorId, u.connectorName),
        badge: ctx.t(`connectorUnavailable.${u.reason}`),
        onSelect: () => {
          ctx.onCloseMenu();
          ctx.toastError(
            ctx.t(`connectorUnavailableHint.${u.reason}`, { connector: u.connectorName }),
          );
        },
      })),
    },
  ];
}

function groupByConnector<T extends { connectorId: string; connectorName: string }>(items: T[]) {
  const groups = new Map<string, { id: string; label: string; items: T[] }>();
  for (const it of items) {
    const g = groups.get(it.connectorId) ?? {
      id: it.connectorId,
      label: it.connectorName,
      items: [],
    };
    g.items.push(it);
    groups.set(it.connectorId, g);
  }
  return [...groups.values()];
}

function buildSkillItem(sk: InvocableSkill, ctx: MenuBuildersContext): ComposerMenuItem {
  const tags = [
    ...(sk.manual ? [ctx.t("skillTag.manual")] : []),
    ...(sk.fork ? [ctx.t("skillTag.fork")] : []),
  ];
  // a plugin's skill names its plugin first ("superpowers · Think before building"); a project
  // skill shows its bare name and names the project the same way
  const description = [
    ...(sk.plugin !== undefined ? [sk.plugin] : []),
    ...(sk.source === "project" ? [ctx.t("skillSourceTag.project")] : []),
    ...tags,
    ...(sk.description !== "" ? [sk.description] : []),
  ].join(" · ");

  let detailProps: Partial<Pick<ComposerMenuItem, "disabled" | "description">> = {};
  if (ctx.skillToken !== undefined) {
    // one skill per message (composer inline tokens spec): with a skill token in the draft the
    // others say so, disabled
    detailProps = { disabled: true, description: ctx.t("composerMenu.oneSkill") };
  } else if (description !== "") {
    detailProps = { description };
  }

  return {
    id: sk.id,
    label: skillShownName(sk),
    icon: "skills",
    ...(sk.argumentHint !== undefined ? { hint: sk.argumentHint } : {}),
    ...detailProps,
    ...(sk.plugin !== undefined ? { keywords: [`${sk.plugin}:${sk.name}`] } : {}),
    // `project:` still finds a project skill
    ...(sk.source === "project" ? { keywords: [sk.name] } : {}),
    onSelect: () => {
      ctx.onSelectSkill(sk);
      ctx.onInsertToken({ kind: "skill", id: invokeName(sk), label: skillShownName(sk) });
    },
  };
}

/** The `/` menu: skills by source, connector prompts by connector, unavailable connectors. */
export function buildSlashGroups(ctx: MenuBuildersContext): ComposerMenuGroup[] {
  return [
    // a heading per source (project root §4.6): the conversation's project first, then the
    // agent's own, the library's and the plugins'
    ...SKILL_SOURCES.flatMap((source) => {
      const items = (ctx.skills ?? []).filter((sk) => sk.source === source);
      return items.length === 0
        ? []
        : [
            {
              id: `skills-${source}`,
              label: ctx.t(`skillSource.${source}`),
              items: items.map((sk) => buildSkillItem(sk, ctx)),
            },
          ];
    }),
    ...groupByConnector(ctx.prompts?.prompts ?? []).map((g) => ({
      id: `prompts-${g.id}`,
      label: g.label,
      items: g.items.map(
        (p): ComposerMenuItem => ({
          id: p.name,
          label: p.name,
          mark: markOf(ctx.connectorById, p.connectorId, p.connectorName),
          keywords: [`${p.connectorSlug}:${p.name}`, ...(p.title ? [p.title] : [])],
          ...(p.description ? { description: p.description } : {}),
          onSelect: () => ctx.onPickPrompt(p),
        }),
      ),
    })),
    ...buildUnavailableGroup(ctx.prompts?.unavailable, ctx),
  ];
}

/** A library file's muted line: when it came and how ("Research assistant, generated 2026-11-20"). */
function formatFileDescription(f: LibraryFileView, ctx: MenuBuildersContext): string {
  const how = ctx.t(`composerMenu.fileOrigin.${f.origin}`, {
    date: formatDateTime(f.createdAt, "full", ctx.timeZone).slice(0, 10),
  });
  return f.origin !== "upload" && f.agentName !== undefined && f.agentName !== ""
    ? ctx.t("composerMenu.fileByAgent", { agent: f.agentName, how })
    : how;
}

/** A connector's token: its icon through the kernel's icon route, its initial otherwise. */
function buildConnectorToken(c: MentionableConnector): ComposerTokenData {
  return {
    kind: "connector",
    id: c.id,
    label: c.name,
    icon: { initial: c.name, ...(c.icon ? { src: c.icon } : {}) },
  };
}

/** Both menus can start a first connection. Only offered tools permit a mention. */
function buildConnectorItem(
  c: MentionableConnector,
  fromPlus: boolean,
  ctx: MenuBuildersContext,
): ComposerMenuItem {
  const base = {
    id: `connector:${c.id}`,
    label: c.name,
    mark: { text: c.name, ...(c.icon ? { image: c.icon } : {}) },
    keywords: [c.slug],
  };
  if (c.state === "needs_config") {
    return {
      ...base,
      disabled: true,
      badge: ctx.t("composerMenu.needsConfig"),
      onSelect: () => {},
    };
  }
  if (c.toolCount === 0) {
    if (c.credential === "missing") {
      return {
        ...base,
        description: ctx.t("composerMenu.startConnection"),
        onSelect: () => ctx.onConnect(c),
      };
    }
    return {
      ...base,
      disabled: true,
      description: ctx.t("composerMenu.noConnectorTools"),
      onSelect: () => {},
    };
  }
  const description =
    c.credential === "missing"
      ? ctx.t("composerMenu.connectYourAccount")
      : mentionableDescriptionOf(c, ctx.locale);
  return {
    ...base,
    ...(description !== undefined && description !== "" ? { description } : {}),
    ...(c.resources
      ? {
          drill: {
            label: ctx.t("composerMenu.drill", { name: c.name }),
            onDrill: () => (fromPlus ? ctx.onOpenPanel(c) : ctx.onDrillInto(c)),
          },
        }
      : {}),
    onSelect: () => ctx.onInsertToken(buildConnectorToken(c)),
  };
}

/** The agent's connectors matching the query, best first, at most {@link CONNECTOR_ROWS}. */
function buildConnectorsGroup(ctx: MenuBuildersContext): ComposerMenuGroup[] {
  if (ctx.connectorsLoading)
    return [
      { id: "connectors", label: ctx.t("composerMenu.connectorsGroup"), items: [], loading: true },
    ];
  const q = ctx.atQuery;
  const list = (ctx.mentionable ?? [])
    .map((c, i) => ({
      c,
      i,
      score:
        q === ""
          ? 1
          : commandScore(
              {
                label: c.name,
                search: c.slug,
                ...(mentionableDescriptionOf(c, ctx.locale) !== undefined
                  ? { description: mentionableDescriptionOf(c, ctx.locale) as string }
                  : {}),
              },
              q,
            ),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, CONNECTOR_ROWS)
    .map((x) => buildConnectorItem(x.c, false, ctx));
  return list.length === 0
    ? []
    : [{ id: "connectors", label: ctx.t("composerMenu.connectorsGroup"), items: list }];
}

/** The `@` menu's files group: Recent files for the empty query, else Matching files. */
function buildFilesGroup(ctx: MenuBuildersContext): ComposerMenuGroup[] {
  const list = ctx.filesData ?? [];
  if (list.length === 0) return [];
  return [
    {
      id: "files",
      label:
        ctx.filesFor === ""
          ? ctx.t("composerMenu.recentFiles")
          : ctx.t("composerMenu.matchingFiles"),
      items: list.map(
        (f): ComposerMenuItem => ({
          id: f.id,
          label: f.name,
          file: { name: f.name },
          // without storage no file can be sent: the rows say why, disabled
          ...(ctx.filesAvailable
            ? { description: formatFileDescription(f, ctx) }
            : { disabled: true, description: ctx.t("filesUnavailable") }),
          onSelect: () =>
            ctx.onInsertToken({
              kind: "file",
              id: f.id,
              label: f.name,
              icon: { fileType: typeBadge(f.name, f.contentType) },
            }),
        }),
      ),
    },
  ];
}

/**
 * The `@` menu's conversations group (@ conversations spec §3): the sender's matching
 * conversations, newest first, without the one written in and those already in the draft, at
 * most {@link CONVERSATION_MENTION_ROWS}; with {@link MAX_CONVERSATION_REFS} in the draft the
 * rows are disabled and say why.
 */
function buildConversationsGroup(ctx: MenuBuildersContext): ComposerMenuGroup[] {
  const inDraft = new Set(
    ctx.segments.flatMap((s) => (isToken(s) && s.kind === "conversation" ? [s.id] : [])),
  );
  const list = (ctx.conversationsData ?? [])
    .filter((c) => c.id !== ctx.conversationId && !inDraft.has(c.id))
    .slice(0, CONVERSATION_MENTION_ROWS);
  if (list.length === 0) return [];
  const full = inDraft.size >= MAX_CONVERSATION_REFS;
  return [
    {
      id: "conversations",
      label: ctx.t("composerMenu.conversations"),
      items: list.map((c): ComposerMenuItem => {
        const when = formatRelative(c.updatedAt, ctx.locale, ctx.now);
        const title = c.title || ctx.t("composerMenu.untitledConversation");
        const activeDescription = c.agent ? `${c.agent.name} · ${when}` : when;
        const detail = full
          ? {
              disabled: true,
              description: ctx.t("composerMenu.conversationLimit", { max: MAX_CONVERSATION_REFS }),
            }
          : { description: activeDescription };
        return {
          id: `conversation:${c.id}`,
          label: title,
          icon: "chats",
          ...detail,
          onSelect: () => ctx.onInsertToken({ kind: "conversation", id: c.id, label: title }),
        };
      }),
    },
  ];
}

/** A connector's resources (the second level), as the kernel lists them for the query. */
function buildResourcesGroups(
  c: MentionableConnector,
  ctx: MenuBuildersContext,
): ComposerMenuGroup[] {
  const list = (ctx.resources?.resources ?? []).slice(0, MAX_RESOURCE_ROWS);
  if (list.length === 0) return [];
  const mark = { text: c.name, ...(c.icon ? { image: c.icon } : {}) };
  return [
    {
      id: `resources-${c.id}`,
      items: list.map(
        (r): ComposerMenuItem => ({
          id: r.uri,
          label: r.name,
          description: r.description ?? r.uri,
          mark,
          onSelect: () =>
            ctx.onInsertToken({
              kind: "resource",
              id: resourceId(r.connectorId, r.uri),
              label: r.name,
              icon: { initial: c.name, ...(c.icon ? { src: c.icon } : {}) },
            }),
        }),
      ),
    },
  ];
}

/** The `@` menu: the agent's connectors, the library's files, the sender's conversations. */
export function buildAtGroups(m: MenuState, ctx: MenuBuildersContext): ComposerMenuGroup[] {
  if (m.level !== undefined) return buildResourcesGroups(m.level, ctx);
  const filesRows = ctx.showFiles ? buildFilesGroup(ctx) : [];
  if (m.scope === "files") return filesRows;
  return [
    ...(ctx.showConnectors ? buildConnectorsGroup(ctx) : []),
    ...filesRows,
    ...(ctx.showConversations ? buildConversationsGroup(ctx) : []),
  ];
}

/** The + menu (spec §2, inline tokens §4): Add, Abilities, then the agent's connectors. */
export function buildPlusGroups(ctx: MenuBuildersContext): ComposerMenuGroup[] {
  const disabledFileProps = ctx.filesAvailable
    ? {}
    : { disabled: true, description: ctx.t("filesUnavailable") };
  return [
    {
      id: "add",
      label: ctx.t("composerMenu.add"),
      items: [
        {
          id: "upload",
          label: ctx.t("composerMenu.upload"),
          icon: "upload",
          ...disabledFileProps,
          onSelect: ctx.onUploadClick,
        },
        {
          id: "library",
          label: ctx.t("composerMenu.library"),
          icon: "file-text",
          ...disabledFileProps,
          onSelect: () => ctx.onOpenPanel("files"),
        },
        ...(ctx.project !== undefined
          ? [
              {
                id: "project-files",
                label: ctx.t("composerMenu.projectFiles"),
                icon: "folder",
                description:
                  ctx.listUnsupported ??
                  ctx.t("composerMenu.projectFilesHint", { project: ctx.project.name }),
                ...(ctx.listUnsupported !== null ? { disabled: true } : {}),
                onSelect: ctx.onPickProjectFiles,
              } satisfies ComposerMenuItem,
            ]
          : []),
      ],
    },
    {
      id: "abilities",
      label: ctx.t("composerMenu.abilities"),
      items: [
        {
          id: "skills",
          label: ctx.t("composerMenu.skills"),
          icon: "skills",
          onSelect: () => ctx.onOpenPanel("skills"),
        },
      ],
    },
    {
      id: "connectors",
      label: ctx.t("composerMenu.connectors"),
      ...(ctx.connectorsLoading ? { loading: true } : {}),
      items: (ctx.mentionable ?? []).map((c) => buildConnectorItem(c, true, ctx)),
    },
  ];
}

export function selectContentGroups(
  menu: MenuState | null,
  ctx: MenuBuildersContext,
): ComposerMenuGroup[] {
  if (menu === null) return [];
  if (menu.kind === "slash") return buildSlashGroups(ctx);
  if (menu.kind === "at") return buildAtGroups(menu, ctx);
  return buildPlusGroups(ctx);
}

export function buildCommandGroup(
  menu: MenuState | null,
  segments: readonly ComposerSegment[],
  hasCompact: boolean,
  t: ChatTranslator,
  onSelectCompact: () => void,
): ComposerMenuGroup | null {
  const wholeDraft =
    menu?.kind === "slash" &&
    menu.trigger &&
    menu.atStart === true &&
    segments.every((s) => typeof s === "string") &&
    segments.join("").trim() === `/${menu.q}`;
  if (!wholeDraft || !hasCompact) return null;
  return {
    id: "commands",
    label: t("commandsGroup"),
    items: [
      {
        id: "compact",
        label: "compact",
        icon: "terminal",
        description: t("compactCommandHint"),
        onSelect: onSelectCompact,
      },
    ],
  };
}

export type AtEmptyInput = {
  menu: MenuState;
  level: MentionableConnector | undefined;
  resourcesFailed: boolean;
  resourcesError: unknown;
  everyFailed: boolean;
  connectorsFailed: boolean;
  connectorsError: unknown;
  libraryFailed: boolean;
  libraryError: unknown;
  conversationsError: unknown;
  t: ChatTranslator;
  errorMessage: (e: unknown) => string;
};

export function buildAtEmptyMessage(input: AtEmptyInput): string {
  const { level, t, errorMessage } = input;
  if (level !== undefined) {
    return input.resourcesFailed
      ? t("composerMenu.resourcesFailed", { reason: errorMessage(input.resourcesError) })
      : t("composerMenu.noResources", { name: level.name });
  }
  if (input.everyFailed) {
    let err: unknown = input.conversationsError;
    if (input.connectorsFailed) err = input.connectorsError;
    else if (input.libraryFailed) err = input.libraryError;
    return errorMessage(err);
  }
  return t(
    input.menu.kind === "at" && input.menu.scope === "files"
      ? "composerMenu.noFiles"
      : "composerMenu.noAtMatch",
  );
}

export function buildAddPanel(
  menu: MenuState,
  level: MentionableConnector | undefined,
  ctx: MenuBuildersContext,
  onBack: () => void,
): NonNullable<ComposerMenuProps["panel"]> {
  let activeId = "library";
  let title = ctx.t("composerMenu.library");
  if (level) {
    activeId = `connector:${level.id}`;
    title = ctx.t("composerMenu.resourcesHead", { name: level.name });
  } else if (menu.kind === "slash") {
    activeId = "skills";
    title = ctx.t("composerMenu.skills");
  }
  const panelGroups = buildPlusGroups(ctx).map((group) => {
    if (group.id !== "connectors") return group;
    return {
      ...group,
      items: group.items.map((item) =>
        item.drill ? { ...item, onSelect: item.drill.onDrill } : item,
      ),
    };
  });
  return { activeId, title, groups: panelGroups, onBack };
}

export type BuildMenuPropsInput = {
  menu: MenuState;
  groups: ComposerMenuGroup[];
  query: string;
  atQuery: string;
  staleRows: boolean;
  atLoading: boolean;
  atEmpty: string;
  noInvocable: boolean;
  hasCommandGroup: boolean;
  guidance: string;
  guidanceAction: { label: string; href: string } | undefined;
  level: MentionableConnector | undefined;
  everyFailed: boolean;
  failures: string[];
  panel: ComposerMenuProps["panel"];
  onLevelBack: () => void;
  onClose: () => void;
  onSwitch: (kind: "slash" | "at") => void;
  onQueryChange: (q: string) => void;
  t: ChatTranslator;
};

function resolveMenuEmpty(input: BuildMenuPropsInput): string {
  if (input.menu.kind === "at") return input.atEmpty;
  if (input.noInvocable && !input.hasCommandGroup) return input.guidance;
  return input.t("composerMenu.noMatch");
}

function resolveMenuNotice(input: BuildMenuPropsInput): ComposerMenuProps["notice"] | undefined {
  if (input.noInvocable) {
    if (input.hasCommandGroup) {
      return {
        text: input.guidance,
        ...(input.guidanceAction ? { action: input.guidanceAction } : {}),
      };
    }
    return input.guidanceAction ? { action: input.guidanceAction } : undefined;
  }
  if (
    input.menu.kind === "at" &&
    input.level === undefined &&
    !input.everyFailed &&
    input.failures.length > 0
  ) {
    return { text: input.failures.join(" ") };
  }
  return undefined;
}

export function buildComposerMenuProps(input: BuildMenuPropsInput): ComposerMenuProps {
  const notice = resolveMenuNotice(input);
  let navigation: Pick<ComposerMenuProps, "panel" | "level"> = {};
  if (input.panel) {
    navigation = { panel: input.panel };
  } else if (input.level !== undefined) {
    navigation = {
      level: {
        title: input.t("composerMenu.resourcesHead", { name: input.level.name }),
        onBack: input.onLevelBack,
      },
    };
  }
  return {
    kind: input.menu.kind,
    groups: input.groups,
    query: input.menu.kind === "at" ? input.atQuery : input.query,
    // the `@` menu's server rows are the kernel's matches already (its connectors are
    // filtered here), unless they are an earlier query's
    filter: input.menu.kind !== "at" || input.staleRows,
    loading: input.menu.kind === "at" && input.atLoading,
    empty: resolveMenuEmpty(input),
    ...(notice ? { notice } : {}),
    ...navigation,
    onClose: input.onClose,
    onSwitch: input.onSwitch,
    onQueryChange: input.onQueryChange,
    searchLabel: input.t("composerMenu.search"),
  };
}
