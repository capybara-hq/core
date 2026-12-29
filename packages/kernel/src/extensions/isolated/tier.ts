import { createHash } from "node:crypto";
import { extensionPointRefs } from "@capybara-hq/plugin-sdk";
import { OFFICIAL_MARKETPLACE_ID } from "../../catalog/publisher-policy.js";
import type { ExtensionBlobs } from "../blobs.js";
import type { LoadedBootstrapManifest } from "../bootstrap-extra.js";
import {
  deviceBrokerName,
  type ExecutionDecision,
  executionDecision,
  HOST_NO_ISOLATION_KEY,
  type HostIsolation,
  placementHost,
  UNQUALIFIED_DEVICE_PROVIDER,
} from "../execution-realm.js";
import type { DesiredExtension } from "../installs.js";
import { permissionSetOfSection } from "../package.js";
import { permissionKeys } from "../permission-set.js";
import {
  EXECUTION_REALMS,
  type ExecutionRealm,
  effectiveKeys,
  effectiveRealms,
  fullAccessKey,
  isLive,
  type RevisionGrant,
  type RevisionIdentity,
} from "../revision-grants.js";
import type { GrantSurface } from "../revocation-leases.js";
import {
  assertIsolatedSection,
  deploymentConfigIsolatable,
  e2bDeploymentShape,
  type IsolatedSectionGrant,
  isolatedDeviceProvider,
  isTrustedPublisherRevision,
  unbrokeredSecretFields,
} from "./admission.js";

export type ExtensionTier = "trusted" | "isolated" | "refused";

/**
 * The pins of the deployment's latest bootstrap run: the integrity of `name@version` when the
 * bootstrap step recorded it as a platform catalog version (source `bootstrap`, its bytes checked
 * against the pin) and the latest completed run names it, or a run still in progress recorded it,
 * else undefined. A kernel trusts these
 * besides its own manifest's pins, so during a rolling upgrade the old and the new kernel both
 * serve an install on either pin; an older pin is not trusted ({@link installedExtensionTier}).
 */
export interface RecordedBootstrapPins {
  pin(
    name: string,
    version: string,
  ): Promise<{ integrity: string; npmName: string | null } | undefined>;
}

/**
 * A bootstrap install on a version that is neither this kernel's pin nor a pin this deployment
 * recorded: the kernel has nothing to trust it by. Not a failed import: the host reports it pending
 * (reason {@link BOOTSTRAP_PIN_MOVED}) with what to do.
 */
export class BootstrapPinMovedError extends Error {
  constructor(
    readonly plugin: string,
    readonly installed: string,
    readonly pinned: string,
  ) {
    super(
      `This bootstrap plugin runs ${installed}, but this kernel pins ${pinned} and the latest bootstrap run did not install ${installed}`,
    );
    this.name = "BootstrapPinMovedError";
  }

  /**
   * What the super admin does about it, with the CLI steps too: an offline deployment, or a pin
   * whose upgrade was held, has no newer catalog version for the web to offer.
   */
  get action(): string {
    return `Move ${this.plugin} to ${this.pinned}: approve the pinned revision if it asks for a review (capybara bootstrap review, then capybara bootstrap approve --review-hash <hash>), then run capybara bootstrap; once this kernel's bootstrap run is done, update the plugin to ${this.pinned} on its platform plugin page (Admin → Plugins) instead.`;
  }
}

/** The pending reason of a {@link BootstrapPinMovedError} revision. */
export const BOOTSTRAP_PIN_MOVED = "bootstrap_pin_moved";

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

/**
 * The human-reviewed grant of one exact revision: the interface plan task 1.3a's
 * `ExtensionRevisionApprovals` implements (`implements ReviewedGrants`, provided under
 * {@link REVIEWED_GRANTS}). It returns the live grant (approved or partially revoked) of exactly
 * this revision when a human made it (source `review`, `operator_cli` or `operator_config`), any
 * publisher evidence, and undefined otherwise (no grant, revoked, retired, continuity, automatic).
 * A plain read, safe on every replica.
 */
export interface ReviewedGrants {
  reviewedGrant(revision: RevisionIdentity): Promise<RevisionGrant | undefined>;
}

