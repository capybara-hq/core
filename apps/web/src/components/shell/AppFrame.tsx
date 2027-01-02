"use client";

import {
  AppShell,
  type DesktopOnlyNoticeProps,
  Logo,
  PageLevelContext,
  type SidebarBrandVariant,
  useManagementHandoff,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { usePathname, useRouter } from "../../i18n/navigation";
import type { OrgReadiness } from "../../lib/agents";
import { isChatSurface } from "../../lib/chat-surface";
import { useConnectResultToast } from "../../lib/connect";
import { NoCurrentOrgError } from "../../lib/conversations";
import { ExternalAuthProvider } from "../../lib/external-auth";
import { usePreferences } from "../../lib/preferences";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { desktopOnlyFor, matchRoute } from "../../lib/query/routes";
import { meQuery, readinessQuery } from "../../lib/query/shell";
import { HOME_PATH } from "../../lib/routes";
import type { Me, Membership } from "../../lib/session";
import { useNativeNavHandle, useSwitchProfile } from "../../lib/shell";
import { sidebarCookie } from "../../lib/sidebar-cookie";
import { useErrorMessage } from "../../lib/use-error-message";
import { useShellNotifications } from "../../lib/use-shell-notifications";
import { useAdminExtensionPages } from "../admin-nav";
import { CreateOrgDialog } from "../CreateOrgDialog";
import { useShellBanner } from "../client-ext/registry";
import { RunStateProvider, useRunStateValue } from "../client-ext/run-state";
import { DirectGate } from "../direct/DirectFrame";
import { useClientComponent, useSlotHasClientCode } from "../extension-ui/ClientComponentBlock";
import { ExtensionSlot, useSlotContributions } from "../extension-ui/ExtensionSlot";
import { LeaveOrgDialog } from "../LeaveOrgDialog";
import { usePluginPendingCount } from "../PluginsHead";
import { useResolvedTheme } from "../theme-root";
import { noOrgConversations } from "./conversations";
import { useDesktopOnlyNotice } from "./desktop-only-notice";
import {
  GatedChildren,
  NewSignInContext,
  NO_PENDING,
  NO_RECENT,
  type Sections,
  SidebarChoiceContext,
  under,
  useTimeZoneLabel,
} from "./frame-state";
import { pathLevel } from "./levels";
import {
  activeAdminOf,
  activeNavOf,
  navLevelOf,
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
import { SetupShellView } from "./SetupShellView";
import { SessionContext } from "./session";
import { SetupContext } from "./setup";
import { buildShellMenus, buildSidebarContext } from "./shell-menus";
import { useInvalidationStream } from "./use-invalidation-stream";
import { useShellSession } from "./use-shell-session";
import { useShellSetup } from "./use-shell-setup";
import { useSidebarLists } from "./use-sidebar-lists";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function readMotionToken(): "full" | "reduced" | null {
  if (typeof window.matchMedia !== "function") return null;
  return window.matchMedia(REDUCED_MOTION).matches ? "reduced" : "full";
}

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
    readMotionToken,
    () => null,
  );
}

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
  const { connected: live } = useInvalidationStream(orgId);
  const readinessQ = readinessQuery(orgId);
  // The availability query can be collected while the rollout is off.
  const observedDirect = useRef<string | null>(null);
  // A failed readiness read draws the shell (as the server's `null` did).
  const readiness =
    useQuery({
      ...readinessQ,
      retryOnMount: retryOnMountOf(readinessQ.queryKey),
      // An HTTP 503 during a restart can leave EventSource CLOSED until
      // foreground. Keep a direct workspace current even without another open.
      refetchInterval: (q) => {
        if (live || !isChatSurface(pathname)) return false;
        return q.state.data?.directChat || observedDirect.current === orgId ? 15_000 : false;
      },
    }).data ?? null;
  useEffect(() => {
    if (readiness?.directChat) observedDirect.current = orgId;
  }, [orgId, readiness?.directChat]);
  const onError = (e: unknown) =>
    toast.error(e instanceof NoCurrentOrgError ? t("shell.noCurrentOrg") : errorMessage(e));
  const { conversations, recent } = useSidebarLists(orgId, pathname, me.account.id, onError);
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

