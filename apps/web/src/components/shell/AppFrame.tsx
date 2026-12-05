"use client";

import {
  AppShell,
  type DesktopOnlyNoticeProps,
  type DrawerNavData,
  type DrawerRecent,
  initialOf,
  Logo,
  type MenuItem,
  type OnboardingChecklistProps,
  OverviewPage,
  PageLevelContext,
  SetupPage,
  type SidebarBrandVariant,
  type SidebarContext,
  type SidebarConversations,
  useToast,
  useTouch,
} from "@capybara-hq/design";
import { IsRestoringProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import { usePathname, useRouter } from "../../i18n/navigation";
import { dismissOnboardingChecklist, type OrgReadiness, setupReady } from "../../lib/agents";
import { ApiClientError } from "../../lib/api";
import { loginPathFor } from "../../lib/auth-sources";
import { navigateBrowser } from "../../lib/browser";
import { isChatSurface } from "../../lib/chat-surface";
import { useConnectResultToast } from "../../lib/connect";
import { NoCurrentOrgError } from "../../lib/conversations";
import { ExternalAuthProvider } from "../../lib/external-auth";
import { usePreferences } from "../../lib/preferences";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { matchRoute } from "../../lib/query/routes";
import { meQuery, readinessQuery } from "../../lib/query/shell";
import { markSigningOut, resetSession } from "../../lib/query/workspace";
import { HOME_PATH, onboardingConversationPath } from "../../lib/routes";
import { logout, type Me, type Membership, setCurrentOrg } from "../../lib/session";
import { broadcastSession, useSessionSync } from "../../lib/session-sync";
import { useNativeNavHandle, useSwitchProfile } from "../../lib/shell";
import { sidebarCookie } from "../../lib/sidebar-cookie";
import { useErrorMessage } from "../../lib/use-error-message";
import { useForgetPushRegistration } from "../../lib/use-push-registration";
import { useShellNotifications } from "../../lib/use-shell-notifications";
import { useAdminExtensionPages } from "../admin-nav";
import { CreateOrgDialog } from "../CreateOrgDialog";
import { useShellBanner } from "../client-ext/registry";
import { RunStateProvider, useRunStateValue } from "../client-ext/run-state";
import { useClientComponent, useSlotHasClientCode } from "../extension-ui/ClientComponentBlock";
import { ExtensionSlot, useSlotContributions } from "../extension-ui/ExtensionSlot";
import { LeaveOrgDialog } from "../LeaveOrgDialog";
import { usePluginPendingCount } from "../PluginsHead";
import { ACCOUNT_HOME } from "../settings-nav";
import { useResolvedTheme } from "../theme-root";
import { noOrgConversations, useConversationGroups, useDrawerRecent } from "./conversations";
import { pathLevel } from "./levels";
import {
  activeAdminOf,
  activeNavOf,
  type ExtensionNavItem,
  navLevelOf,
  statusPrompt,
  useAdminGroups,
  useAdminInboxCount,
  useDrawerNav,
  useExtensions,
  useNav,
  usePendingApprovals,
} from "./nav";
import { OrgChooser } from "./OrgChooser";
import { useOrgParam } from "./org-param";
import { usePushPrompt } from "./PushPrompt";
import { type Session, SessionContext } from "./session";
import {
  activeStepOf,
  isOnboardingDestination,
  type Readiness,
  SetupContext,
  SetupHome,
  setupRouteOf,
  useSetupSteps,
} from "./setup";
import { useInvalidationStream } from "./use-invalidation-stream";
import { useOnboardingAssist } from "./use-onboarding-assist";

/** The local time zone, e.g. `UTC+8`, `UTC-3:30` (the account menu's foot, layered shell §6). */
function timeZoneLabel(): string {
  const offset = -new Date().getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const h = Math.floor(Math.abs(offset) / 60);
  const m = Math.abs(offset) % 60;
  return `UTC${sign}${h}${m === 0 ? "" : `:${String(m).padStart(2, "0")}`}`;
}

const noSubscribe = () => () => {};

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/**
 * `prefers-reduced-motion` as the shell's `motion=` token: null in the server render and the first
 * hydration (no token, so hydration matches), the browser's value afterwards.
 */
function useMotionToken(): "full" | "reduced" | null {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const mql = window.matchMedia(REDUCED_MOTION);
      mql.addEventListener("change", notify);
      return () => mql.removeEventListener("change", notify);
    },
    () =>
      typeof window.matchMedia !== "function"
        ? null
        : window.matchMedia(REDUCED_MOTION).matches
          ? "reduced"
          : "full",
    () => null,
  );
}