/** The Nest token under which the {@link ReviewedGrants} implementation is provided. */
export const REVIEWED_GRANTS = Symbol("REVIEWED_GRANTS");

/** The grant sources made by a human; only they admit a proofless revision. */
const HUMAN_SOURCES = new Set<RevisionGrant["source"]>([
  "review",
  "operator_cli",
  "operator_config",
]);

/**
 * What admits an official revision without a publisher proof (#1368, plan task 1.3a's pin-only
 * review): the deployment's official proof mode and the human-reviewed grant of the exact revision
 * (a continuity or automatic grant never admits a proofless revision).
 */
export interface PinOnlyAdmission extends ReviewedGrants {
  mode(): Promise<"require" | "pin-only">;
}

/**
 * Reading the proof mode or the revision's grant failed: not a refusal. A serving revision keeps
 * its tier; any other waits for the next convergence with its own status reason.
 */
export class GrantReadError extends Error {
  constructor(cause: unknown) {
    super("The revision's grant could not be read", { cause });
    this.name = "GrantReadError";
  }
}

/** The lowercase hex sha512 of an SRI `sha512-<base64>` integrity, or undefined when malformed. */
export function sha512HexOfIntegrity(integrity: string): string | undefined {
  const match = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(integrity);
  return match?.[1] ? Buffer.from(match[1], "base64").toString("hex") : undefined;
}

const integrityOf = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/**
 * An official revision recorded without a publisher proof, admitted under pin-only by its own
 * human-reviewed grant: the grant's evidence is `pin_only`, the deployment's mode is pin-only and
 * the bytes match the recorded integrity (a mismatch always refuses). Execution follows the grant,
 * never the publisher: in process only while the grant covers server full access, otherwise the
 * isolated tier (whose admission then checks the section).
 */
async function pinOnlyTier(
  extension: DesiredExtension,
  pinOnly: PinOnlyAdmission,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
): Promise<ExtensionTier> {
  const evidence = extension.catalogEvidence;
  if (!evidence?.integrity || !evidence.npmName || evidence.version !== extension.version) {
    return "refused";
  }
  const sha512 = sha512HexOfIntegrity(evidence.integrity);
  if (sha512 === undefined) return "refused";
  const revision = { plugin: extension.name, version: extension.version, sha512 };
  let mode: "require" | "pin-only";
  let grant: RevisionGrant | undefined;
  try {
    mode = await pinOnly.mode();
    grant = mode === "pin-only" ? await pinOnly.reviewedGrant(revision) : undefined;
  } catch (err) {
    throw new GrantReadError(err);
  }
  // the lookup is checked, never taken on trust: this exact revision, live, made by a human
  if (
    mode !== "pin-only" ||
    !grant ||
    !isLive(grant.state) ||
    grant.revision.plugin !== revision.plugin ||
    grant.revision.version !== revision.version ||
    grant.revision.sha512 !== revision.sha512 ||
    !HUMAN_SOURCES.has(grant.source) ||
    grant.publisherEvidence !== "pin_only"
  ) {
    return "refused";
  }
  if (verifyBytes && integrityOf(await blobs.get(extension.sha256)) !== evidence.integrity) {
    return "refused";
  }
  // placed by the grant on every convergence: a grant change moves or refuses it (1.3e's
  // afterRevocation)
  return effectiveRealms(grant).server ? "trusted" : "isolated";
}

/**
 * An extra-manifest npm pin (#1371, a distribution's Google sign-in) follows the marketplace
 * activation path: reviewed under the same contract (`capybara bootstrap review`), it runs in
 * process only under the live human-reviewed grant of its exact revision covering server full
 * access (`capybara bootstrap approve`, a preseed), its bytes checked against the pinned sha512;
 * otherwise it stays isolated. The grant is read from PostgreSQL, so activation stays offline. A
 * failed read is a {@link GrantReadError}, never a refusal ({@link keepsServingAdmission}). A grant
 * change moves or refuses it on the next convergence; a host reason retired by task 1.3b's
 * retirement is gone from {@link effectiveRealms}.
 */
