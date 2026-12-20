"use client";

import {
  Button,
  Card,
  CopyField,
  DangerConfirm,
  DateTime,
  DesktopOnly,
  DetailPage,
  Field,
  Input,
  KeyValue,
  ObjectMark,
  RadioGroup,
  Select,
  Skeleton,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useMemo, useState } from "react";
import {
  AgentSelect,
  ChannelStatusMark,
  PolicyRadio,
  useChannelLastError,
} from "../../../../components/ChannelFields";
import { ConfigForm } from "../../../../components/config-form/ConfigForm";
import {
  channelConfig,
  channelFormMeta,
  channelSchemaFields,
  channelSchemaForMode,
  missingModeFields,
} from "../../../../components/config-form/channel";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { SetupGuideSection } from "../../../../components/SetupGuideSection";
import { navLevelOf } from "../../../../components/shell/nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import type { Agent } from "../../../../lib/agents";
import { configIssues, issueLines } from "../../../../lib/api";
import {
  ackChannelGuide,
  type ChannelConnection,
  channelPluginLabel,
  deleteChannel,
  type InboundMode,
  type ProcessDisplay,
  type UnboundPolicy,
  type UpdateChannelInput,
  updateChannel,
} from "../../../../lib/channels";
import { labelLocale } from "../../../../lib/extension-label";
import type { ConfigIssue, JsonSchema } from "../../../../lib/json-schema";
import { agentsQuery } from "../../../../lib/query/agents";
import { channelQuery, channelSchemaQuery } from "../../../../lib/query/channels";
import { retryOnMountOf } from "../../../../lib/query/client";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

const TABS = ["overview", "credentials", "settings"] as const;
type Tab = (typeof TABS)[number];

/**
 * What the page shows: the connection, its plugin's connection schema (`undefined` while it is
 * read; `null` when the plugin is uninstalled or disabled: the credentials tab says so) and the
 * agents (empty when they could not be read).
 */
export interface ChannelData {
  channel: ChannelConnection;
  schema: JsonSchema | null | undefined;
  agents: Agent[];
}

type Obj = Record<string, unknown>;

/** Saves a change to the connection; resolves with the connection the kernel answered. */
type Update = (input: UpdateChannelInput) => Promise<ChannelConnection>;

/**
 * `/channels/[id]`: a channel connection's detail (DetailPage, one centred column): the facts
 * (tenant, bot, agent, policy, created) first, then the tabs 概览（状态与最近错误、启停）、凭据（按连接 schema
 * 修改配置与轮换密钥，内核先向平台校验）、设置（改名、绑定的 agent、未绑定策略、删除）。
 * From the query cache (the layout prefetched it on a first load); a missing connection is the
 * not-found state. A change the kernel answers with the connection replaces it in the cache.
 */
export default function ChannelView({ channelId }: { channelId: string }) {
  // members open the connections they made (workspace nav spec §4.1); the kernel checks the rest
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <Channel
      key={channelId}
      orgId={ws.orgId}
      channelId={channelId}
      // null: an org admin, who manages every connection
      member={navLevelOf(ws.me) === "admin" ? null : ws.me.account.id}
    />
  );
}

