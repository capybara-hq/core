"use client";

import { type OnboardingChecklistProps, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { useRouter } from "../../i18n/navigation";
import { dismissOnboardingChecklist, type OrgReadiness, setupReady } from "../../lib/agents";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { HOME_PATH, onboardingConversationPath } from "../../lib/routes";
import type { Me, Membership } from "../../lib/session";
import { useErrorMessage } from "../../lib/use-error-message";
import { NO_ORG_READINESS, SETUP_REFRESH_MS } from "./frame-state";
import { isOnboardingDestination, type Readiness, setupRouteOf, useSetupSteps } from "./setup";
import { useOnboardingAssist } from "./use-onboarding-assist";

export function useShellSetup({
  me,
  currentOrg,
  readiness,
  pathname,
  adminContext,
}: {
  me: Me;
  currentOrg: Membership | null;
  readiness: OrgReadiness | null;
  pathname: string;
  adminContext: boolean;
}) {
  const t = useTranslations();
  const router = useRouter();
  const qc = useQueryClient();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const orgId = currentOrg?.orgId ?? null;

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
        items: optional.map(({ id, label, href, icon, state, reason }) => {
          const done = state === "done";
          return {
            id,
            label: reason === undefined ? label : `${label} · ${reason}`,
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

  return {
    setupRoute,
    inSetup,
    setupState,
    required,
    optional,
    steps,
    onboardingChecklist,
  };
}