async function extraPinTier(
  extension: DesiredExtension,
  pin: { name: string; version: string; integrity: string },
  grants: ReviewedGrants,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
): Promise<ExtensionTier> {
  const sha512 = sha512HexOfIntegrity(pin.integrity);
  if (sha512 === undefined) return "refused";
  const revision = { plugin: pin.name, version: pin.version, sha512 };
  let grant: RevisionGrant | undefined;
  try {
    grant = await grants.reviewedGrant(revision);
  } catch (err) {
    throw new GrantReadError(err);
  }
  if (
    !grant ||
    !isLive(grant.state) ||
    grant.revision.plugin !== revision.plugin ||
    grant.revision.version !== revision.version ||
    grant.revision.sha512 !== revision.sha512 ||
    !HUMAN_SOURCES.has(grant.source) ||
    !effectiveRealms(grant).server
  ) {
    return "isolated";
  }
  if (verifyBytes && integrityOf(await blobs.get(extension.sha256)) !== pin.integrity) {
    return "refused";
  }
  return "trusted";
}

/**
 * Source, reviewed package revision and integrity jointly determine admission, never the plugin
 * name. `pinOnly` (absent in the CLI) admits a proofless official revision a human reviewed under
 * pin-only (see {@link PinOnlyAdmission}); `extraPins` places an extra-manifest npm pin under its
 * reviewed full-access grant ({@link extraPinTier}). A bootstrap install on another version than
 * the built-in pin is trusted when `recorded` holds it as a pin of the latest completed bootstrap
 * run (its bytes checked against that integrity), else it throws {@link BootstrapPinMovedError}.
 */
async function personalStorageTier(
  extension: DesiredExtension,
  identity: NonNullable<DesiredExtension["personalStorage"]>,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
): Promise<ExtensionTier> {
  if (
    extension.source !== "bootstrap" ||
    extension.name !== "object-store-s3" ||
    extension.version !== identity.version ||
    extension.sha256 !== identity.sha256 ||
    extension.section.entry !== identity.entry ||
    extension.sha512 !== sha512HexOfIntegrity(identity.integrity)
  )
    return "refused";
  if (verifyBytes && integrityOf(await blobs.get(extension.sha256)) !== identity.integrity)
    return "refused";
  return "isolated";
}

async function bootstrapExtensionTier(
  extension: DesiredExtension,
  broker: boolean,
  builtin: () => Promise<LoadedBootstrapManifest>,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
  extraPins?: ReviewedGrants,
  recorded?: RecordedBootstrapPins,
): Promise<ExtensionTier> {
  const manifest = await builtin();
  const extra = new Set(manifest.extra?.plugins);
  const pin = manifest.plugins.find(
    (entry) => entry.name === extension.name && !extra.has(entry.name),
  );
  // Only Docker may use the bootstrap trust root. Verify the package name on both pins.
  if (
    broker &&
    (extension.name !== "device-docker" ||
      pin?.source !== "npm" ||
      pin.npm !== "@capybara-hq/plugin-device-docker")
  )
    return "refused";
  if (pin) {
    if (pin.source === "git") return "refused";
    let integrity = pin.integrity;
    if (pin.version !== extension.version) {
      const pinned = await recorded?.pin(extension.name, extension.version);
      if (pinned === undefined) {
        throw new BootstrapPinMovedError(extension.name, extension.version, pin.version);
      }
      if (broker && pinned.npmName !== "@capybara-hq/plugin-device-docker") return "refused";
      integrity = pinned.integrity;
    }
    if (broker && (!extension.sha512 || extension.sha512 !== sha512HexOfIntegrity(integrity)))
      return "refused";
    if (!verifyBytes) return "trusted";
    return integrityOf(await blobs.get(extension.sha256)) === integrity ? "trusted" : "refused";
  }
  const extraPin = manifest.plugins.find((entry) => entry.name === extension.name);
  if (extraPins && extraPin?.source === "npm" && extraPin.version === extension.version) {
    return extraPinTier(extension, extraPin, extraPins, blobs, verifyBytes);
  }
  return "isolated";
}

