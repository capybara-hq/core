"use client";

import {
  applyTheme,
  formatWorkspaceCopy,
  type PresetId,
  parseTheme,
  type Theme,
  useDesignLocale,
  useDesignT,
  type WorkspaceActivityStatus,
  type WorkspaceBotItem,
  type WorkspaceComposerChip,
  type WorkspaceComposerProps,
  WorkspaceConnectDialog,
  type WorkspaceConversationGroup,
  type WorkspaceConversationItem,
  WorkspaceHome,
  type WorkspaceMenuEntry,
  type WorkspaceModelNotice,
  type WorkspaceNavItem,
  type WorkspaceOnboardingCard,
  type WorkspaceRecentItem,
  WorkspaceRenameDialog,
  WorkspaceSearchDialog,
  type WorkspaceSearchItem,
  WorkspaceShell,
  WorkspaceThread,
  type WorkspaceThreadEntry,
  type WorkspaceTitleBarProps,
  type WorkspaceToastState,
  type WorkspaceToolKind,
} from "@capybara-hq/design";
import { PAGE_FIXTURE } from "@capybara-hq/design/fixtures";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type DirectPreset = {
  view: "new" | "note" | "n2";
  who?: string;
  empty?: boolean;
  noModel?: "admin" | "member";
  needsComputer?: boolean;
};

type SessionRecord = {
  id: string;
  title: string;
  tool?: WorkspaceToolKind | undefined;
  project?: string | undefined;
  time?: string | undefined;
  unread?: boolean | undefined;
  status?: WorkspaceActivityStatus | undefined;
  hasSlackStep?: boolean | undefined;
  messages?: readonly [string, string] | undefined;
  needsComputer?: boolean | undefined;
};

type Translate = ReturnType<typeof useDesignT>;

const MODELS = ["Opus 5.6", "Sonnet 5.6", "6.3 Astra"] as const;
const MODES = [
  "ws.composer.mode.readOnly",
  "ws.composer.mode.ask",
  "ws.composer.mode.auto",
  "ws.composer.mode.fullAccess",
] as const;
const EFFORTS = [
  "ws.composer.effort.low",
  "ws.composer.effort.medium",
  "ws.composer.effort.high",
] as const;

const DIRECT_CONNECT_CMD = "capybara-device login --url https://capy.example.com";

function initialSessions(needsComputer: boolean): Record<string, SessionRecord> {
  const { sessions, direct } = PAGE_FIXTURE;
  const map: Record<string, SessionRecord> = {
    codex: {
      id: "codex",
      title: sessions.codex.t,
      tool: "codex",
      project: sessions.codex.p,
      status: "run",
    },
    limits: {
      id: "limits",
      title: sessions.limits.t,
      time: sessions.limits.time,
      hasSlackStep: true,
      messages: direct.limits,
    },
    build: {
      id: "build",
      title: sessions.build.t,
      tool: "codex",
      project: sessions.build.p,
      time: sessions.build.time,
      messages: sessions.build.m,
    },
    flag: {
      id: "flag",
      title: sessions.flag.t,
      tool: "cc",
      project: sessions.flag.p,
      time: sessions.flag.time,
      messages: sessions.flag.m,
    },
    slow: {
      id: "slow",
      title: sessions.slow.t,
      tool: "cc",
      project: sessions.slow.p,
      status: "run",
      messages: sessions.slow.m,
    },
    icon: {
      id: "icon",
      title: sessions.icon.t,
      tool: "codex",
      project: sessions.icon.p,
      time: sessions.icon.time,
      unread: true,
      messages: sessions.icon.m,
    },
    note: {
      id: "note",
      title: sessions.note.t,
      time: sessions.note.time,
      hasSlackStep: true,
      messages: direct.note,
    },
  };
  if (needsComputer) {
    map.n2 = {
      id: "n2",
      title: direct.n2.t,
      time: direct.n2.time,
      messages: direct.n2.m,
      needsComputer: true,
    };
  }
  return map;
}

function localToolOf(who: string): WorkspaceToolKind | undefined {
  const hit = PAGE_FIXTURE.direct.tools.find(([name]) => name === who);
  return hit ? (hit[1] as WorkspaceToolKind) : undefined;
}

