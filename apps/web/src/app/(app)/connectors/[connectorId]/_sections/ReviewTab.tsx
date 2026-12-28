"use client";

import {
  Button,
  Callout,
  Card,
  EmptyState,
  Field,
  Grid,
  Stack,
  StatusMark,
  Text,
  Textarea,
  useToast,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  type ConnectorDetail,
  type ConnectorTool,
  reviewTool,
  type ToolDefinition,
} from "../../../../../lib/connectors";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { toolDisplayName, toolTooltip } from "../../../../../lib/tool-key";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import { neverReviewedDisabled, reviewable } from "./shared";

const pretty = (v: unknown) => (v === null || v === undefined ? "" : JSON.stringify(v, null, 2));

function reviewStatusKey(
  rejectedNew: boolean,
  hasBefore: boolean,
): "review.rejectedNewTool" | "review.changedTool" | "review.newTool" {
  if (rejectedNew) return "review.rejectedNewTool";
  if (hasBefore) return "review.changedTool";
  return "review.newTool";
}

/** A read-only code text box (for the JSON comparison). */
function CodeBlock({ label, value }: { label: string; value: string }) {
  return (
    <Field label={label}>
      <Textarea
        code
        readOnly
        rows={Math.min(14, Math.max(3, value.split("\n").length))}
        value={value}
      />
    </Field>
  );
}

/**
 * One comparison of the review: the current (last approved) definition vs the new one; without an
 * old definition (a new tool) only the new side.
 */
function DiffRow({
  label,
  before,
  after,
}: {
  label: string;
  before: string | undefined;
  after: string;
}) {
  const t = useTranslations("connectors.review");
  const changed = before !== undefined && before !== after;
  return (
    <Stack gap={4}>
      {changed && (
        <Text variant="small" tone="warn">
          {t("changed", { field: label })}
        </Text>
      )}
      {before === undefined ? (
        <CodeBlock label={`${label} · ${t("new")}`} value={after} />
      ) : (
        <Grid columns={2} gap={8}>
          <CodeBlock label={`${label} · ${t("current")}`} value={before} />
          <CodeBlock label={`${label} · ${t("new")}`} value={after} />
        </Grid>
      )}
    </Stack>
  );
}

function ReviewToolCard({
  tool,
  manage,
  busy,
  onDecide,
}: {
  tool: ConnectorTool;
  manage: boolean;
  busy: string | undefined;
  onDecide(tool: ConnectorTool, action: "approve" | "reject"): void;
}) {
  const t = useTranslations("connectors");
  // reviewed with a new definition -> compare the current (last approved) one with it; never
  // reviewed -> a new tool, its full definition only
  const fresh = tool.reviewedAt === null;
  const next: ToolDefinition = tool.pending ?? tool;
  const before: ToolDefinition | undefined = !fresh && tool.pending ? tool : undefined;
  const rejectedNew = neverReviewedDisabled(tool) && (tool.pending ?? null) === null;
  const name = toolDisplayName(tool);
  return (
    <section aria-label={name}>
      <Card
        // the display name; the key and the description in its hover text
        title={<Text title={toolTooltip(tool)}>{name}</Text>}
        actions={
          <StatusMark
            status={rejectedNew ? "cancelled" : "waiting"}
            label={t(reviewStatusKey(rejectedNew, before !== undefined))}
          />
        }
      >
        <Stack gap={12}>
          {tool.issue !== null && (
            <Text variant="small" tone="fail" icon="circle-x">
              {tool.issue}
            </Text>
          )}
          <DiffRow
            label={t("review.description")}
            before={before?.description}
            after={next.description}
          />
          <DiffRow
            label={t("review.inputSchema")}
            before={before && pretty(before.inputSchema)}
            after={pretty(next.inputSchema)}
          />
          <DiffRow
            label={t("review.annotations")}
            before={before && pretty(before.annotations)}
            after={pretty(next.annotations)}
          />
          {(next.connectorData !== null || (before && before.connectorData !== null)) && (
            <DiffRow
              label={t("review.connectorData")}
              before={before && pretty(before.connectorData)}
              after={pretty(next.connectorData)}
            />
          )}
          {manage && (
            <Stack direction="row" gap={8}>
              <Button
                loading={busy === tool.name}
                disabled={busy !== undefined || tool.issue !== null}
                aria-label={t("review.approveLabel", { tool: name })}
                onClick={() => onDecide(tool, "approve")}
              >
                {t("review.approve")}
              </Button>
              {!rejectedNew && (
                <Button
                  variant="danger"
                  disabled={busy !== undefined}
                  aria-label={t("review.rejectLabel", { tool: name })}
                  onClick={() => onDecide(tool, "reject")}
                >
                  {t("review.reject")}
                </Button>
              )}
            </Stack>
          )}
        </Stack>
      </Card>
    </section>
  );
}

/**
 * The review tab (drift detection): each tool pending review with its old and new definitions
 * (description, inputSchema, annotations, connector routing data); an admin approves (takes the new
 * definition and enables it) or rejects (disables it, keeps the old one); tools the remote no longer
 * offers are listed apart. A tool never reviewed (`reviewedAt` null) has no approved old definition:
 * it shows its full definition as a new tool, without a comparison.
 */
export function ReviewTab({
  orgId,
  app,
  manage,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  manage: boolean;
  onSaved(app: ConnectorDetail): void;
}) {
  const t = useTranslations("connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState<string>();
  // The kernel answers a decision with the connector (the caller sets it in the cache).
  const review = useAppMutation({
    fn: (v: { tool: string; action: "approve" | "reject" }) =>
      reviewTool(orgId, app.id, v.tool, v.action),
    invalidates: () => [],
  });
  const pendingTools = app.tools.filter(reviewable);
  const missing = app.tools.filter((x) => x.missing === true);

  async function decide(tool: ConnectorTool, action: "approve" | "reject") {
    setBusy(tool.name);
    try {
      const { connector: next } = await review.mutateAsync({ tool: tool.name, action });
      onSaved(next);
      toast.success(
        t(action === "approve" ? "review.approved" : "review.rejected", {
          tool: toolDisplayName(tool),
        }),
      );
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <Stack gap={16}>
      {pendingTools.length === 0 ? (
        <Card title={t("review.title")}>
          <EmptyState size="panel" text={t("review.empty")} />
        </Card>
      ) : (
        // A standing note about every tool below: the quiet info Callout first in the tab (spec
        // §6.19), not a loose paragraph between the cards
        <Callout tone="info">{t("review.hint")}</Callout>
      )}
      {pendingTools.map((tool) => (
        <ReviewToolCard
          key={tool.name}
          tool={tool}
          manage={manage}
          busy={busy}
          onDecide={(target, action) => void decide(target, action)}
        />
      ))}
      {missing.length > 0 && (
        <Card title={t("review.missingTitle")}>
          <Stack gap={4}>
            <Text variant="small" tone="muted">
              {t("review.missingHint")}
            </Text>
            {missing.map((x) => (
              <Text key={x.name} tone="warn" icon="circle-alert" title={toolTooltip(x)}>
                {toolDisplayName(x)}
              </Text>
            ))}
          </Stack>
        </Card>
      )}
    </Stack>
  );
}
