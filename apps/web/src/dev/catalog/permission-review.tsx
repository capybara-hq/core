"use client";

import { ContentSection, Disclosure, Stack, Text, WizardPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  ConsentArea,
  PermissionReview,
  useReviewConsent,
} from "../../components/plugins/review/PermissionReview";
import type { RevisionPermissionReview } from "../../lib/permission-review";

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

/**
 * The catalog page's review with every private endpoint state (#1536): a configured alias, one
 * not configured for the plugin, and an alias listing the plugin without its declaring it.
 */
const REVIEW_WITH_ENDPOINTS: RevisionPermissionReview = {
  ...PERMISSION_REVIEW_FIXTURE,
  display: {
    ...PERMISSION_REVIEW_FIXTURE.display,
    rows: [
      ...PERMISSION_REVIEW_FIXTURE.display.rows,
      ...["calendar-api", "directory"].map((alias) => ({
        key: `permissions.net.privateendpoints:${alias}`,
        family: "permissions.net.privateendpoints",
        en: "Reach the organization’s calendar service inside the network",
        zh: "访问组织内网中的日程服务",
        risk: "sensitive" as const,
        reason: null,
        change: "added" as const,
      })),
    ],
  },
};
const PRIVATE_ENDPOINTS = {
  declared: [
    { alias: "calendar-api", origin: "http://calendar.internal:8080" },
    { alias: "directory", origin: null },
  ],
  undeclared: [{ alias: "legacy-calendar", origin: "http://calendar-old.internal:8080" }],
};

/** One state alone: every alias configured, none configured, or an undeclared one besides. */
const ENDPOINT_STATES = {
  configured: {
    declared: [
      { alias: "calendar-api", origin: "http://calendar.internal:8080" },
      { alias: "directory", origin: "http://directory.internal:389" },
    ],
    undeclared: [],
  },
  missing: {
    declared: [
      { alias: "calendar-api", origin: null },
      { alias: "directory", origin: null },
    ],
    undeclared: [],
  },
  undeclared: PRIVATE_ENDPOINTS,
} as const;

const SILENT_TOOL_ROW: RevisionPermissionReview["display"]["rows"][number] = {
  key: "permissions.tools.silent:list_events",
  family: "permissions.tools.silent",
  en: "List upcoming events without interrupting a calendar search.",
  zh: "查看即将开始的日程时无需确认，以便继续搜索日历。",
  risk: "sensitive",
  reason: "Lets the model run this tool without asking the person first.",
  change: "added",
};

/** An ordinary update: a sensitive permission added, no full access. */
const ORDINARY_REVIEW: RevisionPermissionReview = {
  ...PERMISSION_REVIEW_FIXTURE,
  acknowledge: [],
  display: {
    ...PERMISSION_REVIEW_FIXTURE.display,
    rows: PERMISSION_REVIEW_FIXTURE.display.rows.filter((row) => row.risk !== "fullAccess"),
    execution: {
      realms: {},
      server: "isolated",
      browser: "none",
      device: "none",
    },
  },
};

/** Lark: server full access and the platform credentials the super admin must confirm. */
const LARK_REVIEW: RevisionPermissionReview = {
  ...PERMISSION_REVIEW_FIXTURE,
  acknowledge: ["server"],
  display: {
    ...PERMISSION_REVIEW_FIXTURE.display,
    rows: [
      ...PERMISSION_REVIEW_FIXTURE.display.rows,
      {
        key: "permissions.credentialPlacements:lark-app",
        family: "permissions.credentialPlacements",
        en: "Use the platform's Lark app credentials for organization calls",
        zh: "组织调用时使用平台的飞书应用凭据",
        risk: "sensitive",
        reason: null,
        change: "added",
        platformCredential: true,
      },
    ],
  },
};

export function PermissionReviewCatalog({
  endpoints,
  variant = "full",
}: {
  /** One private endpoint state alone; without it the page shows every state at once. */
  endpoints?: keyof typeof ENDPOINT_STATES;
  /** The review's kind: an ordinary update, full access (default), or lark's credential consent. */
  variant?: "ordinary" | "full" | "lark";
} = {}) {
  const t = useTranslations("catalog.admin.review");
  const tu = useTranslations("catalog.update");
  const tp = useTranslations("catalog.admin.permissionReview");
  const base =
    variant === "ordinary"
      ? ORDINARY_REVIEW
      : variant === "lark"
        ? LARK_REVIEW
        : REVIEW_WITH_ENDPOINTS;
  const review =
    endpoints === undefined && variant === "full"
      ? {
          ...base,
          display: { ...base.display, rows: [SILENT_TOOL_ROW, ...base.display.rows] },
        }
      : base;
  const consented = useReviewConsent(review, { sensitive: true });
  return (
    <WizardPage
      header={{ path: [{ label: t("title") }], title: t("title") }}
      current={1}
      steps={[t("steps.source"), t("steps.reviewConfirm")]}
      actionRow={{
        ...(consented.pending && { note: tp("consentWaitingShort") }),
        primary: {
          label: t("confirm"),
          onSelect: () => {},
          disabled: consented.pending,
        },
      }}
    >
      <Stack gap={16}>
        <ContentSection title={tu("after")} description={tu("hint", { version: "v1.4.0" })}>
          <Text variant="prose">calendar-sync v1.3.0 → v1.4.0 · Acme, Globex</Text>
        </ContentSection>
        <PermissionReview
          review={review}
          version="1.4.0"
          privateEndpoints={
            endpoints === undefined
              ? PRIVATE_ENDPOINTS
              : {
                  declared: [...ENDPOINT_STATES[endpoints ?? "undeclared"].declared],
                  undeclared: [...ENDPOINT_STATES[endpoints ?? "undeclared"].undeclared],
                }
          }
          plugin="calendar-sync"
        />
        <Disclosure summary={tu("details")}>
          <Text variant="prose">pdf-tools, csv-tools, calendar-agent</Text>
        </Disclosure>
        <ConsentArea consent={consented} />
      </Stack>
    </WizardPage>
  );
}
