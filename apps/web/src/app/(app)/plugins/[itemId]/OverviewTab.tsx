"use client";

import {
  Button,
  FormSection,
  KeyValue,
  Stack,
  SwitchField,
  Text,
  TextLink,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useOwnerLabel } from "../../../../components/CatalogParts";
import { FormError } from "../../../../components/form-error";
import { PluginInstallsSection } from "../../../../components/PluginInstallCards";
import { usePluginActions } from "../../../../components/PluginSwitch";
import {
  type PluginStatus,
  PluginStatusText,
  usePluginStatus,
} from "../../../../components/plugins/PluginStatus";
import { useRouter } from "../../../../i18n/navigation";
import {
  displayNameOf,
  type OrgCatalogDetail,
  type OrgCatalogItem,
  ownedBy,
  setOwnedShareable,
} from "../../../../lib/catalog";
import type { OrgExtension } from "../../../../lib/extensions";
import { extensionHref } from "../../../../lib/plugin-surface";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { useErrorMessage } from "../../../../lib/use-error-message";
import { OrgConnectorsSection } from "./OrgConnectorsSection";

function renderExtensionLink({
  linked,
  statusLink,
  status,
  itemName,
  own,
  openLabel,
  sharedLabel,
}: {
  linked: OrgExtension | undefined;
  statusLink: boolean;
  status: PluginStatus;
  itemName: string;
  own: OrgExtension | undefined;
  openLabel: string;
  sharedLabel: string;
}): ReactNode {
  if (linked === undefined) return null;
  if (statusLink) return <PluginStatusText status={status} name={itemName} />;
  return (
    <Text>
      <TextLink href={extensionHref(linked)}>
        {own !== undefined ? openLabel : sharedLabel}
      </TextLink>
    </Text>
  );
}

/**
 * Overview tab: all `FormSection`s (one section kind per tab): plugin status with the link to the
 * extension page, details, this org's installs (org admins), and the connectors made from its
 * templates.
 */
export function Overview({
  orgId,
  detail,
  admin,
  own,
  linked,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  admin: boolean;
  /** Its own extension, when it is the extension's canonical plugin. */
  own: OrgExtension | undefined;
  /** The extension page it links to: its own, or one several plugins ship (kernel `sourceItemIds`). */
  linked: OrgExtension | undefined;
}) {
  const t = useTranslations("catalog.org");
  const tp = useTranslations("plugins");
  const tx = useTranslations("extensionPage");
  const statusOf = usePluginStatus();
  const ownerLabel = useOwnerLabel(orgId);
  const item = detail.item;
  const status = statusOf(item, own);
  // Its extension is configured (and read) on its own page
  const statusLink = admin && linked !== undefined && status.href === extensionHref(linked);
  const extensionLink = renderExtensionLink({
    linked,
    statusLink,
    status,
    itemName: item.name,
    own,
    openLabel: tx("open"),
    sharedLabel: tp("details.sharedExtension"),
  });
  const next = (
    <>
      {item.setup === "pending" && !status.settingUp && (
        <Text tone="muted">{tp("status.settingUp")}</Text>
      )}
      {extensionLink}
    </>
  );
  return (
    <Stack gap={24}>
      {admin ? (
        <BundleSection orgId={orgId} item={item} status={statusLink ? undefined : status}>
          {next}
        </BundleSection>
      ) : (
        <MemberStatusSection item={item} status={status}>
          {next}
        </MemberStatusSection>
      )}
      <FormSection id="plugin-details" title={tp("details.title")}>
        <KeyValue
          keyWidth="10ch"
          rows={[
            { k: t("detail.fields.publisher"), v: item.publisher || "—" },
            { k: t("detail.fields.owner"), v: ownerLabel(item.owner) },
          ]}
        />
      </FormSection>
      {admin && <PluginInstallsSection orgId={orgId} itemId={item.id} />}
      <OrgConnectorsSection orgId={orgId} itemId={item.id} admin={admin} />
    </Stack>
  );
}

/**
 * A member's plugin status section: the plugin's state in this org in words (no switch: org admins
 * manage it), a builtin plugin's line, a failed setup, and the link to the extension page
 * (`children`).
 */
function MemberStatusSection({
  item,
  status,
  children,
}: {
  item: OrgCatalogItem;
  status: PluginStatus;
  children: ReactNode;
}) {
  const t = useTranslations("plugins");
  return (
    // No description: the plugin's switch is the org admins' (what switching does is theirs)
    <FormSection id="plugin-status" title={t("bundle.title")}>
      <Stack gap={12}>
        {item.setup !== "install_failed" && <Text tone={status.tone}>{status.label}</Text>}
        {item.builtin && (
          <Text variant="prose" tone="muted">
            {t("bundle.locked")}
          </Text>
        )}
        {item.setup === "install_failed" && (
          <Text variant="prose" tone="fail" icon="circle-x">
            {t("bundle.setupFailed")}
          </Text>
        )}
        <Text variant="prose" tone="muted">
          {t("bundle.memberReadOnly")}
        </Text>
        {children}
      </Stack>
    </FormSection>
  );
}

