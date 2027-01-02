"use client";

import { Button, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { Approval } from "../../lib/approvals";

import type { ApprovalItem } from "../../lib/timeline";

export function matchesApproval(data: Approval | undefined, item: ApprovalItem) {
  if (data?.id !== item.approvalId) return false;
  if (item.command) return data.kind === "command";
  if (item.network) return data.kind === "network";
  if (data.kind !== "tool" && data.kind !== undefined) return true;
  const input = item.input;
  if (
    !input ||
    typeof input !== "object" ||
    !("command" in input) ||
    typeof input.command !== "string"
  )
    return true;
  return toolCommand(data) !== undefined;
}

export function toolCommand(a: Approval) {
  const input = a.input;
  if (input && typeof input === "object" && "command" in input && typeof input.command === "string")
    return input.command;
  return undefined;
}

export function privateCommandOf(a: Approval | null | undefined) {
  const d = a?.kind === "network" ? a.detail : null;
  return d && (d.kind === "command" || d.kind === undefined) && d.class === "private"
    ? d
    : undefined;
}

/** Only the signed-in detail read supplies verified command text and its decision digest. */
export function privateReview(a: Approval | null | undefined) {
  const d = privateCommandOf(a);
  if (
    d?.complete !== true ||
    d.reason !== null ||
    typeof d.command !== "string" ||
    !d.command ||
    typeof d.digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(d.digest)
  )
    return undefined;
  return { command: d.command, digest: d.digest };
}

export function approvalSubject(a: Approval | null | undefined): string | undefined {
  if (!a) return undefined;
  if (a.kind === "command") {
    const c = a.command;
    if (!c) return undefined;
    if (c.kind !== "command") return c.path || undefined;
    const text = c.outsideExec?.command ?? c.command;
    return typeof text === "string" ? text : undefined;
  }
  if (a.kind === "network") {
    const d = a.detail;
    if (!d) return undefined;
    if (d.kind === "service" || d.kind === "loopback" || d.kind === "site") return "";
    return d.class === "private" ? privateReview(a)?.command : d.command;
  }
  return toolCommand(a) ?? "";
}

export function ApprovalReadStatus({ loading, retry }: { loading: boolean; retry(): void }) {
  const t = useTranslations("approval");
  return (
    <Stack gap={4}>
      <div role="status">
        <Text variant="small" tone="muted">
          {t(loading ? "loadingDetail" : "missingDetail")}
        </Text>
      </div>
      {!loading && <Button onClick={retry}>{t("retryDetail")}</Button>}
    </Stack>
  );
}
