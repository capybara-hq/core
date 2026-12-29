/**
 * The Compose quickstart's bootstrap review preseed (extension permission model plan task 1.3f).
 *
 * A fresh deployment has no grants and no previous approval, so its bootstrap batch hash depends
 * only on the pinned archives, the host profile and the kernel's review contract and permission
 * catalog. Record both server hashes and a separate personal storage review in
 * `docker/bootstrap-preseed.json`. Only the server hashes go into `docker/compose.yaml` as the
 * default of `bootstrap.approvedReviews`. Compose init runs `capybara bootstrap approve`, which applies
 * the preseed when the deployment's own review has one of these hashes.
 *
 * An existing deployment where a pinned plugin has a live grant on another revision has a
 * different hash (each revision's display binds its previous approval): the preseed matches
 * nothing there, the start logs which hash to approve, and the operator approves it (P1.4).
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOOTSTRAP_REVIEW_CONTRACT,
  bootstrapManifestSha256,
  bootstrapPinInputs,
  freshBootstrapReview,
  type MergedBootstrapManifest,
  personalComposeCleanup,
  REVIEW_CONTRACT_VERSION,
} from "@capybara-hq/kernel";
import {
  ISOLATED_DEVICE_TRANSPORTS_SINCE,
  ISOLATED_SINCE,
  ISOLATED_SURFACE_SINCE,
  PERMISSION_CATALOG_VERSION,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";

/** The preseed record, next to the compose files. */
export const PRESEED_FILE = "docker/bootstrap-preseed.json";
/** The compose file whose kernel environment carries the preseed. */
export const COMPOSE_FILE = "docker/compose.yaml";
/** The compose variable that overrides the preseed (`[]` turns it off). */
export const PRESEED_OVERRIDE = "CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS";

/** The host profiles of the official Compose files, in the order the preseed lists them. */
export const PRESEED_HOSTS = ["not_configured", "available"] as const;

export interface BootstrapPreseed {
  /** sha256 of the built-in bootstrap manifest the hashes were computed for. */
  manifestSha256: string;
  /** The kernel's batch and revision review contracts and the permission catalog version. */
  batchContract: number;
  reviewContract: number;
  catalog: number;
  /**
   * The extension points the catalog marks isolatable, with the version that marked each
   * (`ISOLATED_SINCE`, keys sorted): a mark changes a providing pin's review at the same version.
   */
  isolatedSince: Record<string, number>;
  isolatedSurfaceSince: Record<string, number>;
  isolatedDeviceTransportsSince: Record<string, number>;
  /** The fresh batch hash per host profile. */
  reviews: Record<(typeof PRESEED_HOSTS)[number] | "personal_storage", string>;
  personalStorage: {
    npm: string;
    version: string;
    integrity: string;
    entry: string;
    sha256: string;
    treeDigest: string;
    sdkVersion: string;
  };
}

/** Thrown when a pin cannot be reviewed: no preseed is written for an incomplete batch. */
export class PreseedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreseedError";
  }
}

function compareKeys([a]: [string, unknown], [b]: [string, unknown]): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Computes the preseed of a manifest from its pinned archives (by entry name). */
export async function computePreseed(o: {
  manifest: MergedBootstrapManifest;
  archives: ReadonlyMap<string, Uint8Array>;
  maxBytes: number;
}): Promise<BootstrapPreseed> {
  const inputs = await bootstrapPinInputs(o.manifest, o.archives, o.maxBytes);
  const reviews = {} as BootstrapPreseed["reviews"];
  for (const host of PRESEED_HOSTS) {
    const review = freshBootstrapReview(inputs, host);
    if (!review.complete) {
      const missing = review.entries.filter((e) => e.status === "unavailable");
      throw new PreseedError(
        `cannot review ${missing.map((e) => `${e.name} ${e.version} (${e.problem})`).join(", ")}`,
      );
    }
    reviews[host] = review.hash;
  }
  const personal = freshBootstrapReview(inputs, "personal_storage", personalComposeCleanup());
  const identity = personal.entries.find((e) => e.name === "object-store-s3")?.display
    ?.personalStorage;
  if (!personal.complete || !identity)
    throw new PreseedError("missing or invalid required personal storage pin");
  reviews.personal_storage = personal.hash;
  return {
    personalStorage: { ...identity, sdkVersion: SDK_VERSION },
    manifestSha256: bootstrapManifestSha256(o.manifest),
    batchContract: BOOTSTRAP_REVIEW_CONTRACT,
    reviewContract: REVIEW_CONTRACT_VERSION,
    catalog: PERMISSION_CATALOG_VERSION,
    isolatedSince: Object.fromEntries(Object.entries(ISOLATED_SINCE).sort(compareKeys)),
    isolatedSurfaceSince: { ...ISOLATED_SURFACE_SINCE },
    isolatedDeviceTransportsSince: { ...ISOLATED_DEVICE_TRANSPORTS_SINCE },
    reviews,
  };
}

/** The compose environment line that carries the preseed (single-quoted YAML, with the override). */
export function preseedComposeValue(preseed: BootstrapPreseed): string {
  const list = JSON.stringify(PRESEED_HOSTS.map((h) => preseed.reviews[h]));
  return `'\${${PRESEED_OVERRIDE}:-${list}}'`;
}

const COMPOSE_LINE = /^(\s*CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS:\s*).*$/m;

/** The compose file with its preseed line set to `preseed`; throws when the file has none. */
export function rewriteCompose(text: string, preseed: BootstrapPreseed): string {
  if (!COMPOSE_LINE.test(text)) {
    throw new PreseedError(`${COMPOSE_FILE} has no CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS line`);
  }
  return text.replace(COMPOSE_LINE, (_m, head: string) => `${head}${preseedComposeValue(preseed)}`);
}

/** Writes the preseed record and the compose line under `root`. */
export async function writePreseed(root: string, preseed: BootstrapPreseed): Promise<void> {
  await writeFile(join(root, PRESEED_FILE), `${JSON.stringify(preseed, null, 2)}\n`);
  const compose = join(root, COMPOSE_FILE);
  await writeFile(compose, rewriteCompose(await readFile(compose, "utf8"), preseed));
}
