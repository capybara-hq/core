"use client";

import {
  Avatar,
  Badge,
  Button,
  CodeBlock,
  ContentSection,
  DateTime,
  DetailPage,
  Dialog,
  EmptyState,
  Field,
  ItemList,
  type ItemListRow,
  KeyValue,
  PersonName,
  Select,
  Skeleton,
  Stack,
  Subsection,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { FormError } from "../../../../../components/form-error";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useRouter } from "../../../../../i18n/navigation";
import {
  type AdminAgentConnector,
  type AdminAgentDetail,
  adminAvatarValue,
} from "../../../../../lib/admin-items";
import { TEMPLATE_EFFORTS, type TemplateEffort } from "../../../../../lib/agent-templates";
import type { AgentSubagents } from "../../../../../lib/agents";
import { labelLocale, modelLabel } from "../../../../../lib/extension-label";
import { adminAgentQuery, adminOrgMembersQuery } from "../../../../../lib/query/admin-items";
import { useDeleteAgent, useTransferAgent } from "../../../../../lib/query/admin-items-mutations";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";

/**
 * `/admin/agents/[id]` (super admins; spec 2026-11-10-admin-agents-connectors §3.3): one agent of
 * any org, read-only. The facts (org, owner with 待重新指派, visibility and members, model,
 * fallback and effort, the template it came from, versions, times), then the description, the
 * instructions in full, the quick actions by label, the skills it has by name (the org's skills
 * it does not turn off, with how many it turns off, and its own), the org's connectors it uses
 * as rows (icon, name linking to the connector's admin detail, slug, state), the connectors it
 * waits to bind and its sub-agents in the same rows. Never its
 * conversations, runs or credentials. Actions: 转移所有者 (a member of the agent's org, never its
 * anonymous guest) and 删除 (a confirmation naming the org and the owner, then back to the list).
 * From the query cache (the layout prefetched the agent on a first load).
 */
export default function AdminAgentView({ id }: { id: string }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminAgentRead id={id} />;
}

function AdminAgentRead({ id }: { id: string }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const read = usePageQuery(adminAgentQuery(id));
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{
          path: [...scope, pw("agents", "/admin/agents"), { label: id }],
          title: "",
          loading: { avatar: true, actions: 2 },
        }}
        loading={{ facts: { rows: 8, keyWidth: "10ch", columns: 2, lead: true }, blocks: 2 }}
      />
    );
  }
  return <AdminAgent agent={read.data} />;
}