function combineBanner(safeBanner: ReactNode | null, pushPrompt: ReactNode | null): ReactNode {
  if (safeBanner !== null && pushPrompt !== null) {
    return (
      <>
        {safeBanner}
        {pushPrompt}
      </>
    );
  }
  return safeBanner ?? pushPrompt;
}

function useBrandReplaced(orgId: string | null): boolean {
  // A brand replacement: client code for the slot, or a winner the layout prefetched that the
  // document's set delivers (then the server render is already pending, no flash of the logo).
  const brandCode = useSlotHasClientCode("shell.brand");
  const brandItems = useSlotContributions(orgId ?? "", "shell.brand", orgId !== null && brandCode);
  const brandWinner = useClientComponent(brandItems.items.find((c) => c.kind === "component"));
  return brandCode || brandWinner.status !== "none";
}

function ShellDialogs({
  canCreateOrg,
  creatingOrg,
  setCreatingOrg,
  currentOrg,
  leavingOrg,
  setLeavingOrg,
  onLeftOrg,
}: {
  canCreateOrg: boolean;
  creatingOrg: boolean;
  setCreatingOrg: (open: boolean) => void;
  currentOrg: Membership | null;
  leavingOrg: boolean;
  setLeavingOrg: (open: boolean) => void;
  onLeftOrg: () => void;
}) {
  return (
    <>
      {canCreateOrg ? <CreateOrgDialog open={creatingOrg} onOpenChange={setCreatingOrg} /> : null}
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
}

function useShellDesktopOnly(pathname: string, me: Me): DesktopOnlyNoticeProps | undefined {
  // Only the native touch shell substitutes the management notice.
  const notice = useDesktopOnlyNotice(pathname);
  // Some routes allow native member reads but hand off admin configuration.
  const route = matchRoute(pathname);
  return route !== null && desktopOnlyFor(route.entry, me) ? notice : undefined;
}

function useShellNavigation(me: Me, pathname: string, sections: Sections | null) {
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
  const drawerNav = useDrawerNav(level, pending, extensions, me.account.isSuperAdmin);
  // Under /admin (super admins only) the Inbox item shows what waits on the platform and the
  // Plugins item shows what waits in its Pending tab; the persistent sidebar refetches the stale
  // counts on each path change.
  const adminContext = me.account.isSuperAdmin && under(pathname, "/admin");
  const adminPages = useAdminExtensionPages(adminContext);
  const adminGroups = useAdminGroups(
    {
      inbox: useAdminInboxCount(adminContext, sections?.live ?? false),
      plugins: usePluginPendingCount(adminContext),
    },
    adminPages,
  );
  // Keep hardware keyboard commands consistent with the shell navigation.
  const handoff = useManagementHandoff();
  const paletteCommands =
    handoff === true
      ? commands.map((g) => ({ ...g, items: g.items.filter((i) => i.desktopOnly !== true) }))
      : commands;
  const activeNav = adminContext
    ? activeAdminOf(
        pathname,
        adminGroups.flatMap((g) => g.items),
      )
    : activeNavOf(pathname);
  return {
    conversations,
    pending,
    level,
    primary,
    more,
    inbox,
    adminHref,
    extensions,
    drawerNav,
    adminContext,
    adminGroups,
    paletteCommands,
    activeNav,
  };
}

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
  const pathname = usePathname();
  const capState = useCapState();
  const sidebarChoice = useContext(SidebarChoiceContext);
  // Safe mode's banner (from the client host): a row of the shell, so nothing is clipped;
  // the push prompt shares the banner row and safe mode's banner comes first.
  const banner = combineBanner(useShellBanner(), usePushPrompt(sections?.pending.count ?? 0));
  // `?org=` on a link (a push's path) switches the current org when the person is a member
  useOrgParam(me);
  const orgId = currentOrg?.orgId ?? null;
  const brandReplaced = useBrandReplaced(orgId);
  const {
    conversations,
    pending,
    level,
    primary,
    more,
    inbox,
    adminHref,
    extensions,
    drawerNav,
    adminContext,
    adminGroups,
    paletteCommands,
    activeNav,
  } = useShellNavigation(me, pathname, sections);
  const preferences = usePreferences();
  // The account row's scheme toggle; usePreferences leaves it out under a single-scheme theme.
  const schemeToggle = preferences.theme ? { theme: preferences.theme } : {};
  // A native shell is told so its own pages hide the toggle too (desktop client spec §6.10).
  const singleScheme = (useResolvedTheme()?.singleScheme ?? null) !== null;
  const timeZone = useTimeZoneLabel();
  useConnectResultToast();
  const desktopOnly = useShellDesktopOnly(pathname, me);

  const {
    session,
    switching,
    refreshing,
    reload,
    selectOrg,
    onLogout,
    onLeftOrg,
    creatingOrg,
    setCreatingOrg,
    leavingOrg,
    setLeavingOrg,
  } = useShellSession({
    me,
    currentOrg,
    refreshPending: pending.refresh,
    version,
    timeZone,
  });

  const { setupRoute, inSetup, setupState, required, optional, steps, onboardingChecklist } =
    useShellSetup({
      me,
      currentOrg,
      readiness,
      pathname,
      adminContext,
    });

  const { orgItems, personalMenu, sidebarOrg, accountFootnote, multiOrg, drawer } = buildShellMenus(
    {
      t,
      me,
      currentOrg,
      switching,
      preferences,
      switchProfile,
      version,
      timeZone,
      pathname,
      drawerNav,
      recent: sections?.recent ?? NO_RECENT,
      onSelectOrg: selectOrg,
      onCreateOrg: () => setCreatingOrg(true),
      onLeaveOrg: () => setLeavingOrg(true),
      onLogout: () => void onLogout(),
    },
  );

  const dialogs = (
    <ShellDialogs
      canCreateOrg={me.canCreateOrg}
      creatingOrg={creatingOrg}
      setCreatingOrg={setCreatingOrg}
      currentOrg={currentOrg}
      leavingOrg={leavingOrg}
      setLeavingOrg={setLeavingOrg}
      onLeftOrg={onLeftOrg}
    />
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
    return (
      <SetupShellView
        session={session}
        setupState={setupState}
        reload={reload}
        desktopOnly={desktopOnly}
        home={setupRoute === "home" || setupRoute === "redirect"}
        sidebarOrg={sidebarOrg(multiOrg ? orgItems : [])}
        steps={steps}
        required={required}
        optional={optional}
        pathname={pathname}
        me={me}
        currentOrg={currentOrg}
        readiness={readiness}
        personalMenu={personalMenu}
        accountFootnote={accountFootnote}
        theme={preferences.theme}
        banner={banner}
        singleScheme={singleScheme}
        refreshing={refreshing}
        dialogs={dialogs}
      >
        {children}
      </SetupShellView>
    );
  }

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
  const context = buildSidebarContext({
    inAdmin: adminContext,
    currentOrg,
    adminGroups,
    org: sidebarOrg(orgItems),
    level,
    primary,
    more,
    extensions,
    inbox,
    adminHref,
  });
  const body = desktopOnly === undefined ? children : <GatedChildren>{children}</GatedChildren>;

  const content = (
    <>
      <SessionContext.Provider value={session}>
        <SetupContext.Provider value={{ active: false, readiness: setupState, recheck: reload }}>
          <PageLevelContext.Provider value={pathLevel(pathname)}>{body}</PageLevelContext.Provider>
        </SetupContext.Provider>
        {dialogs}
      </SessionContext.Provider>
      {workspaceOrg === null ? null : (
        <ExtensionSlot slot="shell.overlay" args={{ orgId: workspaceOrg }} />
      )}
    </>
  );
  const legacy = (body: ReactNode = content) => (
    <AppShell
      collapsed={sidebarChoice.collapsed}
      onCollapsedChange={sidebarChoice.choose}
      sidebar={{
        context,
        // A new conversation starts at the composer; nothing is created before the first send.
        newConversation: { href: HOME_PATH },
        activeNav,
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
      {body}
    </AppShell>
  );
  if (!currentOrg) return legacy();
  return (
    <SessionContext.Provider value={session}>
      <DirectGate
        enabled={readiness?.directChat === "enabled"}
        legacy={legacy}
        org={currentOrg}
        lists={conversations}
        orgMenu={orgItems}
        personal={personalMenu}
      >
        {banner}
        {content}
      </DirectGate>
    </SessionContext.Provider>
  );
}