async function catalogExtensionTier(
  extension: DesiredExtension,
  broker: boolean,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
  pinOnly?: PinOnlyAdmission,
): Promise<ExtensionTier> {
  const evidence = extension.catalogEvidence;
  const marketplace = extension.marketplaceId ?? evidence?.marketplaceId;
  if (
    broker &&
    (extension.source !== "catalog" ||
      marketplace !== OFFICIAL_MARKETPLACE_ID ||
      evidence?.npmName !== `@capybara-hq/plugin-${extension.name}` ||
      !evidence.integrity ||
      !extension.sha512 ||
      sha512HexOfIntegrity(evidence.integrity) !== extension.sha512 ||
      !evidence.proof)
  )
    return "refused";
  if (extension.source !== "catalog" || marketplace !== OFFICIAL_MARKETPLACE_ID) {
    return "isolated";
  }
  if (!broker && pinOnly && publisherProofMissing(extension)) {
    return pinOnlyTier(extension, pinOnly, blobs, verifyBytes);
  }
  if (
    evidence?.source !== "marketplace" ||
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
  return integrityOf(await blobs.get(extension.sha256)) === evidence.integrity
    ? "trusted"
    : "refused";
}

export async function installedExtensionTier(
  extension: DesiredExtension,
  builtin: () => Promise<LoadedBootstrapManifest>,
  blobs: Pick<ExtensionBlobs, "get">,
  verifyBytes: boolean,
  pinOnly?: PinOnlyAdmission,
  /** The grant lookup an extra-manifest npm pin is placed by (#1371); absent: it stays isolated. */
  extraPins?: ReviewedGrants,
  /** The latest completed bootstrap run's pins; absent: only the built-in pin is trusted. */
  recorded?: RecordedBootstrapPins,
): Promise<ExtensionTier> {
  if (extension.personalStorage) {
    return personalStorageTier(extension, extension.personalStorage, blobs, verifyBytes);
  }
  const broker = deviceBrokerName(extension.name);
  if (
    broker &&
    (extension.section.manifest.name !== extension.name ||
      extension.section.manifest.version !== extension.version ||
      !isolatedDeviceProvider(extension.section))
  )
    return "refused";
  if (extension.source === "bootstrap") {
    return bootstrapExtensionTier(
      extension,
      broker,
      builtin,
      blobs,
      verifyBytes,
      extraPins,
      recorded,
    );
  }
  return catalogExtensionTier(extension, broker, blobs, verifyBytes, pinOnly);
}

/**
 * Where the execution decision places an installed revision:
 * - `in_process`: server full access, every forcing key covered by its live grant;
 * - `isolated`: the server runs in the supervisor (a client beside it under its browser grant);
 * - `unavailable`: it would run isolated but this replica's supervisor is failing (fail closed,
 *   never an in-process fallback);
 * - `pending_review`: a full-access realm whose forcing keys its live grant does not cover;
 * - `client_only` / `declarative`: no server code.
 */
export type PlacementMode =
  | "in_process"
  | "isolated"
  | "unavailable"
  | "pending_review"
  | "client_only"
  | "declarative";

export interface RevisionPlacement {
  personalStorage?: import("../personal-storage.js").PersonalStorageIdentity;
  plugin: string;
  version: string;
  host: HostIsolation;
  decision: ExecutionDecision;
  /** The live grant's generation the coverage was read from. */
  generation?: number;
  /** Per full-access realm, the forcing keys the revision's live grant does not cover. */
  uncovered: Partial<Record<ExecutionRealm, string[]>>;
  /**
   * `host.no-isolation` was retired from this grant (the supervisor became available) and this
   * host lacks isolation again. A later loss of isolation never restores a retired reason: the
   * revision needs a new review before it may run in process here.
   */
  hostReasonRetired: boolean;
  /**
   * The supervisor is available here and the live grant still carries `host.no-isolation` for the
   * server realm: the lifecycle retires it (positive readiness signal only).
   */
  retireHostReason: boolean;
  placement: PlacementMode;
  unavailableReason?: string;
}

/** The forcing keys each full-access realm of a live grant still covers. */
function coveredForcing(
  grant: GrantSurface | undefined,
): Partial<Record<ExecutionRealm, string[]>> {
  if (!grant || !isLive(grant.state)) return {};
  const serving = new Set(effectiveKeys(grant));
  const out: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const realm of EXECUTION_REALMS) {
    const forcing = grant.realms[realm];
    if (!forcing || !serving.has(fullAccessKey(realm))) continue;
    const retired = new Set(grant.retiredForcing[realm] ?? []);
    out[realm] = forcing.filter((key) => !retired.has(key));
  }
  return out;
}

