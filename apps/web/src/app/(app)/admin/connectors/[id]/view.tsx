"use client";

import {
  Button,
  CodeBlock,
  type Column,
  CompactFilters,
  ContentSection,
  DataTable,
  DateTime,
  DetailPage,
  Dialog,
  Icon,
  InlineFilterGroup,
  Input,
  KeyValue,
  PersonName,
  Select,
  Stack,
  StatusMark,
  Text,
  useToast,
  WideFilters,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { FormError } from "../../../../../components/form-error";
import { NoAccess } from "../../../../../components/NoAccess";
import { ClearFilters, usePagedSearch } from "../../../../../components/paged-table";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useRouter, useSearchParams } from "../../../../../i18n/navigation";
import { replaceAddress } from "../../../../../lib/address";
import type { AdminConnectorDetail } from "../../../../../lib/admin-items";
import { useClientPaging } from "../../../../../lib/client-paging";
import { adminConnectorQuery } from "../../../../../lib/query/admin-items";
import {
  useDeleteConnector,
  useSetConnectorStatus,
} from "../../../../../lib/query/admin-items-mutations";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";

/**
 * `/admin/connectors/[id]` (super admins; spec 2026-11-10-admin-agents-connectors §3.5): one
 * connector of any org, read-only. The facts (org, kind, slug, status, template, authentication
 * type and ownership, creator, times), the endpoint as the kernel's view of it (large text fields
 * as their size and sha256), and the tools with their status and default policy. Never a
 * credential, nor whether anyone has one. Actions: 停用 / 启用 and 删除 (a confirmation naming the
 * org, then back to the list). From the query cache (the layout prefetched the connector on a
 * first load).
 */
export default function AdminConnectorView({ id }: { id: string }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminConnectorRead id={id} />;
}

function AdminConnectorRead({ id }: { id: string }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const read = usePageQuery(adminConnectorQuery(id));
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{
          path: [...scope, pw("connectors", "/admin/connectors"), { label: id }],
          title: "",
          loading: { actions: 2 },
        }}
        loading={{ facts: { rows: 8, keyWidth: "10ch", columns: 2 }, blocks: 2 }}
      />
    );
  }
  return <AdminConnector connector={read.data} />;
}

function AdminConnector({ connector }: { connector: AdminConnectorDetail }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("adminItems.connectors");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [deleting, setDeleting] = useState(false);
  const setStatus = useSetConnectorStatus({
    onSuccess: () =>
      toast.success(
        t(connector.status === "active" ? "toggle.disabled" : "toggle.enabled", {
          name: connector.name,
        }),
      ),
  });
  const toggle = connector.status === "active" ? "disable" : "enable";
  return (
    <>
      <DetailPage
        header={{
          path: [...scope, pw("connectors", "/admin/connectors"), { label: connector.name }],
          title: connector.name,
          actions: [
            {
              label: t(`actions.${toggle}`),
              variant: "default",
              onSelect: () =>
                setStatus.mutate({
                  connectorId: connector.id,
                  orgId: connector.orgId,
                  status: connector.status === "active" ? "disabled" : "active",
                }),
            },
            { label: t("actions.delete"), variant: "danger", onSelect: () => setDeleting(true) },
          ],
        }}
        facts={<ConnectorFacts connector={connector} />}
      >
        {setStatus.error && <FormError message={errorMessage(setStatus.error)} />}
        <ConnectorSections connector={connector} />
      </DetailPage>
      {deleting && <DeleteDialog connector={connector} onClose={() => setDeleting(false)} />}
    </>
  );
}

