"use client";

import { WizardPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  PermissionReview,
  useAcknowledgeLabel,
} from "../../components/plugins/review/PermissionReview";
import {
  type FullAccessAcknowledgement,
  fullAccessAcknowledgement,
  type RevisionPermissionReview,
} from "../../lib/permission-review";

export const PERMISSION_REVIEW_FIXTURE: RevisionPermissionReview = {
  hash: `review:v1:${"1".repeat(64)}`,
  acknowledge: ["server", "device"],
  display: {
    rows: [
      {
        key: "execution.full-access:server",
        en: "Process the organization’s calendar events on the platform server",
        zh: "在平台服务器中处理组织的日程事件",
        family: "execution.full-access",
        risk: "fullAccess",
        reason: null,
        change: "broadened",
      },
      {
        key: "permissions.secrets",
        family: "permissions.secrets",
        en: "Read the token used to connect to the organization’s calendar",
        zh: "读取连接组织日历所需的令牌",
        risk: "sensitive",
        reason: null,
        change: "purpose_changed",
      },
      ...["list_events", "create_event", "update_event"].map((tool) => ({
        key: `permissions.tools:${tool}`,
        family: "permissions.tools",
        en: "Read and change the organization’s calendar events",
        zh: "读取和修改组织的日程事件",
        risk: "standard" as const,
        reason: null,
        change: "added" as const,
      })),
    ],
    missingPurposes: [],
    unknownKeys: [],
    removed: ["permissions.network:old-calendar.example"],
    execution: {
      realms: { server: ["host.no-isolation"], device: ["permissions.device-access:calendar"] },
      server: "full-access",
      browser: "none",
      device: "full-access",
    },
    approvalScope: { mode: "optional", orgs: [] },
    publisher: { evidence: "pin_only" },
    previous: {
      approvalScope: { mode: "named", orgs: ["org-1"] },
      publisher: { evidence: "none" },
    },
  },
};

export function PermissionReviewCatalog() {
  const t = useTranslations("catalog.admin.review");
  const [checked, setChecked] = useState<FullAccessAcknowledgement>();
  const acknowledgeLabel = useAcknowledgeLabel();
  const review = PERMISSION_REVIEW_FIXTURE;
  return (
    <WizardPage
      header={{ path: [{ label: t("title") }], title: t("title") }}
      current={1}
      steps={[t("steps.source"), t("steps.reviewConfirm")]}
      actionRow={{
        consent: [
          {
            label: acknowledgeLabel(review.acknowledge),
            checked: fullAccessAcknowledgement(review, checked) !== undefined,
            onChange: (value) =>
              setChecked(
                value ? { reviewHash: review.hash, realms: review.acknowledge } : undefined,
              ),
          },
        ],
        primary: {
          label: t("confirm"),
          onSelect: () => {},
          disabled: !fullAccessAcknowledgement(PERMISSION_REVIEW_FIXTURE, checked),
        },
      }}
    >
      <PermissionReview review={review} version="1.4.0" />
    </WizardPage>
  );
}
