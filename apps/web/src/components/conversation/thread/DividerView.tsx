"use client";

import { RunDivider } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ApiClientError } from "../../../lib/api";
import type { TimelineEntry } from "../../../lib/timeline";
import { useErrorMessage } from "../../../lib/use-error-message";
import { type EntryContext, modelName } from "./types";

type CompactedDivider = Extract<TimelineEntry, { kind: "divider"; divider: "compacted" }>;

function compactedDividerText(
  e: CompactedDivider,
  t: ReturnType<typeof useTranslations<"chat">>,
): string {
  if (e.idle === true) {
    // the idle divider carries its help line (where to turn it off) after the count
    const lead =
      e.savedTokens !== null
        ? t("divider.compactedIdle", { n: e.savedTokens })
        : t("divider.compactedIdleNoCount");
    return `${lead} · ${t("divider.compactedIdleHelp")}`;
  }
  return e.savedTokens !== null
    ? t("divider.compactedSaved", { n: e.savedTokens })
    : t("divider.compacted");
}

/** A fallback or compaction divider (a thread entry, or a note step in a process block's rail). */
export function DividerView({
  e,
  c,
}: {
  e: Extract<TimelineEntry, { kind: "divider" }>;
  c: EntryContext;
}): ReactNode {
  const t = useTranslations("chat");
  const errorMessage = useErrorMessage();
  /** An effort's label in the reader's language (an unknown value as it was logged). */
  const effortName = (v: string) => (t.has(`effort.${v}`) ? t(`effort.${v}`) : v);
  switch (e.divider) {
    case "compacted": {
      const open = c.openSummaries.has(e.key);
      return (
        <RunDivider
          kind="compacted"
          text={compactedDividerText(e, t)}
          action={{
            expanded: open,
            onClick: () => c.toggleSummary(e.key),
          }}
        >
          {open ? e.summary : undefined}
        </RunDivider>
      );
    }
    // a manual compaction's other outcomes are quiet notices, never alarming (§6.16.7)
    case "compact-skipped":
      return <RunDivider kind="notice" text={t("divider.compactSkipped")} />;
    case "compact-failed":
      return (
        <RunDivider
          kind="notice"
          text={t("divider.compactFailed", {
            reason: e.budgetError
              ? errorMessage(
                  new ApiClientError(0, e.budgetError.code, e.reason, [], [e.budgetError.budget]),
                )
              : e.reason,
          })}
        />
      );
    case "compact-stopped":
      return <RunDivider kind="notice" text={t("divider.compactStopped")} />;
    case "switched": {
      const model = e.model === null ? t("divider.agentModel") : e.model.model;
      return (
        <RunDivider
          kind="notice"
          text={
            e.effort === null
              ? t("divider.switched", { model })
              : t("divider.switchedEffort", { model, effort: effortName(e.effort) })
          }
        />
      );
    }
    case "fallback":
      return (
        <RunDivider
          kind="fallback"
          text={t("divider.fallback", { from: modelName(e.from), to: modelName(e.to) })}
        />
      );
  }
}