/** The connector's facts: a KeyValue in two columns under the head. */
function ConnectorFacts({ connector }: { connector: AdminConnectorDetail }) {
  const t = useTranslations("adminItems.connectors");
  const td = useTranslations("adminItems.connectors.detail");
  const authType = connector.auth.type;
  const authLabel = td.has(`auth.${authType}`) ? td(`auth.${authType}`) : authType;
  let from = "—";
  if (connector.platformTemplateId !== null) from = t("fromPlatform");
  else if (connector.catalogItemId !== null) from = t("fromCatalog");
  return (
    <KeyValue
      keyWidth="10ch"
      columns={2}
      rows={[
        { k: td("facts.org"), v: connector.orgName },
        { k: td("facts.kind"), v: connector.connector },
        { k: td("facts.slug"), v: connector.slug },
        {
          k: td("facts.status"),
          v: (
            <StatusMark
              status={connector.status === "active" ? "success" : "cancelled"}
              label={t(`status.${connector.status}`)}
            />
          ),
        },
        { k: td("facts.from"), v: from },
        { k: td("facts.auth"), v: authLabel },
        ...(connector.auth.ownership !== null
          ? [{ k: td("facts.ownership"), v: td(`ownership.${connector.auth.ownership}`) }]
          : []),
        {
          k: td("facts.createdBy"),
          v:
            connector.createdByName === null ? (
              t("system")
            ) : (
              <PersonName
                name={connector.createdByName}
                avatarUrl={connector.createdByAvatarUrl}
                size={16}
              />
            ),
        },
        {
          k: td("facts.synced"),
          v:
            connector.toolsSyncedAt === null ? (
              t("never")
            ) : (
              <DateTime value={connector.toolsSyncedAt} />
            ),
        },
        { k: td("facts.updated"), v: <DateTime value={connector.updatedAt} /> },
        { k: td("facts.created"), v: <DateTime value={connector.createdAt} /> },
      ]}
    />
  );
}

/** The read-only sections: the endpoint and the tools. */
function ConnectorSections({ connector }: { connector: AdminConnectorDetail }) {
  const t = useTranslations("adminItems.connectors.detail");
  const endpoint = connector.endpoint;
  const empty =
    endpoint === null ||
    endpoint === undefined ||
    (typeof endpoint === "object" && Object.keys(endpoint).length === 0);
  return (
    <>
      <ContentSection
        title={t("sections.endpoint")}
        {...(empty ? { empty: t("endpointEmpty") } : {})}
      >
        {!empty && <CodeBlock language="json" text={JSON.stringify(endpoint, null, 2)} />}
      </ContentSection>
      <ConnectorTools tools={connector.tools} />
    </>
  );
}

type Tool = AdminConnectorDetail["tools"][number];

const TOOL_STATUS = {
  enabled: "success",
  disabled: "cancelled",
  pending_review: "waiting",
} as const;
const POLICY_STATUS = { allow: "success", ask: "waiting", deny: "failed" } as const;
const BLANK_FILTERS = { q: "", status: "", defaultPolicy: "" };

function readChoice<T extends string>(choices: Record<T, string>, raw: string | null): T | "" {
  return raw !== null && Object.hasOwn(choices, raw) ? (raw as T) : "";
}

function ConnectorTools({ tools }: { tools: Tool[] }) {
  const t = useTranslations("adminItems.connectors.detail");
  const query = useSearchParams().toString();
  const [current, setCurrent] = useState(query);
  const [seen, setSeen] = useState(query);
  if (seen !== query) {
    setSeen(query);
    setCurrent(query);
  }
  const params = new URLSearchParams(current);
  const filters = {
    q: params.get("q") ?? "",
    status: readChoice(TOOL_STATUS, params.get("status")),
    defaultPolicy: readChoice(POLICY_STATUS, params.get("defaultPolicy")),
  };
  const f = usePagedSearch<{ q: string; status: string; defaultPolicy: string }>(
    {
      filters,
      setFilters(next) {
        const url = new URL(window.location.href);
        for (const [key, value] of Object.entries(next)) {
          if (value === "") url.searchParams.delete(key);
          else url.searchParams.set(key, value);
        }
        url.searchParams.delete("page");
        replaceAddress(url.pathname + url.search + url.hash);
        setCurrent(url.searchParams.toString());
      },
    },
    BLANK_FILTERS,
    t("toolsTable.search"),
  );
  const q = filters.q.trim().toLowerCase();
  const shown = tools.filter(
    (tool) =>
      (!filters.status || tool.status === filters.status) &&
      (!filters.defaultPolicy || tool.defaultPolicy === filters.defaultPolicy) &&
      (tool.name.toLowerCase().includes(q) || tool.title?.toLowerCase().includes(q)),
  );
  const searchId = useId();
  function clearTools() {
    // Both clear buttons disappear. Restore keyboard focus without opening a touch keyboard.
    const active = document.activeElement;
    const sheet = active?.closest('[role="dialog"]');
    const keyboard = active?.matches(":focus-visible");
    f.clear();
    if (sheet) sheet.querySelector<HTMLElement>('[role="combobox"]')?.focus();
    else if (keyboard) document.getElementById(searchId)?.focus();
  }
  const status = t("toolsTable.status");
  const policy = t("toolsTable.policy");
  const filterControls = (
    <>
      <Select
        aria-label={status}
        value={filters.status}
        onChange={(e) => f.set({ status: e.target.value })}
        options={[
          { value: "", label: `${status} · ${t("toolsTable.allStatuses")}` },
          ...Object.keys(TOOL_STATUS).map((value) => ({
            value,
            label: `${status} · ${t(`toolStatus.${value as Tool["status"]}`)}`,
          })),
        ]}
      />
      <Select
        aria-label={policy}
        value={filters.defaultPolicy}
        onChange={(e) => f.set({ defaultPolicy: e.target.value })}
        options={[
          { value: "", label: `${policy} · ${t("toolsTable.allPolicies")}` },
          ...Object.keys(POLICY_STATUS).map((value) => ({
            value,
            label: `${policy} · ${t(`policy.${value as Tool["defaultPolicy"]}`)}`,
          })),
        ]}
      />
      <ClearFilters show={f.any} onClear={clearTools} />
    </>
  );
  return (
    <ContentSection
      title={t("sections.tools")}
      count={tools.length}
      {...(tools.length === 0 ? { empty: t("toolsNone") } : {})}
    >
      <Stack direction="row" align="center" wrap>
        <Input
          id={searchId}
          type="search"
          aria-label={f.search.label}
          placeholder={f.search.label}
          prefix={<Icon name="search" size={14} />}
          value={f.search.value}
          onChange={(e) => f.search.onChange(e.target.value)}
        />
        <InlineFilterGroup>
          <WideFilters filters={filterControls} />
          <CompactFilters
            inline
            filters={filterControls}
            count={Number(filters.status !== "") + Number(filters.defaultPolicy !== "")}
          />
        </InlineFilterGroup>
      </Stack>
      <ToolTable key={JSON.stringify(filters)} tools={shown} onClear={clearTools} />
    </ContentSection>
  );
}

