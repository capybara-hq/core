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
  return !!approvalSubject(data);
}

/** The inbox and the individual read both carry ApprovalView. The log never proves completeness. */
export function approvalSubject(a: Approval | null | undefined): string | undefined {
  if (!a) return undefined;
  if (a.kind === "command") {
    const c = a.command;
    if (!c) return undefined;
    if (c.kind !== "command") return c.path || undefined;
    return (c.outsideExec?.command ?? c.command) || undefined;
  }
  if (a.kind === "network") {
    const d = a.detail;
    if (!d) return undefined;
    if (d.kind === "service" || d.kind === "loopback" || d.kind === "site") return "";
    // network-blocked.ts uses clipText(..., 2000). A surrogate pair can leave a
    // one-unit gap before the marker. Neither boundary proves a complete value.
    return d.command && d.command.length < 1999 ? d.command : undefined;
  }
  const input = a.input;
  if (input && typeof input === "object" && "command" in input && typeof input.command === "string")
    return input.command;
  return "";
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