/** The person's sidebar form (the rail or the full sidebar), and the setter that remembers it. */
const SidebarChoiceContext = createContext<{
  collapsed: boolean;
  choose(collapsed: boolean): void;
}>({ collapsed: false, choose: () => {} });

/** Whether the document is the first workspace document of the sign-in (the layout's flag). */
const NewSignInContext = createContext(false);

/**
 * The shell's state tokens for plugin CSS (`data-cap-state`, client extensions spec §7.3): the
 * open conversation's run, the resolved theme, `sign-in=new` for the whole first workspace
 * document of a sign-in, and the motion preference (the sidebar's mode is added by the shell
 * itself).
 */
function useCapState(): string {
  const run = useRunStateValue().state;
  const theme = useResolvedTheme()?.key ?? "builtin";
  const newSignIn = useContext(NewSignInContext);
  const motion = useMotionToken();
  return [
    `run=${run}`,
    `theme=${theme}`,
    newSignIn ? "sign-in=new" : null,
    motion === null ? null : `motion=${motion}`,
  ]
    .filter((t) => t !== null)
    .join(" ");
}

/**
 * The children of a desktop-only route: while the pointer is unknown (the server render and the
 * hydration commit) or touch, their queries are held (react-query's restoring state), so a gated
 * page fires no read on a touch device; a fine pointer lets them run.
 */
function GatedChildren({ children }: { children: ReactNode }) {
  const touch = useTouch();
  return <IsRestoringProvider value={touch !== false}>{children}</IsRestoringProvider>;
}

/**
 * The page's full URL for the desktop-only notice: the path in the server render and the first
 * hydration (the server does not know the origin), `location.href` afterwards.
 */
function usePageUrl(pathname: string): string {
  return useSyncExternalStore(
    noSubscribe,
    () => window.location.href,
    () => pathname,
  );
}

/**
 * The browser's time zone: empty in the server render and the first hydration (the server's zone
 * is not the viewer's), the browser's afterwards.
 */
function useTimeZoneLabel(): string {
  return useSyncExternalStore(noSubscribe, timeZoneLabel, () => "");
}

