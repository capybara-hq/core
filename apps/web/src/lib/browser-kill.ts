import { apiFetch, clientError } from "./api";

export type BrowserKillRevision = { version: string; sha512: string };

export type BrowserKillSummary = BrowserKillRevision & {
  id: string;
  plugin: string;
  generation: number;
  builds: string[];
  suspectedCompromise: boolean;
  windowStart: string;
  windowEnd: string;
  computedAt: string;
};

type AccountItem = { id: string; accountId: string };
export type BrowserKillReport = BrowserKillSummary & {
  affectedOrgIds: string[];
  people: { accountId: string; name: string | null; evidence: "loaded" | "active" }[];
  tokens: AccountItem[];
  appSessions: AccountItem[];
  shares: (AccountItem & { orgId: string; name: string | null })[];
  auditEvents: (AccountItem & { orgId: string | null })[];
};

// The kernel shares this read with the organization projection. The admin view requires
// the full report before it can present a containment action.
type BrowserKillResponse = BrowserKillSummary & {
  affectedOrgIds?: string[];
  people: (Omit<BrowserKillReport["people"][number], "name"> & { name?: string | null })[];
  tokens?: AccountItem[];
  appSessions?: AccountItem[];
  shares: { id: string; orgId: string; accountId?: string; name?: string | null }[];
  auditEvents?: BrowserKillReport["auditEvents"];
};

export type BrowserKillContainment = {
  reportId: string;
  accounts: string[];
  tokens: string[];
  shares: string[];
  embedNotBefore: boolean;
};

const permissionPath = (plugin: string) =>
  `/api/v1/admin/extension-permissions/${encodeURIComponent(plugin)}`;
const killsPath = (plugin: string) => `${permissionPath(plugin)}/kills`;
const reportPath = (plugin: string, id: string) => `${killsPath(plugin)}/${encodeURIComponent(id)}`;

export const listBrowserKills = (plugin: string) =>
  apiFetch<{ kills: BrowserKillSummary[] }>(killsPath(plugin));

export async function getBrowserKill(plugin: string, id: string): Promise<BrowserKillReport> {
  const report = await apiFetch<BrowserKillResponse>(reportPath(plugin, id));
  const { affectedOrgIds, tokens, appSessions, auditEvents } = report;
  if (
    affectedOrgIds === undefined ||
    tokens === undefined ||
    appSessions === undefined ||
    auditEvents === undefined
  ) {
    throw clientError("validation_failed");
  }
  return {
    ...report,
    affectedOrgIds,
    tokens,
    appSessions,
    auditEvents,
    people: report.people.map((row) => ({ ...row, name: row.name ?? null })),
    shares: report.shares.map((row) => {
      if (row.accountId === undefined) throw clientError("validation_failed");
      return { ...row, accountId: row.accountId, name: row.name ?? null };
    }),
  };
}

export const containBrowserKill = (plugin: string, input: BrowserKillContainment) =>
  apiFetch<void>(`${reportPath(plugin, input.reportId)}/contain`, {
    method: "POST",
    body: JSON.stringify(input),
  });

export const revokeBrowserKillGrant = (
  plugin: string,
  revision: BrowserKillRevision,
  suspectedCompromise: boolean,
) =>
  apiFetch<unknown>(`${permissionPath(plugin)}/revoke`, {
    method: "POST",
    body: JSON.stringify({ revision, suspectedCompromise }),
  });

/** A snapshot ending at the event places this row first in its own audit log. */
export function browserKillAuditHref(event: BrowserKillReport["auditEvents"][number]): string {
  const search = new URLSearchParams({ asOf: event.id });
  if (event.orgId !== null) search.set("orgId", event.orgId);
  return `/admin/audit?${search}`;
}

/** Only the stored, confirmed payload can resume a containment request after SSO. */
export function readContainmentDraft(value: unknown): BrowserKillContainment | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const draft = value as Partial<BrowserKillContainment>;
  const ids = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((id) => typeof id === "string" && id !== "");
  if (
    typeof draft.reportId !== "string" ||
    !ids(draft.accounts) ||
    !ids(draft.tokens) ||
    !ids(draft.shares) ||
    typeof draft.embedNotBefore !== "boolean" ||
    draft.accounts.length + draft.tokens.length + draft.shares.length === 0
  ) {
    return undefined;
  }
  return {
    reportId: draft.reportId,
    accounts: draft.accounts,
    tokens: draft.tokens,
    shares: draft.shares,
    embedNotBefore: draft.embedNotBefore,
  };
}
