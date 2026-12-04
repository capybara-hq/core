import { createHash } from "node:crypto";
import { bundleFromJSON } from "@sigstore/bundle";
import { PublicKey, TrustedRoot } from "@sigstore/protobuf-specs";
import { type SignedEntity, toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";
import { z } from "zod";
import { canonicalJson } from "../tools/canonical-json.js";
import type { NpmFetchConfig } from "./npm.js";
import npmPublishKeys from "./npm-publish-keys.json" with { type: "json" };
import {
  fetchNpmAttestations,
  isTransientAttestationsFailure,
  PROVENANCE_TIMEOUT_MS,
  type Provenance,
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
const buildSchema = z.object({
  buildDefinition: z.object({
    buildType: z.literal(BUILD_TYPE),
    externalParameters: z.object({
      workflow: z.object({
        repository: z.literal(REPOSITORY),
        path: z.literal(WORKFLOW),
        ref: z.literal(MAIN_REF),
      }),
    }),
    internalParameters: z.object({
      github: z.object({
        repository_id: z.literal(REPOSITORY_ID),
        repository_owner_id: z.literal(OWNER_ID),
      }),
    }),
    resolvedDependencies: z
      .array(z.object({ digest: z.object({ gitCommit: z.string().regex(/^[0-9a-f]{40}$/) }) }))
      .min(1),
  }),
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

function verifyBuildSigner(entity: SignedEntity): string {
  if (entity.key.$case !== "certificate") {
    throw new Error("The build attestation has no signing certificate");
  }
  const cert = entity.key.certificate;
  const signer = verifier.verify(entity, { extensions: { issuer: GITHUB_ISSUER } });
  // Fulcio extensions sign these GitHub OIDC claims independently of the predicate.
  const claim = (oid: number) =>
    cert.extension(`1.3.6.1.4.1.57264.1.${oid}`)?.valueObj.subs[0]?.value.toString("utf8");
  if (claim(14) !== MAIN_REF || !claim(9)?.endsWith(`/${WORKFLOW}@${MAIN_REF}`)) {
    throw new Error(
      "The signing certificate does not match the official release workflow or main ref",
    );
  }
  if (
    signer.identity?.subjectAlternativeName !== WORKFLOW_IDENTITY ||
    claim(9) !== WORKFLOW_IDENTITY ||
    claim(12) !== REPOSITORY ||
    claim(15) !== REPOSITORY_ID ||
    claim(17) !== OWNER_ID
  ) {
    throw new Error("The signing certificate does not match the official repository identity");
  }
  const commit = claim(13);
  if (!commit) throw new Error("The signing certificate names no source commit");
  return commit;
}

/** Checks both signatures, transparency evidence and publisher identity with the bundled roots. */
export function verifyOfficialPublisher(
  body: unknown,
  revision: OfficialNpmRevision,
): OfficialPublisherProof {
  const { attestations } = attestationsSchema.parse(body);
  const [publish, ...duplicatePublish] = attestations.filter(
    (a) => a.predicateType === NPM_PUBLISH,
  );
  const [build, ...duplicateBuild] = attestations.filter(
    (a) => a.predicateType === SLSA_PROVENANCE_V1,
  );
  if (!publish || !build || duplicatePublish.length || duplicateBuild.length) {
    throw new Error("Expected one registry publish attestation and one workflow attestation");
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
  const commit = verifyBuildSigner(built.entity);
  const [source] = buildSchema.parse(built.predicate).buildDefinition.resolvedDependencies;
  if (source?.digest.gitCommit !== commit) {
    throw new Error("The signing certificate does not match the build's source commit");
  }
  if (!/^@capybara-hq\/plugin-[a-z0-9][a-z0-9-]*$/.test(revision.name)) {
    throw new Error("An official plugin must belong to the Capybara npm namespace");
  }

  return {
    checked: true,
    revision,
    repository: REPOSITORY,
    commit,
    workflow: WORKFLOW,
    buildType: BUILD_TYPE,
    evidenceDigest: createHash("sha256")
      .update(canonicalJson([publish.bundle, build.bundle]))
      .digest("hex"),
    policyVersion: POLICY_VERSION,
  };
}

/** Uses the same bounded registry client as the review's display-only provenance. */
export async function fetchOfficialPublisher(
  cfg: NpmFetchConfig,
  revision: OfficialNpmRevision,
  signal?: AbortSignal,
): Promise<OfficialPublisherProof> {
  const timeout = AbortSignal.timeout(PROVENANCE_TIMEOUT_MS);
  let attestations: unknown;
  try {
    attestations = await fetchNpmAttestations(
      cfg,
      revision.name,
      revision.version,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
  } catch (e) {
    throw new OfficialPublisherError(e, isTransientAttestationsFailure(e));
  }
  try {
    return verifyOfficialPublisher(attestations, revision);
  } catch (e) {
    // Verification is deterministic for the fetched evidence: another signer, digest or name.
    throw new OfficialPublisherError(e, false);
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
