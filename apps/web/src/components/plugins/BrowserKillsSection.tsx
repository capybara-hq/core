"use client";

import {
  Badge,
  Button,
  Callout,
  DataTable,
  DateTime,
  Dialog,
  FormSection,
  Icon,
  IconButton,
  Menu,
  Stack,
  SwitchField,
  Text,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "../../i18n/navigation";
import {
  type BrowserKillContainment,
  type BrowserKillRevision,
  readContainmentDraft,
  revokeBrowserKillGrant,
} from "../../lib/browser-kill";
import { useClientPaging } from "../../lib/client-paging";
import { browserKillsQuery, extensionChangeKeys } from "../../lib/query/admin";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { usePageQuery } from "../../lib/query/page-query";
import { useAdmin } from "../../lib/query/workspace";
import { takeReauthContinuation } from "../../lib/reauthentication";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";
import { BrowserKillReportSheet, browserKillContinuationScope } from "./BrowserKillReport";

const ns = "admin.extensions.browserKills";

function RevokeDialog({
  plugin,
  revision,
  orgId,
  onClose,
}: {
  plugin: string;
  revision: BrowserKillRevision;
  orgId: string | null;
  onClose(): void;
}) {
  const t = useTranslations(ns);
  const tc = useTranslations("common");
  const [suspectedCompromise, setSuspectedCompromise] = useState(false);
  const describeError = useErrorMessage();
  const toast = useToast();
  const { mutate, isPending, error } = useAppMutation({
    fn: () => revokeBrowserKillGrant(plugin, revision, suspectedCompromise),
    invalidates: () => [
      ...extensionChangeKeys(orgId),
      keys.deployment().extension(plugin),
      keys.deployment().extensions(),
      keys.deployment().browserKills(plugin),
    ],
    onSuccess: () => {
      toast.success(t("revoked"));
      onClose();
    },
  });
  return (
    <Dialog
      open
      danger
      closeBlocked={isPending}
      initialFocus="cancel"
      title={t("revokeTitle")}
      onOpenChange={(open) => {
        if (!open && !isPending) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" disabled={isPending} onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button variant="danger-solid" loading={isPending} onClick={() => mutate(undefined)}>
            {t("revokeGrant")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        <Text variant="prose">
          {t("revokeImpact", { plugin, version: versionLabel(revision.version) })}
        </Text>
        <SwitchField
          label={t("suspected")}
          checked={suspectedCompromise}
          onChange={setSuspectedCompromise}
          disabled={isPending}
        />
        <Text variant="prose" tone="muted">
          {t("suspectedHelp")}
        </Text>
        {error && <FormError message={describeError(error)} />}
      </Stack>
    </Dialog>
  );
}

export function BrowserKillsSection({
  plugin,
  orgId,
  revocable,
}: {
  plugin: string;
  orgId: string | null;
  revocable?: BrowserKillRevision;
}) {
  const gate = useAdmin();
  return gate.kind === "ok" ? (
    <BrowserKills
      plugin={plugin}
      orgId={orgId}
      accountId={gate.me.account.id}
      {...(revocable === undefined ? {} : { revocable })}
    />
  ) : null;
}

function BrowserKills({
  plugin,
  orgId,
  accountId,
  revocable,
}: {
  plugin: string;
  orgId: string | null;
  accountId: string;
  revocable?: BrowserKillRevision;
}) {
  const t = useTranslations(ns);
  const tr = useTranslations("reauthentication");
  const query = usePageQuery({ ...browserKillsQuery(plugin), refetchInterval: 15_000 });
  const rows = query.kind === "ready" ? query.data.kills : [];
  const paged = useClientPaging(rows, { prefix: "kills" });
  const [opened, setOpened] = useState<{ id: string; resume?: BrowserKillContainment }>();
  const [revoke, setRevoke] = useState<BrowserKillRevision>();
  const [reauthFailed, setReauthFailed] = useState(false);
  const router = useRouter();
  const params = useSearchParams();
  const attempt = params?.get("reauthAttempt");
  const verified = params?.get("reauth") === "ok" && !params.has("error");
  const handled = useRef<string>(undefined);
  useEffect(() => {
    if (!attempt || handled.current === attempt) return;
    handled.current = attempt;
    const scope = browserKillContinuationScope(plugin, accountId);
    const saved = takeReauthContinuation(attempt, scope);
    if (saved === undefined) return;
    router.replace(scope.path);
    const draft = readContainmentDraft(saved.draft);
    if (verified && draft !== undefined) setOpened({ id: draft.reportId, resume: draft });
    else setReauthFailed(true);
  }, [accountId, attempt, plugin, router, verified]);

  if (
    revocable === undefined &&
    rows.length === 0 &&
    opened === undefined &&
    !reauthFailed &&
    query.kind !== "error"
  ) {
    return null;
  }

  return (
    <FormSection
      id="extension-browser-kills"
      title={t("title")}
      description={t("description")}
      flush
    >
      <Stack gap={8}>
        {reauthFailed && <Callout tone="fail">{tr("ssoFailed")}</Callout>}
        <DataTable
          toolbarEnd={
            revocable !== undefined && (
              <Menu
                items={[
                  { label: t("revokeGrant"), danger: true, onSelect: () => setRevoke(revocable) },
                ]}
                trigger={
                  <IconButton
                    label={t("actions")}
                    icon={<Icon name="more-horizontal" size={14} />}
                  />
                }
              />
            )
          }
          label={t("title")}
          rows={paged.rows}
          rowKey={(row) => row.id}
          onOpen={(row) => setOpened({ id: row.id })}
          paging={paged.paging}
          state={query.kind === "loading" ? "loading" : query.kind === "error" ? "error" : "ready"}
          {...(query.kind === "error" ? { error: { code: query.code, onRetry: query.retry } } : {})}
          empty={{ title: t("empty"), hint: t("emptyHint") }}
          columns={[
            {
              key: "revision",
              header: t("revision"),
              compact: "title",
              cell: (row) => versionLabel(row.version),
            },
            {
              key: "time",
              header: t("disabledAt"),
              compact: "subtitle",
              fit: true,
              cell: (row) => <DateTime value={row.windowEnd} />,
            },
            {
              key: "generation",
              header: t("generation"),
              compact: "meta",
              cell: (row) => row.generation,
            },
            { key: "builds", header: t("builds"), cell: (row) => row.builds.length },
            {
              key: "report",
              header: t("report"),
              compact: "trailing",
              fit: true,
              cell: () => <Badge>{t("ready")}</Badge>,
            },
          ]}
        />
      </Stack>
      {opened !== undefined && (
        <BrowserKillReportSheet
          key={opened.id}
          plugin={plugin}
          id={opened.id}
          accountId={accountId}
          resume={opened.resume}
          onClose={() => setOpened(undefined)}
        />
      )}
      {revoke !== undefined && (
        <RevokeDialog
          plugin={plugin}
          revision={revoke}
          orgId={orgId}
          onClose={() => setRevoke(undefined)}
        />
      )}
    </FormSection>
  );
}
