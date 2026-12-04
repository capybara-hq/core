import type { NewRevisionGrant, PublisherIdentity } from "../extensions/revision-grants.js";
import {
  OFFICIAL_PUBLISHER_CERTIFICATE,
  officialPublisherProblem,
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
 * The ref class continuity compares: a branch exactly, every release tag as one class (a publisher
 * releasing from tags signs each release with a new tag ref). Other refs are kept exactly.
 */
export function refClass(ref: string): string {
  const trimmed = ref.trim();
  return trimmed.startsWith("refs/tags/") ? "refs/tags/*" : trimmed;
}

/**
 * The normalized identity of a signing certificate: the issuer and repository URLs canonical, the
 * identity rebuilt from the normalized repository and workflow (so case or `.git` variants of one
 * repository compare equal), the stable repository and owner ids, and the ref class. The exact ref
 * and commit are evidence to display, not identity.
 */
export function normalizePublisherIdentity(certificate: PublisherCertificate): PublisherIdentity {
  const repository = normalizeRepository(certificate.repository);
  const workflow = normalizeWorkflow(certificate.workflow);
  return {
    issuer: normalizeUrl(certificate.issuer),
    identity: `${repository}/${workflow}`,
    repository,
    repositoryId: certificate.repositoryId.trim(),
    ownerId: certificate.ownerId.trim(),
    workflow,
    refClass: refClass(certificate.ref),
  };
}

/** Two verified identities name the same publisher (exact after normalization). */
export function samePublisher(a: PublisherIdentity, b: PublisherIdentity): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** What the review shows about a verified signature besides the identity: the exact build. */
export interface SignatureDisplay {
  ref: string;
  commit: string;
}

export type PublisherEvidenceOutcome =
  | {
      outcome: "accepted";
      publisher: PublisherEvidence;
      evidenceDigest?: string;
      signature?: SignatureDisplay;
      /** A verified signature that is not the identity this source requires, shown, not anchored. */
      foreignIdentity?: PublisherIdentity;
    }
  | { outcome: "refused"; reason: string };

/** The normalized identity an official publisher proof establishes. */
export function officialPublisherIdentity(): PublisherIdentity {
  return normalizePublisherIdentity({ ...OFFICIAL_PUBLISHER_CERTIFICATE, commit: "" });
}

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
    const { certificate, evidenceDigest } = input.attestation.verified;
    const identity = normalizePublisherIdentity(certificate);
    const problem = input.official
      ? officialPublisherProblem(input.attestation.verified)
      : undefined;
    if (input.official && problem !== undefined) {
      // an official revision signed by anyone else never anchors continuity
      if (input.official.policy === "require") {
        return {
          outcome: "refused",
          reason: `an official marketplace revision needs official proof: ${problem}`,
        };
      }
      return {
        outcome: "accepted",
        publisher: { evidence: "pin_only" },
        foreignIdentity: identity,
      };
    }
    return {
      outcome: "accepted",
      publisher: { evidence: "verified", identity },
      evidenceDigest,
      signature: { ref: certificate.ref, commit: certificate.commit },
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
