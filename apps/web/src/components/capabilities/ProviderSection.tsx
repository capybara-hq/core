"use client";

import {
  Callout,
  FormSection,
  LinkButton,
  type ProviderAction,
  ProviderList,
  type ProviderMetaPart,
  type ProviderRow,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactElement } from "react";
import type { AdminExtension, ExtensionStatus } from "../../lib/admin-extensions";
import {
  type CapabilityProviderView,
  type PlatformCapabilityPoint,
  setCapabilityProvider,
} from "../../lib/capability-policy";
import { extensionLabel, labelLocale } from "../../lib/extension-label";
import { adminExtensionHref } from "../../lib/plugin-surface";
import { platformCapabilityChangeKeys } from "../../lib/query/capability-admin";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";

/** What a provider row of the platform knows about its extension. */
export type ProviderExtension = Pick<AdminExtension, "name" | "displayName" | "icon"> &
  Partial<Pick<AdminExtension, "version" | "status">>;

/** How many provider rows a section draws while it loads. */
export const LOADING_PROVIDERS = 2;

function useProviderPolicy(point: PlatformCapabilityPoint, orgId: string | null) {
  const errorMessage = useErrorMessage();
  const mutation = useAppMutation({
    fn: ({ extension, enabled }: { extension: string; enabled: boolean }) =>
      setCapabilityProvider({ kind: "platform", point }, extension, enabled),
    invalidates: ({ extension }) => [...platformCapabilityChangeKeys(orgId, point, extension)],
  });
  return {
    set: (extension: string, enabled: boolean) => mutation.mutate({ extension, enabled }),
    pending: mutation.isPending,
    error: mutation.error === null ? null : errorMessage(mutation.error),
  };
}

/** The extension states that explain why a provider that is on does not serve. */
const PROBLEMS: readonly ExtensionStatus[] = [
  "disabled",
  "pending_approval",
  "pending_config",
  "pending_migration",
  "converging",
  "degraded",
  "failed",
  "dependency",
  "conflict",
  "bootstrap_pin_moved",
];

/**
 * The parts of a provider row's meta line the platform knows for every point: the extension's
 * version, then its state when it explains why the provider does not serve (spec §6.33a).
 */
export function useProviderBaseMeta() {
  const t = useTranslations("platformCapability");
  return (
    provider: CapabilityProviderView,
    extension: ProviderExtension | undefined,
  ): { version: ProviderMetaPart[]; problem: ProviderMetaPart[] } => {
    const version = extension?.version === undefined ? [] : [versionLabel(extension.version)];
    const status = extension?.status;
    let problem: ProviderMetaPart[] = [];
    if (provider.enabled && !provider.effective && status !== undefined) {
      if (status === "disabled") {
        problem = [{ text: t("extensionStopped"), tone: "warn" }];
      } else if (PROBLEMS.includes(status) && status !== "pending_config") {
        problem = [{ text: t(`inventory.reason.${status}`), tone: "warn" }];
      }
    }
    return { version, problem };
  };
}

/**
 * The state word of a provider row with a switch (spec §6.33a): nothing while it is on and
 * serving or off (the switch says it); "needs config" when its extension needs configuration, else "unavailable".
 */
function stateOf(
  provider: CapabilityProviderView,
  extension: ProviderExtension | undefined,
  t: (key: "needsConfig" | "unavailable") => string,
): ProviderRow["state"] | undefined {
  if (!provider.enabled || provider.effective) return undefined;
  return extension?.status === "pending_config"
    ? { label: t("needsConfig"), tone: "warn" }
    : { label: t("unavailable"), tone: "warn" };
}

export type ProviderRowContext = {
  /** The provider's display name. */
  label: string;
  extension: ProviderExtension | undefined;
  /** The default meta parts: the version, then the state that explains a problem. */
  base: ProviderMetaPart[];
  /** The version part alone (none when the extension is unknown). */
  version: ProviderMetaPart[];
  /** The state that explains why the provider does not serve, if any. */
  problem: ProviderMetaPart[];
};

/**
 * The providers of a platform capability point (provider list design 2026-12-10): one `flush`
 * section holding a `ProviderList`, a row per provider sorted by name (then id): its mark, its
 * name linking to the extension page, the default meta (version, the state that explains a
 * problem), the state word, the page's actions and the policy switch, which writes the capability
 * availability. The page gives only what it knows more: `meta` and `actions` per provider, a
 * `state` that replaces the default, and `after` rows that are not providers yet (marketplace
 * candidates). The switch's write failure is the Callout above the section card.
 */