function placeholderFor(who: string, t: Translate): string {
  if (who === t("ws.directChat") || who === "直接聊") return t("ws.composer.homePlaceholder");
  if (/^[A-Z]/.test(who)) {
    return formatWorkspaceCopy(t("ws.composer.assignLatinPlaceholder"), { name: who });
  }
  return formatWorkspaceCopy(t("ws.composer.assignPlaceholder"), { name: who });
}

function botTimeOf(id: "xiaoli" | "recon" | "duty"): string | undefined {
  if (id === "xiaoli") return PAGE_FIXTURE.direct.assistant.t;
  if (id === "recon") return PAGE_FIXTURE.bots.recon.t;
  return undefined;
}

function buildHomeExtras(opts: {
  who: string;
  device: string;
  project: string;
  directChatLabel: string;
  noComputerLabel: string;
  t: Translate;
  onSelectWho(name: string, withComputer?: boolean): void;
  onSelectDevice(name: string): void;
  onSelectProject(name: string): void;
  onAddFolder(): void;
}): WorkspaceComposerChip[] {
  const { who, device, project, directChatLabel, noComputerLabel, t } = opts;
  const noComputer = device === noComputerLabel;
  const tool = localToolOf(who);
  const matchedBot = Object.values(PAGE_FIXTURE.bots).find((b) => b.n === who);

  const whoMenu: WorkspaceMenuEntry[] = [
    {
      kind: "item",
      id: "direct",
      icon: "channel",
      label: directChatLabel,
      checked: who === directChatLabel,
      onSelect: () => opts.onSelectWho(directChatLabel),
    },
    { kind: "separator", id: "s1" },
    {
      kind: "heading",
      id: "h1",
      label: formatWorkspaceCopy(t("ws.composer.toolsOn"), { name: PAGE_FIXTURE.computer }),
    },
    ...PAGE_FIXTURE.direct.tools.map(([name, key]) => ({
      kind: "item" as const,
      id: key,
      tool: key as WorkspaceToolKind,
      label: name,
      checked: who === name,
      onSelect: () => opts.onSelectWho(name, true),
    })),
    { kind: "separator", id: "s2" },
    { kind: "heading", id: "h2", label: t("ws.section.bots") },
    ...Object.values(PAGE_FIXTURE.bots).map((bot) => ({
      kind: "item" as const,
      id: bot.n,
      avatar: bot.a as PresetId,
      label: bot.n,
      checked: who === bot.n,
      onSelect: () => opts.onSelectWho(bot.n),
    })),
  ];

  const whereMenu: WorkspaceMenuEntry[] = [
    {
      kind: "item",
      id: "none",
      icon: "circle-dashed",
      label: noComputerLabel,
      checked: noComputer,
      onSelect: () => opts.onSelectDevice(noComputerLabel),
    },
    {
      kind: "item",
      id: "pc",
      icon: "laptop",
      label: PAGE_FIXTURE.computer,
      checked: !noComputer,
      onSelect: () => opts.onSelectDevice(PAGE_FIXTURE.computer),
    },
  ];

  const list: WorkspaceComposerChip[] = [
    {
      id: "who",
      label: who,
      icon: who === directChatLabel ? "channel" : undefined,
      tool,
      avatar: matchedBot ? (matchedBot.a as PresetId) : undefined,
      menuItems: whoMenu,
    },
    {
      id: "where",
      label: device,
      icon: noComputer ? "circle-dashed" : "laptop",
      menuItems: whereMenu,
    },
  ];

  if (!noComputer) {
    const projects = [PAGE_FIXTURE.sessions.codex.p, PAGE_FIXTURE.sessions.slow.p];
    list.push({
      id: "project",
      label: project,
      icon: "folder-git-2",
      menuItems: [
        {
          kind: "heading",
          id: "ph",
          label: formatWorkspaceCopy(t("ws.computer.projects"), { name: PAGE_FIXTURE.computer }),
        },
        ...projects.map((p) => ({
          kind: "item" as const,
          id: p,
          icon: "folder-git-2" as const,
          label: p,
          checked: project === p,
          onSelect: () => opts.onSelectProject(p),
        })),
        { kind: "separator", id: "psep" },
        {
          kind: "item",
          id: "add-folder",
          icon: "plus",
          label: t("ws.computer.addFolder"),
          onSelect: opts.onAddFolder,
        },
      ],
    });
  }
  return list;
}

