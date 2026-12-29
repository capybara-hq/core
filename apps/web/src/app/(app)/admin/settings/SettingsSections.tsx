"use client";

import {
  Button,
  Field,
  FormSection,
  Input,
  ItemList,
  ItemListItem,
  RadioGroup,
  Stack,
  Switch,
  SwitchField,
  Text,
  Textarea,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  PERMISSION_PROFILES,
  PROFILE_KEY,
} from "../../../../components/conversation/PermissionPicker";
import {
  type AttributionField,
  attributionDefaults,
  type ClientExtensionsSetting,
  type DeploymentSettings,
  type PlatformAttributionView,
} from "../../../../lib/admin";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import {
  type DeviceNetworkMode,
  type DevicesNetworkView,
  lockedSource as startupLocked,
} from "../../../../lib/org-settings";
import type { PermissionProfile } from "../../../../lib/permissions";
import { useProductName } from "../../../../lib/product-name";
import { adminExtensionsQuery } from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import {
  type AttributionDraft,
  lockedSource,
  type NetworkDraft,
  type networkOf,
  type SharingDraft,
  type sharingOf,
} from "./settings-patch";

/**
 * External sharing (file sharing spec §8): the platform switch (off by default; orgs turn it on
 * only where it is allowed), the longest link expiry and the CDN origins a rendered HTML file may
 * load from. The switch and the maximum are read-only when the startup config sets them. Saved
 * with the ActionRow.
 */
export function SharingSection({
  saved,
  shown,
  onChange,
}: {
  saved: DeploymentSettings;
  shown: ReturnType<typeof sharingOf>;
  onChange(d: SharingDraft): void;
}) {
  const t = useTranslations("admin.settings.sharing");
  const tf = useTranslations("configForm");
  const ext = saved.externalSharing;
  const max = saved.shareMaxExpiryDays;
  const extLocked = ext === undefined ? null : lockedSource(ext.source);
  const maxLocked = max === undefined ? null : lockedSource(max.source);
  return (
    <FormSection id="sharing" title={t("title")} description={t("description")}>
      <Stack gap={12}>
        <Stack gap={4}>
          <SwitchField
            label={t("external")}
            checked={shown.external === "allow"}
            disabled={extLocked !== null}
            onChange={(on) => onChange({ external: on ? "allow" : "deny" })}
          />
          <Text variant="small" tone="muted">
            {extLocked === null
              ? t("externalHelp")
              : `${tf("readonly", { source: extLocked })} · sharing.external`}
          </Text>
        </Stack>
        <Field
          label={t("maxExpiryDays")}
          help={
            maxLocked === null
              ? t("maxExpiryHelp")
              : `${tf("readonly", { source: maxLocked })} · sharing.maxExpiryDays`
          }
          {...(shown.maxValid ? {} : { error: t("maxExpiryInvalid") })}
        >
          <Input
            type="number"
            min={1}
            max={365}
            value={shown.maxText}
            disabled={maxLocked !== null}
            onChange={(e) => onChange({ maxDays: e.target.value })}
          />
        </Field>
        <Field
          label={t("cdnAllowlist")}
          help={t("cdnHelp")}
          {...(shown.badOrigin === undefined
            ? {}
            : { error: t("invalidOrigin", { origin: shown.badOrigin }) })}
        >
          <Textarea
            code
            rows={6}
            value={shown.allowText}
            onChange={(e) => onChange({ allowlist: e.target.value })}
          />
        </Field>
      </Stack>
    </FormSection>
  );
}

function pluginClientHintKey(
  pluginOn: boolean,
  allEnabled: boolean,
): "pluginOffHint" | "pluginOnHint" | "pluginAllOffHint" {
  if (!pluginOn) return "pluginOffHint";
  if (allEnabled) return "pluginOnHint";
  return "pluginAllOffHint";
}

/**
 * Plugin UI code (client extensions spec §10.2): one switch for all client code, then one per
 * plugin with client code (the deployment's extensions with a client build, and any plugin still
 * listed as stopped); a plugin's switch off stops its client code alone, its server side keeps
 * running. With the switch for all off, no plugin row says it runs. Saved with the page's
 * ActionRow.
 */
