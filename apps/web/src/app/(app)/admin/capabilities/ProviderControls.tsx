"use client";

import {
  Badge,
  Callout,
  FormSection,
  ItemList,
  ItemListItem,
  LinkButton,
  Switch,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactElement, ReactNode } from "react";
import type { AdminExtension } from "../../../../lib/admin-extensions";
import {
  type CapabilityProviderView,
  type PlatformCapabilityPoint,
  setCapabilityProvider,
} from "../../../../lib/capability-policy";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import { adminExtensionHref } from "../../../../lib/plugin-surface";
import { platformCapabilityChangeKeys } from "../../../../lib/query/capability-admin";
import { useAppMutation } from "../../../../lib/query/mutation";
import { useErrorMessage } from "../../../../lib/use-error-message";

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

function ProviderControl({
  name,
  enabled,
  pending,
  set,
}: {
  name: string;
  enabled: boolean;
  pending: boolean;
  set(enabled: boolean): void;
}) {
  const t = useTranslations("platformCapability");
  return (
    <Switch
      label={t("providerToggle", { name })}
      checked={enabled}
      disabled={pending}
      onChange={set}
    />
  );
}

function providerStatusKey(provider: CapabilityProviderView) {
  return !provider.enabled ? "paused" : provider.effective ? "available" : "unavailable";
}

export function ProvidersSection({
  point,
  providers,
  extensions,
  orgId,
  details,
  emptyAction,
  disabled = false,
}: {
  point: PlatformCapabilityPoint;
  providers: readonly CapabilityProviderView[];
  extensions: readonly Pick<AdminExtension, "name" | "displayName" | "icon">[];
  orgId: string | null;
  details?(provider: CapabilityProviderView, label: string): ReactNode;
  emptyAction?: ReactElement;
  disabled?: boolean;
}) {
  const t = useTranslations("platformCapability");
  const entry = useTranslations("capabilityEntry");
  const locale = labelLocale(useLocale());
  const policy = useProviderPolicy(point, orgId);
  const byName = new Map(extensions.map((extension) => [extension.name, extension]));
  const rows = providers
    .map((provider) => {
      const extension = byName.get(provider.extension);
      return {
        provider,
        extension,
        label: extensionLabel(extension ?? { name: provider.extension }, locale),
      };
    })
    .sort(
      (a, b) =>
        a.label.localeCompare(b.label, locale) ||
        a.provider.extension.localeCompare(b.provider.extension, "en"),
    );
  return (
    <FormSection id="providers" title={t("providers")}>
      {policy.error !== null && <Callout tone="fail">{policy.error}</Callout>}
      <ItemList
        label={t("providers")}
        empty={{
          text: t("empty"),
          action: emptyAction ?? (
            <LinkButton href="/admin/plugins/extensions">{entry("extensions")}</LinkButton>
          ),
        }}
      >
        {rows.map(({ provider, extension, label }) => (
          <ItemListItem
            key={provider.extension}
            title={label}
            mark={{ text: label, image: extension?.icon ?? null }}
            href={adminExtensionHref({ name: provider.extension })}
            marks={
              <Badge tone={provider.effective ? "accent" : "default"}>
                {t(providerStatusKey(provider))}
              </Badge>
            }
            actions={
              <ProviderControl
                name={label}
                enabled={provider.enabled}
                pending={disabled || policy.pending}
                set={(enabled) => policy.set(provider.extension, enabled)}
              />
            }
          >
            {details?.(provider, label)}
          </ItemListItem>
        ))}
      </ItemList>
    </FormSection>
  );
}
