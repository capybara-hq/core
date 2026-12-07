"use client";

import {
  Button,
  Callout,
  Checkbox,
  ContentSection,
  DataTable,
  DateTime,
  Dialog,
  Field,
  Input,
  KeyValue,
  LinkButton,
  PersonName,
  Sheet,
  Skeleton,
  Stack,
  Text,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import {
  type BrowserKillContainment,
  type BrowserKillReport,
  browserKillAuditHref,
  containBrowserKill,
} from "../../lib/browser-kill";
import { browserKillQuery } from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { isConversationFileSharesKey, isConversationFilesKey, keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { reauthenticationMethods, saveReauthContinuation } from "../../lib/reauthentication";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";
import { ReauthenticateDialog } from "../ReauthenticateDialog";

const ns = "admin.extensions.browserKills";

export function browserKillContinuationScope(plugin: string, accountId: string) {
  const path: `/admin/plugins/extensions/${string}` = `/admin/plugins/extensions/${encodeURIComponent(plugin)}`;
  return { accountId, path, operation: "contain-browser-kill" };
}

function ReportPerson({ report, accountId }: { report: BrowserKillReport; accountId: string }) {
  const t = useTranslations(ns);
  const name = report.people.find((person) => person.accountId === accountId)?.name;
  return <PersonName name={name ?? t("formerAccount")} avatarUrl={null} size={16} />;
}

function ReportContents({ report }: { report: BrowserKillReport }) {
  const t = useTranslations(ns);
  const credentials = [
    ...report.tokens.map((row) => ({ ...row, kind: "personalToken" as const })),
    ...report.appSessions.map((row) => ({ ...row, kind: "appSession" as const })),
  ];
  return (
    <Stack gap={16}>
      <KeyValue
        keyWidth="14ch"
        rows={[
          { k: t("revision"), v: versionLabel(report.version) },
          { k: t("windowStart"), v: <DateTime value={report.windowStart} /> },
          { k: t("windowEnd"), v: <DateTime value={report.windowEnd} /> },
          { k: t("builds"), v: report.builds.length },
        ]}
      />
      {report.suspectedCompromise && <Callout tone="warn">{t("suspectedReport")}</Callout>}
      <ContentSection
        title={t("people")}
        count={report.people.length}
        description={t("evidenceHelp")}
      >
        <DataTable
          label={t("people")}
          rows={report.people}
          rowKey={(row) => row.accountId}
          columns={[
            {
              key: "name",
              header: t("name"),
              compact: "title",
              cell: (row) => <ReportPerson report={report} accountId={row.accountId} />,
            },
            {
              key: "evidence",
              header: t("evidence"),
              compact: "trailing",
              cell: (row) => t(row.evidence),
            },
          ]}
          empty={{ title: t("noPeople") }}
        />
      </ContentSection>
      {credentials.length > 0 && (
        <ContentSection title={t("credentials")} count={credentials.length}>
          <DataTable
            label={t("credentials")}
            rows={credentials}
            rowKey={(row) => row.kind + row.id}
            columns={[
              { key: "type", header: t("type"), compact: "title", cell: (row) => t(row.kind) },
              { key: "id", header: t("identifier"), compact: "meta", cell: (row) => row.id },
              {
                key: "person",
                header: t("account"),
                compact: "subtitle",
                cell: (row) => <ReportPerson report={report} accountId={row.accountId} />,
              },
            ]}
          />
        </ContentSection>
      )}
      {report.shares.length > 0 && (
        <ContentSection title={t("shares")} count={report.shares.length}>
          <DataTable
            label={t("shares")}
            rows={report.shares}
            rowKey={(row) => row.id}
            columns={[
              {
                key: "name",
                header: t("name"),
                compact: "title",
                cell: (row) => row.name ?? t("removedShare"),
              },
              { key: "id", header: t("identifier"), compact: "meta", cell: (row) => row.id },
              {
                key: "creator",
                header: t("account"),
                compact: "subtitle",
                cell: (row) => <ReportPerson report={report} accountId={row.accountId} />,
              },
            ]}
          />
        </ContentSection>
      )}
      {report.auditEvents.length > 0 && (
        <ContentSection title={t("otherActions")} count={report.auditEvents.length}>
          <DataTable
            label={t("otherActions")}
            rows={report.auditEvents}
            rowKey={(row) => row.id}
            columns={[
              { key: "event", header: t("event"), compact: "title", cell: (row) => row.id },
              {
                key: "person",
                header: t("account"),
                compact: "subtitle",
                cell: (row) => <ReportPerson report={report} accountId={row.accountId} />,
              },
              {
                key: "view",
                header: t("eventLink"),
                compact: "trailing",
                interactive: true,
                cell: (row) => (
                  <LinkButton href={browserKillAuditHref(row)} density="dense">
                    {t("eventLink")}
                  </LinkButton>
                ),
              },
            ]}
          />
        </ContentSection>
      )}
    </Stack>
  );
}

const selectedCount = (selection: BrowserKillContainment) =>
  selection.accounts.length + selection.tokens.length + selection.shares.length;

function initialSelection(report: BrowserKillReport): BrowserKillContainment {
  return {
    reportId: report.id,
    accounts: report.suspectedCompromise ? report.people.map((row) => row.accountId) : [],
    tokens: report.suspectedCompromise ? report.tokens.map((row) => row.id) : [],
    shares: report.suspectedCompromise ? report.shares.map((row) => row.id) : [],
    embedNotBefore: false,
  };
}

function selectReportedIds(
  report: BrowserKillReport,
  input: BrowserKillContainment,
): BrowserKillContainment {
  if (input.reportId !== report.id)
    return { reportId: report.id, accounts: [], tokens: [], shares: [], embedNotBefore: false };
  const retain = (ids: string[], reported: string[]) => {
    const allowed = new Set(reported);
    return ids.filter((id) => allowed.has(id));
  };
  const accounts = retain(
    input.accounts,
    report.people.map((row) => row.accountId),
  );
  return {
    reportId: report.id,
    accounts,
    tokens: retain(
      input.tokens,
      report.tokens.map((row) => row.id),
    ),
    shares: retain(
      input.shares,
      report.shares.map((row) => row.id),
    ),
    embedNotBefore: accounts.length > 0 && input.embedNotBefore,
  };
}

function ContainmentDialog({
  report,
  accountId,
  resume,
  onClose,
}: {
  report: BrowserKillReport;
  accountId: string;
  resume?: BrowserKillContainment;
  onClose(): void;
}) {
  const t = useTranslations(ns);
  const tc = useTranslations("common");
  const [selection, setSelection] = useState(() =>
    resume === undefined ? initialSelection(report) : selectReportedIds(report, resume),
  );
  const [phrase, setPhrase] = useState(() =>
    resume && selection.accounts.length ? t("phrase") : "",
  );
  const [challenge, setChallenge] = useState<{
    methods: string[];
    input: BrowserKillContainment;
  }>();
  const [error, setError] = useState<string>();
  const errorMessage = useErrorMessage();
  const toast = useToast();
  const client = useQueryClient();
  const { mutateAsync, isPending } = useAppMutation({
    fn: ({ input }: { input: BrowserKillContainment; shareOrgs: string[]; auditOrgs: string[] }) =>
      containBrowserKill(report.plugin, input),
    invalidates: ({ shareOrgs, auditOrgs }) => {
      // The report has no conversation IDs. Refresh only the cached file and share queries
      // belonging to organizations whose selected shares may have been revoked.
      const conversationKeys = client
        .getQueryCache()
        .findAll({
          predicate: ({ queryKey }) =>
            shareOrgs.some(
              (org) =>
                isConversationFilesKey(org, queryKey) || isConversationFileSharesKey(org, queryKey),
            ),
        })
        .map(({ queryKey }) => queryKey);
      return [
        keys.deployment().platformAuditAll(),
        ...auditOrgs.map((org) => keys.org(org).orgAuditAll()),
        ...shareOrgs.flatMap((org) => [keys.org(org).sharesAll(), keys.org(org).filesAll()]),
        ...conversationKeys,
      ];
    },
  });
  const run = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a consumed continuation submits once
  useEffect(() => {
    if (resume === undefined || run.current) return;
    run.current = true;
    void submit(resume, "sso");
  }, [resume]);
  async function submit(input: BrowserKillContainment, source: "initial" | "password" | "sso") {
    const current = selectReportedIds(report, input);
    if (
      selectedCount(current) === 0 ||
      (source !== "sso" && selectedCount(current) !== selectedCount(input))
    ) {
      setSelection(current);
      setPhrase("");
      setError(t("reportChanged"));
      return;
    }
    const selectedShares = new Set(current.shares);
    const shareOrgs = [
      ...new Set(report.shares.filter((row) => selectedShares.has(row.id)).map((row) => row.orgId)),
    ];
    const auditOrgs = [...new Set([...report.affectedOrgIds, ...shareOrgs])];
    setError(undefined);
    try {
      await mutateAsync({ input: current, shareOrgs, auditOrgs });
      toast.success(t("contained"));
      onClose();
    } catch (cause) {
      const methods = reauthenticationMethods(cause);
      if (source === "initial" && methods !== undefined) setChallenge({ methods, input: current });
      else setError(errorMessage(cause));
    }
  }
  function toggle(key: "accounts" | "tokens" | "shares", id: string, checked: boolean) {
    setSelection((previous) => ({
      ...previous,
      [key]: checked ? [...previous[key], id] : previous[key].filter((selected) => selected !== id),
    }));
  }
  const hasAccounts = selection.accounts.length > 0;
  const valid = selectedCount(selection) > 0 && (!hasAccounts || phrase === t("phrase"));
  if (challenge !== undefined) {
    return (
      <ReauthenticateDialog
        methods={challenge.methods}
        onClose={() => setChallenge(undefined)}
        onVerified={() => {
          setChallenge(undefined);
          void submit(challenge.input, "password");
        }}
        prepareSsoReturn={() =>
          saveReauthContinuation(browserKillContinuationScope(report.plugin, accountId), {
            search: "",
            draft: challenge.input,
          })
        }
      />
    );
  }
  return (
    <Dialog
      open
      title={t("review")}
      danger
      initialFocus="cancel"
      compactForm="fullscreen"
      closeBlocked={isPending}
      size={640}
      onOpenChange={(open) => {
        if (!open && !isPending) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={isPending}>
            {tc("cancel")}
          </Button>
          <Button
            variant={valid ? "danger-solid" : "danger"}
            disabled={!valid}
            loading={isPending}
            onClick={() => {
              const input = {
                ...selection,
                embedNotBefore: hasAccounts && selection.embedNotBefore,
              };
              if (valid && !isPending) void submit(input, "initial");
            }}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        <Text tone="muted">
          {report.plugin} {versionLabel(report.version)}
        </Text>
        <Callout tone="warn">
          {t("impact", {
            accounts: selection.accounts.length,
            tokens: selection.tokens.length,
            shares: selection.shares.length,
          })}
        </Callout>
        {report.people.length > 0 && (
          <ContentSection title={t("endSessions")} count={selection.accounts.length}>
            <Stack gap={4}>
              {report.people.map((person) => (
                <Checkbox
                  key={person.accountId}
                  label={<ReportPerson report={report} accountId={person.accountId} />}
                  checked={selection.accounts.includes(person.accountId)}
                  disabled={isPending}
                  onChange={(checked) => toggle("accounts", person.accountId, checked)}
                />
              ))}
            </Stack>
          </ContentSection>
        )}
        {report.tokens.length > 0 && (
          <ContentSection title={t("revokeTokens")} count={selection.tokens.length}>
            <Stack gap={4}>
              {report.tokens.map((token) => (
                <Checkbox
                  key={token.id}
                  checked={selection.tokens.includes(token.id)}
                  disabled={isPending}
                  label={
                    <>
                      {token.id} <ReportPerson report={report} accountId={token.accountId} />
                    </>
                  }
                  onChange={(checked) => toggle("tokens", token.id, checked)}
                />
              ))}
            </Stack>
          </ContentSection>
        )}
        {report.shares.length > 0 && (
          <ContentSection title={t("revokeShares")} count={selection.shares.length}>
            <Stack gap={4}>
              {report.shares.map((share) => (
                <Checkbox
                  key={share.id}
                  checked={selection.shares.includes(share.id)}
                  disabled={isPending}
                  label={`${share.name ?? t("removedShare")} · ${share.id}`}
                  onChange={(checked) => toggle("shares", share.id, checked)}
                />
              ))}
            </Stack>
          </ContentSection>
        )}
        {report.people.length > 0 && (
          <Checkbox
            label={t("embed")}
            checked={hasAccounts && selection.embedNotBefore}
            disabled={isPending || !hasAccounts}
            onChange={(embedNotBefore) =>
              setSelection((previous) => ({ ...previous, embedNotBefore }))
            }
          />
        )}
        {hasAccounts && (
          <Field label={t("typePhrase", { phrase: t("phrase") })}>
            <Input
              value={phrase}
              onChange={(event) => setPhrase(event.target.value)}
              autoComplete="off"
              disabled={isPending}
            />
          </Field>
        )}
        <Text variant="prose" tone="muted">
          {t("freshness")}
        </Text>
        {error !== undefined && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}

export function BrowserKillReportSheet({
  plugin,
  id,
  accountId,
  resume,
  onClose,
}: {
  plugin: string;
  id: string;
  accountId: string;
  resume?: BrowserKillContainment | undefined;
  onClose(): void;
}) {
  const t = useTranslations(ns);
  const options = browserKillQuery(plugin, id);
  const query = useQuery({
    ...options,
    retryOnMount: retryOnMountOf(options.queryKey),
    ...(resume !== undefined ? { refetchOnMount: "always" as const } : {}),
  });
  const [reviewing, setReviewing] = useState(resume !== undefined);
  const [resumeRead, setResumeRead] = useState(false);
  // A cached report may still include IDs erased while the browser was at the identity provider.
  const awaitingResume = resume !== undefined && !resumeRead;
  if (awaitingResume && query.isFetchedAfterMount && query.isSuccess) setResumeRead(true);
  const notFound = query.error?.status === 404;
  const report = notFound || awaitingResume ? undefined : query.data;
  const canContain =
    report !== undefined && report.people.length + report.tokens.length + report.shares.length > 0;
  return (
    <>
      <Sheet
        open
        title={t("report")}
        mark={{ text: plugin }}
        onOpenChange={(open) => {
          if (!open && (!reviewing || report === undefined)) onClose();
        }}
        footer={
          canContain ? (
            <Button variant="primary" onClick={() => setReviewing(true)}>
              {t("reviewAction")}
            </Button>
          ) : undefined
        }
      >
        {report !== undefined && <ReportContents report={report} />}
        {report === undefined && (query.isPending || query.isFetching) && <Skeleton rows={5} />}
        {report === undefined && query.isError && !notFound && (
          <Callout tone="fail" action={{ label: t("retry"), onSelect: () => void query.refetch() }}>
            {t("loadError")}
          </Callout>
        )}
        {notFound && <Callout tone="fail">{t("notFound")}</Callout>}
      </Sheet>
      {reviewing && report !== undefined && (
        <ContainmentDialog
          report={report}
          accountId={accountId}
          {...(resume !== undefined ? { resume } : {})}
          onClose={() => {
            if (resume !== undefined) onClose();
            else setReviewing(false);
          }}
        />
      )}
    </>
  );
}