/**
 * Per full-access realm of a decision, the forcing keys a grant does not cover: its realm key must
 * still serve and each forcing key must be reviewed and not retired. Empty when the grant covers
 * every realm. Placement and revision admission use this shared coverage rule.
 */
export function uncoveredForcing(
  decision: Pick<ExecutionDecision, "fullAccess">,
  grant: GrantSurface | undefined,
): Partial<Record<ExecutionRealm, string[]>> {
  const covered = coveredForcing(grant);
  const uncovered: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const realm of EXECUTION_REALMS) {
    const forcing = decision.fullAccess[realm];
    if (!forcing) continue;
    const have = new Set(covered[realm] ?? []);
    const missing = forcing.filter((key) => !have.has(key));
    if (missing.length > 0) uncovered[realm] = missing;
  }
  requireTransportReview(grant, uncovered);
  return uncovered;
}

/**
 * Per full-access realm of a decision, the forcing keys a grant never reviewed (absent from its
 * reviewed realms) or whose reason was retired: what this host forces beyond the grant's review
 * (isolation lost since). A revoked realm is not counted: a revocation narrows a grant, and a
 * review of a wider scope keeps it; {@link uncoveredForcing} counts both.
 */
export function unreviewedForcing(
  decision: Pick<ExecutionDecision, "fullAccess">,
  grant: Pick<GrantSurface, "realms" | "retiredForcing">,
): Partial<Record<ExecutionRealm, string[]>> {
  const out: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const realm of EXECUTION_REALMS) {
    const forcing = decision.fullAccess[realm];
    if (!forcing) continue;
    const reviewed = new Set(grant.realms[realm] ?? []);
    const retired = new Set(grant.retiredForcing[realm] ?? []);
    const missing = forcing.filter((key) => !reviewed.has(key) || retired.has(key));
    if (missing.length > 0) out[realm] = missing;
  }
  requireTransportReview(grant, out);
  return out;
}

// A pre-17 review did not bind a transport. Both placement and review must reject it,
// even when dial-in now forces nothing, so a new review can replace the grant.
function requireTransportReview(
  grant: Pick<GrantSurface, "realms"> | undefined,
  missing: Partial<Record<ExecutionRealm, string[]>>,
): void {
  const legacy = UNQUALIFIED_DEVICE_PROVIDER;
  if (grant?.realms.server?.includes(legacy)) missing.server = [...(missing.server ?? []), legacy];
}

function resolvePlacementMode(
  input: {
    personalStorage?: import("../personal-storage.js").PersonalStorageIdentity | undefined;
    plugin: string;
    version: string;
    section: DesiredExtension["section"];
    keys: readonly string[];
    grant: GrantSurface | undefined;
  },
  decision: ExecutionDecision,
  uncovered: Partial<Record<ExecutionRealm, string[]>>,
  unavailableReason: string | undefined,
): PlacementMode {
  const { section, grant } = input;
  const { manifest } = section;
  const device = extensionPointRefs(manifest.provides ?? []).includes("device-provider@2");
  // Ordinary third-party providers retain their full-access requirement.
  // Mixed transports cannot use a reserved broker identity.
  const brokerRequired =
    device &&
    (deviceBrokerName(manifest.name) ||
      deviceBrokerName(input.plugin) ||
      (manifest.name === "device-local" && !manifest.permissions?.dialIn) ||
      e2bDeploymentShape(section));
  if (
    input.personalStorage &&
    (decision.server.mode !== "isolated" ||
      !decision.confirmable ||
      Object.keys(decision.fullAccess).length > 0 ||
      (grant &&
        (grant.state !== "approved" ||
          Object.keys(grant.realms).length > 0 ||
          input.keys.some((key) => !effectiveKeys(grant).includes(key)))))
  )
    return "unavailable";
  if (grant && input.personalStorage?.treeDigest !== grant.personalStorage) return "pending_review";
  if (unavailableReason) return "unavailable";
  if (
    brokerRequired &&
    (input.plugin !== manifest.name ||
      input.version !== manifest.version ||
      !isolatedDeviceProvider(section) ||
      (manifest.name === "device-e2b" && decision.server.mode === "full-access"))
  )
    return "unavailable";
  if (decision.kind === "declarative") return "declarative";
  if (decision.server.mode === "unavailable") return "unavailable";
  if (Object.keys(uncovered).length > 0) return "pending_review";
  if (decision.server.mode === "full-access") return "in_process";
  if (decision.server.mode === "isolated") return "isolated";
  return "client_only";
}