/** The setup frame re-reads readiness this often (and on focus), so a member sees the shell appear. */
const SETUP_REFRESH_MS = 30_000;
/** Stands in for readiness when there is no org (the setup steps are then not drawn). */
const NO_ORG_READINESS: OrgReadiness = {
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

const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/**
 * The `(app)` route group's frame (web-SSR spec §3), drawn from the shell queries the layout read
 * on the server (`getShell()`, hydrated into the browser's cache), with no browser read on mount.
 * The frame is chosen at first paint from the cache and the route:
 * 1. the org chooser, without a current org (outside `/admin`);
 * 2. the setup frame, while the org is not ready on a setup route (web-SSR spec §4);
 * 3. otherwise the App Shell: the sidebar in its work or admin context (web order §2.1–§2.2), the
 *    account menu, its foot the version and the time zone.
 *
 * It provides the session to pages ({@link SessionContext}). An org change is a full navigation
 * home, the new conversation (ruling R4), so the current page stays until the new document
 * arrives; `reload()` re-renders the route on the server (`router.refresh()`), which hydrates
 * fresh shell data. The conversation
 * list, the pending count and the extension pages read their queries directly; the frame stays
 * mounted across navigations, so on each path change it refetches the stale ones of the list and
 * the count (web query cache spec §6, "Persistent components").
 */
export function AppFrame({
  version,
  newSignIn = false,
  sidebarCollapsed = false,
  children,
}: {
  version: string;
  /** The first workspace document of the sign-in (`sign-in=new`, client extensions spec §7.3). */
  newSignIn?: boolean;
  /** The `cb-sidebar` cookie the layout read: the person chose the rail (spec §4.1). */
  sidebarCollapsed?: boolean;
  children: ReactNode;
}) {
  // Held here, which stays mounted across navigations; the cookie keeps it for the next document.
  const [collapsed, setCollapsed] = useState(sidebarCollapsed);
  const choose = useCallback((next: boolean) => {
    setCollapsed(next);
    // biome-ignore lint/suspicious/noDocumentCookie: written in the event handler; the Cookie Store API is async and not everywhere
    document.cookie = sidebarCookie(next);
  }, []);
  const sidebar = useMemo(() => ({ collapsed, choose }), [collapsed, choose]);
  return (
    <NewSignInContext.Provider value={newSignIn}>
      <SidebarChoiceContext.Provider value={sidebar}>
        <RunStateProvider>
          {/* a shell's authorizations in the system browser wait in its dialog (any page) */}
          <ExternalAuthProvider>
            <Frame version={version}>{children}</Frame>
          </ExternalAuthProvider>
        </RunStateProvider>
      </SidebarChoiceContext.Provider>
    </NewSignInContext.Provider>
  );
}

function Frame({ version, children }: { version: string; children: ReactNode }) {
  const me = useQuery(meQuery()).data;
  // `me` is always prefetched by the layout; without it (never on a document load) nothing is drawn.
  if (me === undefined) return null;
  const org = me.memberships.find((m) => m.orgId === me.currentOrgId) ?? null;
  // Org-scoped queries are built only with an org.
  if (org === null) {
    return (
      <ShellFrame me={me} org={null} readiness={null} sections={null} version={version}>
        {children}
      </ShellFrame>
    );
  }
  return (
    <OrgFrame me={me} org={org} version={version}>
      {children}
    </OrgFrame>
  );
}

/** The sidebar's sections of the current org, each read from its own query. */
type Sections = {
  conversations: SidebarConversations;
  /** The compact drawer's recent conversations, by time. */
  recent: DrawerRecent;
  pending: { count: number; more: boolean; refresh(): void };
  extensions: ExtensionNavItem[];
  /** The account invalidation stream is open: the inbox counts' 30 s polls pause. */
  live: boolean;
};

/** The frame of an account with a current org: readiness and the sidebar sections. */
function OrgFrame({
  me,
  org,
  version,
  children,
}: {
  me: Me;
  org: Membership;
  version: string;
  children: ReactNode;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const qc = useQueryClient();
  const pathname = usePathname();
  const errorMessage = useErrorMessage();
  const toast = useToast();
  const { orgId } = org;
  const readinessQ = readinessQuery(orgId);
  // A failed readiness read draws the shell (as the server's `null` did).
  const readiness =
    useQuery({ ...readinessQ, retryOnMount: retryOnMountOf(readinessQ.queryKey) }).data ?? null;
  const onSectionError = (e: unknown) =>
    toast.error(e instanceof NoCurrentOrgError ? t("shell.noCurrentOrg") : errorMessage(e));
  const conversations = useConversationGroups(orgId, pathname, { onError: onSectionError });
  const recent = useDrawerRecent(orgId, pathname, { onError: onSectionError });
  // inbox, request and capability hints of the account (one stream per browser per org)
  const { connected: live } = useInvalidationStream(orgId);
  const pending = usePendingApprovals(orgId, live);
  const extensions = useExtensions(orgId, locale);
  // native notifications for new inbox items, in the desktop shell only
  useShellNotifications(orgId, live);
  // Persistent sections never remount, so `refetchOnMount` never fires for them: each path change
  // refetches their stale queries (fresh ones stay as they are). A read already in flight (the
  // poll's) is reused, not cancelled and sent again.
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    for (const queryKey of [keys.org(orgId).conversationGroupsAll(), keys.org(orgId).inboxCount()])
      void qc.refetchQueries({ queryKey, stale: true, type: "active" }, { cancelRefetch: false });
  }, [pathname, qc, orgId]);
  return (
    <ShellFrame
      me={me}
      org={org}
      readiness={readiness}
      sections={{ conversations, recent, pending, extensions, live }}
      version={version}
    >
      {children}
    </ShellFrame>
  );
}

const NO_PENDING: Sections["pending"] = { count: 0, more: false, refresh: () => {} };
/** The drawer of an account without a current org: no conversations to read. */
const NO_RECENT: DrawerRecent = { state: "ready", items: [], onRetry: () => {} };