function buildThreadExtras(opts: {
  activeSession: SessionRecord | undefined;
  computerMenu: WorkspaceMenuEntry[];
  noComputerLabel: string;
  locale: "zh" | "en";
  t: Translate;
}): WorkspaceComposerChip[] {
  const { activeSession, computerMenu, noComputerLabel, locale, t } = opts;
  if (activeSession?.project) {
    return [
      { id: "dev", label: PAGE_FIXTURE.computer, icon: "laptop", menuItems: computerMenu },
      { id: "proj", label: activeSession.project, icon: "folder-git-2" },
    ];
  }
  return [
    { id: "dev", label: noComputerLabel, icon: "circle-dashed", menuItems: computerMenu },
    {
      id: "connectors",
      label: locale === "zh" ? "Slack、GitHub" : "Slack, GitHub",
      icon: "connector",
      hideOnCompact: true,
      menuItems: [
        { kind: "heading", id: "ch", label: t("ws.composer.connectorsHeading") },
        {
          kind: "item",
          id: "slack",
          icon: "connector",
          label: "Slack",
          checked: true,
          onSelect: () => {},
        },
        {
          kind: "item",
          id: "github",
          icon: "connector",
          label: "GitHub",
          checked: true,
          onSelect: () => {},
        },
      ],
    },
  ];
}

function buildThreadEntries(opts: {
  session: SessionRecord | undefined;
  locale: "zh" | "en";
  expanded: boolean;
  onToggleTool(): void;
  onNewWithComputer(): void;
  extra: WorkspaceThreadEntry[];
  t: Translate;
}): WorkspaceThreadEntry[] {
  const { session, locale, expanded, onToggleTool, onNewWithComputer, extra, t } = opts;
  if (!session) return [];
  const list: WorkspaceThreadEntry[] = [];
  if (session.messages) {
    list.push({ id: `${session.id}-u0`, kind: "user", text: session.messages[0] });
    if (session.hasSlackStep) {
      list.push({
        id: `${session.id}-tool`,
        kind: "tool",
        tool: {
          id: "k",
          label: locale === "zh" ? "在 Slack 找到 2 条讨论" : "Found 2 discussions in Slack",
          meta: locale === "zh" ? "3 秒" : "3s",
          expanded,
          onToggle: onToggleTool,
          steps: [
            {
              id: "s1",
              icon: "channel",
              code: "#pay-release",
              meta: locale === "zh" ? "2 条" : "2 messages",
            },
          ],
        },
      });
    }
    list.push({ id: `${session.id}-a0`, kind: "assistant", text: session.messages[1] });
    if (session.needsComputer) {
      list.push({
        id: `${session.id}-newpc`,
        kind: "action",
        action: {
          id: "newpc",
          icon: "laptop",
          label: t("ws.thread.newWithComputer"),
          onClick: onNewWithComputer,
        },
      });
    }
  }
  return [...list, ...extra];
}