function AdminAgent({ agent }: { agent: AdminAgentDetail }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("adminItems.agents");
  const [open, setOpen] = useState<"transfer" | "delete" | null>(null);
  return (
    <>
      <DetailPage
        header={{
          path: [...scope, pw("agents", "/admin/agents"), { label: agent.name }],
          title: agent.name,
          avatar: <Avatar value={adminAvatarValue(agent.avatar)} name={agent.name} size={40} />,
          actions: [
            {
              label: t("actions.transfer"),
              variant: "default",
              onSelect: () => setOpen("transfer"),
            },
            { label: t("actions.delete"), variant: "danger", onSelect: () => setOpen("delete") },
          ],
        }}
        facts={<AgentFacts agent={agent} />}
      >
        <AgentSections agent={agent} />
      </DetailPage>
      {open === "transfer" && <TransferDialog agent={agent} onClose={() => setOpen(null)} />}
      {open === "delete" && <DeleteDialog agent={agent} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Whether a saved `effort` param is one of the levels the UI names. */
const isEffort = (v: unknown): v is TemplateEffort =>
  (TEMPLATE_EFFORTS as readonly unknown[]).includes(v);

/** The agent's facts: a KeyValue in two columns under the head. */
function AgentFacts({ agent }: { agent: AdminAgentDetail }) {
  const t = useTranslations("adminItems.agents.detail");
  const tl = useTranslations("adminItems.agents");
  const te = useTranslations("agents.templatePage.effort");
  const locale = labelLocale(useLocale());
  const def = agent.definition;
  const description = agent.profile.description ?? def.description ?? "";
  const effort = def.modelParams?.effort;
  const model = (m: { provider: string; model: string }) =>
    modelLabel({ name: m.provider }, m.model, locale);
  const facts = (
    <KeyValue
      keyWidth="10ch"
      columns={2}
      rows={[
        { k: t("facts.org"), v: agent.orgName },
        {
          k: t("facts.owner"),
          v: (
            <Stack direction="row" gap={8} align="center">
              <PersonName name={agent.ownerName} avatarUrl={agent.ownerAvatarUrl} size={16} />
              {agent.needsReassignment && <Badge tone="warn">{tl("needsReassignment")}</Badge>}
            </Stack>
          ),
        },
        {
          k: t("facts.visibility"),
          v:
            agent.visibility === "members" && agent.memberIds !== null
              ? `${tl("visibility.members")} · ${t("membersCount", { count: agent.memberIds.length })}`
              : tl(`visibility.${agent.visibility}`),
        },
        { k: t("facts.model"), v: model(def.model) },
        ...(def.fallback ? [{ k: t("facts.fallback"), v: model(def.fallback) }] : []),
        ...(isEffort(effort) ? [{ k: t("facts.effort"), v: te(effort) }] : []),
        { k: t("facts.from"), v: agent.createdFrom?.name ?? t("none") },
        { k: t("facts.versions"), v: String(agent.versions) },
        { k: t("facts.updated"), v: <DateTime value={agent.updatedAt} /> },
        { k: t("facts.created"), v: <DateTime value={agent.createdAt} /> },
      ]}
    />
  );
  return description === "" ? (
    facts
  ) : (
    <Stack gap={12}>
      <Text variant="prose" tone="muted" pre>
        {description}
      </Text>
      {facts}
    </Stack>
  );
}

/** The read-only sections, aligned with the facts by DetailPage. */
function AgentSections({ agent }: { agent: AdminAgentDetail }) {
  const t = useTranslations("adminItems.agents.detail");
  const pending = agent.definition.pendingConnectors ?? [];
  const subRows = subagentRows(agent.definition.subagents, t);
  return (
    <>
      <AgentInstructions text={agent.definition.instructions} />
      <ContentSection
        title={t("sections.quickActions")}
        {...(agent.profile.quickActions.length === 0 ? { empty: t("quickActionsEmpty") } : {})}
      >
        <ItemList
          label={t("sections.quickActions")}
          // labels may repeat; the order is the agent's
          rows={agent.profile.quickActions.map((a, i) => ({ id: String(i), title: a.label }))}
        />
      </ContentSection>
      <AgentSkills skills={agent.skills} skillsOff={agent.skillsOff} />
      <ContentSection
        title={t("sections.connectors")}
        count={agent.connectors.length}
        {...(agent.connectors.length === 0 ? { empty: t("connectorsNone") } : {})}
      >
        <ItemList
          label={t("sections.connectors")}
          rows={agent.connectors.map((c) => connectorRow(c, t))}
        />
      </ContentSection>
      {pending.length > 0 && (
        <ContentSection title={t("sections.pending")} count={pending.length}>
          <ItemList
            label={t("sections.pending")}
            rows={pending.map((c) => ({
              id: c.key,
              mark: { text: c.label },
              title: c.label,
              code: "template" in c.source ? c.source.template : c.source.needs.protocol,
            }))}
          />
        </ContentSection>
      )}
      <ContentSection
        title={t("sections.subagents")}
        {...(subRows.length === 0 ? { empty: t("subagentsNone") } : {})}
      >
        <ItemList label={t("sections.subagents")} rows={subRows} />
      </ContentSection>
    </>
  );
}

type DetailT = ReturnType<typeof useTranslations<"adminItems.agents.detail">>;

/**
 * A connector's row: its icon (the initial without one), the name linking to its admin detail,
 * the slug, and its state: active plain, disabled and needs-config in `warn` (never called then).
 */
function connectorRow(c: AdminAgentConnector, t: DetailT): ItemListRow {
  let status: ItemListRow["status"];
  if (c.status === "disabled") {
    status = { label: t("connectorStatus.disabled"), tone: "warn" as const };
  } else if (c.setup === "needs_config") {
    status = { label: t("connectorStatus.needsConfig"), tone: "warn" as const };
  } else {
    status = { label: t("connectorStatus.active") };
  }
  return {
    id: c.id,
    mark: { text: c.name, image: c.icon },
    title: c.name,
    code: c.slug,
    href: `/admin/connectors/${encodeURIComponent(c.id)}`,
    status,
  };
}

/**
 * The sub-agents as rows: the general one with whether it is on, then each template (its name,
 * the roster type as the id), inline one and other agent (linking to its admin detail), the kind
 * at the right.
 */
function subagentRows(sub: AgentSubagents | undefined, t: DetailT): ItemListRow[] {
  const general: ItemListRow[] =
    sub?.general !== undefined
      ? [
          {
            id: "general",
            mark: { text: t("subagents.general") },
            title: t("subagents.general"),
            status: { label: sub.general ? t("subagents.on") : t("subagents.off") },
          },
        ]
      : [];
  return [
    ...general,
    ...(sub?.templates ?? []).map((type) => {
      const name = type.slice(type.indexOf(":") + 1);
      return {
        id: `template:${type}`,
        mark: { text: name },
        title: name,
        ...(name !== type ? { code: type } : {}),
        status: { label: t("subagents.templates") },
      };
    }),
    ...(sub?.inline ?? []).map((x) => ({
      id: `inline:${x.name}`,
      mark: { text: x.name },
      title: x.name,
      status: { label: t("subagents.inline") },
    })),
    ...(sub?.agents ?? []).map((x) => ({
      id: `agent:${x.agentId}`,
      mark: { text: x.as },
      title: x.as,
      href: `/admin/agents/${encodeURIComponent(x.agentId)}`,
      status: { label: t("subagents.agents") },
    })),
  ];
}

const INSTRUCTION_PREVIEW_LINES = 6;
const INSTRUCTION_PREVIEW_CHARACTERS = 320;
const SKILL_PREVIEW_COUNT = 8;

function AgentInstructions({ text }: { text: string }) {
  const t = useTranslations("adminItems.agents.detail");
  const [expanded, setExpanded] = useState(false);
  const preview = Array.from(text.split("\n", INSTRUCTION_PREVIEW_LINES).join("\n"))
    .slice(0, INSTRUCTION_PREVIEW_CHARACTERS)
    .join("")
    .trimEnd();
  const hasMore = preview !== text.trimEnd();
  return (
    <ContentSection
      title={t("sections.instructions")}
      {...(text.trim() === "" ? { empty: t("instructionsEmpty") } : {})}
    >
      <CodeBlock language="markdown" text={hasMore && !expanded ? `${preview}…` : text} />
      {hasMore && (
        <Stack direction="row">
          <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {t(expanded ? "hideInstructions" : "showInstructions")}
          </Button>
        </Stack>
      )}
    </ContentSection>
  );
}

function AgentSkills({
  skills,
  skillsOff,
}: {
  skills: AdminAgentDetail["skills"];
  skillsOff: number;
}) {
  const t = useTranslations("adminItems.agents.detail");
  const [expanded, setExpanded] = useState(false);
  const organization = skills.filter((skill) => skill.scope === "org");
  const own = skills.filter((skill) => skill.scope === "agent");
  const groups = [
    { scope: "org", all: organization, limit: SKILL_PREVIEW_COUNT },
    { scope: "agent", all: own, limit: Math.max(0, SKILL_PREVIEW_COUNT - organization.length) },
  ] as const;
  const hidden = skills.length - SKILL_PREVIEW_COUNT;
  return (
    <ContentSection
      title={t("sections.skills")}
      count={skills.length}
      actions={
        <Text variant="small" tone="muted">
          {t("skillsOff", { count: skillsOff })}
        </Text>
      }
      {...(skills.length === 0 ? { empty: t("skillsNone") } : {})}
    >
      {groups
        .filter(({ all }) => all.length > 0)
        .map(({ scope, all, limit }) => (
          <Subsection
            key={scope}
            title={t(`skillScope.${scope}`)}
            count={all.length}
            variant="divided"
          >
            <Stack direction="row" wrap>
              {(expanded ? all : all.slice(0, limit)).map((skill) => (
                <Badge key={skill.id} wrap>
                  {skill.name}
                </Badge>
              ))}
            </Stack>
          </Subsection>
        ))}
      {hidden > 0 && (
        <Stack direction="row">
          <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t("showFewerSkills") : t("showMoreSkills", { count: hidden })}
          </Button>
        </Stack>
      )}
    </ContentSection>
  );
}

/** 转移所有者: pick a member of the agent's org (anonymous guests can't own agents). */
function TransferDialog({ agent, onClose }: { agent: AdminAgentDetail; onClose(): void }) {
  const t = useTranslations("adminItems.agents.transfer");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const membersQ = useQuery(adminOrgMembersQuery(agent.orgId));
  const transfer = useTransferAgent({
    onSuccess: () => {
      toast.success(t("done"));
      onClose();
    },
  });
  const [picked, setPicked] = useState<string | null>(null);
  const members = (membersQ.data?.members ?? []).filter((m) => !m.anonymous);
  const owner = agent.ownerAccountId;
  const value = picked ?? (members.some((m) => m.account.id === owner) ? owner : "");
  const error = transfer.error ? errorMessage(transfer.error) : null;
  let body: ReactNode;
  if (membersQ.data === undefined && membersQ.error === null) {
    body = <Skeleton rows={2} />;
  } else if (membersQ.data === undefined) {
    body = <FormError message={errorMessage(membersQ.error)} />;
  } else if (members.length === 0) {
    body = <EmptyState size="panel" text={t("none")} />;
  } else {
    body = (
      <Field label={t("owner")} help={t("help", { org: agent.orgName })}>
        <Select
          value={value}
          onChange={(e) => setPicked(e.target.value)}
          options={[
            ...(value === "" ? [{ value: "", label: "—" }] : []),
            ...members.map((m) => ({
              value: m.account.id,
              label: m.account.email
                ? `${m.account.displayName} · ${m.account.email}`
                : m.account.displayName,
              person: { avatarUrl: m.account.avatarUrl },
            })),
          ]}
        />
      </Field>
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={t("title")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button
            variant="primary"
            loading={transfer.isPending}
            // Confirming the current owner clears 待重新指派, so it is a change then
            disabled={value === "" || (value === owner && !agent.needsReassignment)}
            onClick={() =>
              transfer.mutate({ agentId: agent.id, orgId: agent.orgId, accountId: value })
            }
          >
            {t("submit")}
          </Button>
        </>
      }
    >
      {body}
      {error !== null && <FormError message={error} />}
    </Dialog>
  );
}

/** 删除: a confirmation naming the org and the owner; then back to the list. */
function DeleteDialog({ agent, onClose }: { agent: AdminAgentDetail; onClose(): void }) {
  const t = useTranslations("adminItems.agents.delete");
  const tc = useTranslations("common");
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const remove = useDeleteAgent({
    onSuccess: () => {
      toast.success(t("done", { name: agent.name }));
      router.push("/admin/agents");
    },
  });
  const error = remove.error ? errorMessage(remove.error) : null;
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={t("title", { name: agent.name })}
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
            onClick={() => remove.mutate({ agentId: agent.id, orgId: agent.orgId })}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text variant="prose">{t("hint", { org: agent.orgName, owner: agent.ownerName })}</Text>
        {error !== null && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}