function ShellFrame({
  me,
  org: currentOrg,
  readiness,
  sections,
  version,
  children,
}: {
  me: Me;
  org: Membership | null;
  /** `null` only without a current org (or when its read failed). */
  readiness: OrgReadiness | null;
  /** `null` without a current org: nothing org-scoped is read. */
  sections: Sections | null;
  version: string;
  children: ReactNode;
}) {
  const t = useTranslations();
  const router = useRouter();
  const navigate = useCallback((href: string) => router.push(href), [router]);
  // A native shell's strip (`nav@1`) and profile switcher (`profiles@1`): undefined in a browser.
  // The AppShell drives the strip from the drawer's data below (interaction model §10.2–10.3):
  // its sections and Search, the pill's top item (a page's registered primary, else the drawer's
  // new conversation) and the account (the drawer's account, whose sheet the avatar opens).
  const nativeNav = useNativeNavHandle();
  const switchProfile = useSwitchProfile();
  const qc = useQueryClient();
  const pathname = usePathname();
  const errorMessage = useErrorMessage();
  const toast = useToast();
  const capState = useCapState();
  const sidebarChoice = useContext(SidebarChoiceContext);
  // Safe mode's banner (from the client host): a row of the shell, so nothing is clipped
  const safeBanner = useShellBanner();
  // the push prompt shares the banner row; safe mode's banner comes first
  const pushPrompt = usePushPrompt(sections?.pending.count ?? 0);
  const banner =
    safeBanner !== null && pushPrompt !== null ? (
      <>
        {safeBanner}
        {pushPrompt}
      </>
    ) : (
      (safeBanner ?? pushPrompt)
    );
  // `?org=` on a link (a push's path) switches the current org when the person is a member
  useOrgParam(me);
  const forgetPush = useForgetPushRegistration();
  const orgId = currentOrg?.orgId ?? null;
  // A brand replacement: client code for the slot, or a winner the layout prefetched that the
  // document's set delivers (then the server render is already pending, no flash of the logo).
  const brandCode = useSlotHasClientCode("shell.brand");
  const brandItems = useSlotContributions(orgId ?? "", "shell.brand", orgId !== null && brandCode);
  const brandWinner = useClientComponent(brandItems.items.find((c) => c.kind === "component"));
  const brandReplaced = brandCode || brandWinner.status !== "none";
  const conversations = sections?.conversations ?? noOrgConversations(pathname);
  const pending = sections?.pending ?? NO_PENDING;
  const level = navLevelOf(me);
  const { primary, more, inbox, adminHref, commands } = useNav(
    pending.count,
    level,
    pending.more,
    me.account.isSuperAdmin,
  );
  const extensions = sections?.extensions ?? [];
  const drawerNav = useDrawerNav(level, pending, extensions);
  // the plugin pages an org admin put in the primary navigation, after the built-in entries
  const primaryExtensions = extensions
    .filter((x) => x.section === "primary")
    .map((x) => ({ ...x, id: `ext:${x.id}` }));
  // Under /admin (super admins only) the 收件箱 item shows what waits on the platform and the 插件
  // item what waits in its 待确认 tab; the persistent sidebar refetches the stale counts on each
  // path change.
  const adminContext = me.account.isSuperAdmin && under(pathname, "/admin");
  const adminPages = useAdminExtensionPages(adminContext);
  const adminGroups = useAdminGroups(
    {
      inbox: useAdminInboxCount(adminContext, sections?.live ?? false),
      plugins: usePluginPendingCount(adminContext),
    },
    adminPages,
  );
  const preferences = usePreferences();
  // The account row's scheme toggle; usePreferences leaves it out under a single-scheme theme.
  const schemeToggle = preferences.theme ? { theme: preferences.theme } : {};
  // A native shell is told so its own pages hide the toggle too (desktop client spec §6.10).
  const singleScheme = (useResolvedTheme()?.singleScheme ?? null) !== null;
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [leavingOrg, setLeavingOrg] = useState(false);
  // The org dialogs stay open (pending) until the new org's frame arrives, then close.
  const [dialogOrg, setDialogOrg] = useState(orgId);
  if (dialogOrg !== orgId) {
    setDialogOrg(orgId);
    setCreatingOrg(false);
    setLeavingOrg(false);
  }
  const timeZone = useTimeZoneLabel();
  useConnectResultToast();
  // A touch device with a hardware keyboard still opens the palette: its desktop-only commands
  // are left out in JS too, not only hidden by CSS.
  const touch = useTouch();
  const paletteCommands =
    touch === true
      ? commands.map((g) => ({ ...g, items: g.items.filter((i) => i.desktopOnly !== true) }))
      : commands;
  // A management page is desktop-only on touch (plan Task 29): the shell shows the notice there.
  const pageUrl = usePageUrl(pathname);
  const desktopOnly: DesktopOnlyNoticeProps | undefined =
    matchRoute(pathname)?.entry.desktopOnly === true
      ? {
          title: t("desktopOnly.title"),
          description: t("desktopOnly.body"),
          url: pageUrl,
          copyLabel: t("desktopOnly.copy"),
          backLabel: t("desktopOnly.back"),
          backHref: HOME_PATH,
          onCopy: () => {
            void (async () => {
              try {
                await navigator.clipboard.writeText(pageUrl);
                toast.success(t("desktopOnly.copied"));
              } catch (e) {
                toast.error(errorMessage(e));
              }
            })();
          },
        }
      : undefined;

  const [switching, setSwitching] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  /**
   * The current org changed (here or in another tab): a full navigation to its home (ruling R4).
   * The browser keeps this page until the new server-rendered document arrives, so nothing of the
   * new org paints inside the old org's shell; the control stays pending until the unload. The
   * query cache is dropped first (`resetSession`), so a read of the old org cannot reach the new one.
   */
  const openHome = useCallback(() => {
    setSwitching(true);
    void resetSession(qc, () => navigateBrowser(HOME_PATH));
  }, [qc]);
  const reload = useCallback(async () => startRefresh(() => router.refresh()), [router]);
  // Both end the cache's session themselves (`resetSession`): nothing to invalidate.
  const { mutateAsync: putCurrentOrg } = useAppMutation({
    fn: setCurrentOrg,
    invalidates: () => [],
  });
  const { mutateAsync: postLogout } = useAppMutation({ fn: logout, invalidates: () => [] });
  const dismissChecklist = useAppMutation({
    fn: dismissOnboardingChecklist,
    invalidates: (id) => [keys.org(id).readiness()],
    onSuccess: (_result, id) => {
      qc.setQueryData<OrgReadiness>(keys.org(id).readiness(), (current) =>
        current === undefined ? undefined : { ...current, checklistDismissed: true },
      );
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const switchOrg = useCallback(
    async (next: string | null) => {
      try {
        await putCurrentOrg(next);
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 401) {
          await resetSession(qc, () =>
            navigateBrowser(loginPathFor(`${window.location.pathname}${window.location.search}`)),
          );
        }
        throw e;
      }
      broadcastSession("org-switched");
      openHome();
    },
    [openHome, qc, putCurrentOrg],
  );
  // A failed switch from a menu says why (the menu has closed).
  const selectOrg = (next: string) =>
    void switchOrg(next).catch((e: unknown) => toast.error(errorMessage(e)));
  // Another tab signed in or out: start over from home; it switched org: follow (the current org
  // belongs to the session the tabs share).
  useSessionSync(() => void resetSession(qc, () => navigateBrowser(HOME_PATH)), openHome);

  const session = useMemo<Session>(
    () => ({
      me,
      reload,
      switchOrg,
      switching,
      refreshPending: pending.refresh,
      version,
      ...(timeZone === "" ? {} : { timeZone }),
    }),
    [me, reload, switchOrg, switching, pending.refresh, version, timeZone],
  );

  async function onLogout() {
    // A read that finds the session gone while signing out is expected: the session guard stands
    // down, so it cannot send the page to sign-in with a return path meanwhile.
    markSigningOut();
    try {
      // this install's push registration goes first, while the session is still valid
      await forgetPush();
      await postLogout();
    } finally {
      broadcastSession("signed-out");
      await resetSession(qc, () => navigateBrowser("/login"));
    }
  }

  // Leaving keeps the sign-in (web order §9): the kernel already cleared the current org, so move
  // to another org of the account, or to the org chooser when none is left. The dialog stays
  // pending until the new document replaces the page.
  function onLeftOrg() {
    const left = currentOrg;
    if (left) toast.success(t("orgLifecycle.leave.left", { name: left.name }));
    const next = me.memberships.find((m) => m.orgId !== left?.orgId);
    if (next) selectOrg(next.orgId);
    else {
      broadcastSession("org-switched");
      openHome();
    }
  }

  // The setup frame (web-SSR spec §4): while the org lacks a model or an agent, setup routes render
  // in it; the admin console keeps its own context.
  const setupRoute = setupRouteOf(pathname);
  const ready = readiness === null || setupReady(readiness);
  const inSetup = currentOrg !== null && !ready && setupRoute !== "outside";
  const setupState: Readiness =
    readiness === null || ready ? { kind: "ready" } : { kind: "setup", ...readiness };
  const { required, optional } = useSetupSteps(me, readiness ?? NO_ORG_READINESS);
  const steps = [...required, ...optional];
  const canShowChecklist =
    orgId !== null &&
    readiness?.optional !== undefined &&
    !readiness.checklistDismissed &&
    optional.length > 0;
  const optionalDone = optional.filter((step) => step.state === "done").length;
  const showChecklist =
    ready && !adminContext && canShowChecklist && optionalDone < optional.length;
  const assist = useOnboardingAssist(showChecklist ? orgId : null);
  const onboardingChecklist: OnboardingChecklistProps | undefined = showChecklist
    ? {
        title: t("shell.onboarding.title"),
        progress: t("shell.onboarding.progress", { done: optionalDone, total: optional.length }),
        summary: t("home.setup.progress", { done: optionalDone, total: optional.length }),
        description: t("shell.onboarding.description"),
        dismissLabel: t("shell.onboarding.dismiss"),
        closeLabel: t("shell.onboarding.close"),
        assistLabel: t("shell.onboarding.assist"),
        selfLabel: t("shell.onboarding.self"),
        onOpen: assist.onOpen,
        items: optional.map(({ id, label, href, icon, state }) => {
          const done = state === "done";
          return {
            id,
            label,
            icon,
            done,
            ...(!done && { selfHref: href }),
            ...(!done &&
              assist.available && {
                assistHref: onboardingConversationPath(id),
              }),
          };
        }),
        dismissing: dismissChecklist.isPending,
        onDismiss: () => dismissChecklist.mutate(orgId),
      }
    : undefined;
  // A route that is no setup route never gets here while in setup: the layout redirects it on the
  // server, and `useWorkspace()` does for client navigations.
  // While in setup, read readiness again every 30 s, on focus and on every navigation (a step page
  // may have changed it): the shell replaces the setup frame once the org is ready.
  useEffect(() => {
    if (!inSetup) return;
    const refresh = () => router.refresh();
    window.addEventListener("focus", refresh);
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") refresh();
    }, SETUP_REFRESH_MS);
    return () => {
      window.removeEventListener("focus", refresh);
      clearInterval(timer);
    };
  }, [inSetup, router]);
  const lastPath = useRef(pathname);
  useEffect(() => {
    const previous = lastPath.current;
    if (previous === pathname) return;
    lastPath.current = pathname;
    if (!inSetup) {
      // Leaving a setup destination can change the checklist before its cached read goes stale.
      if (ready && canShowChecklist && isOnboardingDestination(previous)) {
        void qc.refetchQueries(
          { queryKey: keys.org(orgId).readiness(), type: "active" },
          { cancelRefetch: false },
        );
      }
      return;
    }
    // A route that is no setup route goes home here, on the client: refreshing it would run the
    // layout's server redirect inside the refresh, which Next's router keeps re-applying (an
    // endless navigation to `/`, acceptance 2026-11-07). The home's own navigation re-reads.
    if (setupRoute === "redirect") router.replace(HOME_PATH);
    else router.refresh();
  }, [pathname, inSetup, setupRoute, router, qc, ready, orgId, canShowChecklist]);

  // The account menu (web order §2.1): Language ▸, Personal settings, sign out; the theme is the
  // switch after the account. The org is shown and switched only in the sidebar's org switcher.
  const createOrgItem: MenuItem[] = me.canCreateOrg
    ? [{ label: t("shell.createOrg"), onSelect: () => setCreatingOrg(true) }]
    : [];
  // The org switcher's menu: the user's orgs as radio items, then "Create organization…" and
  // "Leave organization…".
  const orgItems: MenuItem[] = [
    // The current org reads as the current choice (primary text and a check), not as disabled;
    // choosing it again does nothing.
    ...me.memberships.map((m) => ({
      label: m.name,
      checked: m.orgId === orgId,
      disabled: switching,
      onSelect: () => {
        if (m.orgId !== orgId) selectOrg(m.orgId);
      },
    })),
    ...(me.memberships.length > 0 && createOrgItem.length > 0 ? ["separator" as const] : []),
    ...createOrgItem,
    // 退出组织… (any member; the dialog tells the only owner to transfer ownership first)
    ...(currentOrg !== null
      ? [
          "separator" as const,
          { label: t("orgLifecycle.leave.action"), onSelect: () => setLeavingOrg(true) },
        ]
      : []),
  ];
  const languageMenu: MenuItem = {
    label: preferences.language.label,
    submenu: preferences.language.options.map((o) => ({
      label: o.label,
      checked: o.value === preferences.language.value,
      onSelect: () => preferences.language.onChange(o.value),
    })),
  };
  const personalMenu: MenuItem[] = [
    languageMenu,
    { label: t("shell.accountSettings"), href: ACCOUNT_HOME },
    // the native switcher opens inside the item's select (user activation)
    ...(switchProfile ? [{ label: t("shell.switchProfile"), onSelect: switchProfile }] : []),
    "separator",
    { label: t("common.logout"), onSelect: () => void onLogout() },
  ];
  const roles: Record<string, string> = {
    owner: t("members.roles.owner"),
    admin: t("members.roles.admin"),
    member: t("members.roles.member"),
    guest: t("members.roles.guest"),
  };
  const sidebarOrg = (menu: MenuItem[]) =>
    currentOrg
      ? {
          name: currentOrg.name,
          initial: initialOf(currentOrg.name),
          slug: currentOrg.slug,
          role: roles[currentOrg.role] ?? currentOrg.role,
          menu,
        }
      : null;
  // The account menu's footer line (layered shell spec §6): the version and the time zone. The
  // product has no system status of its own, so the menu gets none.
  const accountFootnote = [version, timeZone].filter((v) => v !== "").join(" · ");

  // The compact drawer (design spec §6.53): the navigation's sections and level, the sidebar's
  // conversations, and the account sheet (§6.54) from the same account and org data as the
  // sidebar; its footnote keeps the prompt before the version and time zone.
  const multiOrg = me.memberships.length > 1 || me.canCreateOrg;
  const drawer: DrawerNavData = {
    ...drawerNav,
    recent: sections?.recent ?? NO_RECENT,
    account: {
      name: me.account.displayName,
      orgName: currentOrg?.name ?? null,
      avatar: me.account.avatarUrl ? { kind: "image", src: me.account.avatarUrl } : null,
      // The sheet closes itself and the drawer after a pick in either menu: an org switch
      // replaces the page anyway, a language pick re-renders it, and an org dialog opens over it.
      ...(currentOrg !== null && multiOrg ? { orgMenu: orgItems } : {}),
      language: {
        value:
          preferences.language.options.find((o) => o.value === preferences.language.value)?.label ??
          preferences.language.value,
        label: preferences.language.label,
        items: languageMenu.submenu ?? [],
      },
      personalSettingsHref: ACCOUNT_HOME,
      theme: preferences.theme ?? null,
      status: [
        statusPrompt(me.account.displayName, currentOrg?.slug ?? null, pathname),
        version,
        timeZone,
      ]
        .filter((v) => v !== "")
        .join(" · "),
      ...(switchProfile ? { onSwitchProfile: switchProfile } : {}),
      onSignOut: () => void onLogout(),
    },
  };

  const dialogs = (
    <>
      {me.canCreateOrg ? (
        <CreateOrgDialog open={creatingOrg} onOpenChange={setCreatingOrg} />
      ) : null}
      {currentOrg !== null && leavingOrg ? (
        <LeaveOrgDialog
          orgId={currentOrg.orgId}
          owner={currentOrg.role === "owner"}
          onClose={() => setLeavingOrg(false)}
          onLeft={onLeftOrg}
        />
      ) : null}
    </>
  );

  // Signed in without a current org: the chooser covers the whole shell (the admin console, which
  // needs no org, stays reachable for super admins).
  if (currentOrg === null && !under(pathname, "/admin")) {
    return (
      <SessionContext.Provider value={session}>
        <OrgChooser onLogout={() => void onLogout()} />
      </SessionContext.Provider>
    );
  }

  if (inSetup && readiness !== null) {
    const home = setupRoute === "home" || setupRoute === "redirect";
    return (
      <SessionContext.Provider value={session}>
        <SetupContext.Provider value={{ active: true, readiness: setupState, recheck: reload }}>
          <SetupPage
            sidebar={{
              org: sidebarOrg(multiOrg ? orgItems : []),
              home: { href: HOME_PATH },
              steps,
              activeNav: activeStepOf(pathname, steps),
              // The org has its own menu in the switcher.
              account: {
                name: me.account.displayName,
                avatarUrl: me.account.avatarUrl,
                menu: personalMenu,
                ...(accountFootnote === "" ? {} : { footnote: accountFootnote }),
              },
              ...schemeToggle,
              ...(me.account.isSuperAdmin ? { adminHref: "/admin" } : {}),
            }}
            {...(banner === null ? {} : { banner })}
            singleScheme={singleScheme}
          >
            {home ? (
              <OverviewPage
                header={{
                  path: [{ label: currentOrg?.slug ?? "~" }, { label: t("chat.setup.title") }],
                  title: t("chat.setup.title"),
                  // the checklist's progress sits beside the title (no header band on the card)
                  count: t("home.setup.progress", {
                    done: required.filter((s) => s.state === "done").length,
                    total: required.length,
                  }),
                  description: t("chat.setup.description"),
                }}
              >
                <SetupHome
                  me={me}
                  readiness={readiness}
                  required={required}
                  optional={optional}
                  refreshing={refreshing}
                  onRefresh={() => void reload()}
                />
              </OverviewPage>
            ) : (
              <PageLevelContext.Provider value={pathLevel(pathname)}>
                {children}
              </PageLevelContext.Provider>
            )}
          </SetupPage>
          {dialogs}
        </SetupContext.Provider>
      </SessionContext.Provider>
    );
  }

  // The admin context under /admin (web order §2.2), else the workspace of the current org. Only
  // for a super admin: anyone else gets the 403 beside the workspace sidebar.
  const inAdmin = adminContext;
  // Org client code only on workspace pages (client extensions spec §9.6): the admin console
  // (anything under /admin) keeps the official brand and draws no overlay. Without a brand
  // replacement the sidebar draws its own Logo. The sidebar calls `brand` once per drawn panel.
  const workspaceOrg = under(pathname, "/admin") ? null : orgId;
  const brand =
    workspaceOrg === null || !brandReplaced
      ? undefined
      : ({ collapsed, panel }: SidebarBrandVariant) => (
          <ExtensionSlot
            slot="shell.brand"
            args={{ orgId: workspaceOrg }}
            host={{ builtin: <Logo scale={2} wordmark={!collapsed} />, collapsed, panel }}
          />
        );
  const context: SidebarContext = inAdmin
    ? {
        kind: "admin",
        back: { href: HOME_PATH, slug: currentOrg?.slug ?? null },
        // the match prefixes stay with the shell's active-item rule
        groups: adminGroups.map((g) => ({
          ...g,
          items: g.items.map(({ match: _, ...item }) => item),
        })),
      }
    : {
        kind: "work",
        // the org settings' gear after the switcher (workspace nav spec §2): members read the
        // pages they may read, admins change them; guests have no org settings
        org: (() => {
          const org = sidebarOrg(orgItems);
          return org !== null && level !== "guest"
            ? { ...org, settingsHref: "/settings/organization" }
            : org;
        })(),
        primary,
        more,
        ...(primaryExtensions.length > 0 ? { primaryExtensions } : {}),
        moreExtensions: extensions
          .filter((x) => x.section === "more")
          .map((x) => ({ ...x, id: `ext:${x.id}`, icon: "extension" as const })),
        inbox,
        ...(adminHref === undefined ? {} : { adminHref }),
      };
  return (
    <AppShell
      collapsed={sidebarChoice.collapsed}
      onCollapsedChange={sidebarChoice.choose}
      sidebar={{
        context,
        // A new conversation starts at the composer; nothing is created before the first send.
        newConversation: { href: HOME_PATH },
        activeNav: inAdmin
          ? activeAdminOf(
              pathname,
              adminGroups.flatMap((g) => g.items),
            )
          : activeNavOf(pathname),
        conversations,
        account: {
          name: me.account.displayName,
          avatarUrl: me.account.avatarUrl,
          menu: personalMenu,
          ...(accountFootnote === "" ? {} : { footnote: accountFootnote }),
        },
        ...schemeToggle,
        ...(brand === undefined ? {} : { brand }),
      }}
      commands={paletteCommands}
      drawer={drawer}
      {...(onboardingChecklist === undefined ? {} : { onboardingChecklist })}
      chatSurface={isChatSurface(pathname)}
      onNavigate={navigate}
      {...(nativeNav ? { nativeNav } : {})}
      pathname={pathname}
      capState={capState}
      {...(banner === null ? {} : { banner })}
      singleScheme={singleScheme}
      {...(desktopOnly === undefined ? {} : { desktopOnly })}
    >
      <SessionContext.Provider value={session}>
        <SetupContext.Provider value={{ active: false, readiness: setupState, recheck: reload }}>
          <PageLevelContext.Provider value={pathLevel(pathname)}>
            {desktopOnly === undefined ? children : <GatedChildren>{children}</GatedChildren>}
          </PageLevelContext.Provider>
        </SetupContext.Provider>
        {dialogs}
      </SessionContext.Provider>
      {workspaceOrg === null ? null : (
        <ExtensionSlot slot="shell.overlay" args={{ orgId: workspaceOrg }} />
      )}
    </AppShell>
  );
}