export function ProviderSection({
  point,
  providers,
  extensions,
  orgId,
  id = "providers",
  title,
  description,
  meta,
  state,
  actions,
  after = [],
  emptyText,
  emptyAction,
  disabled = false,
}: {
  point: PlatformCapabilityPoint;
  providers: readonly CapabilityProviderView[];
  extensions: readonly ProviderExtension[];
  orgId: string | null;
  id?: string;
  /** The section's title: "Providers" by default. */
  title?: string;
  description?: string;
  meta?(provider: CapabilityProviderView, ctx: ProviderRowContext): ProviderMetaPart[];
  state?(
    provider: CapabilityProviderView,
    ctx: ProviderRowContext,
  ): ProviderRow["state"] | undefined;
  actions?(provider: CapabilityProviderView, ctx: ProviderRowContext): ProviderAction[];
  /** Rows after the providers in the same list (not providers yet: what can be installed). */
  after?: ProviderRow[];
  /** The empty list's sentence: the no-providers sentence by default. */
  emptyText?: string;
  emptyAction?: ReactElement;
  disabled?: boolean;
}) {
  const t = useTranslations("platformCapability");
  const entry = useTranslations("capabilityEntry");
  const locale = labelLocale(useLocale());
  const policy = useProviderPolicy(point, orgId);
  const baseMeta = useProviderBaseMeta();
  const byName = new Map(extensions.map((extension) => [extension.name, extension]));
  const rows: ProviderRow[] = providers
    .map((provider) => {
      const extension = byName.get(provider.extension);
      const label = extensionLabel(extension ?? { name: provider.extension }, locale);
      return { provider, extension, label };
    })
    .sort(
      (a, b) =>
        a.label.localeCompare(b.label, locale) ||
        a.provider.extension.localeCompare(b.provider.extension, "en"),
    )
    .map(({ provider, extension, label }) => {
      const { version, problem } = baseMeta(provider, extension);
      const ctx: ProviderRowContext = {
        label,
        extension,
        base: [...version, ...problem],
        version,
        problem,
      };
      const parts = meta === undefined ? ctx.base : meta(provider, ctx);
      const word = state === undefined ? stateOf(provider, extension, t) : state(provider, ctx);
      const buttons = actions?.(provider, ctx) ?? [];
      return {
        id: provider.extension,
        mark: { text: label, image: extension?.icon ?? null },
        title: label,
        href: adminExtensionHref({ name: provider.extension }),
        ...(parts.length > 0 ? { meta: parts } : {}),
        ...(word === undefined ? {} : { state: word }),
        ...(buttons.length > 0 ? { actions: buttons } : {}),
        toggle: {
          checked: provider.enabled,
          label: t("providerToggle", { name: label }),
          disabled: disabled || policy.pending,
          onChange: (enabled: boolean) => policy.set(provider.extension, enabled),
        },
      };
    });
  const name = title ?? t("providers");
  return (
    <>
      {policy.error !== null && <Callout tone="fail">{policy.error}</Callout>}
      <FormSection
        id={id}
        title={name}
        {...(description === undefined ? {} : { description })}
        flush
      >
        <ProviderList
          label={name}
          rows={[...rows, ...after]}
          empty={{
            text: emptyText ?? t("empty"),
            action: emptyAction ?? (
              <LinkButton href="/admin/plugins/extensions">{entry("extensions")}</LinkButton>
            ),
          }}
        />
      </FormSection>
    </>
  );
}

/**
 * The provider section while its reads load (the provider list's own loading rows) or after one
 * failed (the Callout with retry in the section).
 */
export function ProviderReadState({
  reads,
  id = "providers",
  title,
}: {
  reads: readonly { kind: string; retry?: () => void }[];
  id?: string;
  title?: string;
}) {
  const t = useTranslations("platformCapability");
  const common = useTranslations("common");
  const problem = reads.find((read) => read.kind === "error" || read.kind === "notFound");
  const name = title ?? t("providers");
  return problem === undefined ? (
    <FormSection id={id} title={name} loading={{ providers: LOADING_PROVIDERS }} />
  ) : (
    <FormSection id={id} title={name}>
      <Callout
        tone="fail"
        {...(problem.retry === undefined
          ? {}
          : { action: { label: common("retry"), onSelect: problem.retry } })}
      >
        {t("loadFailed")}
      </Callout>
    </FormSection>
  );
}