function Channel({
  orgId,
  channelId,
  member,
}: {
  orgId: string;
  channelId: string;
  member: string | null;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("channels");
  const lang = labelLocale(useLocale());
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("overview");
  const read = usePageQuery(channelQuery(orgId, channelId));
  const plugin = read.kind === "ready" ? read.data.plugin : "";
  // Sections: the schema (once the connection names its plugin) and the agents.
  const schemaQ = channelSchemaQuery(orgId, plugin);
  const schema = useQuery({
    ...schemaQ,
    retryOnMount: retryOnMountOf(schemaQ.queryKey),
    enabled: plugin !== "",
  });
  const agentsQ = agentsQuery(orgId);
  const agents = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) });
  // The kernel answers a change with the connection: it replaces the cached one; the list is
  // read again when shown, and so are the setup checks' states (a new input reruns them).
  const save = useAppMutation({
    fn: (input: UpdateChannelInput) => updateChannel(orgId, channelId, input),
    invalidates: () => [keys.org(orgId).channels(), keys.org(orgId).setupChecksAll()],
    onSuccess: (r) => qc.setQueryData(channelQuery(orgId, channelId).queryKey, r.channel),
  });
  const update: Update = (input) => save.mutateAsync(input).then((r) => r.channel);
  const tabs = {
    label: t("detail.tabsLabel"),
    items: TABS.map((x) => ({ id: x, label: t(`detail.tabs.${x}`) })),
    value: tab,
    onChange: (x: string) => setTab(x as Tab),
  };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{
          path: [...scope, pw("channels", "/channels")],
          title: "",
          // the plugin's mark keeps its place
          loading: { title: true, avatar: true },
        }}
        tabs={tabs}
        // the facts block's five rows (tenant, bot, agent, policy, created)
        loading={{ facts: { rows: 5, keyWidth: "10ch" } }}
      />
    );
  }
  // another person's connection: a member sees it only in the list
  if (member !== null && read.data.createdBy !== member) return <NoAccess need="admin" />;
  const data: ChannelData = {
    channel: read.data,
    schema: schema.data !== undefined ? schema.data : schema.error !== null ? null : undefined,
    agents: agents.data?.agents ?? [],
  };
  return (
    <DetailPage
      header={{
        path: [...scope, pw("channels", "/channels"), { label: data.channel.name }],
        title: data.channel.name,
        // the plugin's icon (the name's initial without one) and the platform's display name
        avatar: (
          <ObjectMark text={data.channel.name} image={data.channel.pluginIcon ?? null} size={40} />
        ),
        count: channelPluginLabel(data.channel, lang),
        status: <ChannelStatusMark connection={data.channel} />,
      }}
      tabs={tabs}
      facts={<ChannelFacts data={data} />}
    >
      {tab === "overview" ? (
        <OverviewTab
          orgId={orgId}
          channel={data.channel}
          schema={data.schema}
          update={update}
          manage={member === null}
        />
      ) : tab === "credentials" ? (
        <CredentialsTab
          key={data.channel.updatedAt}
          channel={data.channel}
          schema={data.schema}
          update={update}
          manage={member === null}
        />
      ) : (
        <SettingsTab
          key={data.channel.updatedAt}
          orgId={orgId}
          channel={data.channel}
          // a member moves their connection only to an agent they own
          agents={
            member === null ? data.agents : data.agents.filter((a) => a.ownerAccountId === member)
          }
          update={update}
          manage={member === null}
        />
      )}
    </DetailPage>
  );
}

/**
 * The connection's facts at the top of the column (spec §5.2). The extension is the head's count
 * and the status the head's mark, so neither is repeated here.
 */
function ChannelFacts({ data }: { data: ChannelData }) {
  const t = useTranslations("channels");
  const { channel } = data;
  const agent = data.agents.find((a) => a.id === channel.agentId);
  return (
    <KeyValue
      keyWidth="10ch"
      rows={[
        { k: t("inspector.tenant"), v: channel.tenantId ?? "—" },
        { k: t("inspector.bot"), v: channel.botUserId ?? "—" },
        { k: t("inspector.agent"), v: agent?.definition.name ?? channel.agentId },
        { k: t("inspector.policy"), v: t(`policy.${channel.unboundPolicy}`) },
        { k: t("inspector.created"), v: <DateTime value={channel.createdAt} /> },
      ]}
    />
  );
}