function ToolTable({ tools, onClear }: { tools: Tool[]; onClear(): void }) {
  const t = useTranslations("adminItems.connectors.detail");
  const paged = useClientPaging(tools);
  const columns: Column<Tool>[] = [
    {
      key: "title",
      header: t("toolsTable.name"),
      cell: (tool) => tool.title?.trim() || tool.name,
      compact: "title",
    },
    {
      key: "name",
      header: t("toolsTable.identifier"),
      cell: (tool) => tool.name,
      compact: "hidden",
      tone: "muted",
    },
    {
      key: "compactIdentifier",
      header: t("toolsTable.identifier"),
      cell: (tool) => {
        const title = tool.title?.trim();
        return title && title !== tool.name ? tool.name : null;
      },
      compactOnly: true,
      compact: "subtitle",
      tone: "muted",
    },
    {
      key: "status",
      header: t("toolsTable.status"),
      cell: (tool) => (
        <StatusMark status={TOOL_STATUS[tool.status]} label={t(`toolStatus.${tool.status}`)} />
      ),
      compact: "meta",
    },
    {
      key: "policy",
      header: t("toolsTable.policy"),
      cell: (tool) => (
        <StatusMark
          status={POLICY_STATUS[tool.defaultPolicy]}
          label={t(`policy.${tool.defaultPolicy}`)}
        />
      ),
      compact: "meta",
    },
  ];
  return (
    <DataTable
      label={t("sections.tools")}
      rowKey={(tool) => tool.name}
      columns={columns}
      rows={paged.rows}
      paging={paged.paging}
      noResults={{ description: t("toolsTable.noMatch"), onClear }}
    />
  );
}

/** 删除: a confirmation naming the org; then back to the list. */
function DeleteDialog({
  connector,
  onClose,
}: {
  connector: AdminConnectorDetail;
  onClose(): void;
}) {
  const t = useTranslations("adminItems.connectors.delete");
  const tc = useTranslations("common");
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const remove = useDeleteConnector({
    onSuccess: () => {
      toast.success(t("done", { name: connector.name }));
      router.push("/admin/connectors");
    },
  });
  const error = remove.error ? errorMessage(remove.error) : null;
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={t("title", { name: connector.name })}
      danger
      initialFocus="cancel"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button
            variant="danger-solid"
            loading={remove.isPending}
            onClick={() => remove.mutate({ connectorId: connector.id, orgId: connector.orgId })}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text variant="prose">{t("hint", { org: connector.orgName })}</Text>
        {error !== null && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}
