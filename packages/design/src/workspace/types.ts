import type { ReactNode } from "react";
import type { AvatarValue } from "../display/avatar";
import type { PresetId } from "../display/avatar-presets";
import type { IconName } from "../icons/paths";
import type { SidebarConversations } from "../shell/sidebar-conversations";

export type WorkspaceIconName = IconName | "folder-dashed";

export type WorkspaceAvatarSource = PresetId | AvatarValue;

export type WorkspaceToolKind = "codex" | "cc";

export type WorkspaceActivityStatus = "run" | "wait" | "done" | "queue" | "offline";

export type WorkspaceMenuEntry =
  | {
      kind: "item";
      id: string;
      label: string;
      icon?: WorkspaceIconName;
      tool?: WorkspaceToolKind;
      avatar?: WorkspaceAvatarSource;
      compact?: "kept" | "drawer" | "hidden" | undefined;
      checked?: boolean;
      danger?: boolean;
      onSelect(): void;
    }
  | { kind: "heading"; id: string; label: string }
  | { kind: "separator"; id: string };

export interface WorkspaceNavItem {
  id: string;
  icon: WorkspaceIconName;
  label: string;
  active?: boolean;
  badge?: number;
  countMore?: boolean | undefined;
  shortcut?: string;
  onSelect(): void;
}

export interface WorkspaceConversationItem {
  id: string;
  title: string;
  icon?: WorkspaceIconName | undefined;
  tool?: WorkspaceToolKind | undefined;
  active?: boolean | undefined;
  unread?: boolean | undefined;
  status?: WorkspaceActivityStatus | undefined;
  time?: string | undefined;
  onSelect(): void;
  menuItems?: WorkspaceMenuEntry[] | undefined;
  onArchive?: (() => void) | undefined;
}

export interface WorkspaceConversationGroup {
  id: string;
  icon: WorkspaceIconName;
  label: string;
  items: WorkspaceConversationItem[];
  afterItems?: ReactNode;
  onNewSession?: (() => void) | undefined;
  menuItems?: WorkspaceMenuEntry[] | undefined;
}

export interface WorkspaceBotItem {
  id: string;
  name: string;
  avatar: WorkspaceAvatarSource;
  summary: string;
  time?: string | undefined;
  status?: Exclude<WorkspaceActivityStatus, "offline"> | undefined;
  active?: boolean | undefined;
  expanded?: boolean | undefined;
  sessions?: WorkspaceConversationItem[] | undefined;
  sessionTotal?: number | undefined;
  afterSessions?: ReactNode;
  onSelect(): void;
  onToggleExpand?: (() => void) | undefined;
  onNewChat?: (() => void) | undefined;
  menuItems?: WorkspaceMenuEntry[] | undefined;
}

export interface WorkspacePendingNotice {
  count: number;
  summary: string;
  onOpen(): void;
}

export interface WorkspaceSidebarProps {
  brand?: ReactNode;
  organizationName: string;
  organizationMenu: WorkspaceMenuEntry[];
  onSearch(): void;
  onCollapse(): void;
  navItems: WorkspaceNavItem[];
  pinnedItems?: WorkspaceConversationItem[] | undefined;
  pinnedBots?: WorkspaceBotItem[] | undefined;
  bots: WorkspaceBotItem[];
  botTotal?: number | null | undefined;
  sessionTools?:
    | {
        filter: SidebarConversations["filter"];
        noResults: boolean;
        onRefresh(): void;
        otherLabel: string;
        onOther(): void;
      }
    | undefined;
  afterBots?: ReactNode;
  scope?: string | undefined;
  afterGroups?: ReactNode;
  botsEmpty?: boolean | undefined;
  emptyBotSummary?: string;
  onCreateBot?: (() => void) | undefined;
  sessionCount?: number | undefined;
  groups: WorkspaceConversationGroup[];
  sessionsEmpty?: boolean | undefined;
  onNewSession?: (() => void) | undefined;
  archivedCount?: number | undefined;
  onOpenArchived?: (() => void) | undefined;
  pendingNotice?: WorkspacePendingNotice | undefined;
  memberName: string;
  accountMenu: WorkspaceMenuEntry[];
  computerMenu: WorkspaceMenuEntry[];
  onOpenSettings(): void;
}

export interface WorkspaceEffortChoice {
  id: string;
  label: string;
  active?: boolean | undefined;
  onSelect(): void;
}

export interface WorkspaceComposerChip {
  id: string;
  label: string;
  icon?: WorkspaceIconName | undefined;
  tool?: WorkspaceToolKind | undefined;
  avatar?: WorkspaceAvatarSource | undefined;
  hideOnCompact?: boolean | undefined;
  menuItems?: WorkspaceMenuEntry[] | undefined;
  onClick?: (() => void) | undefined;
}