/**
 * Place an installed revision from its canonical permission keys and newest grant generation.
 */
export function decidePlacement(input: {
  personalStorage?: import("../personal-storage.js").PersonalStorageIdentity | undefined;
  plugin: string;
  version: string;
  section: DesiredExtension["section"];
  keys: readonly string[];
  host: HostIsolation;
  grant: GrantSurface | undefined;
  /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
  testIsolatedPoints?: readonly string[] | undefined;
}): RevisionPlacement {
  const { section, grant, host } = input;
  const decision = executionDecision({
    plugin: input.plugin,
    keys: input.keys,
    server: true,
    ...(section.client !== undefined && { client: {} }),
    host: placementHost(host, input.personalStorage),
    configSchemaIsolatable: deploymentConfigIsolatable(section),
    unbrokeredSecrets: unbrokeredSecretFields(section),
    ...(input.testIsolatedPoints !== undefined && { testIsolatedPoints: input.testIsolatedPoints }),
  });
  const uncovered = uncoveredForcing(decision, grant);
  const live = grant !== undefined && isLive(grant.state);
  const serverForcing = live ? (grant.realms.server ?? []) : [];
  const retiredServer = grant?.retiredForcing.server ?? [];
  const hostReasonRetired =
    host !== "available" &&
    retiredServer.includes(HOST_NO_ISOLATION_KEY) &&
    (decision.fullAccess.server ?? []).includes(HOST_NO_ISOLATION_KEY);
  const retireHostReason =
    host === "available" &&
    serverForcing.includes(HOST_NO_ISOLATION_KEY) &&
    !retiredServer.includes(HOST_NO_ISOLATION_KEY);
  // A stored manifest can predate SDK validation. Never reinterpret a removed
  // authority as a keyless cloud provider or let a full-access grant revive it.
  const net = section.manifest.permissions?.net;
  const unavailableReason =
    net && "deviceEngine" in net
      ? "This revision declares the removed permissions.net.deviceEngine permission. Repack without it and install the updated revision."
      : undefined;
  const placement = resolvePlacementMode(input, decision, uncovered, unavailableReason);
  return {
    plugin: input.plugin,
    version: input.version,
    ...(input.personalStorage &&
      placement === "isolated" && { personalStorage: input.personalStorage }),
    host,
    decision,
    ...(live && { generation: grant.generation }),
    uncovered,
    hostReasonRetired,
    retireHostReason,
    placement,
    ...(unavailableReason && { unavailableReason }),
  };
}

/** {@link decidePlacement} for an installed revision, its keys read from its reviewed section. */
export function revisionPlacementOf(
  extension: Pick<DesiredExtension, "name" | "version" | "section" | "personalStorage">,
  host: HostIsolation,
  grant: GrantSurface | undefined,
  /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
  testIsolatedPoints?: readonly string[],
): RevisionPlacement {
  return decidePlacement({
    personalStorage: extension.personalStorage,
    plugin: extension.name,
    version: extension.version,
    section: extension.section,
    // Migration-derived keys (own tables, warning digests) fit isolation, so the section's
    // declarations decide the realms without reading the migration SQL.
    keys: permissionKeys(permissionSetOfSection(extension.section, [])),
    host,
    grant,
    ...(testIsolatedPoints !== undefined && { testIsolatedPoints }),
  });
}

/** Shared by preflight and the running replica's pending status. */
export function deviceReviewDetail(placement: RevisionPlacement) {
  const key = placement.uncovered.server?.find((k) => k === `${UNQUALIFIED_DEVICE_PROVIDER}:cloud`);
  return key && !deviceBrokerName(placement.plugin)
    ? `Third-party device providers require server full access (${key}). Review this revision and acknowledge server access before enabling it.`
    : undefined;
}

/**
 * The one placement check of a revision under a live grant (plan task 1.5a), shared by the host's
 * convergence and the install / enable path so they never disagree: whatever the trust tier, a
 * revision the execution decision runs in the kernel process (its grant covering every forcing
 * key) needs nothing more, and one it places isolated must fit the isolated tier
 * ({@link assertIsolatedSection}, its browser realm by the grant); a live grant that does not
 * cover what this host forces does not fit (it would wait for a review). Without a live grant
 * there is nothing to check yet: the revision waits for its review. Throws when it does not fit.
 */
