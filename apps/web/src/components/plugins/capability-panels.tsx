"use client";

import {
  Button,
  Callout,
  Disclosure,
  formatDateTime,
  ItemList,
  KeyValue,
  LinkButton,
  Skeleton,
  Stack,
  StatusMark,
  Subsection,
  Text,
  TextLink,
  useNow,
  useTimeZone,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ComponentType, type ReactNode, useState } from "react";
import type { CapabilityGroup } from "../../lib/capability-sections";
import { channelFailing } from "../../lib/channels";
import { newChannelForPlatformHref } from "../../lib/channels-preset";
import {
  ATTENTION_OUTCOMES,
  type DirectorySyncOrgRow,
  type DirectorySyncState,
  nextDirectoryRun,
} from "../../lib/directory";
import type { OrgExtension } from "../../lib/extensions";
import { channelSummaryQuery } from "../../lib/query/admin";
import { agentsQuery } from "../../lib/query/agents";
import { authSourcesQuery } from "../../lib/query/auth";
import { channelsQuery } from "../../lib/query/channels";
import { retryOnMountOf } from "../../lib/query/client";
import {
  DIRECTORY_QUEUED_POLLS,
  DIRECTORY_RUNNING_POLL_MS,
  directoryStateQuery,
  platformDirectoryOrgsQuery,
} from "../../lib/query/directory";
import { useErrorMessage } from "../../lib/use-error-message";
import {
  LoginCallback,
  LoginSettings,
  LoginSourceError,
  LoginSwitch,
  useLoginMark,
  useLoginSource,
} from "../LoginSourceSection";
import {
  CapabilityFields,
  CapabilityFrame,
  CapabilityGuides,
  type CapabilityParts,
  UsedIn,
} from "./capability-frame";

/**
 * The kernel-owned blocks of the capabilities the web knows (multi-capability extension pages spec
 * §1 "Per-point blocks"), keyed by point name: each draws its whole section (head marks, state,
 * fields, where it is used) on the platform tab (`platform`), on the org tab (`org`), and, for the
 * 登录 Sheet, inside a Sheet (`sheet`). A point without an entry shows only its fields.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/** What an org capability section knows (the org extension page). */
export interface OrgCapabilityParts {
  orgId: string;
  ext: OrgExtension;
  label: string;
  group: CapabilityGroup;
  title: string;
  description: string;
  /** The org's copy form for this section's fields (follow / own); null without one. */
  fields: ReactNode;
  /** The extension runs in the org (on and available): the state blocks show. */
  active: boolean;
  /**
   * 立即同步 (directory): starts the org's sync; true once the kernel queued it.
   * english-comments-ok: zh UI label
   */
  onSync(): Promise<boolean>;
  syncing: boolean;
  busy: boolean;
}

export interface CapabilityPanel {
  platform: ComponentType<CapabilityParts>;
  org: ComponentType<OrgCapabilityParts>;
}

export const CAPABILITY_PANELS: Partial<Record<string, CapabilityPanel>> = {
  channel: { platform: PlatformChannelPanel, org: OrgChannelPanel },
  "identity-source": { platform: PlatformLoginPanel, org: OrgLoginPanel },
  directory: { platform: PlatformDirectoryPanel, org: OrgDirectoryPanel },
};

/** The org frame of a capability section (the same head as the platform's). */
function OrgFrame({
  parts,
  marks,
  children,
}: {
  parts: OrgCapabilityParts;
  marks?: ReactNode;
  children: ReactNode;
}) {
  return (
    <CapabilityFrame parts={parts} {...(marks !== undefined && { marks })}>
      {children}
    </CapabilityFrame>
  );
}

/** A time as `MM-DD HH:mm` in the reader's zone. */
function useShortTime(): (iso: string) => string {
  const timeZone = useTimeZone();
  return (iso) => formatDateTime(iso, "compact", timeZone);
}

/** The next hourly run as `HH:mm`. */
function useNextRun(): string {
  const now = useNow(60_000);
  const timeZone = useTimeZone();
  return formatDateTime(nextDirectoryRun(new Date(now)), "compact", timeZone).slice(-5);
}

// ---------- channel@1 ----------

