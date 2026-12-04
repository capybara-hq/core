import { createHash } from "node:crypto";
import { OFFICIAL_MARKETPLACE_ID } from "../../catalog/publisher-policy.js";
import type { ExtensionBlobs } from "../blobs.js";
import type { LoadedBootstrapManifest } from "../bootstrap-extra.js";
import type { DesiredExtension } from "../installs.js";
import { isTrustedPublisherRevision } from "./admission.js";

export type ExtensionTier = "trusted" | "isolated" | "refused";

export const PUBLISHER_PROOF_MISSING =
  "Publisher proof missing for this revision; upgrade it from the official marketplace";

/**
 * The status detail and the log's action for {@link publisherProofMissing}. Under pin-only an
 * upgrade records no proof either, so it is not advised there.
 */
export function publisherProofRefusal(mode: "require" | "pin-only"): {
  detail: string;
  action: string;
} {
  return mode === "pin-only"
    ? {
        detail: "Publisher proof missing for this revision; pin-only admission records none",
        action:
          "Upgrades under pin-only record no proof either. Switch official publisher proof to require so the kernel verifies this revision, or keep it refused until the pin-only revision review admits it.",
      }
    : {
        detail: PUBLISHER_PROOF_MISSING,
        action:
          "The kernel rechecks the publisher attestations of this revision automatically (job extension-publisher-proof-recheck). If it stays refused, upgrade it from the official marketplace.",
      };
}

/**
 * An official-marketplace revision imported before the kernel recorded publisher proofs: the
 * `extension-publisher-proof-recheck` worker job verifies and records it, or it stays refused.
 */
export function publisherProofMissing(extension: DesiredExtension): boolean {
  const evidence = extension.catalogEvidence;
  return (
    extension.source === "catalog" &&
    (extension.marketplaceId ?? evidence?.marketplaceId) === OFFICIAL_MARKETPLACE_ID &&
    evidence?.source === "marketplace" &&
    evidence.proof == null
  );
}

/** Source, reviewed package revision and integrity jointly determine admission, never the plugin name. */
export async function installedExtensionTier(
  extension: DesiredExtension,
  builtin: () => Promise<LoadedBootstrapManifest>,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
): Promise<ExtensionTier> {
  if (extension.source === "bootstrap") {
    const manifest = await builtin();
    const extra = new Set(manifest.extra?.plugins);
    const pin = manifest.plugins.find(
      (entry) => entry.name === extension.name && !extra.has(entry.name),
    );
    if (pin) {
      if (pin.version !== extension.version || pin.source === "git") return "refused";
      if (!verifyBytes) return "trusted";
      const bytes = await blobs.get(extension.sha256);
      return `sha512-${createHash("sha512").update(bytes).digest("base64")}` === pin.integrity
        ? "trusted"
        : "refused";
    }
    return "isolated";
  }
  const evidence = extension.catalogEvidence;
  const marketplace = extension.marketplaceId ?? evidence?.marketplaceId;
  if (extension.source !== "catalog" || marketplace !== OFFICIAL_MARKETPLACE_ID) {
    return "isolated";
  }
  if (
    !evidence ||
    evidence.source !== "marketplace" ||
    evidence.version !== extension.version ||
    !evidence.npmName ||
    !evidence.integrity ||
    !isTrustedPublisherRevision(evidence.proof, {
      name: evidence.npmName,
      version: evidence.version,
      integrity: evidence.integrity,
    })
  ) {
    return "refused";
  }
  if (!verifyBytes) return "trusted";
  const bytes = await blobs.get(extension.sha256);
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}` === evidence.integrity
    ? "trusted"
    : "refused";
}
