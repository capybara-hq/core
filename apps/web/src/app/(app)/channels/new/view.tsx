"use client";

import {
  DesktopOnly,
  DesktopOnlyNotice,
  EmptyState,
  Field,
  FormPage,
  FormSection,
  Input,
  OverviewPage,
  Select,
  Skeleton,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { AgentSelect, PolicyRadio } from "../../../../components/ChannelFields";
import { ConfigForm } from "../../../../components/config-form/ConfigForm";
import { channelConfig, channelSchemaForMode } from "../../../../components/config-form/channel";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { SetupGuideSection } from "../../../../components/SetupGuideSection";
import { useDesktopOnlyNotice } from "../../../../components/shell/desktop-only-notice";
import { navLevelOf } from "../../../../components/shell/nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import type { Agent } from "../../../../lib/agents";
import { configIssues, issueLines } from "../../../../lib/api";
import type { LocalizedName } from "../../../../lib/catalog";
import { createChannel, type InboundMode, type UnboundPolicy } from "../../../../lib/channels";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import { provides } from "../../../../lib/extensions";
import type { ConfigIssue } from "../../../../lib/json-schema";
import { extensionHref } from "../../../../lib/plugin-surface";
import { agentsQuery } from "../../../../lib/query/agents";
import {
  channelGuideRefQuery,
  channelInboundQuery,
  channelSchemaQuery,
  orgExtensionsQuery,
} from "../../../../lib/query/channels";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/channels/new`: create a channel connection (FormPage): pick the plugin (enabled in the org,
 * providing `channel@1`) → fill its connection schema → bind an agent → the unbound policy. On
 * save the kernel first checks the credentials with the platform. With no channel extension
 * enabled there is nothing to create: the page is only the empty state, never a form, pointing at
 * Extensions when a channel extension is off, else saying the platform has no channel plugin (a
 * super admin gets the plugin market, an org admin is told to ask one). A create form: the
 * primary waits until it is valid.
 * The plugins and the agents come from the query cache (the layout prefetched them on a first
 * load), the preset (`?agentId=&returnTo=` from an agent page, `?platform=` from an extension's
 * channel section) from `page.tsx`; a plugin's schema is read when it is picked.
 */
export default function NewChannelView({ preset }: { preset: ChannelPreset }) {
  // members connect their own agents (workspace nav spec §4.1); the kernel checks the rest
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  const manage = navLevelOf(ws.me) === "admin";
  const form = (
    <NewChannel
      orgId={ws.orgId}
      preset={preset}
      superAdmin={ws.me.account.isSuperAdmin}
      // a member binds only an agent they own and sets neither the policy nor webhook inbound
      member={manage ? null : { accountId: ws.me.account.id }}
    />
  );
  // An admin's form sets the org's policy and inbound mode (its setup guide picks the mode):
  // configuration, so a touch device gets the "Manage this on a computer" notice in its place
  // (design §6.72, workspace nav decision 2026-12-05). A member's form stays on touch.
  return manage ? <AdminForm>{form}</AdminForm> : form;
}

function AdminForm({ children }: { children: ReactNode }) {
  const notice = useDesktopOnlyNotice("/channels/new");
  return <DesktopOnly fallback={<DesktopOnlyNotice {...notice} />}>{children}</DesktopOnly>;
}

type ChannelPreset = {
  agentId: string;
  returnTo: string | undefined;
  platform: string | undefined;
};

function NewChannel({
  orgId,
  preset,
  superAdmin,
  member,
}: {
  orgId: string;
  preset: ChannelPreset;
  superAdmin: boolean;
  member: { accountId: string } | null;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("channels");
  const tc = useTranslations("common");
  const extensions = usePageQuery(orgExtensionsQuery(orgId));
  const agents = usePageQuery(agentsQuery(orgId));
  const header = {
    path: [...scope, pw("channels", "/channels"), pw("new")],
    title: t("form.title"),
  };
  const router = useRouter();
  const back = () => router.push(preset.returnTo ?? "/channels");
  if (extensions.kind === "notFound" || agents.kind === "notFound") return <NotFound />;
  if (extensions.kind === "error") return <ErrorFrame reset={extensions.retry} />;
  if (agents.kind === "error") return <ErrorFrame reset={agents.retry} />;
  if (extensions.kind === "loading" || agents.kind === "loading") {
    return (
      <FormPage
        create
        loading
        header={header}
        actionRow={{
          cancel: { label: tc("cancel"), onSelect: back },
          primary: { label: t("form.submit"), onSelect: () => {} },
        }}
      >
        <FormSection
          id="plugin"
          title={t("form.pluginSection")}
          description={t("form.pluginHint")}
          loading={{ fields: [{ control: "select" }, { control: "input" }] }}
        />
        <FormSection
          id="config"
          title={t("form.configSection")}
          description={t("form.configHint")}
          // no channel extension is picked yet: the loaded section is its one-line hint
          loading={{ fields: [{ control: "text" }] }}
        />
        <FormSection
          id="agent"
          title={t("form.agentSection")}
          description={t("form.agentSectionHint")}
          loading={{ fields: [{ control: "select" }] }}
        />
        <FormSection
          id="policy"
          title={t("form.policySection")}
          description={t("form.policySectionHint")}
          // PolicyRadio: the two card radios
          loading={{ fields: [{ control: "radio-cards", options: 2 }] }}
        />
      </FormPage>
    );
  }
  const channels = extensions.data.extensions.filter((p) => provides(p, "channel"));
  const enabled = channels.filter((p) => p.enabled);
  if (enabled.length === 0) {
    // Nothing to create: say what is missing and who acts (#1226). A channel extension the org
    // has but keeps off is switched on on its extension page in Plugins (the list when several);
    // none at all means the platform has no channel plugin yet, which only a super admin can
    // import (from the plugin market).
    let empty: Parameters<typeof EmptyState>[0];
    if (channels.length > 0) {
      empty = {
        text: t("form.noExtensions"),
        action: {
          label: t("form.openExtensions"),
          variant: "primary" as const,
          href: channels.length === 1 && channels[0] ? extensionHref(channels[0]) : "/plugins",
        },
      };
    } else if (superAdmin) {
      empty = {
        text: t("form.noChannelPluginSuperAdmin"),
        action: {
          label: t("form.openMarket"),
          variant: "primary" as const,
          href: "/admin/marketplace",
        },
      };
    } else {
      empty = { text: t("form.noChannelPluginAskSuperAdmin") };
    }
    return (
      <OverviewPage header={header}>
        <EmptyState {...empty} />
      </OverviewPage>
    );
  }
  return (
    <NewChannelForm
      orgId={orgId}
      preset={preset}
      plugins={enabled.map((p) => ({ name: p.plugin, displayName: p.displayName ?? null }))}
      agents={
        member === null
          ? agents.data.agents
          : agents.data.agents.filter((a) => a.ownerAccountId === member.accountId)
      }
      member={member !== null}
    />
  );
}

type InboundStatus = {
  webhookSupported: boolean;
  webhookAvailable: boolean;
  webhookPublic: boolean;
};

type ChannelsT = ReturnType<typeof useTranslations<"channels">>;

function resolveInboundSelection(
  plugin: string,
  picked: { plugin: string; mode: string } | undefined,
  shown: { plugin: string; mode: string | null } | undefined,
  webhook: InboundStatus | undefined,
  t: ChannelsT,
) {
  let requested: string | undefined;
  if (picked?.plugin === plugin) {
    requested = picked.mode;
  } else if (webhook !== undefined && !webhook.webhookPublic) {
    requested = "long_connection";
  }
  const shownMode = shown?.plugin === plugin ? shown.mode : null;
  const mode: InboundMode =
    (requested ?? shownMode) === "webhook" && shownMode !== null ? "webhook" : "long_connection";
  const modeBlocked = mode === "webhook" && webhook?.webhookAvailable !== true;
  let modeNote: { tone: "warn" | "muted"; text: string } | null = null;
  if (webhook !== undefined) {
    if (modeBlocked) {
      modeNote = {
        tone: "warn",
        text: webhook.webhookSupported
          ? t("form.webhookUnavailable")
          : t("detail.inboundUnsupported"),
      };
    } else if (!webhook.webhookPublic) {
      modeNote = {
        tone: "muted",
        text: t(mode === "webhook" ? "form.webhookNotPublic" : "form.webhookDefaultLong"),
      };
    }
  }
  return { requested, mode, modeBlocked, modeNote };
}

function ChannelConfigBody({
  plugin,
  schemaError,
  schemaLoaded,
  formSchema,
  issues,
  pending,
  onChange,
}: {
  plugin: string;
  schemaError: unknown;
  schemaLoaded: boolean;
  formSchema: ReturnType<typeof channelSchemaForMode>;
  issues: ConfigIssue[];
  pending: boolean;
  onChange: (value: Record<string, unknown>, ok: boolean) => void;
}) {
  const t = useTranslations("channels");
  const errorMessage = useErrorMessage();
  if (plugin === "") return <Text tone="muted">{t("form.pickPluginFirst")}</Text>;
  if (schemaError !== null && !schemaLoaded)
    return <FormError message={errorMessage(schemaError)} />;
  if (!schemaLoaded) return <Skeleton rows={3} />;
  return (
    <ConfigForm
      key={plugin}
      schema={formSchema}
      value={{}}
      issues={issues}
      disabled={pending}
      onChange={(value, _entries, state) =>
        onChange(channelConfig(value), state.problems.length === 0)
      }
    />
  );
}

function NewChannelForm({
  orgId,
  preset,
  plugins,
  agents,
  member,
}: {
  orgId: string;
  preset: ChannelPreset;
  plugins: { name: string; displayName: LocalizedName | null }[];
  agents: Agent[];
  /** A member's form: no setup guide, no inbound mode, no policy (the org's defaults apply). */
  member: boolean;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const ta = useTranslations("agents");
  const t = useTranslations("channels");
  const tc = useTranslations("common");
  const tg = useTranslations("setupGuide");
  const lang = labelLocale(useLocale());
  const router = useRouter();
  const errorMessage = useErrorMessage();
  // `?platform=<name>`: preselected when it is one of the org's enabled channel extensions
  const [plugin, setPlugin] = useState(() =>
    preset.platform !== undefined && plugins.some((p) => p.name === preset.platform)
      ? preset.platform
      : "",
  );
  const [name, setName] = useState("");
  // `?agentId=<id>&returnTo=/agents/<id>`: opened from an agent page, which it returns to.
  const [agentId, setAgentId] = useState(preset.agentId);
  const [policy, setPolicy] = useState<UnboundPolicy>("bind");
  // The config belongs to the plugin picked then: another plugin starts its own form (keyed).
  const [form, setForm] = useState<{
    plugin: string;
    config: Record<string, unknown>;
    ok: boolean;
  }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; extra: string[]; issues: ConfigIssue[] }>();
  // No plugin picked yet: nothing to read until the person picks one (the key's plugin is unused).
  const schema = useQuery({ ...channelSchemaQuery(orgId, plugin), enabled: plugin !== "" });
  // The plugin's setup guide (接入指南), rendered with the name typed so far (settled for 250 ms;
  // the guide keeps the last render on screen meanwhile)
  const guideRef = useQuery({
    ...channelGuideRefQuery(orgId, plugin),
    enabled: plugin !== "" && !member,
  });
  const inbound = useQuery({ ...channelInboundQuery(orgId, plugin), enabled: plugin !== "" });
  const [guideName, setGuideName] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setGuideName(name.trim()), 250);
    return () => clearTimeout(timer);
  }, [name]);
  // The inbound mode (channel inbound mode fields spec §5): the guide's mode switch picks it. The
  // default is the guide's, except long connection when webhook has no public https address. Both
  // belong to the plugin picked then.
  const [picked, setPicked] = useState<{ plugin: string; mode: string }>();
  const [shown, setShown] = useState<{ plugin: string; mode: string | null }>();
  const webhook = inbound.data;
  const { requested, mode, modeBlocked, modeNote } = resolveInboundSelection(
    plugin,
    picked,
    shown,
    webhook,
    t,
  );
  // A new connection invalidates the org's connections (the list, an agent's channels section).
  const create = useAppMutation({
    fn: (input: Parameters<typeof createChannel>[1]) => createChannel(orgId, input),
    invalidates: () => [keys.org(orgId).channels()],
  });

  const js = schema.data ?? null;
  // The fields follow the mode: another mode's fields are not drawn, this mode's are required
  const formSchema = useMemo(() => channelSchemaForMode(js, mode), [js, mode]);
  const current = form?.plugin === plugin ? form : undefined;
  const config = current?.config ?? {};
  const configInvalid = current?.ok === false;
  const missing = [
    plugin === "",
    name.trim() === "",
    agentId === "",
    schema.data === undefined,
    configInvalid,
    modeBlocked,
  ].filter(Boolean).length;
  const back = () => router.push(preset.returnTo ?? "/channels");

  async function submit() {
    if (missing > 0) return;
    setPending(true);
    setError(undefined);
    try {
      const { channel } = await create.mutateAsync({
        plugin,
        name: name.trim(),
        agentId,
        config,
        ...(member ? {} : { unboundPolicy: policy, inboundMode: mode }),
      });
      router.push(preset.returnTo ?? `/channels/${channel.id}`);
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

  const header = {
    path: [...scope, pw("channels", "/channels"), pw("new")],
    title: t("form.title"),
  };
  return (
    <FormPage
      create
      header={header}
      actionRow={{
        cancel: { label: tc("cancel"), onSelect: back },
        primary: {
          label: t("form.submit"),
          onSelect: () => void submit(),
          loading: pending,
          disabled: pending || missing > 0,
        },
      }}
    >
      <FormSection id="plugin" title={t("form.pluginSection")} description={t("form.pluginHint")}>
        <Field label={t("form.pluginLabel")} required>
          <Select
            value={plugin}
            onChange={(e) => setPlugin(e.target.value)}
            options={[
              ...(plugin === "" ? [{ value: "", label: t("form.pluginPlaceholder") }] : []),
              ...plugins.map((p) => ({ value: p.name, label: extensionLabel(p, lang) })),
            ]}
          />
        </Field>
        <Field label={t("form.nameLabel")} required>
          <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
        </Field>
      </FormSection>
      {!member && plugin !== "" && guideRef.data && webhook !== undefined ? (
        <FormSection id="guide" title={tg("title")} description={tg("hint")}>
          <SetupGuideSection
            key={plugin}
            orgId={orgId}
            guide={guideRef.data}
            query={guideName === "" ? {} : { name: guideName }}
            mode={requested}
            onModeChange={(m) => setPicked({ plugin, mode: m })}
            onModeShown={(m) => setShown({ plugin, mode: m })}
            modeNote={modeNote}
          />
        </FormSection>
      ) : null}
      <FormSection id="config" title={t("form.configSection")} description={t("form.configHint")}>
        <ChannelConfigBody
          plugin={plugin}
          schemaError={schema.error}
          schemaLoaded={schema.data !== undefined}
          formSchema={formSchema}
          issues={error?.issues ?? []}
          pending={pending}
          onChange={(nextConfig, ok) => setForm({ plugin, config: nextConfig, ok })}
        />
      </FormSection>
      <FormSection
        id="agent"
        title={t("form.agentSection")}
        description={t("form.agentSectionHint")}
      >
        {agents.length === 0 ? (
          // No agent to bind: the panel empty state in the form card, pointing at 新建智能体
          <EmptyState
            size="panel"
            text={t("form.noAgents")}
            action={{ label: ta("new"), variant: "default", href: "/agents/new" }}
          />
        ) : (
          <AgentSelect agents={agents} value={agentId} onChange={setAgentId} />
        )}
      </FormSection>
      {member ? null : (
        <FormSection
          id="policy"
          title={t("form.policySection")}
          description={t("form.policySectionHint")}
        >
          <PolicyRadio value={policy} onChange={setPolicy} />
        </FormSection>
      )}
      {error !== undefined && <FormError message={error.message} extra={error.extra} />}
    </FormPage>
  );
}