/**
 * 渠道 on the platform: the connections across orgs (count, orgs, the failing ones), the note that
 * connections are created per org on 渠道, and 在当前组织新建 <name> 连接.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function PlatformChannelPanel(parts: CapabilityParts) {
  const t = useTranslations("extensionCapability.channel");
  const tc = useTranslations("common");
  const q = channelSummaryQuery(parts.extension.name);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const summary = read.data;
  const failing = summary?.failing ?? [];
  const noFields = parts.group.fields.length === 0;
  let summaryBody: ReactNode;
  if (summary === undefined) {
    summaryBody = read.isError ? (
      <Callout tone="fail" action={{ label: tc("retry"), onSelect: () => void read.refetch() }}>
        {t("loadFailed")}
      </Callout>
    ) : (
      <Skeleton rows={2} />
    );
  } else {
    summaryBody = (
      <KeyValue
        keyWidth="10ch"
        rows={[
          {
            k: t("connections"),
            v:
              summary.connections === 0
                ? t("none")
                : t("connectionsValue", { connections: summary.connections, orgs: summary.orgs }),
          },
          ...(failing.length > 0
            ? [
                {
                  k: t("failing"),
                  v: (
                    <Stack gap={4}>
                      {failing.map((f) => (
                        <Text key={f.connectionId}>
                          {t("failingRow", {
                            org: f.orgName,
                            name: f.name,
                            error: f.lastError ?? "—",
                          })}
                        </Text>
                      ))}
                    </Stack>
                  ),
                },
              ]
            : []),
        ]}
      />
    );
  }
  return (
    <CapabilityFrame
      parts={parts}
      marks={
        failing.length > 0 ? (
          <StatusMark status="failed" label={t("failingMark", { n: failing.length })} />
        ) : undefined
      }
    >
      {summaryBody}
      <CapabilityFields config={parts.config} />
      {parts.config.copies}
      <CapabilityGuides guides={parts.guides} extension={parts.extension.name} />
      <UsedIn
        {...(noFields && { text: t("noConfig", { name: parts.label }) })}
        links={
          parts.orgId === null
            ? []
            : [
                {
                  label: t("newInOrg", { name: parts.label }),
                  href: newChannelForPlatformHref(parts.extension.name),
                },
              ]
        }
      />
    </CapabilityFrame>
  );
}

/**
 * 渠道 in the org: this org's connections of the extension (name, bound agent, state), 新建连接 and
 * 打开渠道页. A failing connection is one not switched off with a last error (the kernel never
 * writes the status `error`).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function OrgChannelPanel(parts: OrgCapabilityParts) {
  const t = useTranslations("extensionCapability.channel.org");
  const tc = useTranslations("channels");
  const cq = channelsQuery(parts.orgId);
  const channels = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  const aq = agentsQuery(parts.orgId);
  const agents = useQuery({ ...aq, retryOnMount: retryOnMountOf(aq.queryKey) });
  const mine = (channels.data?.channels ?? []).filter((c) => c.plugin === parts.ext.plugin);
  const failing = mine.filter(channelFailing);
  const running = mine.filter((c) => c.status !== "disabled" && !channelFailing(c));
  const agentName = (id: string) =>
    agents.data?.agents.find((a) => a.id === id)?.definition.name ?? id;
  const stateOf = (c: (typeof mine)[number]) => {
    if (c.status === "disabled") return tc("status.disabled");
    if (channelFailing(c)) return tc("status.error");
    return tc("status.active");
  };
  let marks: ReactNode;
  if (failing.length > 0) {
    marks = <StatusMark status="failed" label={t("failingMark", { n: failing.length })} />;
  } else if (running.length > 0) {
    marks = <StatusMark status="success" label={t("running", { n: running.length })} />;
  }
  let body: ReactNode;
  if (channels.data === undefined) {
    body = <Skeleton rows={2} />;
  } else if (mine.length === 0) {
    body = (
      <Text variant="prose" tone="muted">
        {t("empty", { name: parts.label })}
      </Text>
    );
  } else {
    body = (
      <KeyValue
        keyWidth="11ch"
        wrap
        rows={mine.map((c) => ({
          k: c.name,
          v: (
            <Stack gap={4}>
              <Text>
                {t("boundTo", {
                  agent: c.agentId === null ? "—" : agentName(c.agentId),
                  state: stateOf(c),
                })}
              </Text>
              {channelFailing(c) && (
                <Text variant="small" tone="fail">
                  {c.lastError}
                </Text>
              )}
            </Stack>
          ),
        }))}
      />
    );
  }
  return (
    <OrgFrame parts={parts} marks={marks}>
      {body}
      {parts.fields}
      <Stack direction="row" gap={8} wrap>
        <LinkButton href={newChannelForPlatformHref(parts.ext.plugin)}>
          {t("new", { name: parts.label })}
        </LinkButton>
        <LinkButton href="/channels" variant="secondary">
          {t("open")}
        </LinkButton>
      </Stack>
    </OrgFrame>
  );
}

// ---------- identity-source@1 ----------

/**
 * 登录 on the platform: the login switch, the identity-source fields (仅平台) with their save,
 * unlinked accounts and trusted tenants, the callback URL, then 部署设置 › 登录方式.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function PlatformLoginPanel(parts: CapabilityParts) {
  const t = useTranslations("extensionCapability.login");
  const read = useLoginSource(parts.extension.name, parts.extension.status === "pending_config");
  const markOf = useLoginMark();
  const mark = markOf(read);
  return (
    <CapabilityFrame
      parts={parts}
      marks={mark === null ? undefined : <StatusMark status={mark.status} label={mark.label} />}
    >
      {read.kind === "loading" && <Skeleton rows={2} />}
      {read.kind === "error" && <LoginSourceError error={read.error} retry={read.retry} />}
      {read.kind === "pending" && <LoginSwitch source={null} />}
      {read.kind === "ready" && <LoginSwitch source={read.source} />}
      <CapabilityFields config={parts.config} />
      {read.kind === "ready" && (
        <>
          <LoginSettings source={read.source} />
          <LoginCallback source={read.source} />
        </>
      )}
      {parts.config.copies}
      <CapabilityGuides guides={parts.guides} extension={parts.extension.name} />
      <UsedIn
        text={t("orderHint")}
        links={[{ label: t("orderLink"), href: "/admin/capabilities/login-methods" }]}
      />
    </CapabilityFrame>
  );
}

/**
 * 登录 in the org: one read-only line (decision 4). Members can sign in with it when the login page
 * shows it; the platform owns every setting.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function OrgLoginPanel(parts: OrgCapabilityParts) {
  const t = useTranslations("extensionCapability.login.org");
  const tm = useTranslations("loginSources.section.mark");
  const q = authSourcesQuery();
  const sources = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const shown = sources.data?.some((s) => s.plugin === parts.ext.plugin) === true;
  let marks: ReactNode;
  if (sources.data !== undefined) {
    marks = shown ? (
      <StatusMark status="success" label={tm("shown")} />
    ) : (
      <StatusMark status="queued" label={tm("hidden")} />
    );
  }
  return (
    <OrgFrame parts={parts} marks={marks}>
      <Text variant="prose" tone="muted">
        {t(shown ? "line" : "lineHidden", { name: parts.label })}
      </Text>
      {parts.fields}
    </OrgFrame>
  );
}

// ---------- directory@1 ----------

/** The words of a run's outcome and reason. */
function useDirectoryWords() {
  const t = useTranslations("extensionCapability.directory");
  return {
    outcome: (row: Pick<DirectorySyncOrgRow, "lastOutcome">) =>
      t(`outcome.${row.lastOutcome ?? "none"}`),
    reason: (code: DirectorySyncOrgRow["lastErrorCode"]) =>
      code === null ? t("code.unknown") : t(`code.${code}`),
    config: (row: Pick<DirectorySyncOrgRow, "config">, short: (iso: string) => string) =>
      row.config.kind === "platform"
        ? t("config.platform")
        : t("config.own", { since: short(row.config.since) }),
  };
}

