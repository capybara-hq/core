"use client";

import { FormSection, Stack, Text } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { keys } from "../../lib/query/keys";
import { refreshUiViews } from "../../lib/query/ui";
import { openUiViewStream, type UiContributionItem, uiKey, uiLocale } from "../../lib/ui";
import { BlockBoundary } from "../conversation/BlockBoundary";
import { ClientComponentBlock, ClientComponentBody } from "./ClientComponentBlock";
import { EmbedTab } from "./EmbedTab";
import { ExtensionViewTab, useExtensionViews, useUiAction } from "./ExtensionViewTab";
import { usePlatformPages, useSlotContributions } from "./slot-common";
import {
  bare,
  type CompactGateComponent,
  matches,
  NO_PARAMS,
  NO_PROPS,
  type SlotArgs,
  type SlotHost,
} from "./slot-types";

/**
 * An org page's body: a schema view from the query cache (the layout prefetched it on a first
 * load), refreshed by the org UI stream after first paint, or an embed in its sandboxed iframe
 * (which refreshes itself).
 */
export function OrgPageSlot({
  args,
  select,
  host,
  CompactGate,
}: {
  args: SlotArgs["org.page"];
  select: { plugin: string; id: string };
  host: SlotHost["org.page"] | undefined;
  CompactGate: CompactGateComponent;
}) {
  const { items } = useSlotContributions(args.orgId, "org.page");
  const c = items.find((x) => matches(x, select)) ?? args.direct;
  const params = args.params ?? NO_PARAMS;
  const hostProps = useMemo(() => ({ params }), [params]);
  if (!c) return null;
  const key = uiKey(c.plugin, c.id);
  if (c.kind === "component") {
    // A full page (`frame: "page"`) draws its own page; the host's is only around the other states
    const page = c.frame === "page" ? (host?.page ?? bare) : undefined;
    return (
      <CompactGate c={c}>
        <ClientComponentBody
          key={key}
          c={c}
          args={{ orgId: args.orgId, params }}
          hostProps={hostProps}
          size="page"
          {...(page !== undefined && { page })}
        />
      </CompactGate>
    );
  }
  return <StandalonePageBody key={key} orgId={args.orgId} c={c} CompactGate={CompactGate} />;
}

/**
 * A platform page's body (admin console): a schema view from the query cache refreshed by the
 * platform UI stream, or an embed; the same as an org page, on the org-less admin routes.
 */
export function PlatformPageSlot({
  args,
  select,
  CompactGate,
}: {
  args: SlotArgs["platform.page"];
  select: { plugin: string; id: string };
  CompactGate: CompactGateComponent;
}) {
  const { items } = usePlatformPages();
  const c = items.find((x) => matches(x, select)) ?? args.direct;
  if (!c) return null;
  const key = uiKey(c.plugin, c.id);
  if (c.kind === "component")
    return (
      <CompactGate c={c}>
        <ClientComponentBody
          key={key}
          c={c}
          args={{ orgId: null }}
          hostProps={NO_PROPS}
          size="page"
        />
      </CompactGate>
    );
  return <StandalonePageBody key={key} orgId={null} c={c} CompactGate={CompactGate} />;
}

function StandalonePageBody({
  orgId,
  c,
  CompactGate,
}: {
  orgId: string | null;
  c: UiContributionItem;
  CompactGate: CompactGateComponent;
}) {
  const locale = uiLocale(useLocale());
  const body = (
    <CompactGate c={c}>
      <BlockBoundary name={c.title[locale]}>
        {c.kind === "embed" ? (
          <OrgPageEmbed orgId={orgId} c={c} />
        ) : (
          <OrgPageView orgId={orgId} c={c} />
        )}
      </BlockBoundary>
    </CompactGate>
  );
  if (c.kind !== "embed") return body;
  return (
    <div data-cb-fill-body="true" data-part="page-embed">
      {body}
    </div>
  );
}

/**
 * The extension sections of the org settings page: one `FormSection` per contribution, titled by
 * its title, whose body is the view or the embed (the kernel serves the slot to org admins and
 * owners only; the page does not render the slot for anyone else).
 */
export function OrgSettingsSlot({
  args,
  CompactGate,
}: {
  args: SlotArgs["org.settings.section"];
  CompactGate: CompactGateComponent;
}) {
  const { items } = useSlotContributions(args.orgId, "org.settings.section");
  return (
    <>
      {items.map((c) => (
        <CompactGate key={uiKey(c.plugin, c.id)} c={c}>
          <OrgSettingsSection orgId={args.orgId} c={c} />
        </CompactGate>
      ))}
    </>
  );
}

function OrgSettingsSection({ orgId, c }: { orgId: string; c: UiContributionItem }) {
  const locale = uiLocale(useLocale());
  const title = c.title[locale];
  if (c.kind === "component") {
    return (
      <ClientComponentBlock
        c={c}
        args={{ orgId }}
        hostProps={NO_PROPS}
        frame={(block) => (
          <FormSection id={`ext-${c.plugin}-${c.id}`} title={title} flush>
            <div data-extension-section={uiKey(c.plugin, c.id)}>{block}</div>
          </FormSection>
        )}
      />
    );
  }
  // `flush`: a view may hold a table, which runs to the card's edges (spec §1, web-ui-box-in-box)
  return (
    <FormSection id={`ext-${c.plugin}-${c.id}`} title={title} flush>
      <div data-extension-section={uiKey(c.plugin, c.id)}>
        <BlockBoundary name={title}>
          {c.kind === "embed" ? (
            <OrgPageEmbed orgId={orgId} c={c} />
          ) : (
            <OrgPageView orgId={orgId} c={c} />
          )}
        </BlockBoundary>
      </div>
    </FormSection>
  );
}

