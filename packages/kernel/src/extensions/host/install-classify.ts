import { extensionPointRefs } from "@capybara-hq/plugin-sdk";
import { officialPublisherProofMode } from "../../catalog/publisher-policy.js";
import { kernelDb } from "../../db/kernel-schema.js";
import { type HostIsolation, UNQUALIFIED_DEVICE_PROVIDER } from "../execution-realm.js";
import { incompatibleExtensionPoint } from "../incompatible-extension-point.js";
import type { DesiredExtension } from "../installs.js";
import {
  assertPlacementFits,
  BOOTSTRAP_PIN_MOVED,
  BootstrapPinMovedError,
  type ExtensionTier,
  GrantReadError,
  keepsServingAdmission,
  publisherProofMissing,
  publisherProofRefusal,
  type RevisionPlacement,
  revisionPlacementOf,
} from "../isolated/tier.js";
import { type GrantSurface, RevocationPendingError } from "../revocation-leases.js";
import {
  type ExtensionSource,
  ISOLATION_UNAVAILABLE,
  ISOLATION_UNAVAILABLE_MESSAGE,
} from "../sources.js";
import { servingTier, testPoints, tierOf } from "./admission.js";
import { providesObjectStore, requiredStoreOf } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { recordPlacements } from "./status.js";
import {
  competingStoreRefusal,
  errMsg,
  GRANT_UNAVAILABLE,
  type InstalledExtensionLoader,
  pendingReviewDetail,
  resolvePlacedTier,
} from "./types.js";

export interface InstallClassification {
  tiers: Map<string, ExtensionTier>;
  admittedTiers: Map<string, ExtensionTier>;
  rejected: Map<string, string>;
  rejectedActions: Map<string, string>;
  awaitingReview: Map<string, string>;
  grantUnavailable: Set<string>;
  pinMoved: Map<string, BootstrapPinMovedError>;
  awaitingGrant: Set<string>;
  isolationUnavailable: Map<string, string>;
  placements: RevisionPlacement[];
  grantsBySha: Map<string, GrantSurface> | undefined;
}

async function placeAdmittedInstall(
  host: HostRuntime,
  d: DesiredExtension,
  tier: ExtensionTier,
  isolation: HostIsolation,
  grant: GrantSurface | undefined,
  state: InstallClassification,
): Promise<void> {
  const placement = revisionPlacementOf(d, isolation, grant, testPoints(host, d.name));
  state.placements.push(placement);
  const live =
    grant !== undefined && (grant.state === "approved" || grant.state === "partially_revoked");
  if (placement.placement === "pending_review" && live) {
    state.awaitingReview.set(d.name, pendingReviewDetail(placement));
    if (d.sha512 && grant.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)) {
      await host.pendingGrants?.owePendingProviderStops(
        { plugin: d.name, version: d.version, sha512: d.sha512 },
        grant.generation,
      );
    }
    return;
  }
  if (placement.placement === "unavailable") {
    if (placement.unavailableReason) {
      state.rejected.set(d.name, placement.unavailableReason);
      return;
    }
    if (placement.decision.server.mode !== "unavailable") {
      state.rejected.set(
        d.name,
        "The device provider requires a reviewed broker registration and compatible isolation settings.",
      );
      return;
    }
    state.isolationUnavailable.set(d.name, ISOLATION_UNAVAILABLE_MESSAGE);
    return;
  }
  const placed = resolvePlacedTier(placement.decision.server.mode, tier);
  if (!live) {
    const current = host.registry.current(d.name);
    const currentTier = current ? host.executionTier.get(d.name) : undefined;
    state.tiers.set(d.name, currentTier ?? placed);
    state.admittedTiers.set(d.name, tier);
    if (current && current.sha256 !== d.sha256 && currentTier !== placed) {
      state.awaitingGrant.add(d.name);
    }
    return;
  }
  // The same check the install path runs (one function: they never differ).
  assertPlacementFits(d, isolation, grant, testPoints(host, d.name));
  state.tiers.set(d.name, placed);
  state.admittedTiers.set(d.name, tier);
}

function recordClassifyError(
  host: HostRuntime,
  d: DesiredExtension,
  error: unknown,
  state: InstallClassification,
): void {
  const serving = servingTier(host, d);
  const keep = error instanceof GrantReadError && keepsServingAdmission({ serving });
  if (keep) {
    state.tiers.set(d.name, serving as ExtensionTier);
    state.admittedTiers.set(d.name, serving as ExtensionTier);
  } else if (error instanceof GrantReadError) state.grantUnavailable.add(d.name);
  else if (error instanceof RevocationPendingError) state.awaitingReview.set(d.name, error.message);
  else if (error instanceof BootstrapPinMovedError) state.pinMoved.set(d.name, error);
  else state.rejected.set(d.name, errMsg(error));
}

