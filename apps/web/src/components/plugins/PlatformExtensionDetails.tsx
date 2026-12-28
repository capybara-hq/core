"use client";

import {
  Disclosure,
  formatDateTime,
  formatRelative,
  ItemList,
  ItemListItem,
  Stack,
  Text,
  TextLink,
  useNow,
  useTimeZone,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { AdminExtension, ExtensionReplica } from "../../lib/admin-extensions";
import { PermissionReview } from "../PermissionReview";
import { PermissionSummary } from "../PermissionSummary";
import { PENDING_STATUS, packageHref, REPLICA_STATUS } from "./platform-extension-helpers";

/** A reason code mapped to its words (a code without words shows as it is). */
function useReasonText(): (code: string | null) => string | null {
  const t = useTranslations("admin.extensions");
  return (code) => {
    if (code === null || code === "") return null;
    return t.has(`detail.replicaReason.${code}`) ? t(`detail.replicaReason.${code}`) : code;
  };
}

function packageGrantLabel(
  grant: { version: string } | "waiting",
  approval: boolean,
  tx: ReturnType<typeof useTranslations<"extensionPage">>,
  t: ReturnType<typeof useTranslations<"admin.extensions.approve">>,
): string {
  if (grant !== "waiting") return tx("runsUnder", { version: versionLabel(grant.version) });
  return approval ? t("pendingShort") : t("notApproved");
}

function deploymentGrantLabel(
  grant: { version: string } | "waiting" | null,
  approval: boolean,
  tx: ReturnType<typeof useTranslations<"extensionPage">>,
  t: ReturnType<typeof useTranslations<"admin.extensions.approve">>,
): string {
  if (approval) return t("pendingShort");
  if (grant !== null && grant !== "waiting") {
    return tx("runsUnder", { version: versionLabel(grant.version) });
  }
  return t("notApproved");
}

/**
 * The permissions fact. An extension with a plugin package says the grant it runs under and links
 * to the package's Permissions tab (spec §4: the declared permissions belong to the package
 * revision); a deployment extension without one shows its serving grant and the folded review.
 */
export function PermissionsFact({
  extension: p,
  approval,
  grant,
  packageId,
}: {
  extension: AdminExtension;
  approval: boolean;
  /**
   * From the permission inventory: the approved revision the platform runs, `waiting` when none is
   * approved yet, null while it is read or when the extension has no entry (no line then).
   */
  grant: { version: string } | "waiting" | null;
  /** Its plugin package; null for a deployment extension. */
  packageId: string | null;
}) {
  const tx = useTranslations("extensionPage");
  const t = useTranslations("admin.extensions.approve");
  const te = useTranslations("plugins.extensionTab.details");
  if (packageId !== null) {
    return (
      <Stack gap={4}>
        {grant !== null && (
          <Text tone={grant === "waiting" && approval ? "warn" : "muted"}>
            {packageGrantLabel(grant, approval, tx, t)}
          </Text>
        )}
        <Text>
          <TextLink href={packageHref(packageId, "permissions")}>
            {tx("packagePermissions")}
          </TextLink>
        </Text>
      </Stack>
    );
  }
  return (
    <Stack gap={4}>
      {(approval || grant !== null) && (
        <Text tone={approval ? "warn" : "muted"}>
          {deploymentGrantLabel(grant, approval, tx, t)}
        </Text>
      )}
      {p.permissions.length === 0 ? (
        <Text tone="muted">{te("permissionsNone")}</Text>
      ) : (
        !approval && (
          <PermissionSummary groups={p.permissions} sensitive={p.sensitive}>
            <PermissionReview
              plugin={p.name}
              groups={p.permissions}
              added={p.addedItems}
              removed={p.removed}
              warnings={p.warnings}
              {...(p.client != null && { clientFiles: p.client.files })}
            />
          </PermissionSummary>
        )
      )}
    </Stack>
  );
}

/**
 * The replicas as a list in a `Disclosure` (spec §5): each replica's state word, then its reason,
 * the version it runs when they differ (and the one it still serves) and its heartbeat; a failed
 * replica's raw text one click away. Open only when a replica failed, waits or runs another
 * version (decision 5).
 */
export function Replicas({ extension: p }: { extension: AdminExtension }) {
  const t = useTranslations("admin.extensions");
  const reasonText = useReasonText();
  const replicaWord = (r: ExtensionReplica): string => {
    if (r.state === "pending") {
      const status = r.reason === null ? undefined : PENDING_STATUS.get(r.reason);
      return status !== undefined ? t(`status.${status}`) : t("detail.replicaPending");
    }
    const status = REPLICA_STATUS.get(r.state);
    return status !== undefined ? t(`status.${status}`) : r.state;
  };
  const servingIssue =
    p.desired?.state !== "disabled" && p.serving !== "serving" ? p.serving : undefined;
  if (p.replicas.length === 0 && servingIssue === undefined) return null;
  const versionsDiffer = p.replicas.some(
    (r) => r.version !== p.version || Boolean(r.servingVersion),
  );
  const trouble =
    versionsDiffer || p.replicas.some((r) => r.state === "failed" || r.state === "pending");
  return (
    <Disclosure
      summary={t("detail.replicasTitle")}
      defaultOpen={trouble || servingIssue !== undefined}
    >
      {servingIssue !== undefined && <Text tone="warn">{t(`detail.serving.${servingIssue}`)}</Text>}
      <ItemList label={t("detail.replicasTitle")}>
        {p.replicas.map((r) => {
          const reason = reasonText(r.reason);
          return (
            <ItemListItem
              key={r.replicaId}
              title={r.replicaId}
              marks={
                <Text variant="small" tone={r.state === "failed" ? "fail" : "muted"}>
                  {replicaWord(r)}
                </Text>
              }
              invalid={r.state === "failed"}
              meta={[
                ...(reason !== null
                  ? [
                      <Text key="reason" variant="small" tone="muted">
                        {reason}
                      </Text>,
                    ]
                  : []),
                ...(versionsDiffer
                  ? [
                      <Text key="version" variant="small" tone="muted">
                        {versionLabel(r.version)}
                        {r.servingVersion
                          ? ` · ${t("detail.stillServing", { version: versionLabel(r.servingVersion) })}`
                          : ""}
                      </Text>,
                    ]
                  : []),
                <Text key="heartbeat" variant="small" tone="muted">
                  {t("detail.heartbeat")} <RelativeTime value={r.heartbeatAt} />
                </Text>,
              ]}
            >
              {/* The raw text, one click away (never inline, spec §6.24) */}
              {r.detail !== null && r.detail !== "" ? (
                <Disclosure summary={t("detail.rawDetail")}>
                  <Text variant="small" tone="muted" pre>
                    {r.detail}
                  </Text>
                </Disclosure>
              ) : undefined}
            </ItemListItem>
          );
        })}
      </ItemList>
    </Disclosure>
  );
}

/** A heartbeat as a relative time, the full date and time on hover. */
function RelativeTime({ value }: { value: string }) {
  const locale = useLocale();
  const now = useNow();
  const timeZone = useTimeZone();
  return (
    <Text variant="small" tone="muted" title={formatDateTime(value, "full", timeZone)}>
      {formatRelative(value, locale, now)}
    </Text>
  );
}

/**
 * The interfaces the loaded extension declared that the platform left out (UI slots spec §3.2),
 * each with its reason. Drawn only when there are some.
 */
export function UiDropped({ dropped }: { dropped: AdminExtension["uiDropped"] | undefined }) {
  const t = useTranslations("admin.extensions.uiDropped");
  if (dropped === undefined || dropped.length === 0) return null;
  return (
    <Stack gap={8}>
      <Text variant="small" tone="muted">
        {t("title")}
      </Text>
      <Text variant="prose">{t("description")}</Text>
      <ItemList
        label={t("title")}
        rows={dropped.map((d) => ({
          id: `${d.id}/${d.ref}`,
          title: d.id,
          code: d.ref,
          meta: d.reason === "unknown-slot" ? t("unknownSlot") : t("unsupportedVersion"),
        }))}
      />
    </Stack>
  );
}
