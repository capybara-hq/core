import type { RightPanelSwitcher, SidebarBrandVariant } from "@capybara-hq/design";
import type { ReactNode } from "react";
import type { EmbedFile } from "../../lib/embed-bridge";
import type { UiContributionItem, UiOpen, UiSlotId } from "../../lib/ui";
import { UI_SLOT_SPECS } from "../../lib/ui-slots.generated";
import type { RunState } from "../client-ext/run-state";

/** What each slot's contributions are rendered with (the slot's scope args, UI slots spec §6). */
export type SlotArgs = {
  "conversation.panel": { orgId: string; conversationId: string; item?: string };
  "conversation.properties.section": { orgId: string; conversationId: string };
  "conversation.tool-result.card": {
    orgId: string;
    conversationId: string;
    card: { callId: string; key?: string };
  };
  /**
   * `direct`: the page's contribution when an arrangement hides it from the list (hidden means not
   * listed; the direct URL still renders, UI slots spec §5).
   */
  "org.page": {
    orgId: string;
    direct?: UiContributionItem;
    /** The page's URL params (plugin full pages spec §5), the component's `params` prop. */
    params?: Record<string, string>;
  };
  "file.preview": { orgId: string; conversationId: string; fileId: string };
  "agent.detail.section": { orgId: string; agentId: string };
  "org.settings.section": { orgId: string };
  /** `direct`: as for `org.page`, the page a platform arrangement hides from the list. */
  "platform.page": { direct?: UiContributionItem };
  /** The client-extension slots (client extensions spec §6.2): org scope, no args. */
  "shell.brand": { orgId: string };
  "shell.overlay": { orgId: string };
  "conversation.empty": { orgId: string };
  "conversation.composer.frame": { orgId: string };
};

/** Opens an open target: `contribution` is a `conversation.panel` of the same extension. */
export type OnOpenTarget = (plugin: string, target: UiOpen) => void;

/** The per-call-site props a slot's renderers take (the frame around them is the page's). */
export type SlotHost = {
  "conversation.panel": {
    switcher?: RightPanelSwitcher;
    onClose(): void;
    onFullscreen(): void;
    /** The panel's embed asked to maximise (`true`) or restore (`false`) it. */
    onPanelMode(full: boolean): void;
    onOpenTarget: OnOpenTarget;
  };
  "conversation.properties.section": { onOpenTarget: OnOpenTarget };
  "conversation.tool-result.card": { onOpenTarget: OnOpenTarget };
  /**
   * `page`: the host's page for a `frame: "page"` component's states other than its own render
   * (loading, failed, off, crashed): the component draws its page itself (plugin full pages §2).
   */
  "org.page": { page?: (body: ReactNode) => ReactNode };
  /**
   * A file previewer comes from the file's previewer list (`file-preview@1`, ordered by the
   * previewer setting), not from the contributions list: the host names it and gives the file.
   */
  "file.preview": {
    title: string;
    maxBytes: number;
    read(): Promise<EmbedFile>;
    failed(o: { message: string; onRetry(): void }): ReactNode;
  };
  "agent.detail.section": Record<string, never>;
  "org.settings.section": Record<string, never>;
  "platform.page": Record<string, never>;
  /**
   * `builtin`: the brand row's default (the `Logo`); `collapsed`: the sidebar is the rail; `panel`:
   * the sidebar panel this node is drawn in (the design `Sidebar` calls `brand` once per panel).
   */
  "shell.brand": { builtin: ReactNode; collapsed: boolean; panel: SidebarBrandVariant["panel"] };
  "shell.overlay": Record<string, never>;
  /** `builtin`: the new conversation's hero (`Greeting`); `greeting`: its line ("" until picked). */
  "conversation.empty": { builtin: ReactNode; agentId: string | null; greeting: string };
  /**
   * `builtin`: the framed built-in composer; `children`: its inputs without the frame (`ComposerBox
   * frame={false}`), which a winner renders exactly once inside its own frame (the host checks
   * after commit that the composer's textarea is in the document).
   */
  "conversation.composer.frame": {
    builtin: ReactNode;
    children: ReactNode;
    conversationId: string | null;
    runState: RunState;
  };
};

export type SlotProps<S extends UiSlotId> = {
  slot: S;
  args: SlotArgs[S];
  /** Renders only this contribution (a panel, a page, a card, a file preview). */
  select?: { plugin: string; id: string };
  /** A slot with anchors: renders the contributions placed after this anchor. */
  anchor?: string;
  // A slot whose host props are all optional takes `host` optionally
} & (Record<string, never> extends SlotHost[S] ? { host?: SlotHost[S] } : { host: SlotHost[S] });

/** {@link SlotProps} as one union over the slots, so `slot` narrows `args` and `host`. */
export type AnySlotProps = {
  [S in UiSlotId]: {
    slot: S;
    args: SlotArgs[S];
    select?: { plugin: string; id: string };
    anchor?: string;
    host?: SlotHost[S];
  };
}[UiSlotId];

export type Select = { plugin: string; id: string } | undefined;

export type CompactGateComponent = (props: {
  c: Pick<UiContributionItem, "compact">;
  children: ReactNode;
}) => ReactNode;

export const NONE: UiContributionItem[] = [];
export const NO_PROPS: Record<string, unknown> = {};
export const NO_PARAMS: Record<string, string> = {};
export const bare = (body: ReactNode) => body;

/** The anchor a contribution goes after: its own, else the slot's first. */
export const anchorOf = (c: UiContributionItem): string | undefined =>
  c.after ?? UI_SLOT_SPECS[c.slot].anchors[0];

export const matches = (c: UiContributionItem, select: Select) =>
  select === undefined || (c.plugin === select.plugin && c.id === select.id);