export function ClientCodeSection({
  value,
  onChange,
}: {
  value: ClientExtensionsSetting;
  onChange(v: ClientExtensionsSetting): void;
}) {
  const t = useTranslations("admin.settings.clientCode");
  const lang = labelLocale(useLocale());
  const eq = adminExtensionsQuery();
  const extensions =
    useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) }).data?.extensions ?? [];
  const withClient = extensions.filter((e) => e.client != null);
  const plugins = [
    ...withClient.map((e) => ({ name: e.name, label: extensionLabel(e, lang) })),
    ...value.disabled
      .filter((n) => !withClient.some((e) => e.name === n))
      .map((n) => ({ name: n, label: n })),
  ];
  return (
    <FormSection id="client-code" flush title={t("title")} description={t("description")}>
      <ItemList label={t("title")} inset="flush">
        <ItemListItem
          title={t("all")}
          meta={t(value.enabled ? "allOnHint" : "allOffHint")}
          actions={
            <Switch
              label={t("all")}
              checked={value.enabled}
              onChange={(on) => onChange({ ...value, enabled: on })}
            />
          }
        />
        {plugins.map((p) => {
          const on = !value.disabled.includes(p.name);
          return (
            <ItemListItem
              key={p.name}
              title={p.label}
              {...(p.label !== p.name && { code: p.name })}
              // The kill switch off stops every plugin's code, whatever its own switch says.
              meta={t(pluginClientHintKey(on, value.enabled))}
              actions={
                <Switch
                  label={t("pluginLabel", { name: p.label })}
                  checked={on}
                  onChange={(next) =>
                    onChange({
                      ...value,
                      disabled: next
                        ? value.disabled.filter((n) => n !== p.name)
                        : [...value.disabled, p.name],
                    })
                  }
                />
              }
            />
          );
        })}
      </ItemList>
    </FormSection>
  );
}

export function AllowedProfilesSection({
  value,
  source,
  onChange,
}: {
  value: PermissionProfile[];
  source: NonNullable<DeploymentSettings["devicesAllowedProfiles"]>["source"];
  onChange(value: PermissionProfile[]): void;
}) {
  const t = useTranslations("admin.settings.allowedProfiles");
  const tp = useTranslations("chat.permission.profile");
  const tf = useTranslations("configForm");
  const fallback = useTranslations("admin.settings.deviceNetwork");
  const locked = startupLocked(source);
  return (
    <FormSection id="allowed-profiles" title={t("title")} description={t("description")}>
      <Stack gap={8}>
        {PERMISSION_PROFILES.map((profile) => (
          <SwitchField
            key={profile}
            label={tp(PROFILE_KEY[profile])}
            checked={value.includes(profile)}
            disabled={locked || profile === "request-approval"}
            onChange={(enabled) =>
              onChange(
                PERMISSION_PROFILES.filter((p) => (p === profile ? enabled : value.includes(p))),
              )
            }
          />
        ))}
        <Text variant="small" tone="muted">
          {locked
            ? `${tf("readonly", { source })} · devices.allowedProfiles`
            : fallback("source", { source: fallback(`sources.${source}`) })}
        </Text>
      </Stack>
    </FormSection>
  );
}

