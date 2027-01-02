"use client";

import { RadioGroup, Textarea, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
import { ApiClientError } from "../../lib/api";
import {
  type Approval,
  type ApprovalScope,
  decideApproval,
  formatInput,
  scopesFor,
} from "../../lib/approvals";
import { invalidateLive } from "../../lib/query/client";
import { approvalQuery } from "../../lib/query/conversation";
import { inboxChangeKeys } from "../../lib/query/inbox";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import { useSession } from "../shell/session";

const rowsOf = (text: string) => Math.min(12, Math.max(2, text.split("\n").length));

/** Tool input arguments rendered as read-only JSON code. */
export function ApprovalInput({ input }: { input: unknown }) {
  const t = useTranslations("approval");
  const text = formatInput(input);
  return <Textarea code readOnly aria-label={t("input")} rows={rowsOf(text)} value={text} />;
}

/** Approval scope radio picker (role-escalated approvals only offer "once"). */
export function ScopePicker({
  approval,
  value,
  onChange,
  disabled,
}: {
  approval: Pick<Approval, "requestedFor" | "scopes">;
  value: ApprovalScope;
  onChange(scope: ApprovalScope): void;
  disabled?: boolean;
}) {
  const t = useTranslations("approval");
  return (
    <RadioGroup
      label={t("scopeLabel")}
      value={value}
      onChange={(v) => onChange(v as ApprovalScope)}
      {...(disabled ? { disabled } : {})}
      options={scopesFor(approval).map((s) => ({
        value: s,
        label: t(`scope.${s}`),
        description: t(`scopeHint.${s}`),
      }))}
    />
  );
}

/**
 * The per-field problems of a refused secure input request: `approval.input_leaked` names paths,
 * `approval.inputs_invalid` names `{ path, problem }`. Null for any other error. The kernel never
 * echoes a value, so nothing here can show one.
 */
function personFieldErrors(e: unknown, leakCopy: string): Record<string, string> | null {
  if (!(e instanceof ApiClientError)) return null;
  const fields = (e.rawDetails[0] as { fields?: unknown } | undefined)?.fields;
  if (!Array.isArray(fields)) return null;
  const entries: [string, string][] = [];
  if (e.code === "approval.input_leaked") {
    for (const f of fields) {
      if (typeof f === "string") entries.push([f, leakCopy]);
    }
  } else if (e.code === "approval.inputs_invalid") {
    for (const f of fields) {
      const { path, problem } = (f ?? {}) as { path?: unknown; problem?: unknown };
      if (typeof path === "string" && typeof problem === "string") entries.push([path, problem]);
    }
  } else {
    return null;
  }
  return Object.fromEntries(entries);
}

/**
 * Submits an approval decision: returns the updated approval on success, or toasts and returns
 * null on errors such as `approval.already_decided`.
 */
export function useDecide(orgId: string) {
  // The person's typed values travel in a ref, never as mutation variables: TanStack keeps those
  // in the mutation cache.
  const sending = useRef(false);
  const inputsRef = useRef<Record<string, string> | undefined>(undefined);
  const qc = useQueryClient();
  const session = useSession();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const leakCopy = useTranslations("approval")("person.leaked");
  const [pending, setPending] = useState<"approve" | "deny">();
  // The answer is the decided approval: it replaces the cached one. The inbox and its count
  // change too, wherever the decision was taken (here in a conversation, or on /inbox).
  const { mutateAsync } = useAppMutation({
    fn: (v: {
      id: string;
      decision: "approve" | "deny";
      scope: ApprovalScope;
      reason?: string;
      hosts?: string[];
      digest?: string;
    }) =>
      decideApproval(orgId, v.id, {
        decision: v.decision,
        ...(v.decision === "approve" && v.digest !== undefined ? { digest: v.digest } : {}),
        ...(v.decision === "approve" ? { scope: v.scope } : {}),
        ...(v.decision === "approve" && v.hosts !== undefined ? { hosts: v.hosts } : {}),
        ...(v.decision === "approve" && inputsRef.current !== undefined
          ? { inputs: inputsRef.current }
          : {}),
        ...(v.decision === "deny" && v.reason !== undefined ? { reason: v.reason } : {}),
      }),
    invalidates: () => inboxChangeKeys(orgId),
    onSuccess: ({ approval }, v) => qc.setQueryData(keys.org(orgId).approval(v.id), approval),
  });
  const decide = useCallback(
    async (
      id: string,
      decision: "approve" | "deny",
      scope: ApprovalScope,
      reason?: string,
      /** A network ask's checked hosts. */
      hosts?: string[],
      /** Person field values (approve only) and where a refused field's problem goes. */
      person?: {
        inputs: Record<string, string>;
        onFieldErrors(errors: Record<string, string>, leaked: boolean): void;
      },
      digest?: string,
    ) => {
      if (sending.current) return null;
      sending.current = true;
      setPending(decision);
      inputsRef.current = decision === "approve" ? person?.inputs : undefined;
      try {
        const { approval } = await mutateAsync({
          id,
          decision,
          scope,
          ...(reason !== undefined ? { reason } : {}),
          ...(hosts !== undefined ? { hosts } : {}),
          ...(digest !== undefined ? { digest } : {}),
        });
        return approval;
      } catch (e) {
        const fieldErrors = person && personFieldErrors(e, leakCopy);
        if (fieldErrors) {
          // the card stays pending: each refused field says why, nothing else changes
          person?.onFieldErrors(
            fieldErrors,
            e instanceof ApiClientError && e.code === "approval.input_leaked",
          );
          return null;
        }
        toast.error(errorMessage(e));
        // most likely decided or superseded meanwhile: the card and the inbox read it again
        // (never a second decision)
        await qc
          .fetchQuery({ ...approvalQuery(orgId, id), staleTime: 0, retry: false })
          .catch(() => undefined);
        for (const queryKey of inboxChangeKeys(orgId)) {
          void qc.invalidateQueries({ queryKey });
        }
        return null;
      } finally {
        sending.current = false;
        inputsRef.current = undefined;
        setPending(undefined);
        // Another viewer may already have decided, even if this request failed.
        invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
        session.refreshPending?.();
      }
    },
    [toast, errorMessage, session, mutateAsync, qc, orgId, leakCopy],
  );
  return { decide, pending };
}
