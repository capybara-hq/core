import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { bundleFromJSON } from "@sigstore/bundle";
import { PublicKey, TrustedRoot } from "@sigstore/protobuf-specs";
import { type SignedEntity, toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";
import { z } from "zod";
import { canonicalJson } from "../tools/canonical-json.js";
import type { NpmFetchConfig } from "./npm.js";
import npmPublishKeys from "./npm-publish-keys.json" with { type: "json" };
import {
  fetchNpmAttestations,
  fetchProvenanceWithBody,
  isTransientAttestationsFailure,
  PROVENANCE_TIMEOUT_MS,
  type Provenance,
  type ProvenanceResult,
  SLSA_PROVENANCE_V1,
  sha512Hex,
} from "./provenance.js";
import trustedRoot from "./sigstore-trusted-root.json" with { type: "json" };

const NPM_PUBLISH = "https://github.com/npm/attestation/tree/main/specs/publish/v0.1";
const REGISTRY = "https://registry.npmjs.org";
const REPOSITORY = "https://github.com/capybara-hq/plugins";
const REPOSITORY_ID = "1436732755";
const OWNER_ID = "343699164";
const WORKFLOW = ".github/workflows/release.yml";
const MAIN_REF = "refs/heads/main";
const WORKFLOW_IDENTITY = [REPOSITORY, "/", WORKFLOW, "@", MAIN_REF].join("");
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const BUILD_TYPE = "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1";
const POLICY_VERSION = 1;

// These two files are Sigstore production TUF targets: trusted_root.json and
// registry.npmjs.org/keys.json (publish keys only). Refresh them from the authenticated
// TUF repository during review. Verification receives no trust material from the registry.
const verifier = new Verifier(
  toTrustMaterial(
    TrustedRoot.fromJSON(trustedRoot),
    Object.fromEntries(
      npmPublishKeys.keys.map((key) => [key.keyId, PublicKey.fromJSON(key.publicKey)]),
    ),
  ),
);

const attestationsSchema = z.object({
  attestations: z.array(z.object({ predicateType: z.string(), bundle: z.unknown() })).max(16),
});
const statementSchema = z.object({
  _type: z.enum(["https://in-toto.io/Statement/v1", "https://in-toto.io/Statement/v0.1"]),
  predicateType: z.string(),
  subject: z
    .array(z.object({ name: z.string(), digest: z.object({ sha512: z.string() }) }))
    .length(1),
  predicate: z.unknown(),
});
const publishSchema = z.object({
  name: z.string(),
  version: z.string(),
  registry: z.literal(REGISTRY),
});

export interface OfficialNpmRevision {
  name: string;
  version: string;
  /** SHA-512 already checked against the fetched artifact bytes. */
  integrity: string;
}

export interface OfficialPublisherProof extends Provenance {
  revision: OfficialNpmRevision;
  evidenceDigest: string;
  policyVersion: typeof POLICY_VERSION;
}

function checkEnvelope(raw: unknown, type: string, revision: OfficialNpmRevision) {
  const bundle = bundleFromJSON(raw);
  if (
    bundle.content.$case !== "dsseEnvelope" ||
    bundle.content.dsseEnvelope.payloadType !== "application/vnd.in-toto+json"
  ) {
    throw new Error("Expected an in-toto DSSE bundle");
  }
  const entity = toSignedEntity(bundle);
  if (!entity.tlogEntries.some((entry) => entry.inclusionProof !== undefined)) {
    throw new Error("The attestation has no transparency log inclusion proof");
  }
  const statement = statementSchema.parse(
    JSON.parse(bundle.content.dsseEnvelope.payload.toString("utf8")),
  );
  const [subject] = statement.subject;
  const digest = sha512Hex(revision.integrity);
  const packageUrl = ["pkg:npm/", revision.name.replace(/^@/, "%40"), "@", revision.version].join(
    "",
  );
  if (
    !digest ||
    statement.predicateType !== type ||
    (type === SLSA_PROVENANCE_V1 && statement._type !== "https://in-toto.io/Statement/v1") ||
    subject?.name !== packageUrl ||
    subject.digest.sha512 !== digest
  ) {
    throw new Error("The attestation does not match this package, version and SHA-512");
  }
  return { entity, predicate: statement.predicate };
}

/** A build signer's GitHub Actions identity, read from the Fulcio certificate extensions. */
export interface PublisherCertificate {
  /** The OIDC issuer the certificate was issued for. */
  issuer: string;
  /** The certificate's subject alternative name: `<repository>/<workflow>@<ref>`. */
  identity: string;
  /** The source repository URL. */
  repository: string;
  repositoryId: string;
  ownerId: string;
  /** The workflow file path within the repository. */
  workflow: string;
  /** The git ref the workflow ran on. */
  ref: string;
  /** The source commit. */
  commit: string;
}

/** A package revision whose registry publish and build attestations both verified. */
export interface VerifiedPublisher {
  revision: OfficialNpmRevision;
  certificate: PublisherCertificate;
  buildType: string;
  evidenceDigest: string;
}

function readBuildCertificate(entity: SignedEntity): PublisherCertificate {
  if (entity.key.$case !== "certificate") {
    throw new Error("The build attestation has no signing certificate");
  }
  const cert = entity.key.certificate;
  const signer = verifier.verify(entity, { extensions: { issuer: GITHUB_ISSUER } });
  // Fulcio extensions sign these GitHub OIDC claims independently of the predicate.
  const claim = (oid: number) =>
    cert.extension(`1.3.6.1.4.1.57264.1.${oid}`)?.valueObj.subs[0]?.value.toString("utf8");
  const identity = signer.identity?.subjectAlternativeName;
  const buildSigner = claim(9);
  const repository = claim(12);
  const ref = claim(14);
  const repositoryId = claim(15);
  const ownerId = claim(17);
  const commit = claim(13);
  if (
    !identity ||
    !buildSigner ||
    !repository ||
    !ref ||
    !repositoryId ||
    !ownerId ||
    !commit ||
    identity !== buildSigner
  ) {
    throw new Error("The signing certificate does not carry a complete GitHub Actions identity");
  }
  // A reusable workflow signs with its own file (the SAN and build signer name the called
  // workflow, possibly in another repository at another ref), not the source repository's
  // workflow. Such a signer is refused: the identity reviewers approve and continuity compares is
  // `<repository>/<workflow>`, and a called workflow outside the repository would let whoever owns
  // it publish under that repository's name, so the workflow must live in the source repository at
  // the built ref.
  const prefix = `${repository}/`;
  const suffix = `@${ref}`;
  if (!buildSigner.startsWith(prefix) || !buildSigner.endsWith(suffix)) {
    throw new Error("The signing certificate's workflow is not in its source repository and ref");
  }
  const workflow = buildSigner.slice(prefix.length, buildSigner.length - suffix.length);
  return {
    issuer: GITHUB_ISSUER,
    identity,
    repository,
    repositoryId,
    ownerId,
    workflow,
    ref,
    commit,
  };
}

const genericBuildSchema = z.object({
  buildDefinition: z.object({
    buildType: z.string(),
    externalParameters: z.object({
      workflow: z.object({ repository: z.string(), path: z.string(), ref: z.string() }),
    }),
    internalParameters: z.object({
      github: z.object({ repository_id: z.string(), repository_owner_id: z.string() }),
    }),
    resolvedDependencies: z
      .array(z.object({ digest: z.object({ gitCommit: z.string().regex(/^[0-9a-f]{40}$/) }) }))
      .min(1),
  }),
});

class PublisherAttestationCountError extends Error {
  constructor(publishCount: number, workflowCount: number, predicateTypes: string[]) {
    const types = JSON.stringify(
      predicateTypes.map((type) => (type.length > 256 ? `${type.slice(0, 256)}…` : type)),
    );
    super(
      `Expected one registry publish attestation and one workflow attestation (registry publish: ${publishCount}, workflow: ${workflowCount}, predicateTypes: ${types})`,
    );
    this.incomplete = publishCount + workflowCount === 1;
  }

  readonly incomplete: boolean;
}

/**
 * Checks both signatures and the transparency evidence of an npm package revision built by GitHub
 * Actions, with the bundled roots: the registry's publish attestation (an npm registry key) and the
 * SLSA build attestation (a Fulcio certificate from the GitHub OIDC issuer). Returns the signing
 * certificate's identity and the build predicate, still to be checked by the caller.
 */
function attested(
  body: unknown,
  revision: OfficialNpmRevision,
): { certificate: PublisherCertificate; predicate: unknown; evidenceDigest: string } {
  const { attestations } = attestationsSchema.parse(body);
  const [publish, ...duplicatePublish] = attestations.filter(
    (a) => a.predicateType === NPM_PUBLISH,
  );
  const [build, ...duplicateBuild] = attestations.filter(
    (a) => a.predicateType === SLSA_PROVENANCE_V1,
  );
  if (!publish || !build || duplicatePublish.length || duplicateBuild.length) {
    throw new PublisherAttestationCountError(
      Number(publish !== undefined) + duplicatePublish.length,
      Number(build !== undefined) + duplicateBuild.length,
      attestations.map((attestation) => attestation.predicateType),
    );
  }

  const published = checkEnvelope(publish.bundle, NPM_PUBLISH, revision);
  if (published.entity.key.$case !== "public-key") {
    throw new Error("The publish attestation must be signed by an npm registry key");
  }
  const info = publishSchema.parse(published.predicate);
  if (info.name !== revision.name || info.version !== revision.version) {
    throw new Error("The npm registry attested a different package revision");
  }
  verifier.verify(published.entity);

  const built = checkEnvelope(build.bundle, SLSA_PROVENANCE_V1, revision);
  return {
    certificate: readBuildCertificate(built.entity),
    predicate: built.predicate,
    evidenceDigest: createHash("sha256")
      .update(canonicalJson([publish.bundle, build.bundle]))
      .digest("hex"),
  };
}

/**
 * Any GitHub Actions publisher (publisher evidence for review and continuity, plan task 1.2e):
 * both attestations verified, and the build predicate in agreement with the certificate. The
 * identity is returned as signed; `catalog/provenance.ts` normalizes it.
 */
export function verifyPublisher(body: unknown, revision: OfficialNpmRevision): VerifiedPublisher {
  const { certificate, predicate, evidenceDigest } = attested(body, revision);
  const def = genericBuildSchema.parse(predicate).buildDefinition;
  const workflow = def.externalParameters.workflow;
  const [source] = def.resolvedDependencies;
  if (
    workflow.repository !== certificate.repository ||
    workflow.path !== certificate.workflow ||
    workflow.ref !== certificate.ref ||
    def.internalParameters.github.repository_id !== certificate.repositoryId ||
    def.internalParameters.github.repository_owner_id !== certificate.ownerId
  ) {
    throw new Error("The build definition does not match the signing certificate");
  }
  if (source?.digest.gitCommit !== certificate.commit) {
    throw new Error("The signing certificate does not match the build's source commit");
  }
  return { revision, certificate, buildType: def.buildType, evidenceDigest };
}

const OFFICIAL_NAME = /^@capybara-hq\/plugin-[a-z0-9][a-z0-9-]*$/;

/**
 * The one definition of official proof, shared by the official marketplace's admission
 * ({@link verifyOfficialPublisher}) and publisher evidence (`classifyPublisherEvidence`): a revision
 * whose attestations verified ({@link verifyPublisher}: the build predicate agrees with the
 * certificate and its source commit) is official when the certificate is the official release
 * workflow on the official repository's main ref, the build type is the GitHub Actions workflow
 * build, and the package is in the Capybara plugin namespace. Returns why it is not, or undefined.
 */
export function officialPublisherProblem(verified: VerifiedPublisher): string | undefined {
  const cert = verified.certificate;
  if (cert.ref !== MAIN_REF || cert.workflow !== WORKFLOW) {
    return "The signing certificate does not match the official release workflow or main ref";
  }
  if (
    cert.issuer !== GITHUB_ISSUER ||
    cert.identity !== WORKFLOW_IDENTITY ||
    cert.repository !== REPOSITORY ||
    cert.repositoryId !== REPOSITORY_ID ||
    cert.ownerId !== OWNER_ID
  ) {
    return "The signing certificate does not match the official repository identity";
  }
  if (verified.buildType !== BUILD_TYPE) {
    return "The build attestation is not a GitHub Actions workflow build";
  }
  if (!OFFICIAL_NAME.test(verified.revision.name)) {
    return "An official plugin must belong to the Capybara npm namespace";
  }
  return undefined;
}

/** Checks both signatures, transparency evidence and publisher identity with the bundled roots. */
export function verifyOfficialPublisher(
  body: unknown,
  revision: OfficialNpmRevision,
): OfficialPublisherProof {
  const verified = verifyPublisher(body, revision);
  const problem = officialPublisherProblem(verified);
  if (problem) throw new Error(problem);
  return {
    checked: true,
    revision,
    repository: REPOSITORY,
    commit: verified.certificate.commit,
    workflow: WORKFLOW,
    buildType: BUILD_TYPE,
    evidenceDigest: verified.evidenceDigest,
    policyVersion: POLICY_VERSION,
  };
}

/**
 * The official release workflow's certificate claims, without the per-build commit: what an
 * official proof ({@link verifyOfficialPublisher}) established, for normalizing its publisher
 * identity without the attestation bundle.
 */
export const OFFICIAL_PUBLISHER_CERTIFICATE: Readonly<Omit<PublisherCertificate, "commit">> =
  Object.freeze({
    issuer: GITHUB_ISSUER,
    identity: WORKFLOW_IDENTITY,
    repository: REPOSITORY,
    repositoryId: REPOSITORY_ID,
    ownerId: OWNER_ID,
    workflow: WORKFLOW,
    ref: MAIN_REF,
  });

/** The result of {@link fetchPublisherAttestation}: verified, or why not. */
export type PublisherAttestation =
  | { ok: true; verified: VerifiedPublisher }
  | { ok: false; reason: string; transient: boolean };

/**
 * One fetch of a revision's attestations for both its review: the display-only provenance and
 * the publisher verified as any GitHub Actions publisher ({@link verifyPublisher}). Never throws:
 * a missing, unreadable or unverifiable attestation is `ok: false` (transient for a network or
 * registry hiccup). Integrity was checked by the caller.
 */
export async function fetchAttestationEvidence(
  cfg: NpmFetchConfig,
  revision: OfficialNpmRevision,
  signal?: AbortSignal,
): Promise<{ provenance: ProvenanceResult; attestation: PublisherAttestation }> {
  const timeout = AbortSignal.timeout(PROVENANCE_TIMEOUT_MS);
  // abort-any(rare): once per attestation fetch on review or bootstrap
  const got = await fetchProvenanceWithBody(
    cfg,
    revision.name,
    revision.version,
    signal ? AbortSignal.any([signal, timeout]) : timeout,
    { integrity: revision.integrity },
  );
  if (got.body === undefined) {
    const reason = got.provenance.checked ? "no attestations" : got.provenance.reason;
    return {
      provenance: got.provenance,
      attestation: { ok: false, reason, transient: got.transient === true },
    };
  }
  try {
    return {
      provenance: got.provenance,
      attestation: { ok: true, verified: verifyPublisher(got.body, revision) },
    };
  } catch (e) {
    return {
      provenance: got.provenance,
      attestation: {
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
        transient: false,
      },
    };
  }
}

/**
 * Uses the review's bounded registry client. Bootstrap may opt into up to three attempts
 * when an otherwise valid registry response lists exactly one of the two required attestations.
 */
export async function fetchOfficialPublisher(
  cfg: NpmFetchConfig & { retryIncompleteAttestations?: boolean },
  revision: OfficialNpmRevision,
  signal?: AbortSignal,
): Promise<OfficialPublisherProof> {
  const backoffs = cfg.retryIncompleteAttestations ? [2_000, 4_000] : [];
  // abort-any(rare): once per attestation fetch on review or bootstrap
  const retrySignal = AbortSignal.any([
    ...(signal ? [signal] : []),
    ...(cfg.retryIncompleteAttestations ? [AbortSignal.timeout(30_000)] : []),
  ]);
  for (let attempt = 1; ; attempt++) {
    const timeout = AbortSignal.timeout(PROVENANCE_TIMEOUT_MS);
    let attestations: Awaited<ReturnType<typeof fetchNpmAttestations>>;
    try {
      // abort-any(rare): once per attestation fetch on review or bootstrap
      attestations = await fetchNpmAttestations(
        cfg,
        revision.name,
        revision.version,
        AbortSignal.any([retrySignal, timeout]),
        attempt,
      );
    } catch (e) {
      throw new OfficialPublisherError(e, isTransientAttestationsFailure(e));
    }
    try {
      return verifyOfficialPublisher(attestations.body, revision);
    } catch (e) {
      if (!(e instanceof PublisherAttestationCountError)) {
        throw new OfficialPublisherError(e, false);
      }
      const backoff = backoffs[attempt - 1];
      if (e.incomplete && backoff !== undefined) {
        await delay(backoff, undefined, { signal: retrySignal });
        continue;
      }
      const cache = ["age", "x-cache", "cf-cache-status"]
        .map(
          (key) => `${key}=${JSON.stringify(attestations.headers.get(key)?.slice(0, 128) ?? null)}`,
        )
        .join(", ");
      const prefix = attempt === 1 ? "" : `After ${attempt} attempts: `;
      throw new OfficialPublisherError(
        new Error(`${prefix}${e.message}. Registry response cache headers: ${cache}`, { cause: e }),
        false,
      );
    }
  }
}

/** A failed publisher check; `transient` failures (network, timeout, 5xx) may pass on a retry soon. */
export class OfficialPublisherError extends Error {
  constructor(
    cause: unknown,
    readonly transient: boolean,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "OfficialPublisherError";
  }
}