export interface WorkspaceComposerProps {
  attachments?: ReactNode;
  hasFiles?: boolean;
  value: string;
  onChange(value: string): void;
  placeholder: string;
  inputRef?: React.RefObject<HTMLTextAreaElement | null> | undefined;
  onSend(): void;
  onStop?: (() => void) | undefined;
  running?: boolean | undefined;
  sendDisabled?: boolean | undefined;
  addMenu?: WorkspaceMenuEntry[] | undefined;
  modeLabel: string;
  modeMenu: WorkspaceMenuEntry[];
  model?:
    | {
        label: string;
        effort?: string | undefined;
        tool?: WorkspaceToolKind | undefined;
        locked?: boolean | undefined;
        menuItems?: WorkspaceMenuEntry[] | undefined;
        effortChoices?: WorkspaceEffortChoice[] | undefined;
      }
    | undefined;
  noModel?: boolean | undefined;
  extras: WorkspaceComposerChip[];
  contextPercent?: number | undefined;
}

export interface WorkspaceRecentItem {
  id: string;
  title: string;
  icon?: WorkspaceIconName | undefined;
  tool?: WorkspaceToolKind | undefined;
  colored?: boolean | undefined;
  meta: string;
  onSelect(): void;
}

export interface WorkspaceOnboardingCard {
  id: string;
  title: string;
  description: string;
  onSelect(): void;
}

export interface WorkspaceModelNotice {
  retryText?: boolean;
  message: string;
  actionLabel?: string | undefined;
  onAction?: (() => void) | undefined;
}

export interface WorkspaceHomeProps {
  pending?: ReactNode;
  extraNotice?: WorkspaceModelNotice | undefined;
  greeting: string;
  showLake?: boolean | undefined;
  composer: WorkspaceComposerProps;
  modelNotice?: WorkspaceModelNotice | undefined;
  recentTitle?: string | undefined;
  recentItems?: WorkspaceRecentItem[] | undefined;
  onboardingCards?: WorkspaceOnboardingCard[] | undefined;
}

export interface WorkspaceToolStep {
  id: string;
  icon: WorkspaceIconName;
  code: string;
  meta?: string | undefined;
}

export interface WorkspaceToolSummary {
  details?: ReactNode;
  id: string;
  label: string;
  meta?: string | undefined;
  expanded: boolean;
  onToggle(): void;
  steps: WorkspaceToolStep[];
}

export interface WorkspaceThreadAction {
  id: string;
  label: string;
  icon?: WorkspaceIconName | undefined;
  onClick(): void;
}

export interface WorkspaceThreadEntry {
  needsComputer?: boolean;
  onComputer?: (() => void) | undefined;
  content?: ReactNode;
  replyRef?: React.RefCallback<HTMLElement> | undefined;
  footerTime?: string | undefined;
  onCopy?: (() => void) | undefined;
  id: string;
  kind: "user" | "assistant" | "tool" | "action";
  text?: string | undefined;
  tool?: WorkspaceToolSummary | undefined;
  action?: WorkspaceThreadAction | undefined;
}

export interface WorkspaceThreadProps {
  follow?: boolean;
  above?: ReactNode;
  below?: ReactNode;
  notice?: WorkspaceModelNotice | undefined;
  entries: WorkspaceThreadEntry[];
  footerTime?: string | undefined;
  onCopy?: (() => void) | undefined;
  status?: { kind: "run" | "wait"; text: string } | undefined;
  composer: WorkspaceComposerProps;
}

export interface WorkspaceSearchItem {
  id: string;
  label: string;
  category: string;
  keywords?: string | undefined;
  icon?: WorkspaceIconName | undefined;
  tool?: WorkspaceToolKind | undefined;
  avatar?: WorkspaceAvatarSource | undefined;
  onSelect(): void;
}

export interface WorkspaceToastState {
  message: string;
  undoLabel?: string | undefined;
  onUndo?: (() => void) | undefined;
}

export interface WorkspaceTitleBarProps {
  title?: string | undefined;
  icon?: WorkspaceIconName | undefined;
  tool?: WorkspaceToolKind | undefined;
  menuItems?: WorkspaceMenuEntry[] | undefined;
}

export interface WorkspaceShellProps {
  fillViewport?: boolean;
  sidebar: WorkspaceSidebarProps;
  titleBar?: WorkspaceTitleBarProps | undefined;
  collapsed?: boolean | undefined;
  drawerOpen?: boolean | undefined;
  onDrawerOpenChange?: ((open: boolean) => void) | undefined;
  onToggleSidebar(): void;
  onCloseDrawer?: (() => void) | undefined;
  onOpenSearch?: (() => void) | undefined;
  toast?: WorkspaceToastState | null | undefined;
  children: ReactNode;
}