export function DeviceNetworkSection({
  pending,
  saved,
  value,
  onChange,
}: {
  pending: boolean;
  saved: DevicesNetworkView;
  value: ReturnType<typeof networkOf>;
  onChange(edit: NetworkDraft): void;
}) {
  const t = useTranslations("admin.settings.deviceNetwork");
  const source = (key: "mode" | "hosts") => {
    const label = t("sourceOf", { field: t(key), source: t(`sources.${saved.sources[key]}`) });
    return saved.locked[key] ? `${label} · devices.network.${key}` : label;
  };
  return (
    <FormSection id="device-network" title={t("title")} description={t("description")}>
      <Stack gap={8}>
        <Field label={t("mode")}>
          <RadioGroup
            label={t("mode")}
            variant="card"
            disabled={pending || saved.locked.mode}
            value={value.mode}
            onChange={(mode) => onChange({ mode: mode as DeviceNetworkMode })}
            options={(["open", "allowlist"] as const).map((mode) => ({
              value: mode,
              label: t(mode),
              description: t(`${mode}Hint`),
            }))}
          />
        </Field>
        <Text variant="small" tone="muted">
          {source("mode")}
        </Text>
        <Field
          label={t("hosts")}
          help={t("hostsHint")}
          {...(value.invalid && { error: t("invalid") })}
        >
          <Textarea
            code
            rows={6}
            disabled={pending || saved.locked.hosts}
            value={value.text}
            onChange={(e) => onChange({ text: e.target.value })}
          />
        </Field>
        <Text variant="small" tone="muted">
          {source("hosts")}
        </Text>
      </Stack>
    </FormSection>
  );
}

/**
 * Commit and PR attribution (spec 2026-11-14-agent-attribution): the trailer ending an agent-created
 * commit message, the line ending an agent-created pull-request body, and whether a pull request
 * also carries the conversation link (needs `http.publicUrl`, off by default). A field the startup
 * config sets is read-only with its source. The preview shows what a commit and a pull request end
 * with. The restore button puts the built-in values (for the platform name) back into the draft;
 * the page's ActionRow saves it.
 */
export function AttributionSection({
  saved,
  value,
  onChange,
}: {
  saved: PlatformAttributionView;
  value: Omit<PlatformAttributionView, "sources">;
  onChange(d: AttributionDraft): void;
}) {
  const t = useTranslations("admin.settings.attribution");
  const tf = useTranslations("configForm");
  const defaults = attributionDefaults(useProductName());
  const locked = (f: AttributionField) => lockedSource(saved.sources[f]);
  const lockedNote = (f: AttributionField) => {
    const source = locked(f);
    return source === null ? null : `${tf("readonly", { source })} · attribution.${f}`;
  };
  const off = t("off");
  return (
    <FormSection id="attribution" title={t("title")} description={t("description")}>
      <Stack gap={12}>
        <Field label={t("commitLabel")} help={lockedNote("commit") ?? t("commitHelp")}>
          <Input
            value={value.commit}
            maxLength={500}
            disabled={locked("commit") !== null}
            onChange={(e) => onChange({ commit: e.target.value })}
          />
        </Field>
        <Field label={t("prLabel")} help={lockedNote("pr") ?? t("prHelp")}>
          <Input
            value={value.pr}
            maxLength={500}
            disabled={locked("pr") !== null}
            onChange={(e) => onChange({ pr: e.target.value })}
          />
        </Field>
        <Stack gap={4}>
          <SwitchField
            label={t("sessionUrlLabel")}
            checked={value.sessionUrl}
            disabled={locked("sessionUrl") !== null}
            onChange={(next) => onChange({ sessionUrl: next })}
          />
          <Text variant="small" tone="muted">
            {lockedNote("sessionUrl") ?? t("sessionUrlHelp")}
          </Text>
        </Stack>
        <Stack gap={4}>
          <Text variant="small" tone="muted">
            {t("previewTitle")}
          </Text>
          <Text variant="small" tone="muted">
            {t("previewCommit")}
          </Text>
          <Text pre>{value.commit === "" ? off : value.commit}</Text>
          <Text variant="small" tone="muted">
            {t("previewPr")}
          </Text>
          <Text pre>{value.pr === "" ? off : value.pr}</Text>
        </Stack>
        <div>
          <Button
            variant="ghost"
            onClick={() => {
              // Only the fields this console may change: a field the startup config sets keeps its
              // read-only value (restoring it to the built-in default would show a value not in effect).
              const next: AttributionDraft = {};
              if (locked("commit") === null) next.commit = defaults.commit;
              if (locked("pr") === null) next.pr = defaults.pr;
              if (locked("sessionUrl") === null) next.sessionUrl = defaults.sessionUrl;
              onChange(next);
            }}
          >
            {t("restore")}
          </Button>
        </div>
      </Stack>
    </FormSection>
  );
}
