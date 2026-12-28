"use client";

import { InlineCard, PropertySection, RightPanel } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type UiContributionItem, uiKey, uiLocale } from "../../lib/ui";
import { ClientComponentBlock, useClientComponent } from "./ClientComponentBlock";
import {
  type BlockContext,
  ExtensionCard,
  ExtensionPanel,
  ExtensionSection,
} from "./ExtensionBlocks";
import { useSlotContributions } from "./slot-common";
import {
  anchorOf,
  type CompactGateComponent,
  matches,
  type Select,
  type SlotArgs,
  type SlotHost,
} from "./slot-types";

function panelLoadState(
  status: "loading" | "none" | "ready",
): { state: "loading" } | { state: "failed" } | Record<string, never> {
  if (status === "loading") return { state: "loading" };
  if (status === "none") return { state: "failed" };
  return {};
}

/**
 * A component's right panel: the host always draws the panel (the manifest title, the switcher,
 * close), with the loading state while the module loads and the failure line when it is not
 * there (failed, off); the component, in its own block, once ready.
 */
function ComponentPanel({
  c,
  title,
  args,
  host,
}: {
  c: UiContributionItem;
  title: string;
  args: SlotArgs["conversation.panel"];
  host: SlotHost["conversation.panel"];
}) {
  const found = useClientComponent(c);
  const t = useTranslations("clientExtensions");
  return (
    <RightPanel
      title={title}
      // A component that renders nothing here gets the panel's empty state, not a blank pane
      emptyText={t("componentEmpty")}
      {...(host.switcher ? { switcher: host.switcher } : {})}
      onClose={host.onClose}
      {...(found.status === "ready" ? { onFullscreen: host.onFullscreen } : {})}
      body="pad"
      {...panelLoadState(found.status)}
    >
      {found.status === "ready" ? (
        <ClientComponentBlock
          c={c}
          args={{
            orgId: args.orgId,
            conversationId: args.conversationId,
            ...(args.item !== undefined && { item: args.item }),
          }}
          hostProps={{
            conversationId: args.conversationId,
            ...(args.item !== undefined && { item: args.item }),
            close: host.onClose,
          }}
        />
      ) : null}
    </RightPanel>
  );
}

export function PanelSlot({
  args,
  select,
  host,
  CompactGate,
}: {
  args: SlotArgs["conversation.panel"];
  select: Select;
  host: SlotHost["conversation.panel"];
  CompactGate: CompactGateComponent;
}) {
  const locale = useLocale();
  const { items } = useSlotContributions(args.orgId, "conversation.panel");
  const c = items.find((x) => matches(x, select));
  if (!c) return null;
  if (c.kind === "component") {
    return (
      <CompactGate c={c}>
        <ComponentPanel
          key={`${uiKey(c.plugin, c.id)}/${args.item ?? ""}`}
          c={c}
          title={c.title[uiLocale(locale)]}
          args={args}
          host={host}
        />
      </CompactGate>
    );
  }
  const ctx: BlockContext = {
    orgId: args.orgId,
    conversationId: args.conversationId,
    onOpen: host.onOpenTarget,
  };
  return (
    <CompactGate c={c}>
      <ExtensionPanel
        key={`${uiKey(c.plugin, c.id)}/${args.item ?? ""}`}
        ctx={ctx}
        c={c}
        item={args.item}
        {...(host.switcher ? { switcher: host.switcher } : {})}
        onClose={host.onClose}
        onFullscreen={host.onFullscreen}
        onPanelMode={host.onPanelMode}
      />
    </CompactGate>
  );
}

export function SectionSlot({
  args,
  select,
  anchor,
  host,
  CompactGate,
}: {
  args: SlotArgs["conversation.properties.section"];
  select: Select;
  anchor: string | undefined;
  host: SlotHost["conversation.properties.section"];
  CompactGate: CompactGateComponent;
}) {
  const locale = uiLocale(useLocale());
  const { items } = useSlotContributions(args.orgId, "conversation.properties.section");
  const shown = items.filter(
    (c) => matches(c, select) && (anchor === undefined || anchorOf(c) === anchor),
  );
  if (shown.length === 0) return null;
  const ctx: BlockContext = {
    orgId: args.orgId,
    conversationId: args.conversationId,
    onOpen: host.onOpenTarget,
  };
  return (
    <>
      {shown.map((c) => (
        <CompactGate key={uiKey(c.plugin, c.id)} c={c}>
          {c.kind === "component" ? (
            <ClientComponentBlock
              c={c}
              args={{ orgId: args.orgId, conversationId: args.conversationId }}
              hostProps={{ conversationId: args.conversationId }}
              // The section is drawn only while the component renders something: a component
              // that returns null (outside the conversations it serves) leaves no titled frame
              frame={(block) => (
                <PropertySection title={c.title[locale]} hideWhenEmpty>
                  {block}
                </PropertySection>
              )}
            />
          ) : (
            <ExtensionSection ctx={ctx} c={c} />
          )}
        </CompactGate>
      ))}
    </>
  );
}

export function CardSlot({
  args,
  select,
  host,
  CompactGate,
}: {
  args: SlotArgs["conversation.tool-result.card"];
  select: { plugin: string; id: string };
  host: SlotHost["conversation.tool-result.card"];
  CompactGate: CompactGateComponent;
}) {
  const cards = useSlotContributions(args.orgId, "conversation.tool-result.card").items;
  const panels = useSlotContributions(args.orgId, "conversation.panel").items;
  const locale = uiLocale(useLocale());
  const c = cards.find((x) => matches(x, select));
  if (!c) return null;
  if (c.kind === "component") {
    const card = {
      callId: args.card.callId,
      ...(args.card.key !== undefined && { key: args.card.key }),
    };
    return (
      <CompactGate c={c}>
        <ClientComponentBlock
          c={c}
          args={{ orgId: args.orgId, conversationId: args.conversationId, card }}
          hostProps={{ conversationId: args.conversationId, card }}
          frame={(block) => (
            <div data-extension-card={uiKey(c.plugin, c.id)}>
              <InlineCard source={c.title[locale]} state="ready">
                {block}
              </InlineCard>
            </div>
          )}
        />
      </CompactGate>
    );
  }
  const ctx: BlockContext = {
    orgId: args.orgId,
    conversationId: args.conversationId,
    onOpen: host.onOpenTarget,
  };
  return (
    <CompactGate c={c}>
      <ExtensionCard
        ctx={ctx}
        c={c}
        panel={panels.find((x) => x.plugin === c.plugin)}
        callId={args.card.callId}
        {...(args.card.key !== undefined ? { cardKey: args.card.key } : {})}
      />
    </CompactGate>
  );
}
