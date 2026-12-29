"use client";

import { ClassSwap, DecorationLayer, useSizeClass } from "@capybara-hq/design";
import type { ReactNode } from "react";
import { type UiContributionItem, type UiSlotId, uiKey } from "../../lib/ui";
import { BlockBoundary } from "../conversation/BlockBoundary";
import {
  ClientComponentBlock,
  useReadyContributions,
  useSlotHasClientCode,
} from "./ClientComponentBlock";
import { CardSlot, PanelSlot, SectionSlot } from "./conversation-slots";
import { EmbedTab } from "./EmbedTab";
import { AgentSectionSlot, OrgPageSlot, OrgSettingsSlot, PlatformPageSlot } from "./page-slots";
import { ReplaceableSlot } from "./ReplaceableSlot";
import { usePlatformPages, useSlotContributions } from "./slot-common";
import {
  type AnySlotProps,
  NO_PROPS,
  type SlotArgs,
  type SlotHost,
  type SlotProps,
} from "./slot-types";

export type { SlotArgs, SlotHost };
export { usePlatformPages, useSlotContributions };

/**
 * A contribution's compact form (mobile layout spec §5.6): `hidden` is drawn only on the other
 * classes. The server does not know the width, so it draws the content in the region CSS hides
 * on the compact class; once the window is known to be compact the content is not rendered at all
 * (no client code or reads for what nobody sees). `kept` is drawn in place; `drawer` is drawn
 * where the slot's owner puts it: the `conversation.panel` area is the pushed right area on
 * compact, and any other slot has no sheet of its own, so its contribution stays in place.
 */
function CompactGate({
  c,
  children,
}: {
  c: Pick<UiContributionItem, "compact">;
  children: ReactNode;
}) {
  const sizeClass = useSizeClass();
  if (c.compact !== "hidden") return children;
  return <ClassSwap compact={null}>{sizeClass === "compact" ? null : children}</ClassSwap>;
}

/**
 * The only way to render extension UI (UI slots spec §7): the slot's contributions (`select`: that
 * one; `anchor`: those placed after it; else all), each view, embed or client component failing
 * alone in its own block. Draws nothing when nothing matches. A replaceable single slot
 * (`shell.brand`, `conversation.empty`, `conversation.composer.frame`) draws its winner or the
 * built-in `host.builtin` (client extensions spec §6).
 */
export function ExtensionSlot<S extends UiSlotId>(props: SlotProps<S>): ReactNode {
  const p = props as unknown as AnySlotProps;
  switch (p.slot) {
    case "conversation.panel":
      return p.host ? (
        <PanelSlot args={p.args} select={p.select} host={p.host} CompactGate={CompactGate} />
      ) : null;
    case "conversation.properties.section":
      return p.host ? (
        <SectionSlot
          args={p.args}
          select={p.select}
          anchor={p.anchor}
          host={p.host}
          CompactGate={CompactGate}
        />
      ) : null;
    case "conversation.tool-result.card":
      return p.host && p.select ? (
        <CardSlot args={p.args} select={p.select} host={p.host} CompactGate={CompactGate} />
      ) : null;
    case "org.page":
      return p.select ? (
        <OrgPageSlot args={p.args} select={p.select} host={p.host} CompactGate={CompactGate} />
      ) : null;
    case "file.preview":
      return p.host && p.select ? (
        <FilePreviewSlot args={p.args} select={p.select} host={p.host} />
      ) : null;
    case "org.settings.section":
      return <OrgSettingsSlot args={p.args} CompactGate={CompactGate} />;
    case "agent.detail.section":
      return p.select ? (
        <AgentSectionSlot args={p.args} select={p.select} CompactGate={CompactGate} />
      ) : null;
    case "platform.page":
      return p.select ? (
        <PlatformPageSlot args={p.args} select={p.select} CompactGate={CompactGate} />
      ) : null;
    case "shell.overlay":
      return <OverlaySlot args={p.args} />;
    case "shell.brand":
      return p.host ? (
        <ReplaceableSlot
          slot="shell.brand"
          args={p.args}
          builtin={p.host.builtin}
          extra={{ collapsed: p.host.collapsed, panel: p.host.panel }}
        />
      ) : null;
    case "conversation.empty":
      return p.host ? (
        <ReplaceableSlot
          slot="conversation.empty"
          args={p.args}
          builtin={p.host.builtin}
          extra={{ agentId: p.host.agentId, greeting: p.host.greeting }}
        />
      ) : null;
    case "conversation.composer.frame":
      return p.host ? (
        <ReplaceableSlot
          slot="conversation.composer.frame"
          args={p.args}
          builtin={p.host.builtin}
          extra={{
            children: p.host.children,
            conversationId: p.host.conversationId,
            runState: p.host.runState,
          }}
        />
      ) : null;
    default:
      return null;
  }
}

/**
 * The overlay's components (slot `shell.overlay`, at most 4 in arrangement order, client extensions
 * spec §7.4) in the decoration layer, drawn only when the slot lists one. A crashing overlay
 * component draws nothing. The caller renders the slot only on workspace pages (spec §9.6).
 */
function OverlaySlot({ args }: { args: SlotArgs["shell.overlay"] }) {
  const code = useSlotHasClientCode("shell.overlay");
  const { items } = useSlotContributions(args.orgId, "shell.overlay", code);
  // No layer until a component is ready (loading or broken overlays draw nothing)
  const shown = useReadyContributions(items.filter((c) => c.kind === "component").slice(0, 4));
  if (shown.length === 0) return null;
  return (
    <DecorationLayer>
      {shown.map((c) => (
        <CompactGate key={uiKey(c.plugin, c.id)} c={c}>
          <ClientComponentBlock c={c} args={{ orgId: args.orgId }} hostProps={NO_PROPS} quiet />
        </CompactGate>
      ))}
    </DecorationLayer>
  );
}

function FilePreviewSlot({
  args,
  select,
  host,
}: {
  args: SlotArgs["file.preview"];
  select: { plugin: string; id: string };
  host: SlotHost["file.preview"];
}) {
  return (
    <BlockBoundary name={host.title}>
      <EmbedTab
        key={`${uiKey(select.plugin, select.id)}/${args.fileId}`}
        orgId={args.orgId}
        plugin={select.plugin}
        id={select.id}
        title={host.title}
        conversationId={args.conversationId}
        file={{ id: args.fileId, maxBytes: host.maxBytes, read: host.read }}
        fill
        failed={host.failed}
      />
    </BlockBoundary>
  );
}