/** 概览：状态、最近错误与启停；入站方式；接入指南。 */
function OverviewTab({
  orgId,
  channel,
  schema,
  update,
  manage,
}: {
  orgId: string;
  channel: ChannelConnection;
  schema: JsonSchema | null | undefined;
  update: Update;
  /** An org admin: the inbound mode and the setup guide (a member's connection keeps the defaults). */
  manage: boolean;
}) {
  const t = useTranslations("channels");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [pending, setPending] = useState(false);
  const active = channel.status !== "disabled";
  const lastError = useChannelLastError(channel.lastError);

  async function toggle() {
    setPending(true);
    try {
      await update({ status: active ? "disabled" : "active" });
      toast.success(t(active ? "detail.disabledToast" : "detail.enabledToast"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={16}>
      <Card title={t("detail.statusTitle")} actions={<ChannelStatusMark connection={channel} />}>
        <Stack gap={12}>
          {channel.lastError === channel.consumedEvents?.reason ? null : channel.lastError !==
            null ? (
            <Stack gap={4}>
              <Text variant="small" tone="muted">
                {t("detail.lastError")}
              </Text>
              <Text tone="fail" icon="circle-x">
                {lastError}
              </Text>
            </Stack>
          ) : (
            <Text tone="muted">{t("detail.noError")}</Text>
          )}
          {channel.consumedEvents && (
            <KeyValue
              rows={[
                { k: t("detail.refusedEvents"), v: String(channel.consumedEvents.count) },
                {
                  k: t("detail.lastRefusal"),
                  v: <DateTime value={channel.consumedEvents.lastSeen} />,
                },
                { k: t("detail.refusalReason"), v: channel.consumedEvents.reason },
              ]}
            />
          )}
          <AdminConfig manage={manage}>
            <Text variant="small" tone="muted">
              {t(active ? "detail.disableHint" : "detail.enableHint")}
            </Text>
            <Stack direction="row">
              <Button
                variant={active ? "default" : "primary"}
                loading={pending}
                onClick={() => void toggle()}
              >
                {t(active ? "detail.disable" : "detail.enable")}
              </Button>
            </Stack>
          </AdminConfig>
        </Stack>
      </Card>
      {manage ? (
        <DesktopOnly>
          <InboundCard
            key={channel.inboundMode}
            channel={channel}
            schema={schema}
            update={update}
          />
        </DesktopOnly>
      ) : null}
      {manage && channel.setupGuide ? (
        <DesktopOnly>
          <GuideSection
            // a mode switch renders the guide of the new mode
            key={`${channel.inboundMode}-${channel.setupGuide.version}`}
            orgId={orgId}
            channel={channel}
            guide={channel.setupGuide}
          />
        </DesktopOnly>
      ) : null}
    </Stack>
  );
}

/**
 * 接入指南 (setup guides v2 spec §9.2, §11): the plugin's setup guide rendered for this connection,
 * with the notice when an upgrade changed the code or checks of its mode since it was set up and
 * 「我已更新应用」 (records the guide of the connection's mode, by its hash).
 */
function GuideSection({
  orgId,
  channel,
  guide,
}: {
  orgId: string;
  channel: ChannelConnection;
  guide: NonNullable<ChannelConnection["setupGuide"]>;
}) {
  const t = useTranslations("setupGuide");
  const lang = labelLocale(useLocale());
  const qc = useQueryClient();
  const ack = useAppMutation({
    fn: (hash: string) => ackChannelGuide(orgId, channel.id, hash),
    invalidates: () => [keys.org(orgId).channels()],
    onSuccess: (r) => qc.setQueryData(channelQuery(orgId, channel.id).queryKey, r.channel),
  });
  const drift = channel.guideDrift ?? null;
  return (
    <Card title={t("title")}>
      <SetupGuideSection
        orgId={orgId}
        guide={guide}
        query={{ connectionId: channel.id }}
        targetLabel={channel.name}
        checks="live"
        pluginLabel={channelPluginLabel(channel, lang)}
        drift={
          drift === null
            ? null
            : {
                ...drift,
                onAck: async (hash) => {
                  await ack.mutateAsync(hash);
                },
              }
        }
      />
    </Card>
  );
}

/**
 * Inbound mode: long connection (default) or webhook. Webhook needs plugin support and the
 * deployment's webhook base URL; the callback URL to register with the platform is read-only.
 * The fields the new mode requires that are not set yet (`x-ui.inboundModes`, channel inbound mode
 * fields spec §5) are asked for here and saved with the mode in one PATCH.
 */
function InboundCard({
  channel,
  schema,
  update,
}: {
  channel: ChannelConnection;
  schema: JsonSchema | null | undefined;
  update: Update;
}) {
  const t = useTranslations("channels");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [mode, setMode] = useState<InboundMode>(channel.inboundMode);
  const [pending, setPending] = useState(false);
  const [fields, setFields] = useState<{ mode: InboundMode; config: Obj; ok: boolean }>();
  const [error, setError] = useState<{ message: string; issues: ConfigIssue[] }>();
  const available = channel.webhookSupported && channel.webhookUrl !== null;
  // Switching is offered when webhooks are available, or to get back from webhook mode
  const switchable = available || channel.inboundMode === "webhook";
  const missing = useMemo(
    () =>
      mode === channel.inboundMode
        ? []
        : missingModeFields(schema, mode, (field) => {
            const secret = channel.secrets.find((x) => x.path === field);
            if (secret !== undefined) return secret.set;
            const v = channel.config?.[field];
            return v !== undefined && v !== null && v !== "";
          }),
    [schema, mode, channel],
  );
  const missingKey = missing.join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the missing fields' names
  const missingSchema = useMemo(
    () => (schema && missing.length > 0 ? channelSchemaFields(schema, missing) : null),
    [schema, missingKey],
  );
  const own = fields?.mode === mode ? fields : undefined;
  const fieldsInvalid = missingSchema !== null && own?.ok !== true;

  async function save() {
    setPending(true);
    setError(undefined);
    try {
      await update({
        inboundMode: mode,
        // the whole config (secrets left out are kept) with the new mode's fields
        ...(missingSchema !== null &&
          own !== undefined && {
            config: { ...channelConfig(channel.config ?? {}), ...own.config },
          }),
      });
      toast.success(t("detail.inboundSaved"));
    } catch (e) {
      const issues = configIssues(e);
      if (issues.length > 0) setError({ message: errorMessage(e), issues });
      else toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Card title={t("detail.inboundTitle")}>
      <Stack gap={12}>
        <Text variant="prose" tone="muted">
          {t("detail.inboundHint")}
        </Text>
        {channel.inboundMode === "webhook" && channel.webhookUrl === null && (
          <Text tone="warn">{`! ${t("detail.webhookNoUrlWarning")}`}</Text>
        )}
        {switchable ? (
          <RadioGroup
            label={t("detail.inboundLabel")}
            variant="card"
            value={mode}
            disabled={pending}
            onChange={(v) => setMode(v as InboundMode)}
            options={(["long_connection", "webhook"] as const).map((v) => ({
              value: v,
              label: t(`inboundMode.${v}`),
              description: t(`inboundModeHint.${v}`),
            }))}
          />
        ) : (
          <Text variant="small" tone="muted">
            {t(channel.webhookSupported ? "detail.inboundNoBaseUrl" : "detail.inboundUnsupported")}
          </Text>
        )}
        {mode === "webhook" && channel.webhookUrl !== null && (
          <CopyField
            label={t("detail.callbackUrl")}
            value={channel.webhookUrl}
            help={t("detail.callbackUrlHint")}
          />
        )}
        {missingSchema !== null && (
          <Stack gap={8}>
            <Text variant="small" tone="muted">
              {t("detail.inboundFieldsHint", { mode: t(`inboundMode.${mode}`) })}
            </Text>
            <ConfigForm
              key={mode}
              schema={missingSchema}
              value={{}}
              issues={error?.issues ?? []}
              disabled={pending}
              onChange={(value, _entries, state) =>
                setFields({
                  mode,
                  config: channelConfig(value),
                  ok: state.problems.length === 0,
                })
              }
            />
          </Stack>
        )}
        {error !== undefined && <FormError message={error.message} />}
        {switchable && (
          <Stack direction="row">
            <Button
              variant="primary"
              loading={pending}
              disabled={mode === channel.inboundMode || fieldsInvalid}
              onClick={() => void save()}
            >
              {t("detail.saveInbound")}
            </Button>
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

/** 凭据：按连接 schema 修改配置；密钥不动则保留、「替换」即轮换、「清除」删掉可选密钥。 */
function CredentialsTab({
  channel,
  schema,
  update,
  manage,
}: {
  channel: ChannelConnection;
  schema: JsonSchema | null | undefined;
  update: Update;
  manage: boolean;
}) {
  const t = useTranslations("channels");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [form, setForm] = useState({
    config: channelConfig(channel.config),
    ok: true,
    dirty: false,
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; extra: string[]; issues: ConfigIssue[] }>();
  // The fields of the connection's mode (channel inbound mode fields spec §5)
  const modeSchema = useMemo(
    () => channelSchemaForMode(schema, channel.inboundMode),
    [schema, channel.inboundMode],
  );
  if (schema === undefined) {
    return (
      <Card title={t("detail.credentialsTitle")}>
        <Skeleton rows={3} />
      </Card>
    );
  }
  if (schema === null) {
    return (
      <Card title={t("detail.credentialsTitle")}>
        <Text tone="muted">{t("detail.schemaUnavailable")}</Text>
      </Card>
    );
  }

  async function save() {
    setPending(true);
    setError(undefined);
    try {
      await update({ config: form.config });
      toast.success(t("detail.credentialsSaved"));
    } catch (e) {
      const issues = configIssues(e);
      setError({
        message: errorMessage(e),
        extra: issues.length > 0 ? [] : issueLines(e),
        issues,
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <AdminConfig manage={manage} fallback={<OnComputer title={t("detail.credentialsTitle")} />}>
      <Card title={t("detail.credentialsTitle")}>
        <Stack gap={16}>
          <Text variant="prose" tone="muted">
            {t("detail.credentialsHint")}
          </Text>
          <ConfigForm
            schema={modeSchema}
            value={channel.config ?? {}}
            meta={channelFormMeta(channel.secrets)}
            issues={error?.issues ?? []}
            disabled={pending}
            onChange={(value, _entries, state) =>
              setForm({
                config: channelConfig(value),
                ok: state.problems.length === 0,
                dirty: state.dirty,
              })
            }
          />
          {error !== undefined && <FormError message={error.message} extra={error.extra} />}
          <Stack direction="row">
            <Button
              variant="primary"
              loading={pending}
              disabled={!form.dirty || !form.ok}
              onClick={() => void save()}
            >
              {t("detail.saveCredentials")}
            </Button>
          </Stack>
        </Stack>
      </Card>
    </AdminConfig>
  );
}

/**
 * An org admin's configuration of the connection: absent on a touch device (design §6.72,
 * workspace nav decision 2026-12-05); a member's own connection keeps it there.
 */
function AdminConfig({
  manage,
  fallback,
  children,
}: {
  manage: boolean;
  fallback?: ReactNode;
  children: ReactNode;
}) {
  if (!manage) return <>{children}</>;
  return <DesktopOnly {...(fallback !== undefined ? { fallback } : {})}>{children}</DesktopOnly>;
}

/** What a touch device shows an admin in place of a configuration card. */
function OnComputer({ title }: { title: string }) {
  const t = useTranslations("channels");
  return (
    <Card title={title}>
      <Text tone="muted">{t("detail.onComputer")}</Text>
    </Card>
  );
}

const PROCESS_DISPLAYS = ["detailed", "brief", "off"] as const;

/** Settings: name, the bound agent, the unbound policy and the process display; delete in the danger zone. */
function SettingsTab({
  orgId,
  channel,
  agents,
  update,
  manage,
}: {
  orgId: string;
  channel: ChannelConnection;
  agents: Agent[];
  update: Update;
  /** An org admin: the unbound policy too (a member's connection keeps the org's default). */
  manage: boolean;
}) {
  const t = useTranslations("channels");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [name, setName] = useState(channel.name);
  const [agentId, setAgentId] = useState(channel.agentId ?? "");
  const [policy, setPolicy] = useState<UnboundPolicy>(channel.unboundPolicy);
  // null: the default by chat type
  const [process, setProcess] = useState<ProcessDisplay | null>(channel.processDisplay ?? null);
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  // A delete invalidates the org's connections (the list this page goes back to) and forgets the
  // connection once this page is left.
  const remove = useAppMutation({
    fn: () => deleteChannel(orgId, channel.id),
    invalidates: () => [keys.org(orgId).channels()],
    forgetsOnLeave: () => [keys.org(orgId).channel(channel.id)],
  });
  const dirty =
    name.trim() !== channel.name ||
    agentId !== (channel.agentId ?? "") ||
    policy !== channel.unboundPolicy ||
    process !== (channel.processDisplay ?? null);

  async function save() {
    if (name.trim() === "") return;
    setPending(true);
    try {
      await update({
        ...(name.trim() !== channel.name ? { name: name.trim() } : {}),
        ...(agentId !== "" && agentId !== channel.agentId ? { agentId } : {}),
        ...(policy !== channel.unboundPolicy ? { unboundPolicy: policy } : {}),
        ...(process !== (channel.processDisplay ?? null) ? { processDisplay: process } : {}),
      });
      toast.success(t("detail.saved"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Stack gap={16}>
      <AdminConfig manage={manage} fallback={<OnComputer title={t("detail.settingsTitle")} />}>
        <Card title={t("detail.settingsTitle")}>
          <Stack gap={12}>
            <Field label={t("form.nameLabel")} required>
              <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
            </Field>
            <AgentSelect agents={agents} value={agentId} onChange={setAgentId} />
            {manage ? <PolicyRadio value={policy} onChange={setPolicy} /> : null}
            <Field label={t("processDisplayLabel")} help={t("processDisplayHint")}>
              <Select
                value={process ?? ""}
                onChange={(e) =>
                  setProcess(e.target.value === "" ? null : (e.target.value as ProcessDisplay))
                }
                options={[
                  { value: "", label: t("processDisplay.default") },
                  ...PROCESS_DISPLAYS.map((v) => ({ value: v, label: t(`processDisplay.${v}`) })),
                ]}
              />
            </Field>
            <Stack direction="row">
              <Button
                variant="primary"
                loading={pending}
                disabled={!dirty || name.trim() === ""}
                onClick={() => void save()}
              >
                {t("detail.save")}
              </Button>
            </Stack>
          </Stack>
        </Card>
        <Card tone="danger" title={t("detail.dangerTitle")}>
          <Stack gap={12}>
            <Text variant="prose" tone="muted">
              {t("detail.deleteHint")}
            </Text>
            <Stack direction="row">
              <Button variant="danger" onClick={() => setConfirm(true)}>
                {t("detail.delete")}
              </Button>
            </Stack>
          </Stack>
        </Card>
      </AdminConfig>
      <DangerConfirm
        open={confirm}
        onOpenChange={setConfirm}
        title={t("detail.deleteTitle", { name: channel.name })}
        description={t("detail.deleteHint")}
        confirmName={channel.name}
        confirmLabel={t("detail.delete")}
        onConfirm={async () => {
          try {
            await remove.mutateAsync(undefined);
          } catch (e) {
            throw new Error(errorMessage(e));
          }
          setConfirm(false);
          router.push("/channels");
        }}
      />
    </Stack>
  );
}
