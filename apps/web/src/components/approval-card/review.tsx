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

export function clippedNetworkCommand(a: Approval | null | undefined) {
  const d = a?.kind === "network" ? a.detail : null;
  // clipText(..., 2000) can leave one UTF-16 unit unused before the marker.
  if (d && "command" in d && d.command?.length >= 1999) return d.command;
  return undefined;
}

/** The inbox and the individual read both carry ApprovalView. The log never proves completeness. */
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
    return clippedNetworkCommand(a) === undefined && typeof d.command === "string"
      ? d.command
      : undefined;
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