async function classifySingleInstall(args: {
  host: HostRuntime;
  loader: InstalledExtensionLoader;
  d: DesiredExtension;
  isolation: HostIsolation;
  grantsBySha: Map<string, GrantSurface> | undefined;
  requiredStore: DesiredExtension | undefined;
  state: InstallClassification;
  getProofMode: () => Promise<"require" | "pin-only">;
}): Promise<void> {
  const { host, loader, d, isolation, grantsBySha, requiredStore, state, getProofMode } = args;
  if (requiredStore && d.name !== requiredStore.name && providesObjectStore(d)) {
    state.rejected.set(
      d.name,
      `${competingStoreRefusal(d.name, requiredStore.name)}; disable ${d.name}`,
    );
    state.rejectedActions.set(d.name, `Disable ${d.name}.`);
    return;
  }
  try {
    // The stored manifest can outlive a change to the supported majors with no pin change.
    const refusal = incompatibleExtensionPoint(extensionPointRefs(d.section.manifest.provides));
    if (refusal) {
      state.rejected.set(d.name, refusal.message);
      state.rejectedActions.set(d.name, `Install a revision that provides ${refusal.accepted}.`);
      return;
    }
    const tier = await tierOf(host, loader, d, false);
    if (tier === "refused") {
      if (publisherProofMissing(d)) {
        const proofRefusal = publisherProofRefusal(await getProofMode());
        state.rejected.set(d.name, proofRefusal.detail);
        state.rejectedActions.set(d.name, proofRefusal.action);
      } else {
        state.rejected.set(d.name, "The extension revision did not pass trust admission");
      }
      return;
    }
    // A serving revision keeps its placement when the grant read failed; others wait.
    const serving = servingTier(host, d);
    if (grantsBySha === undefined) {
      if (serving !== undefined && keepsServingAdmission({ serving })) {
        state.tiers.set(d.name, serving);
        state.admittedTiers.set(d.name, tier);
      } else state.grantUnavailable.add(d.name);
      return;
    }
    await placeAdmittedInstall(host, d, tier, isolation, grantsBySha.get(d.sha256), state);
  } catch (error) {
    recordClassifyError(host, d, error, state);
  }
}

export async function classifyDesiredInstalls(
  host: HostRuntime,
  loader: InstalledExtensionLoader,
  electAmong: DesiredExtension[],
  declared: Map<string, ExtensionSource>,
): Promise<InstallClassification> {
  host.assertProfile();
  const isolation = host.hostIsolation();
  const grantsBySha = await host.grantSurfaces(electAmong);
  const state: InstallClassification = {
    tiers: new Map(),
    admittedTiers: new Map(),
    rejected: new Map(),
    rejectedActions: new Map(),
    awaitingReview: new Map(),
    grantUnavailable: new Set(),
    pinMoved: new Map(),
    awaitingGrant: new Set(),
    isolationUnavailable: new Map(),
    placements: [],
    grantsBySha,
  };
  let proofMode: "require" | "pin-only" | undefined;
  const getProofMode = async () => {
    proofMode ??= await officialPublisherProofMode(kernelDb(host.deps.db));
    return proofMode;
  };
  const requiredStore = requiredStoreOf(electAmong.filter((d) => !declared.has(d.name)));
  for (const d of electAmong) {
    if (declared.has(d.name)) continue;
    await classifySingleInstall({
      host,
      loader,
      d,
      isolation,
      grantsBySha,
      requiredStore,
      state,
      getProofMode,
    });
  }
  if (grantsBySha) {
    recordPlacements(
      host,
      isolation,
      state.placements,
      state.isolationUnavailable,
      state.awaitingReview,
      electAmong,
    );
  }
  return state;
}

export async function writeClassifiedStatuses(
  host: HostRuntime,
  desired: DesiredExtension[],
  state: InstallClassification,
): Promise<void> {
  for (const d of desired) {
    if (state.grantUnavailable.has(d.name)) {
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: GRANT_UNAVAILABLE,
        detail: "The revision's grant could not be read; retried at the next convergence",
      });
    }
    const failing = state.isolationUnavailable.get(d.name);
    if (failing !== undefined) {
      // Not serving here: a call this replica takes gets a clear unavailable error.
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: ISOLATION_UNAVAILABLE,
        detail: failing,
      });
    }
    const waiting = state.awaitingReview.get(d.name);
    if (waiting !== undefined) {
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: "approval",
        detail: waiting,
      });
    }
    const moved = state.pinMoved.get(d.name);
    if (moved !== undefined) {
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: BOOTSTRAP_PIN_MOVED,
        detail: `${moved.message}. ${moved.action}`,
      });
    }
    const detail = state.rejected.get(d.name);
    if (detail) {
      await host.reportAdmissionRefusal(
        d.name,
        d.sha256,
        detail,
        state.rejectedActions.get(d.name) ??
          "Review the plugin revision and install a package eligible for this deployment.",
      );
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "failed",
        reason: "import_failed",
        detail,
      });
    }
  }
}
