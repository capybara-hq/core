"use client";

import { useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "../../i18n/navigation";
import { ApiClientError } from "../../lib/api";
import { loginPathFor } from "../../lib/auth-sources";
import { navigateBrowser } from "../../lib/browser";
import { clearDirectDrafts } from "../../lib/direct-draft";
import { useAppMutation } from "../../lib/query/mutation";
import { markSigningOut, resetSession } from "../../lib/query/workspace";
import { HOME_PATH } from "../../lib/routes";
import { logout, type Me, type Membership, setCurrentOrg } from "../../lib/session";
import { broadcastSession, useSessionSync } from "../../lib/session-sync";
import { useErrorMessage } from "../../lib/use-error-message";
import { useForgetPushRegistration } from "../../lib/use-push-registration";
import type { Session } from "./session";

export function useShellSession({
  me,
  currentOrg,
  refreshPending,
  version,
  timeZone,
}: {
  me: Me;
  currentOrg: Membership | null;
  refreshPending: () => void;
  version: string;
  timeZone: string;
}) {
  const t = useTranslations();
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const toast = useToast();
  const forgetPush = useForgetPushRegistration();
  const orgId = currentOrg?.orgId ?? null;
  // A fresh session (including SSO) identifies whose drafts survive an expired login.
  useEffect(() => clearDirectDrafts(me.account.id), [me.account.id]);

  const [creatingOrg, setCreatingOrg] = useState(false);
  const [leavingOrg, setLeavingOrg] = useState(false);
  // The org dialogs stay open (pending) until the new org's frame arrives, then close.
  const [dialogOrg, setDialogOrg] = useState(orgId);
  if (dialogOrg !== orgId) {
    setDialogOrg(orgId);
    setCreatingOrg(false);
    setLeavingOrg(false);
  }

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
      refreshPending,
      version,
      ...(timeZone === "" ? {} : { timeZone }),
    }),
    [me, reload, switchOrg, switching, refreshPending, version, timeZone],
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

  return {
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
  };
}
