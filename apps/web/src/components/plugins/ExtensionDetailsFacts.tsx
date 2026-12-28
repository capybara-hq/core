"use client";

import { FormSection, KeyValue, Stack } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { OrgExtension } from "../../lib/extensions";
import { PermissionReview } from "../PermissionReview";
import { PermissionSummary } from "../PermissionSummary";

/**
 * The extension's facts under its controls, a `FormSection` like the tab's other sections (one
 * section kind per tab, multi-capability extension pages spec §5): capabilities in the reader's
 * words, the permissions folded into one line that opens the full blocks, and where it is available.
 */
export function ExtensionDetailsFacts({
  capabilities,
  availability,
  version,
  name,
  permissions,
  permissionsView,
  facts = [],
  children,
}: {
  capabilities: string[];
  /** Where it is available (the org's view; the platform's facts say where it comes from). */
  availability?: string;
  /** The organization view shows the version here, the platform in its status section. */
  version?: string;
  /** The extension's id (mono), when its display name is shown elsewhere. */
  name: string;
  /** Left out where the viewer may not read them. */
  permissions?: Pick<OrgExtension, "plugin" | "permissions" | "client">;
  /** The permissions fact drawn by the caller (the platform's, with its approval). */
  permissionsView?: ReactNode;
  /** More facts after the permissions (the platform's source, desired state, package digest). */
  facts?: { k: string; v: ReactNode; mono?: boolean }[];
  /** Blocks under the facts, unboxed (the platform's UI left out and client code lists). */
  children?: ReactNode;
}) {
  // Extra platform facts can include the five-character database login label.
  const chineseWidth = facts.some(({ k }) => k.length > 4) ? "10ch" : "8ch";
  const keyWidth = useLocale() === "zh" ? chineseWidth : "14ch";
  const t = useTranslations("plugins.extensionTab.details");
  const capabilityList = capabilities.length > 0 ? capabilities.join(" · ") : "—";
  const groups = permissions?.permissions ?? [];
  return (
    <FormSection id="extension-details" title={t("title")}>
      <Stack gap={16}>
        <KeyValue
          wrap
          keyWidth={keyWidth}
          rows={[
            { k: t("capabilities"), v: capabilityList },
            ...(permissions !== undefined
              ? [
                  {
                    k: t("permissions"),
                    v:
                      groups.length === 0 ? (
                        t("permissionsNone")
                      ) : (
                        <PermissionSummary groups={groups}>
                          <PermissionReview
                            plugin={permissions.plugin}
                            groups={groups}
                            {...(permissions.client != null && {
                              clientFiles: permissions.client.files,
                            })}
                          />
                        </PermissionSummary>
                      ),
                  },
                ]
              : []),
            ...(permissionsView !== undefined ? [{ k: t("permissions"), v: permissionsView }] : []),
            ...facts,
            ...(availability !== undefined ? [{ k: t("availability"), v: availability }] : []),
            { k: t("name"), v: name, mono: true },
            ...(version !== undefined ? [{ k: t("version"), v: version, mono: true }] : []),
          ]}
        />
        {children}
      </Stack>
    </FormSection>
  );
}