/**
 * 通讯录 on the platform: the summary line first (orgs, failing, people, next run; a status line,
 * not a titled part), then 需要处理的组织, the orgs whose last run failed or was partial, linking
 * to the plugin's 组织 tab, where every org's row lives, then the platform default fields
 * (组织可覆盖). No sync button: the super admin cannot start an
 * org's sync (decision 2).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function PlatformDirectoryPanel(parts: CapabilityParts) {
  const t = useTranslations("extensionCapability.directory");
  const tc = useTranslations("common");
  const short = useShortTime();
  const next = useNextRun();
  const words = useDirectoryWords();
  const q = platformDirectoryOrgsQuery(parts.extension.name);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const rows = read.data?.items ?? [];
  const failed = rows.filter((r) => r.lastOutcome === "failed").length;
  const partial = rows.filter(
    (r) => r.lastOutcome === "partial" || r.lastOutcome === "removal_blocked",
  ).length;
  const ok = rows.filter((r) => r.lastOutcome === "synced").length;
  const people = rows.reduce((n, r) => n + r.people, 0);
  const attention = rows.filter(
    (r) => r.lastOutcome !== null && ATTENTION_OUTCOMES.includes(r.lastOutcome),
  );
  const hasFields = parts.config.form !== null;
  let marks: ReactNode;
  if (failed > 0) {
    marks = <StatusMark status="failed" label={t("failedMark", { n: failed })} />;
  } else if (partial > 0) {
    marks = <StatusMark status="waiting" label={t("partialMark", { n: partial })} />;
  }
  let overview: ReactNode;
  if (read.data === undefined) {
    overview = read.isError ? (
      <Callout tone="fail" action={{ label: tc("retry"), onSelect: () => void read.refetch() }}>
        {t("loadFailed")}
      </Callout>
    ) : (
      <Skeleton rows={2} />
    );
  } else {
    overview = (
      <Stack gap={8}>
        <Text variant="small" tone="muted">
          {t("summary", { orgs: rows.length, ok, failed, people, next })}
          {read.data.truncated ? ` ${t("truncated", { n: rows.length })}` : ""}
        </Text>
        <Text variant="small" tone="muted">
          {t("orgsHint", { name: parts.label })}
        </Text>
        <ItemList
          label={t("attention")}
          empty={t("attentionEmpty")}
          rows={attention.map((r) => ({
            id: r.orgId,
            title: r.orgName,
            ...(parts.orgsHref !== null && { href: parts.orgsHref }),
            meta: [
              words.config(r, short),
              t("peopleValue", { n: r.people }),
              r.lastFinishedAt === null ? null : short(r.lastFinishedAt),
              words.reason(r.lastErrorCode),
            ]
              .filter((x): x is string => x !== null)
              .join(" · "),
            status: {
              label: words.outcome(r),
              ...(r.lastOutcome === "failed" && { tone: "fail" as const }),
              ...(r.lastOutcome !== "failed" && { tone: "warn" as const }),
            },
          }))}
        />
        {parts.orgsHref !== null && (
          <Text>
            <TextLink href={parts.orgsHref}>{t("orgsLink")}</TextLink>
          </Text>
        )}
      </Stack>
    );
  }
  return (
    <CapabilityFrame parts={parts} marks={marks}>
      {/* The sync overview is the section's first status line, never a title of its own: the
          section's title is the capability's (spec §1) */}
      {overview}
      {hasFields && (
        <Subsection title={t("defaults")} description={t("defaultsHint")}>
          <CapabilityFields config={parts.config} />
        </Subsection>
      )}
      <CapabilityGuides guides={parts.guides} extension={parts.extension.name} />
    </CapabilityFrame>
  );
}

