"use client";

import { WizardPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { PermissionReview } from "../../components/plugins/review/PermissionReview";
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
        risk: "fullAccess",
        reason: null,
        change: "broadened",
      },
      {
        key: "permissions.secrets",
        en: "Read the token used to connect to the organization’s calendar",
        zh: "读取连接组织日历所需的令牌",
        risk: "sensitive",
        reason: null,
        change: "purpose_changed",
      },
    ],
    missingPurposes: [],
    unknownKeys: [],
    removed: ["permissions.network:old-calendar.example"],
    execution: {
      realms: { server: ["host.no-isolation"], device: ["permissions.device-access:calendar"] },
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
  return (
    <WizardPage
      header={{ path: [{ label: t("title") }], title: t("title") }}
      current={1}
      steps={[t("steps.source"), t("steps.reviewConfirm")]}
      actionRow={{
        primary: {
          label: t("confirm"),
          onSelect: () => {},
          disabled: !fullAccessAcknowledgement(PERMISSION_REVIEW_FIXTURE, checked),
        },
      }}
    >
      <PermissionReview
        review={PERMISSION_REVIEW_FIXTURE}
        checked={checked}
        onChange={setChecked}
      />
    </WizardPage>
  );
}