/**
 * An org admin's plugin status section: the plugin's own switch (the bundle: switching it on
 * installs the plugin in the org, through the review page when it asks for one; off opens the
 * uninstall preview), its state lines (built in and locked, setup failed, a pending request, not
 * offered with Request), the link to the extension page (`children`) and, for the org's own
 * upload, the Shareable switch.
 */
function BundleSection({
  orgId,
  item,
  status,
  children,
}: {
  orgId: string;
  item: OrgCatalogItem;
  status: PluginStatus | undefined;
  children: ReactNode;
}) {
  const t = useTranslations("plugins");
  const locale = useLocale();
  const router = useRouter();
  const { actionsOf, dialog, error, busy } = usePluginActions({ orgId, admin: true });
  const actions = actionsOf(item);
  const enable = actions.find((a) => a.id === "enable");
  const disable = actions.find((a) => a.id === "disable");
  const request = actions.find((a) => a.id === "request");
  const on = item.state === "on" || (item.state === "needs_config" && item.installed !== null);
  const canSwitch = on ? disable !== undefined : enable !== undefined;
  const change = (next: boolean) => {
    const a = next ? enable : disable;
    if (a?.href !== undefined) router.push(a.href);
    else a?.onSelect?.();
  };
  const lines: { text: string; tone: "muted" | "warn" | "fail" }[] = [
    ...(item.builtin ? [{ text: t("bundle.locked"), tone: "muted" as const }] : []),
    // On, not built in, and still not switchable here: the platform keeps it on for the org
    ...(!item.builtin && on && disable === undefined && item.request === null
      ? [{ text: t("bundle.lockedByPlatform"), tone: "muted" as const }]
      : []),
    ...(item.setup === "install_failed"
      ? [
          { text: t("bundle.setupFailed"), tone: "fail" as const },
          { text: t("bundle.setupFailedNext"), tone: "muted" as const },
        ]
      : []),
  ];
  return (
    <FormSection id="plugin-status" title={t("bundle.title")} description={t("bundle.description")}>
      <Stack gap={12}>
        {error !== undefined && <FormError message={error.message} extra={error.extra} />}
        <SwitchField
          label={t("bundle.switchLabel", { name: displayNameOf(item, locale) })}
          checked={on}
          disabled={!canSwitch || busy}
          onChange={change}
        />
        {status !== undefined &&
          !status.locked &&
          !status.enabled &&
          item.setup !== "install_failed" && <Text tone={status.tone}>{status.label}</Text>}
        {lines.map((l) => (
          <Text
            key={l.text}
            variant="prose"
            tone={l.tone}
            {...(l.tone === "fail" ? { icon: "circle-x" as const } : {})}
          >
            {l.text}
          </Text>
        ))}
        {request?.onSelect !== undefined && (
          <Stack direction="row">
            <Button loading={request.loading === true} onClick={request.onSelect}>
              {request.label}
            </Button>
          </Stack>
        )}
        {children}
        {ownedBy(item, orgId) && <Shareable orgId={orgId} item={item} />}
      </Stack>
      {dialog}
    </FormSection>
  );
}

/**
 * The org's own plugin (spec §14, P3-17 to P3-19): the Shareable switch with its help text, inside
 * the plugin's switch section (its Delete, which opens OwnedItemDeleteDialog with the preview, is
 * the header's More menu item).
 */
function Shareable({ orgId, item }: { orgId: string; item: OrgCatalogItem }) {
  const t = useTranslations("plugins");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string>();
  const name = displayNameOf(item, locale);
  // Shareable is copied to the plugin's components (P3-2): the plugin and its components read again
  const share = useAppMutation({
    fn: (shareable: boolean) => setOwnedShareable(orgId, item.id, shareable),
    invalidates: () => [
      keys.org(orgId).catalog(),
      keys.org(orgId).catalogItemsAll(),
      keys.org(orgId).componentsAll(),
    ],
  });
  const toggle = async (next: boolean) => {
    setError(undefined);
    try {
      await share.mutateAsync(next);
      toast.success(next ? t("toast.shareOn", { name }) : t("toast.shareOff", { name }));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <Stack gap={8}>
      <SwitchField
        label={t("owned.shareable")}
        checked={item.shareable}
        onChange={(next) => void toggle(next)}
        disabled={share.isPending}
      />
      <Text variant="prose" tone="muted">
        {t("owned.shareableHelp")}
      </Text>
      {error !== undefined && <FormError message={error} />}
    </Stack>
  );
}
