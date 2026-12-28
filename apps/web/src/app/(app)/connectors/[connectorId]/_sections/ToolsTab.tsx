"use client";

import {
  Button,
  Card,
  EmptyState,
  Icon,
  Input,
  Stack,
  Subsection,
  Text,
  ToolPolicyList,
  type ToolPolicyRow,
  useToast,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { ConnectorDetail, ConnectorTool } from "../../../../../lib/connectors";
import { toolDisplayName, toolTooltip } from "../../../../../lib/tool-key";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import { neverReviewedDisabled, reviewable, type Update } from "./shared";

/** How many tools make the tab draw its filter field (as ToolPolicyList's own, spec §6.36). */
const SEARCH_FROM = 9;

/**
 * The tools tab (spec §6.36): one card, the tools grouped by what they declare into read-only and
 * may-write (the groups of the member's permissions Sheet), one `ToolPolicyList` (`control:
 * "switch"`) each: a row is the tool's display name (its declared title, else the name without the
 * `mcp__<slug>__` prefix; the full key and description in the tooltip) and its enable switch. A
 * tool that cannot be switched on (pending review, ...) has its switch locked, with a note saying
 * why and a link to the review tab. Many tools get one search field over both groups. Members see
 * enabled states and review notes. "Refresh tools" sits in the card's head, pending and not
 * pressable while it runs.
 */
export function ToolsTab({
  app,
  manage,
  update,
  refresh,
  onOpenReview,
}: {
  app: ConnectorDetail;
  manage: boolean;
  update: Update;
  refresh: { onRefresh(): void; refreshing: boolean };
  onOpenReview(): void;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState<string>();
  const [query, setQuery] = useState("");

  async function patch(tool: ConnectorTool, change: { status: "enabled" | "disabled" }) {
    setBusy(tool.name);
    try {
      await update({ tools: { [tool.name]: change } });
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(undefined);
    }
  }

  const byName = new Map(app.tools.map((x) => [x.name, x]));
  /** Why a tool cannot be switched on now, with the way to the review tab when it is resolved there. */
  const noteOf = (x: ConnectorTool): ToolPolicyRow["note"] => {
    const review = reviewable(x)
      ? {
          action: {
            label: t("tools.openReview"),
            ariaLabel: t("tools.openReviewLabel", { tool: toolDisplayName(x) }),
            onClick: onOpenReview,
          },
        }
      : {};
    if (x.missing === true) return { text: t("tools.missing"), tone: "warn" };
    if (x.issue !== null) return { text: x.issue, tone: "warn", ...review };
    if (x.status === "pending_review")
      return { text: t("tools.pendingReview"), tone: "warn", ...review };
    if (neverReviewedDisabled(x))
      return { text: t("tools.neverReviewed"), tone: "warn", ...review };
    if ((x.pending ?? null) !== null)
      return { text: t("tools.pendingReview"), tone: "warn", ...review };
    if (!manage && x.status === "disabled") return { text: t("tools.disabled") };
    return undefined;
  };
  const rowOf = (x: ConnectorTool): ToolPolicyRow => {
    const note = noteOf(x);
    return {
      id: x.name,
      label: toolDisplayName(x),
      tooltip: toolTooltip(x),
      checked: x.status === "enabled",
      // a disabled tool switches on only once nothing stands in its way (reviewed, valid, offered)
      checkLocked:
        x.status === "pending_review" ||
        (x.status === "disabled" &&
          (x.issue !== null ||
            x.missing === true ||
            x.reviewedAt === null ||
            (x.pending ?? null) !== null)),
      ...(note !== undefined ? { note } : {}),
    };
  };
  const q = query.trim().toLowerCase();
  const shown =
    q === ""
      ? app.tools
      : app.tools.filter(
          (x) => toolDisplayName(x).toLowerCase().includes(q) || x.name.toLowerCase().includes(q),
        );
  // grouped by what a tool declares, as the member's permissions sheet groups them
  const groups = (["read", "write"] as const).map((g) => ({
    id: g,
    tools: shown.filter((x) => (x.annotations?.readOnlyHint === true) === (g === "read")),
  }));

  return (
    <Card
      title={t("tools.title")}
      {...(manage
        ? {
            actions: (
              <Button density="dense" loading={refresh.refreshing} onClick={refresh.onRefresh}>
                {t("detail.refresh")}
              </Button>
            ),
          }
        : {})}
    >
      {app.tools.length === 0 ? (
        <EmptyState size="panel" text={t("tools.empty")} />
      ) : (
        <Stack gap={12}>
          <Text variant="prose" tone="muted">
            {manage ? t("tools.hintManage") : t("tools.hintRead")}
          </Text>
          {app.tools.length >= SEARCH_FROM ? (
            <Input
              type="search"
              density="dense"
              prefix={<Icon name="search" size={14} />}
              placeholder={t("tools.search")}
              aria-label={t("tools.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          ) : null}
          {shown.length === 0 ? (
            <EmptyState size="panel" text={t("tools.noMatch")} />
          ) : (
            groups.map((g) =>
              g.tools.length === 0 ? null : (
                <Subsection
                  key={g.id}
                  variant="divided"
                  title={t(`tools.groups.${g.id}`)}
                  count={g.tools.length}
                  description={t(`tools.groups.${g.id}Hint`)}
                >
                  <ToolPolicyList
                    label={t(`tools.groups.${g.id}`)}
                    rows={g.tools.map(rowOf)}
                    control="switch"
                    readOnly={!manage}
                    disabled={busy !== undefined}
                    onCheck={(name, on) => {
                      const x = byName.get(name);
                      if (x) void patch(x, { status: on ? "enabled" : "disabled" });
                    }}
                  />
                </Subsection>
              ),
            )
          )}
        </Stack>
      )}
    </Card>
  );
}
