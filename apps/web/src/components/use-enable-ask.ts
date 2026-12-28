"use client";

import { useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";
import { ApiClientError } from "../lib/api";
import { type EnableTarget, requestEnable } from "../lib/catalog";
import { canUpdateOrg } from "../lib/org-settings";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { useSession } from "./shell/session";

/**
 * The fields the kernel puts on an off picker entry the reader may ask an org admin to turn on
 * (org-usable spec "Members and guests"): absent for guests and for entries nobody can ask for.
 */
export interface Requestable {
  requestable?: true;
  pendingRequestId?: string | null;
}

/** An unavailable row of a picker: why it cannot be chosen and the one thing to do about it. */
export interface EnableAskRow {
  status: string;
  /** The ask; `loading` while this subject's request is on its way (a second press does nothing). */
  action?: { label: string; onSelect(): void; loading: boolean };
  /**
   * An org admin's row: they turn it on themselves, so it never asks. A picker menu draws no row
   * for it; a settings list hands off to where it is switched.
   */
  admin?: true;
}

/**
 * The reads that carry the request fields or the request itself: the pickers' lists (models,
 * connectors, platform components), the org's catalog (its plugins' requests) and the inbox with
 * its count (the admins' request, the member's decision notice).
 */
export const enableAskKeys = (orgId: string): (readonly unknown[])[] => {
  const k = keys.org(orgId);
  return [
    k.models(),
    k.modelsCatalog(),
    k.connectors(),
    k.componentsAll(),
    k.catalog(),
    k.inbox(),
    k.inboxCount(),
  ];
};

/**
 * A picker's list, read again as the picker opens: the composer's model picker. The settings
 * sections and the template cards have no open event; they read on mount by their freshness class.
 */
export type PickerList = "models";

const pickerKey = (orgId: string, _list: PickerList): readonly unknown[] =>
  keys.org(orgId).models();

/** Not-found codes of the kinds a picker subject can have (the kernel's member oracle). */
const NOT_FOUND = new Set([
  "catalog.item_not_found",
  "extension.not_found",
  "component.not_found",
  "connector.not_found",
  "model.not_found",
]);

/**
 * "Ask to turn on": one shared write posting a picker subject. A new request and the
 * org's pending one for the same switch (a 200 duplicate) end the same way: the pickers read again
 * and show the pending state, and a toast says the request is with the admins. A refusal says what
 * happened in the member's terms and reads the lists again, so a row that is no longer requestable
 * goes.
 */
export function useRequestEnable(orgId: string): {
  ask(subject: EnableTarget): Promise<void>;
  /** The subject being asked for (its id), while the request is on its way. */
  busy: string | null;
} {
  const t = useTranslations("enableAsk");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const send = useAppMutation({
    fn: (subject: EnableTarget) => requestEnable(orgId, { subject }),
    invalidates: () => enableAskKeys(orgId),
  });
  const ask = useCallback(
    async (subject: EnableTarget) => {
      if (busy !== null) return;
      setBusy(subject.id);
      try {
        await send.mutateAsync(subject);
        toast.success(t("pending"));
      } catch (e) {
        const code = e instanceof ApiClientError ? e.code : "";
        let msg: string;
        if (NOT_FOUND.has(code)) msg = t("errors.notFound");
        else if (code === "catalog.request_invalid") msg = t("errors.invalid");
        else msg = errorMessage(e);
        toast.error(msg);
        await Promise.all(
          enableAskKeys(orgId).map((queryKey) => qc.invalidateQueries({ queryKey })),
        );
      } finally {
        setBusy(null);
      }
    },
    [busy, send, toast, t, errorMessage, qc, orgId],
  );
  return { ask, busy };
}

/**
 * The unavailable rows of the pickers, for the person reading them: `rowOf` gives an off entry's
 * status and action, or null when it shows no row (the kernel gave it no request fields: a guest,
 * or nothing anyone can ask for). A pending request (anyone's) shows "Request sent to organization
 * admins" with no action. An org admin, who switches such things on the org's own pages, gets an
 * `admin` row: never an ask to themselves (a menu drops it, a settings list links to the switch).
 * `refresh` reads a picker's list again (the picker opened: other people's requests and switches
 * change it).
 */
export function useEnableAsk(orgId: string): {
  rowOf(subject: EnableTarget, entry: Requestable): EnableAskRow | null;
  refresh(list: PickerList): void;
} {
  const t = useTranslations("enableAsk");
  const admin = canUpdateOrg(useSession().me);
  const qc = useQueryClient();
  const { ask, busy } = useRequestEnable(orgId);
  const rowOf = (subject: EnableTarget, entry: Requestable): EnableAskRow | null => {
    if (entry.requestable !== true) return null;
    // an admin's row, asked for or not: they decide the request and switch it themselves
    if (admin) return { status: t("offAdmin"), admin: true };
    if (entry.pendingRequestId != null) return { status: t("pending") };
    return {
      status: t("off"),
      action: {
        label: t("ask"),
        loading: busy === subject.id,
        onSelect: () => {
          if (busy === null) void ask(subject);
        },
      },
    };
  };
  const refresh = useCallback(
    (list: PickerList) => void qc.invalidateQueries({ queryKey: pickerKey(orgId, list) }),
    [qc, orgId],
  );
  return { rowOf, refresh };
}
