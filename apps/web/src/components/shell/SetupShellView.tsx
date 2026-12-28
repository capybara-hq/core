"use client";

import {
  type DesktopOnlyNoticeProps,
  type MenuItem,
  OverviewPage,
  PageLevelContext,
  SetupPage,
  type SetupStep,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { OrgReadiness } from "../../lib/agents";
import type { usePreferences } from "../../lib/preferences";
import { HOME_PATH } from "../../lib/routes";
import type { Me, Membership } from "../../lib/session";
import { GatedChildren } from "./frame-state";
import { pathLevel } from "./levels";
import { type Session, SessionContext } from "./session";
import { activeStepOf, type Readiness, SetupContext, SetupHome, type useSetupSteps } from "./setup";

type ThemePref = ReturnType<typeof usePreferences>["theme"];
type OptionalSteps = ReturnType<typeof useSetupSteps>["optional"];

export function SetupShellView({
  session,
  setupState,
  reload,
  desktopOnly,
  home,
  sidebarOrg,
  steps,
  required,
  optional,
  pathname,
  me,
  currentOrg,
  readiness,
  personalMenu,
  accountFootnote,
  theme,
  banner,
  singleScheme,
  refreshing,
  dialogs,
  children,
}: {
  session: Session;
  setupState: Readiness;
  reload: () => Promise<void>;
  desktopOnly: DesktopOnlyNoticeProps | undefined;
  home: boolean;
  sidebarOrg: {
    name: string;
    initial: string;
    slug: string;
    role: string;
    menu: MenuItem[];
  } | null;
  steps: SetupStep[];
  required: SetupStep[];
  optional: OptionalSteps;
  pathname: string;
  me: Me;
  currentOrg: Membership | null;
  readiness: OrgReadiness;
  personalMenu: MenuItem[];
  accountFootnote: string;
  theme: ThemePref;
  banner: ReactNode | null;
  singleScheme: boolean;
  refreshing: boolean;
  dialogs: ReactNode;
  children: ReactNode;
}) {
  const t = useTranslations();
  const schemeToggle = theme ? { theme } : {};
  return (
    <SessionContext.Provider value={session}>
      <SetupContext.Provider value={{ active: true, readiness: setupState, recheck: reload }}>
        <SetupPage
          {...(!home && desktopOnly ? { desktopOnly } : {})}
          sidebar={{
            org: sidebarOrg,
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
                path: [{ label: currentOrg?.name ?? "~" }, { label: t("chat.setup.title") }],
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
              {desktopOnly === undefined ? children : <GatedChildren>{children}</GatedChildren>}
            </PageLevelContext.Provider>
          )}
        </SetupPage>
        {dialogs}
      </SetupContext.Provider>
    </SessionContext.Provider>
  );
}