/**
 * 通讯录 in the org: the last run (a failure as a fail `Callout` with 立即同步 and the raw detail
 * one click away), the last success with counts, people, next run; then the org's config choice
 * and its fields. Polls while a run holds the lock.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
function OrgDirectoryPanel(parts: OrgCapabilityParts) {
  const t = useTranslations("extensionCapability.directory.org");
  const { state, status } = useOrgDirectoryStatus({
    orgId: parts.orgId,
    plugin: parts.ext.plugin,
    label: parts.label,
    active: parts.active,
    onSync: parts.onSync,
    syncing: parts.syncing,
    busy: parts.busy,
  });
  return (
    <OrgFrame parts={parts} marks={parts.active ? <DirectoryMark state={state} /> : undefined}>
      {status}
      {parts.fields !== null && (
        <Subsection title={t("configTitle", { title: parts.title })} description={t("configHint")}>
          {parts.fields}
        </Subsection>
      )}
    </OrgFrame>
  );
}

/** The status and polling are shared by the extension settings and the Members tab. */
export function useOrgDirectoryStatus({
  orgId,
  plugin,
  label,
  active,
  onSync,
  syncing,
  busy,
}: {
  orgId: string;
  plugin: string;
  label: string;
  active: boolean;
  onSync(): Promise<boolean>;
  syncing: boolean;
  busy: boolean;
}) {
  const t = useTranslations("extensions");
  const tc = useTranslations("common");
  const td = useTranslations("orgCapability.directory");
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const q = directoryStateQuery(orgId, plugin);
  const [queued, setQueued] = useState<{ at: number; reads: number } | null>(null);
  const read = useQuery({
    ...q,
    enabled: active,
    retryOnMount: retryOnMountOf(q.queryKey),
    refetchInterval: (query) => {
      const data = query.state.data?.state;
      if (data?.running === true) return DIRECTORY_RUNNING_POLL_MS;
      if (queued === null || query.state.data?.availability !== "ready") return false;
      const started = data?.lastStartedAt ? Date.parse(data.lastStartedAt) : Number.NaN;
      if (started >= queued.at) return false;
      return query.state.dataUpdateCount - queued.reads < DIRECTORY_QUEUED_POLLS
        ? DIRECTORY_RUNNING_POLL_MS
        : false;
    },
  });
  const state = read.data?.state ?? null;
  const availability = read.data?.availability;
  const queue = async () => {
    const at = Date.now();
    const reads = qc.getQueryState(q.queryKey)?.dataUpdateCount ?? 0;
    if (await onSync()) setQueued({ at, reads });
  };
  const sync =
    availability === "ready" ? (
      <Button
        loading={syncing}
        disabled={busy || state?.running === true}
        aria-label={t("syncLabel", { plugin: label })}
        onClick={() => void queue()}
      >
        {t("sync")}
      </Button>
    ) : null;
  let status: ReactNode = null;
  if (active) {
    if (read.data === undefined && read.isError) {
      status = (
        <Callout tone="fail" action={{ label: tc("retry"), onSelect: () => void read.refetch() }}>
          {errorMessage(read.error)}
        </Callout>
      );
    } else if (read.data === undefined && read.isPending) {
      status = <Skeleton rows={3} />;
    } else {
      status = (
        <Stack gap={12}>
          {availability !== undefined && availability !== "ready" && (
            <Callout tone="warn">{td(availability)}</Callout>
          )}
          <DirectoryState
            state={state}
            sync={sync}
            onSync={
              sync === null
                ? undefined
                : () => {
                    if (!busy && !state?.running) void queue();
                  }
            }
          />
        </Stack>
      );
    }
  }
  return { state, status };
}