function DirectWorkspaceFixture({ preset }: { preset: DirectPreset }) {
  const t = useDesignT();
  const locale = useDesignLocale();
  const directChatLabel = t("ws.directChat");
  const noComputerLabel = t("ws.computer.none");
  const initialWho = preset.who ?? directChatLabel;
  const initialTool = localToolOf(initialWho);

  const [view, setView] = useState<string>(preset.view);
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>("dark");
  const [who, setWho] = useState(initialWho);
  const [device, setDevice] = useState(initialTool ? PAGE_FIXTURE.computer : noComputerLabel);
  const [project, setProject] = useState<string>(PAGE_FIXTURE.sessions.codex.p);
  const [modeKey, setModeKey] = useState<(typeof MODES)[number]>("ws.composer.mode.auto");
  const [modelName, setModelName] = useState<string>(
    initialTool === "codex" ? "6.3 Astra" : MODELS[0],
  );
  const [effortKey, setEffortKey] = useState<(typeof EFFORTS)[number]>("ws.composer.effort.medium");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [botIds] = useState<readonly ("xiaoli" | "recon" | "duty")[]>(() =>
    preset.empty ? [] : ["xiaoli", "recon", "duty"],
  );
  const [sessions, setSessions] = useState<Record<string, SessionRecord>>(() =>
    preset.empty ? {} : initialSessions(Boolean(preset.needsComputer)),
  );
  const [directOrder, setDirectOrder] = useState<string[]>(() =>
    !preset.empty && preset.needsComputer ? ["n2"] : [],
  );
  const [archivedIds, setArchivedIds] = useState<Record<string, boolean>>({});
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({ xiaoli: true });
  const [toolExpanded, setToolExpanded] = useState(false);
  const [extraMessages, setExtraMessages] = useState<Record<string, WorkspaceThreadEntry[]>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [toast, setToast] = useState<WorkspaceToastState | null>(null);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setTheme(parseTheme(document.documentElement.dataset.theme));
  }, []);

  const showToast = useCallback((next: WorkspaceToastState) => {
    setToast(next);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  const toggleTheme = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  }, [theme]);

  const togglePin = useCallback((id: string) => {
    setPinnedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const archiveSession = useCallback(
    (id: string) => {
      const target = sessions[id];
      if (!target) return;
      const previousView = view;
      setArchivedIds((prev) => ({ ...prev, [id]: true }));
      setPinnedIds((prev) => prev.filter((x) => x !== id));
      if (view === id) setView("new");
      showToast({
        message: formatWorkspaceCopy(t("ws.toast.archived"), { title: target.title }),
        undoLabel: t("ws.toast.undo"),
        onUndo: () => {
          setArchivedIds((prev) => {
            const copy = { ...prev };
            delete copy[id];
            return copy;
          });
          setView(previousView);
          setToast(null);
        },
      });
    },
    [sessions, showToast, t, view],
  );

  const startNewIn = useCallback(
    (targetProject?: string) => {
      setView("new");
      setWho(directChatLabel);
      setDrawerOpen(false);
      if (targetProject) {
        setDevice(PAGE_FIXTURE.computer);
        setProject(targetProject);
      } else {
        setDevice(noComputerLabel);
      }
    },
    [directChatLabel, noComputerLabel],
  );

  const openSession = useCallback((id: string) => {
    setView(id);
    setDrawerOpen(false);
    setSessions((prev) => {
      const cur = prev[id];
      if (!cur?.unread) return prev;
      return { ...prev, [id]: { ...cur, unread: false } };
    });
  }, []);

  const sessionMenu = useCallback(
    (id: string): WorkspaceMenuEntry[] => [
      {
        kind: "item",
        id: "rename",
        icon: "pencil",
        label: t("ws.row.rename"),
        onSelect: () => setRenameId(id),
      },
      {
        kind: "item",
        id: "pin",
        icon: "pin",
        label: pinnedIds.includes(id) ? t("ws.row.unpin") : t("ws.row.pin"),
        onSelect: () => togglePin(id),
      },
      { kind: "separator", id: "sep" },
      {
        kind: "item",
        id: "archive",
        icon: "archive",
        label: t("ws.row.archive"),
        onSelect: () => archiveSession(id),
      },
    ],
    [archiveSession, pinnedIds, t, togglePin],
  );

  const toConversationItem = useCallback(
    (id: string): WorkspaceConversationItem | null => {
      if (archivedIds[id]) return null;
      const item = sessions[id];
      if (!item) return null;
      return {
        id: item.id,
        title: item.title,
        icon: item.tool ? undefined : "channel",
        tool: item.tool,
        active: view === id,
        unread: item.unread,
        status: item.status,
        time: item.time,
        onSelect: () => openSession(id),
        menuItems: sessionMenu(id),
        onArchive: () => archiveSession(id),
      };
    },
    [archivedIds, archiveSession, openSession, sessionMenu, sessions, view],
  );

  const bots: WorkspaceBotItem[] = useMemo(() => {
    return botIds.map((id) => {
      const bot = PAGE_FIXTURE.bots[id];
      const summary = id === "xiaoli" ? PAGE_FIXTURE.direct.assistant.l : bot.role;
      const child = id === "xiaoli" ? toConversationItem("limits") : null;
      return {
        id,
        name: bot.n,
        avatar: bot.a as PresetId,
        summary,
        time: botTimeOf(id),
        active: view === id,
        expanded: Boolean(expandedBots[id]),
        sessions: child ? [child] : undefined,
        onSelect: () => {
          setView("new");
          setWho(bot.n);
          setDrawerOpen(false);
        },
        onToggleExpand: () => setExpandedBots((prev) => ({ ...prev, [id]: !prev[id] })),
        onNewChat: () => {
          setView("new");
          setWho(bot.n);
          setDrawerOpen(false);
        },
        menuItems: [
          {
            kind: "item",
            id: "new",
            icon: "plus",
            label: t("ws.bot.newChat"),
            onSelect: () => {
              setView("new");
              setWho(bot.n);
            },
          },
          {
            kind: "item",
            id: "pin",
            icon: "pin",
            label: pinnedIds.includes(id) ? t("ws.row.unpin") : t("ws.row.pin"),
            onSelect: () => togglePin(id),
          },
          {
            kind: "item",
            id: "edit",
            icon: "pencil",
            label: t("ws.row.edit"),
            onSelect: () => showToast({ message: bot.n }),
          },
        ],
      };
    });
  }, [botIds, expandedBots, pinnedIds, showToast, t, toConversationItem, togglePin, view]);

  const groups: WorkspaceConversationGroup[] = useMemo(() => {
    const make = (
      id: string,
      icon: "folder-dashed" | "folder-git-2",
      label: string,
      ids: string[],
      projectKey?: string,
    ): WorkspaceConversationGroup => ({
      id,
      icon,
      label,
      items: ids
        .map((itemId) => toConversationItem(itemId))
        .filter((x): x is WorkspaceConversationItem => x !== null),
      onNewSession: () => startNewIn(projectKey),
      menuItems: [
        {
          kind: "item",
          id: "new",
          icon: "plus",
          label: t("ws.row.newSession"),
          onSelect: () => startNewIn(projectKey),
        },
      ],
    });
    return [
      make("direct", "folder-dashed", directChatLabel, [...directOrder, "note"]),
      make(
        "pay-core",
        "folder-git-2",
        PAGE_FIXTURE.sessions.codex.p,
        ["codex", "build", "flag"],
        PAGE_FIXTURE.sessions.codex.p,
      ),
      make(
        "pay-web",
        "folder-git-2",
        PAGE_FIXTURE.sessions.slow.p,
        ["slow", "icon"],
        PAGE_FIXTURE.sessions.slow.p,
      ),
    ];
  }, [directChatLabel, directOrder, startNewIn, t, toConversationItem]);

  const visibleSessionCount = useMemo(
    () => groups.reduce((acc, group) => acc + group.items.length, 0),
    [groups],
  );
  const archivedBaseline = preset.empty ? 0 : PAGE_FIXTURE.direct.archived.length;
  const archivedCount = archivedBaseline + Object.values(archivedIds).filter(Boolean).length;
  const botsEmpty = bots.length === 0;
  const sessionsEmpty = visibleSessionCount === 0 && archivedCount === 0;
  const homeEmpty = botsEmpty && sessionsEmpty;

  const navItems: WorkspaceNavItem[] = useMemo(
    () => [
      {
        id: "new",
        icon: "square-pen",
        label: t("ws.nav.new"),
        active: view === "new",
        onSelect: () => setView("new"),
      },
      {
        id: "inbox",
        icon: "inbox",
        label: t("ws.nav.inbox"),
        onSelect: () => showToast({ message: t("ws.nav.inbox") }),
      },
      {
        id: "auto",
        icon: "clock-3",
        label: t("ws.nav.automations"),
        onSelect: () => showToast({ message: t("ws.nav.automations") }),
      },
      {
        id: "plug",
        icon: "blocks",
        label: t("ws.nav.plugins"),
        onSelect: () => showToast({ message: t("ws.nav.plugins") }),
      },
    ],
    [showToast, t, view],
  );

  const activeSession = view === "new" ? undefined : sessions[view];
  const activeTool = activeSession?.tool ?? (view === "new" ? localToolOf(who) : undefined);
  const noModel = Boolean(preset.noModel);

  const handleSend = useCallback(() => {
    if (noModel) return;
    const text = (drafts[view] ?? "").trim();
    if (!text) return;
    setDrafts((prev) => ({ ...prev, [view]: "" }));
    if (view === "new") {
      const id = `n-${Date.now()}`;
      const record: SessionRecord = {
        id,
        title: text.slice(0, 18),
        tool: localToolOf(who),
        project: device !== noComputerLabel ? project : undefined,
        time: t("sidebar.now"),
      };
      setSessions((prev) => ({ ...prev, [id]: record }));
      setDirectOrder((prev) => [id, ...prev]);
      setExtraMessages((prev) => ({ ...prev, [id]: [{ id: `${id}-u`, kind: "user", text }] }));
      setView(id);
      return;
    }
    setExtraMessages((prev) => ({
      ...prev,
      [view]: [...(prev[view] ?? []), { id: `u-${Date.now()}`, kind: "user", text }],
    }));
  }, [device, drafts, noComputerLabel, noModel, project, t, view, who]);

  const computerMenu: WorkspaceMenuEntry[] = useMemo(
    () => [
      { kind: "heading", id: "h", label: t("ws.computer.heading") },
      {
        kind: "item",
        id: "pc",
        icon: "laptop",
        label: formatWorkspaceCopy(t("ws.computer.online"), { name: PAGE_FIXTURE.computer }),
        checked: true,
        onSelect: () => {},
      },
      { kind: "separator", id: "sep" },
      {
        kind: "item",
        id: "add",
        icon: "plus",
        label: t("ws.computer.connectAnother"),
        onSelect: () => setConnectOpen(true),
      },
    ],
    [t],
  );

  const extras = useMemo(
    () =>
      view === "new"
        ? buildHomeExtras({
            who,
            device,
            project,
            directChatLabel,
            noComputerLabel,
            t,
            onSelectWho: (name, withComputer) => {
              setWho(name);
              if (withComputer) setDevice(PAGE_FIXTURE.computer);
              if (localToolOf(name) === "codex") setModelName("6.3 Astra");
            },
            onSelectDevice: (name) => {
              setDevice(name);
              if (name === noComputerLabel && localToolOf(who)) setWho(directChatLabel);
            },
            onSelectProject: setProject,
            onAddFolder: () => showToast({ message: t("ws.computer.addFolder") }),
          })
        : buildThreadExtras({ activeSession, computerMenu, noComputerLabel, locale, t }),
    [
      activeSession,
      computerMenu,
      device,
      directChatLabel,
      locale,
      noComputerLabel,
      project,
      showToast,
      t,
      view,
      who,
    ],
  );

  const composer: WorkspaceComposerProps = {
    value: drafts[view] ?? "",
    onChange: (next) => setDrafts((prev) => ({ ...prev, [view]: next })),
    placeholder: view === "new" ? placeholderFor(who, t) : t("ws.composer.placeholder"),
    inputRef,
    onSend: handleSend,
    sendDisabled: noModel,
    addMenu: activeTool
      ? undefined
      : [
          {
            kind: "item",
            id: "files",
            icon: "paperclip",
            label: t("ws.composer.addFiles"),
            onSelect: () => showToast({ message: t("ws.composer.addFiles") }),
          },
          {
            kind: "item",
            id: "mention",
            icon: "at-sign",
            label: t("ws.composer.addMention"),
            onSelect: () => setSearchOpen(true),
          },
        ],
    modeLabel: t(modeKey),
    modeMenu: MODES.map((key) => ({
      kind: "item",
      id: key,
      label: t(key),
      checked: modeKey === key,
      onSelect: () => setModeKey(key),
    })),
    noModel,
    model: noModel
      ? undefined
      : {
          label: modelName,
          effort: t(effortKey),
          tool: activeTool,
          locked: Boolean(activeSession?.tool),
          menuItems: [
            { kind: "heading", id: "h", label: t("ws.composer.modelHeading") },
            ...MODELS.map((name) => ({
              kind: "item" as const,
              id: name,
              label: name,
              checked: modelName === name,
              onSelect: () => setModelName(name),
            })),
          ],
          effortChoices: EFFORTS.map((key) => ({
            id: key,
            label: t(key),
            active: effortKey === key,
            onSelect: () => setEffortKey(key),
          })),
        },
    extras,
    contextPercent: view === "new" ? undefined : 38,
  };

  const recentItems: WorkspaceRecentItem[] | undefined = homeEmpty
    ? undefined
    : (["codex", "icon", "build"] as const).flatMap((id) => {
        const s = sessions[id];
        if (!s) return [];
        return [
          {
            id,
            title: s.title,
            tool: s.tool,
            colored: s.status === "run" || Boolean(s.unread),
            meta: s.status === "run" ? t("ws.status.working") : (s.time ?? ""),
            onSelect: () => openSession(id),
          },
        ];
      });

  const onboardingCards: WorkspaceOnboardingCard[] | undefined = homeEmpty
    ? [
        {
          id: "chat",
          title: t("ws.onboarding.chatTitle"),
          description: t("ws.onboarding.chatDesc"),
          onSelect: () => inputRef.current?.focus(),
        },
        {
          id: "computer",
          title: t("ws.onboarding.computerTitle"),
          description: t("ws.onboarding.computerDesc"),
          onSelect: () => setConnectOpen(true),
        },
        {
          id: "bot",
          title: t("ws.onboarding.botTitle"),
          description: t("ws.onboarding.botDesc"),
          onSelect: () => showToast({ message: t("ws.bot.new") }),
        },
      ]
    : undefined;

  let modelNotice: WorkspaceModelNotice | undefined;
  if (preset.noModel === "admin") {
    modelNotice = {
      message: t("ws.noModel.admin"),
      actionLabel: t("ws.noModel.adminAction"),
      onAction: () => showToast({ message: t("ws.noModel.adminAction") }),
    };
  } else if (preset.noModel === "member") {
    modelNotice = {
      message: formatWorkspaceCopy(t("ws.noModel.member"), { name: PAGE_FIXTURE.direct.admin }),
    };
  }

  const threadEntries = useMemo(
    () =>
      buildThreadEntries({
        session: activeSession,
        locale,
        expanded: toolExpanded,
        onToggleTool: () => setToolExpanded((prev) => !prev),
        onNewWithComputer: () => {
          setDrafts((prev) => ({ ...prev, new: activeSession?.messages?.[0] ?? "" }));
          setView("new");
          setWho(directChatLabel);
          setDevice(PAGE_FIXTURE.computer);
          setDrawerOpen(false);
        },
        extra: activeSession ? (extraMessages[activeSession.id] ?? []) : [],
        t,
      }),
    [activeSession, directChatLabel, extraMessages, locale, t, toolExpanded],
  );

  const searchItems: WorkspaceSearchItem[] = useMemo(
    () => [
      ...bots.map((b) => ({
        id: `bot-${b.id}`,
        label: b.name,
        category: t("ws.section.bots"),
        keywords: b.summary,
        avatar: b.avatar,
        onSelect: b.onSelect,
      })),
      ...Object.values(sessions)
        .filter((s) => !archivedIds[s.id])
        .map((s) => ({
          id: `ses-${s.id}`,
          label: s.title,
          category: s.project ?? t("ws.session"),
          tool: s.tool,
          icon: s.tool ? undefined : ("channel" as const),
          onSelect: () => openSession(s.id),
        })),
      {
        id: "p-inbox",
        label: t("ws.nav.inbox"),
        category: t("ws.page"),
        icon: "inbox",
        onSelect: () => {},
      },
      {
        id: "p-auto",
        label: t("ws.nav.automations"),
        category: t("ws.page"),
        icon: "clock-3",
        onSelect: () => {},
      },
      {
        id: "p-plug",
        label: t("ws.nav.plugins"),
        category: t("ws.page"),
        icon: "blocks",
        onSelect: () => {},
      },
      {
        id: "p-set",
        label: t("ws.footer.settings"),
        category: t("ws.page"),
        icon: "settings",
        onSelect: () => {},
      },
    ],
    [archivedIds, bots, openSession, sessions, t],
  );

  const titleBar: WorkspaceTitleBarProps | undefined = activeSession
    ? {
        title: activeSession.title,
        tool: activeSession.tool,
        icon: activeSession.tool ? undefined : "channel",
        menuItems: sessionMenu(activeSession.id),
      }
    : undefined;

  const pinnedBots = bots.filter((b) => pinnedIds.includes(b.id));
  const pinnedSessions = pinnedIds
    .map((id) => toConversationItem(id))
    .filter((x): x is WorkspaceConversationItem => x !== null);

  return (
    <>
      <WorkspaceShell
        collapsed={collapsed}
        drawerOpen={drawerOpen}
        onDrawerOpenChange={setDrawerOpen}
        onToggleSidebar={() => setCollapsed((prev) => !prev)}
        onCloseDrawer={() => setDrawerOpen(false)}
        onOpenSearch={() => setSearchOpen(true)}
        titleBar={titleBar}
        toast={toast}
        sidebar={{
          organizationName: PAGE_FIXTURE.direct.organization,
          organizationMenu: [
            { kind: "heading", id: "oh", label: t("ws.org.heading") },
            {
              kind: "item",
              id: "org-cur",
              label: PAGE_FIXTURE.direct.organization,
              checked: true,
              onSelect: () => {},
            },
            { kind: "separator", id: "osep" },
            {
              kind: "item",
              id: "members",
              icon: "users",
              label: t("ws.org.members"),
              onSelect: () => showToast({ message: t("ws.org.members") }),
            },
          ],
          onSearch: () => setSearchOpen(true),
          onCollapse: () => setCollapsed((prev) => !prev),
          navItems,
          pinnedBots,
          pinnedItems: pinnedSessions,
          bots,
          botsEmpty,
          onCreateBot: () => showToast({ message: t("ws.bot.new") }),
          sessionCount: sessionsEmpty ? undefined : visibleSessionCount,
          groups,
          sessionsEmpty,
          onNewSession: () => startNewIn(),
          archivedCount: sessionsEmpty ? undefined : archivedCount,
          onOpenArchived: () => showToast({ message: t("ws.sessions.archived") }),
          memberName: PAGE_FIXTURE.direct.member,
          accountMenu: [
            {
              kind: "item",
              id: "theme",
              icon: theme === "dark" ? "sun" : "moon",
              label: theme === "dark" ? t("ws.theme.toLight") : t("ws.theme.toDark"),
              onSelect: toggleTheme,
            },
            {
              kind: "item",
              id: "settings",
              icon: "settings",
              label: t("ws.footer.settings"),
              onSelect: () => showToast({ message: t("ws.footer.settings") }),
            },
          ],
          computerMenu,
          onOpenSettings: () => showToast({ message: t("ws.footer.settings") }),
        }}
      >
        {view === "new" ? (
          <WorkspaceHome
            greeting={formatWorkspaceCopy(t("ws.greeting.evening"), {
              name: PAGE_FIXTURE.direct.member,
            })}
            composer={composer}
            modelNotice={modelNotice}
            recentTitle={homeEmpty ? undefined : t("ws.section.recent")}
            recentItems={recentItems}
            onboardingCards={onboardingCards}
          />
        ) : (
          <WorkspaceThread
            entries={threadEntries}
            footerTime={activeSession?.time ?? t("sidebar.now")}
            onCopy={() => showToast({ message: t("ws.thread.copied") })}
            composer={composer}
          />
        )}
      </WorkspaceShell>

      <WorkspaceSearchDialog open={searchOpen} onOpenChange={setSearchOpen} items={searchItems} />
      <WorkspaceConnectDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        command={DIRECT_CONNECT_CMD}
        onCopyCommand={() => showToast({ message: t("ws.thread.copied") })}
      />
      {renameId && sessions[renameId] ? (
        <WorkspaceRenameDialog
          key={renameId}
          open
          onOpenChange={(open) => {
            if (!open) setRenameId(null);
          }}
          initialTitle={sessions[renameId].title}
          onSave={(nextTitle) =>
            setSessions((prev) => {
              const current = prev[renameId];
              if (!current) return prev;
              return { ...prev, [renameId]: { ...current, title: nextTitle } };
            })
          }
        />
      ) : null}
    </>
  );
}

export function PageDirectFirst() {
  return <DirectWorkspaceFixture preset={{ view: "new", empty: true }} />;
}

export function PageDirectNew() {
  return <DirectWorkspaceFixture preset={{ view: "new", who: "Codex" }} />;
}

export function PageDirectChat() {
  return <DirectWorkspaceFixture preset={{ view: "note" }} />;
}

export function PageDirectNeedsComputer() {
  return <DirectWorkspaceFixture preset={{ view: "n2", needsComputer: true }} />;
}

export function PageDirectNoModelAdmin() {
  return <DirectWorkspaceFixture preset={{ view: "new", empty: true, noModel: "admin" }} />;
}

export function PageDirectNoModelMember() {
  return <DirectWorkspaceFixture preset={{ view: "new", empty: true, noModel: "member" }} />;
}
