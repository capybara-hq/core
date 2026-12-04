import type { NewRevisionGrant, PublisherIdentity } from "../extensions/revision-grants.js";
import {
  isOfficialCertificate,
  type PublisherCertificate,
  type VerifiedPublisher,
} from "../packages/official-publisher.js";
import { canonicalJson } from "../tools/canonical-json.js";

/**
 * Publisher evidence for review and continuity (extension permission model spec, "Review, updates
 * and provenance" step 5; plan task 1.2e). Pure. The signatures are verified by
 * `packages/official-publisher.ts` (`verifyPublisher`, any GitHub Actions publisher;
 * `verifyOfficialPublisher`, the official repository); here the signed identity is normalized
 * and the evidence of one revision is classified:
 * - `verified`: both attestations verified; the normalized identity is recorded on the grant and
 *   continuity requires it unchanged;
 * - `pin_only`: the official marketplace under the `pin-only` policy, an exact digest without
 *   attestation: valid integrity, no verified-publisher continuity;
 * - `none`: no or unverifiable attestation outside the official marketplace;
 * - refused: a byte-integrity mismatch always, and an official marketplace revision without proof
 *   under the default `require` policy.
 * Publisher identity confers no permission: it only lets an approved grant continue.
 */

export type PublisherEvidence = NewRevisionGrant["publisher"];

/** `https://Host/Path/` → `https://host/Path` without a trailing slash; other strings trimmed. */
function normalizeUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

/**
 * A repository URL: `git+`, `.git` and a trailing slash dropped; on GitHub the owner and name are
 * lowercased (GitHub treats them case-insensitively).
 */
function normalizeRepository(value: string): string {
  const url = normalizeUrl(
    value
      .trim()
      .replace(/^git\+/, "")
      .replace(/\.git$/, ""),
  );
  return url.startsWith("https://github.com/") ? url.toLowerCase() : url;
}

/** A workflow path relative to the repository root. */
const normalizeWorkflow = (value: string) => value.trim().replace(/^(?:\.\/|\/)+/, "");

/**
 * The normalized identity of a signing certificate: the issuer and repository URLs canonical, the
 * subject rebuilt from the normalized repository, workflow and ref (so case or `.git` variants of
 * one repository compare equal), and the stable repository and owner ids kept.
 */
export function normalizePublisherIdentity(certificate: PublisherCertificate): PublisherIdentity {
  const repository = normalizeRepository(certificate.repository);
  const workflow = normalizeWorkflow(certificate.workflow);
  const ref = certificate.ref.trim();
  return {
    issuer: normalizeUrl(certificate.issuer),
    identity: `${repository}/${workflow}@${ref}`,
    repository,
    repositoryId: certificate.repositoryId.trim(),
    ownerId: certificate.ownerId.trim(),
    workflow,
    ref,
  };
}

/** Two verified identities name the same publisher (exact after normalization). */
export function samePublisher(a: PublisherIdentity, b: PublisherIdentity): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export type PublisherEvidenceOutcome =
  | { outcome: "accepted"; publisher: PublisherEvidence; evidenceDigest?: string }
  | { outcome: "refused"; reason: string };

/**
 * The publisher evidence of one revision:
 * - `integrity`: whether the bytes matched the recorded digest; a mismatch always refuses;
 * - `attestation`: the verification result, or `undefined` when no attestation was read (offline,
 *   or the registry has none);
 * - `official`: the revision comes from the built-in official marketplace, with its
 *   `officialPublisherProof` policy.
 */
export function classifyPublisherEvidence(input: {
  integrity: "match" | "mismatch";
  attestation?: { ok: true; verified: VerifiedPublisher } | { ok: false; reason: string };
  official?: { policy: "require" | "pin-only" };
}): PublisherEvidenceOutcome {
  if (input.integrity === "mismatch") {
    return { outcome: "refused", reason: "the package bytes do not match the recorded digest" };
  }
  if (input.attestation?.ok) {
    if (
      input.official?.policy === "require" &&
      !isOfficialCertificate(input.attestation.verified.certificate)
    ) {
      return {
        outcome: "refused",
        reason: "an official marketplace revision must be signed by the official release workflow",
      };
    }
    return {
      outcome: "accepted",
      publisher: {
        evidence: "verified",
        identity: normalizePublisherIdentity(input.attestation.verified.certificate),
      },
      evidenceDigest: input.attestation.verified.evidenceDigest,
    };
  }
  if (input.official?.policy === "require") {
    const why = input.attestation ? `: ${input.attestation.reason}` : "";
    return {
      outcome: "refused",
      reason: `an official marketplace revision needs verified publisher proof${why}`,
    };
  }
  if (input.official?.policy === "pin-only") {
    return { outcome: "accepted", publisher: { evidence: "pin_only" } };
  }
  return { outcome: "accepted", publisher: { evidence: "none" } };
}