/** The head's state word of the org's directory. */
function DirectoryMark({ state }: { state: DirectorySyncState | null }) {
  const t = useTranslations("extensionCapability.directory.org");
  if (state === null) return null;
  if (state.running) return <StatusMark status="running" label={t("running")} />;
  switch (state.lastOutcome) {
    case "failed":
      return <StatusMark status="failed" label={t("failedMark")} />;
    case "partial":
    case "removal_blocked":
      return <StatusMark status="waiting" label={t("partialMark")} />;
    case "synced":
      return <StatusMark status="success" label={t("syncedMark")} />;
    default:
      return null;
  }
}

/** The org's last run, its counts, people and next run. */
function DirectoryState({
  state,
  sync,
  onSync,
}: {
  state: DirectorySyncState | null;
  sync: ReactNode;
  onSync: (() => void) | undefined;
}) {
  const t = useTranslations("extensionCapability.directory.org");
  const te = useTranslations("extensions");
  const short = useShortTime();
  const next = useNextRun();
  const words = useDirectoryWords();
  if (state === null) {
    return (
      <Stack gap={8} align="start">
        <Text variant="prose" tone="muted">
          {t("never")}
        </Text>
        {sync}
      </Stack>
    );
  }
  const at = state.lastFinishedAt === null ? "—" : short(state.lastFinishedAt);
  const problem =
    state.lastOutcome === "failed" ||
    state.lastOutcome === "partial" ||
    state.lastOutcome === "removal_blocked";
  const counts = state.lastCounts;
  const runValue =
    counts === null
      ? at
      : t("runValue", { time: at, added: counts.added, removed: counts.removed });
  let problemText = "";
  if (state.lastOutcome === "removal_blocked") {
    problemText = t("removalBlocked", { time: at });
  } else if (problem) {
    problemText = t(state.lastOutcome === "failed" ? "failed" : "partial", {
      time: at,
      reason: words.reason(state.lastErrorCode),
    });
  }
  const runRows: { k: string; v: string }[] = [];
  if (state.lastOutcome === "synced") runRows.push({ k: t("lastRun"), v: runValue });
  else if (state.lastSuccessAt !== null) {
    runRows.push({ k: t("lastSuccess"), v: short(state.lastSuccessAt) });
  }
  return (
    <Stack gap={16}>
      {problem && (
        <Callout
          tone={state.lastOutcome === "failed" ? "fail" : "warn"}
          {...(onSync === undefined
            ? {}
            : {
                action: { label: te("sync"), onSelect: onSync },
              })}
        >
          <Stack gap={4}>
            <Text>{problemText}</Text>
            {state.lastOutcome === "failed" && (
              <Text variant="small" tone="muted">
                {t("hintFailed")}
              </Text>
            )}
          </Stack>
        </Callout>
      )}
      <KeyValue
        keyWidth="10ch"
        rows={[
          ...runRows,
          { k: t("people"), v: t("peopleValue", { n: state.people }) },
          ...(sync === null ? [] : [{ k: t("next"), v: t("nextValue", { time: next }) }]),
        ]}
      />
      {state.lastError !== null && state.lastError !== "" && (
        <Disclosure summary={t("raw")}>
          <Text variant="small" tone="muted" pre>
            {state.lastError}
          </Text>
        </Disclosure>
      )}
      {!problem && <Stack direction="row">{sync}</Stack>}
    </Stack>
  );
}
