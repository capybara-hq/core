"use client";

import { Callout, versionLabel } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import {
  inventoryActionHref,
  needsRepublish,
  type PermissionInventoryEntry,
  pendingFullAccessRealms,
  reviewCandidate,
} from "../../../lib/admin-permission-inventory";

/**
 * The short line saying what a held-back revision needs (#1512), one line at 390:
 * full access to confirm (with its realms), permissions to review, or purposes missing (republish).
 */
export function usePendingRevisionText(): (entry: PermissionInventoryEntry) => string {
  const t = useTranslations("catalog.admin.permissionInventory.need");
  const realm = useTranslations("catalog.admin.permissionReview.realmAck");
  const locale = useLocale();
  return (entry) => {
    const candidate = reviewCandidate(entry);
    if (candidate) return candidate.unavailable ? t("packageUnavailable") : t("review");
    if (needsRepublish(entry)) {
      return t("republish", { count: entry.decision.missingPurposes.length });
    }
    const realms = pendingFullAccessRealms(entry);
    if (realms.length > 0) {
      return t("fullAccess", {
        realms: new Intl.ListFormat(locale, { type: "conjunction" }).format(
          realms.map((r) => realm(r)),
        ),
      });
    }
    if (entry.status === "awaiting_acknowledgement") return t("fullAccessAny");
    return t("review");
  };
}

/**
 * The extension page's notice for a revision the grant model holds back (#1512): a `warn` Callout
 * with "Confirm permissions" to the confirm page; a revision missing purposes gets a `fail` one
 * with no action (it cannot be confirmed until republished).
 */
export function PendingRevisionCallout({
  entry,
  undeclared = 0,
}: {
  entry: PermissionInventoryEntry;
  /**
   * Private endpoint aliases that list the plugin without its declaring them (#1536): admitted
   * in shadow mode only; the confirm page names each with its fix.
   */
  undeclared?: number;
}) {
  const t = useTranslations("catalog.admin.permissionInventory.need");
  const tp = useTranslations("catalog.admin.permissionReview.privateEndpoint");
  const text = usePendingRevisionText();
  const version = versionLabel(reviewCandidate(entry)?.version ?? entry.revision.version);
  const line = `${t("callout", { version, need: text(entry) })}${
    entry.approved !== null && !needsRepublish(entry)
      ? t("keepsRunning", { approved: versionLabel(entry.approved.version) })
      : ""
  }${undeclared > 0 ? ` ${tp("pendingUndeclared", { count: undeclared })}` : ""}`;
  if (needsRepublish(entry)) return <Callout tone="fail">{line}</Callout>;
  return (
    <Callout tone="warn" action={{ label: t("confirm"), href: inventoryActionHref(entry) }}>
      {line}
    </Callout>
  );
}