/**
 * An agent page's extension section: the section card (titled by the contribution's title) holding
 * the view or the embed, scoped to the agent (the kernel serves it to whoever may read the agent,
 * read-only viewers included). No save bar: the extension's own actions run through `onAction`.
 * The view is read when the section opens, not live.
 */
export function AgentSectionSlot({
  args,
  select,
  CompactGate,
}: {
  args: SlotArgs["agent.detail.section"];
  select: { plugin: string; id: string };
  CompactGate: CompactGateComponent;
}) {
  const locale = uiLocale(useLocale());
  const { items } = useSlotContributions(args.orgId, "agent.detail.section");
  const c = items.find((x) => matches(x, select));
  if (!c) return null;
  const title = c.title[locale];
  const key = uiKey(c.plugin, c.id);
  if (c.kind === "component") {
    // The section always draws its frame, with the component's state inside
    return (
      <CompactGate c={c}>
        <FormSection id={`ext-${c.plugin}-${c.id}`} title={title} flush>
          <div data-extension-section={key}>
            <ClientComponentBody
              key={`${key}/${args.agentId}`}
              c={c}
              args={{ orgId: args.orgId, agentId: args.agentId }}
              hostProps={{ agentId: args.agentId }}
              size="panel"
            />
          </div>
        </FormSection>
      </CompactGate>
    );
  }
  return (
    <CompactGate c={c}>
      <FormSection id={`ext-${c.plugin}-${c.id}`} title={title} flush>
        <div data-extension-section={key}>
          <BlockBoundary name={title}>
            {c.kind === "embed" ? (
              <EmbedTab
                key={`${key}/${args.agentId}`}
                orgId={args.orgId}
                plugin={c.plugin}
                id={c.id}
                title={title}
                agentId={args.agentId}
              />
            ) : (
              <AgentSectionView key={`${key}/${args.agentId}`} args={args} c={c} />
            )}
          </BlockBoundary>
        </div>
      </FormSection>
    </CompactGate>
  );
}

function AgentSectionView({
  args,
  c,
}: {
  args: SlotArgs["agent.detail.section"];
  c: UiContributionItem;
}) {
  const locale = uiLocale(useLocale());
  const { plugin, id } = c;
  const targets = useMemo(() => [{ plugin, id }], [plugin, id]);
  const views = useExtensionViews(args.orgId, targets, { agentId: args.agentId, locale });
  const runAction = useUiAction(args.orgId, {
    agentId: args.agentId,
    locale,
    onView: views.setView,
  });
  const key = uiKey(plugin, id);
  return (
    <ExtensionViewTab
      state={views.states[key]}
      onRetry={() => views.retry(key)}
      onAction={runAction({ plugin, id })}
    />
  );
}

function OrgPageEmbed({ orgId, c }: { orgId: string | null; c: UiContributionItem }) {
  const locale = uiLocale(useLocale());
  return <EmbedTab orgId={orgId} plugin={c.plugin} id={c.id} title={c.title[locale]} />;
}

/**
 * An org view's state: read through the query cache, refreshed by the org UI stream (read again
 * when this contribution changes, and once after a reconnect: refreshes may have been missed
 * meanwhile).
 */
function useOrgView(orgId: string | null, c: UiContributionItem) {
  const locale = uiLocale(useLocale());
  const { plugin, id } = c;
  const targets = useMemo(() => [{ plugin, id }], [plugin, id]);
  const qc = useQueryClient();
  const [liveLost, setLiveLost] = useState(false);
  // ssr-exempt: live updates after first paint (the UI stream)
  useEffect(() => {
    // `orgId` null: the platform stream and the deployment scope's views
    const viewsOf = (p?: string, i?: string) =>
      orgId === null ? keys.deployment().uiViews(p, i) : keys.org(orgId).uiViews("org", p, i);
    return openUiViewStream(orgId, setLiveLost, {
      onUi: (r) => {
        if (r.plugin === plugin && r.contribution === id) refreshUiViews(qc, viewsOf(plugin, id));
      },
      onReconnect: () => refreshUiViews(qc, viewsOf()),
    });
  }, [orgId, plugin, id, qc]);
  const key = uiKey(plugin, id);
  const views = useExtensionViews(orgId, targets, { locale });
  const runAction = useUiAction(orgId, { locale, onView: views.setView });
  return {
    liveLost,
    state: views.states[key],
    retry: () => views.retry(key),
    onAction: runAction({ plugin, id }),
  };
}

function OrgViewBody({ live }: { live: ReturnType<typeof useOrgView> }) {
  const t = useTranslations();
  return (
    <Stack gap={12}>
      {live.liveLost && (
        <Text variant="small" tone="warn">
          {t("pluginPage.liveLost")}
        </Text>
      )}
      <ExtensionViewTab state={live.state} onRetry={live.retry} onAction={live.onAction} />
    </Stack>
  );
}

function OrgPageView({ orgId, c }: { orgId: string | null; c: UiContributionItem }) {
  return <OrgViewBody live={useOrgView(orgId, c)} />;
}