export function assertPlacementFits(
  extension: Pick<DesiredExtension, "name" | "version" | "section" | "personalStorage">,
  host: HostIsolation,
  grant: GrantSurface | undefined,
  /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
  testIsolatedPoints?: readonly string[],
): void {
  if (!grant || !isLive(grant.state)) return;
  const placement = revisionPlacementOf(extension, host, grant, testIsolatedPoints);
  if (extension.personalStorage && placement.placement !== "isolated")
    throw new Error("Personal storage needs a matching isolated grant");
  if (placement.unavailableReason) throw new Error(placement.unavailableReason);
  if (placement.placement === "in_process") return;
  if (placement.placement === "unavailable" && placement.decision.server.mode !== "unavailable")
    throw new Error(
      "This device provider requires a supported kernel broker and compatible isolation settings.",
    );
  if (placement.placement === "pending_review") {
    const deviceDetail = deviceReviewDetail(placement);
    if (deviceDetail) throw new Error(deviceDetail);
    // its live grant does not cover what this host forces: it would wait for a new review (and
    // the revision serving now would stop), so it does not fit until reviewed again
    const uncovered = Object.entries(placement.uncovered)
      .map(([realm, keys]) => `${realm} (${(keys ?? []).join(", ")})`)
      .join(", ");
    throw new Error(
      `its grant does not cover full access for ${uncovered} on this host; review the revision again`,
    );
  }
  if (placement.decision.server.mode === "isolated") {
    assertIsolatedSection(extension.section, isolatedSectionGrant(extension, grant));
  }
}

/**
 * What the isolated admission takes from a revision's newest live grant: whether it covers every
 * browser forcing key (its client entry beside an isolated server), and whether it covers the
 * device realm its host services force (5.1e PR 4: an isolated server with a reviewed device-realm
 * acknowledgement). Only the grant decides: {@link withTestAdmission} keeps a harness flag from
 * standing in for the device realm.
 */
export function isolatedSectionGrant(
  extension: Pick<DesiredExtension, "name" | "version" | "section" | "personalStorage">,
  grant: GrantSurface | undefined,
): IsolatedSectionGrant {
  const client = extension.section.client !== undefined;
  const host =
    (extension.section.manifest.permissions?.deviceAccess?.hostServices?.length ?? 0) > 0;
  if ((!client && !host) || !grant || !isLive(grant.state)) return {};
  const placement = revisionPlacementOf(extension, "available", grant);
  return {
    ...(client && {
      browserFullAccess:
        placement.decision.browser.mode === "full-access" &&
        placement.uncovered.browser === undefined,
    }),
    ...(host && {
      deviceFullAccess:
        placement.decision.device.mode === "full-access" &&
        placement.uncovered.device === undefined,
    }),
  };
}

/**
 * The isolated admission of a revision: its grant's, then the test harness's admission flags (TESTS
 * ONLY), except `deviceFullAccess`, which only a live grant gives (wiring design, "Realm placement").
 */
export function withTestAdmission(
  granted: IsolatedSectionGrant,
  test: IsolatedSectionGrant | undefined,
): IsolatedSectionGrant {
  const { deviceFullAccess: _ignored, ...flags } = test ?? {};
  const merged: IsolatedSectionGrant = { ...granted, ...flags };
  if (granted.deviceFullAccess === undefined) delete merged.deviceFullAccess;
  else merged.deviceFullAccess = granted.deviceFullAccess;
  return merged;
}

/**
 * Whether a convergence whose grant read failed keeps the admission of a revision this replica
 * already serves (`serving`, its current tier; undefined when it does not serve this exact
 * revision): a read error is no refusal, so a serving revision stays where it runs. A revision not
 * serving here is never admitted without its grant (fail closed). A grant that was read decides
 * on every convergence: a changed grant moves or refuses the revision (plan task 1.5a).
 */
export function keepsServingAdmission(input: { serving: ExtensionTier | undefined }): boolean {
  return input.serving !== undefined && input.serving !== "refused";
}
