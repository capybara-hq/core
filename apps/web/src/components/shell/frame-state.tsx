"use client";

import {
  type DrawerRecent,
  type SidebarConversations,
  useManagementHandoff,
} from "@capybara-hq/design";
import { IsRestoringProvider } from "@tanstack/react-query";
import { createContext, type ReactNode, useSyncExternalStore } from "react";
import type { OrgReadiness } from "../../lib/agents";
import type { ExtensionNavItem } from "./nav";

/** The sidebar's sections of the current org, each read from its own query. */
export type Sections = {
  conversations: SidebarConversations;
  /** The compact drawer's recent conversations, by time. */
  recent: DrawerRecent;
  pending: { count: number; more: boolean; refresh(): void };
  extensions: ExtensionNavItem[];
  /** The account invalidation stream is open: the inbox counts' 30 s polls pause. */
  live: boolean;
};

export const NO_PENDING: Sections["pending"] = { count: 0, more: false, refresh: () => {} };

/** The drawer of an account without a current org: no conversations to read. */
export const NO_RECENT: DrawerRecent = { state: "ready", items: [], onRetry: () => {} };

/** The setup frame re-reads readiness this often (and on focus), so a member sees the shell appear. */
export const SETUP_REFRESH_MS = 30_000;

/** Stands in for readiness when there is no org (the setup steps are then not drawn). */
export const NO_ORG_READINESS: OrgReadiness = {
  modelProvider: "ready",
  orgFixableProviders: [],
  unusableProviders: [],
  agents: 1,
  optional: {
    members: false,
    sandbox: false,
    connectors: false,
    channels: false,
    skills: false,
    connections: false,
    device: false,
  },
  checklistDismissed: false,
};

export const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/** The local time zone, e.g. `UTC+8`, `UTC-3:30` (the account menu's foot, layered shell §6). */
function timeZoneLabel(): string {
  const offset = -new Date().getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const h = Math.floor(Math.abs(offset) / 60);
  const m = Math.abs(offset) % 60;
  return `UTC${sign}${h}${m === 0 ? "" : `:${String(m).padStart(2, "0")}`}`;
}

const noSubscribe = () => () => {};

/** The person's sidebar form (the rail or the full sidebar), and the setter that remembers it. */
export const SidebarChoiceContext = createContext<{
  collapsed: boolean;
  choose(collapsed: boolean): void;
}>({ collapsed: false, choose: () => {} });

/** Whether the document is the first workspace document of the sign-in (the layout's flag). */
export const NewSignInContext = createContext(false);

/**
 * Hold page queries until hydration resolves the native handoff. A touch browser
 * resumes the same role-checked queries as a mouse browser.
 */
export function GatedChildren({ children }: { children: ReactNode }) {
  const handoff = useManagementHandoff();
  return <IsRestoringProvider value={handoff !== false}>{children}</IsRestoringProvider>;
}

/**
 * The browser's time zone: empty in the server render and the first hydration (the server's zone
 * is not the viewer's), the browser's afterwards.
 */
export function useTimeZoneLabel(): string {
  return useSyncExternalStore(noSubscribe, timeZoneLabel, () => "");
}
