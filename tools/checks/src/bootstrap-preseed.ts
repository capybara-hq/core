import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BOOTSTRAP_REVIEW_CONTRACT,
  bootstrapManifestSha256,
  bootstrapPinInputs,
  freshBootstrapReview,
  personalComposeCleanup,
  REVIEW_CONTRACT_VERSION,
  readBootstrapManifest,
} from "@capybara-hq/kernel";
import {
  ISOLATED_DEVICE_TRANSPORTS_SINCE,
  ISOLATED_SINCE,
  ISOLATED_SURFACE_SINCE,
  PERMISSION_CATALOG_VERSION,
} from "@capybara-hq/plugin-sdk";
import type { Finding } from "./source.js";

/** The preseed record and the compose file that carries it (tools/release/src/bootstrap-preseed.ts). */
export const PRESEED_FILE = "docker/bootstrap-preseed.json";
const COMPOSE_FILE = "docker/compose.yaml";
const MANIFEST_FILE = "packages/kernel/bootstrap.json";
const HOSTS = ["not_configured", "available"] as const;
const HASH = /^bootstrap:v1:[0-9a-f]{64}$/;
const FIX =
  "run pnpm release:bootstrap-preseed --write (it downloads the pins and recomputes the hashes)";

/**
 * Rule `bootstrap-preseed` (offline, plan task 1.3f): the Compose quickstart's preseed was computed
 * for this tree. `docker/bootstrap-preseed.json` names the sha256 of `packages/kernel/bootstrap.json`
 * and the kernel's batch and review contracts, permission catalog version and isolated extension
 * points and surfaces. Changing a mark can change a pin's review even within the same version.
 * Recompute the hashes for every such change. `docker/compose.yaml` must carry exactly
 * the recorded hashes as the default of `CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS`. Whether the hashes
 * match the archives is proven by the compose smoke test, which needs the network.
 */
export async function checkBootstrapPreseed(root: string): Promise<Finding[]> {
  const at = (file: string, line: number, message: string): Finding => ({
    file: join(root, file),
    line,
    rule: "bootstrap-preseed",
    message,
  });
  let preseed: {
    manifestSha256?: unknown;
    batchContract?: unknown;
    reviewContract?: unknown;
    catalog?: unknown;
    isolatedSince?: unknown;
    isolatedSurfaceSince?: unknown;
    isolatedDeviceTransportsSince?: unknown;
    reviews?: Record<string, unknown>;
  };
  try {
    preseed = JSON.parse(await readFile(join(root, PRESEED_FILE), "utf8"));
  } catch (e) {
    return [at(PRESEED_FILE, 1, `cannot read the preseed (${(e as Error).message}); ${FIX}`)];
  }
  const findings: Finding[] = [];
  const manifest = await readBootstrapManifest(join(root, MANIFEST_FILE));
  if (preseed.manifestSha256 !== bootstrapManifestSha256(manifest)) {
    findings.push(at(PRESEED_FILE, 1, `computed for another ${MANIFEST_FILE}; ${FIX}`));
  }
  for (const [key, want] of [
    ["batchContract", BOOTSTRAP_REVIEW_CONTRACT],
    ["reviewContract", REVIEW_CONTRACT_VERSION],
    ["catalog", PERMISSION_CATALOG_VERSION],
  ] as const) {
    if (preseed[key] !== want) {
      findings.push(
        at(
          PRESEED_FILE,
          1,
          `computed with ${key} ${String(preseed[key])}, the kernel has ${want}; ${FIX}`,
        ),
      );
    }
  }
  if (canonicalPoints(preseed.isolatedSince) !== canonicalPoints(ISOLATED_SINCE)) {
    findings.push(
      at(
        PRESEED_FILE,
        1,
        `computed with isolatedSince ${canonicalPoints(preseed.isolatedSince)}, the kernel marks ${canonicalPoints(ISOLATED_SINCE)}; ${FIX}`,
      ),
    );
  }
  if (canonicalPoints(preseed.isolatedSurfaceSince) !== canonicalPoints(ISOLATED_SURFACE_SINCE)) {
    findings.push(at(PRESEED_FILE, 1, `isolatedSurfaceSince differs from the catalog. ${FIX}`));
  }
  if (
    canonicalPoints(preseed.isolatedDeviceTransportsSince) !==
    canonicalPoints(ISOLATED_DEVICE_TRANSPORTS_SINCE)
  ) {
    findings.push(
      at(PRESEED_FILE, 1, `isolatedDeviceTransportsSince differs from the catalog. ${FIX}`),
    );
  }
  const hashes = HOSTS.map((h) => preseed.reviews?.[h]);
  if (!hashes.every((h) => typeof h === "string" && HASH.test(h))) {
    findings.push(
      at(PRESEED_FILE, 1, `needs a bootstrap:v1 hash for ${HOSTS.join(" and ")}; ${FIX}`),
    );
    return findings;
  }
  const personal = preseed.reviews?.personal_storage;
  if (
    manifest.plugins.some((p) => p.name === "object-store-s3" && p.required) &&
    (typeof personal !== "string" || !HASH.test(personal) || hashes.includes(personal))
  ) {
    findings.push(at(PRESEED_FILE, 1, `needs a separate personal_storage review; ${FIX}`));
  }
  const want = `'\${CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS:-${JSON.stringify(hashes)}}'`;
  const lines = (await readFile(join(root, COMPOSE_FILE), "utf8")).split("\n");
  const index = lines.findIndex((l) => /^\s*CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS:/.test(l));
  if (index < 0) {
    findings.push(
      at(COMPOSE_FILE, 1, `has no CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS preseed; ${FIX}`),
    );
  } else if (lines[index]?.split(/:\s(.*)/)[1]?.trim() !== want) {
    findings.push(
      at(COMPOSE_FILE, index + 1, `the preseed is not the one ${PRESEED_FILE} records; ${FIX}`),
    );
  }
  return findings;
}

/**
 * Rule `bootstrap-preseed` (network half, `check:bootstrap --network`): the recorded hashes are the
 * fresh-deployment batch hashes of the pinned archives (`archives`, by entry name), recomputed with
 * this tree's kernel. Catches what the offline half cannot see: a changed risk sentence, review
 * logic or SDK compatibility without a contract or catalog bump.
 */
export async function checkBootstrapPreseedHashes(
  root: string,
  archives: ReadonlyMap<string, Uint8Array>,
  maxBytes: number,
): Promise<Finding[]> {
  const preseed = JSON.parse(await readFile(join(root, PRESEED_FILE), "utf8")) as {
    reviews?: Record<string, unknown>;
  };
  const manifest = await readBootstrapManifest(join(root, MANIFEST_FILE));
  const inputs = await bootstrapPinInputs(manifest, archives, maxBytes);
  const findings: Finding[] = [];
  const hosts = manifest.plugins.some((p) => p.name === "object-store-s3" && p.required)
    ? ([...HOSTS, "personal_storage"] as const)
    : HOSTS;
  for (const host of hosts) {
    const review =
      host === "personal_storage"
        ? freshBootstrapReview(inputs, host, personalComposeCleanup())
        : freshBootstrapReview(inputs, host);
    if (!review.complete) {
      const missing = review.entries.filter((e) => e.status === "unavailable");
      findings.push({
        file: join(root, PRESEED_FILE),
        line: 1,
        rule: "bootstrap-preseed",
        message: `cannot recompute the ${host} hash: ${missing.map((e) => `${e.name} (${e.problem})`).join(", ")}`,
      });
      continue;
    }
    if (preseed.reviews?.[host] !== review.hash) {
      findings.push({
        file: join(root, PRESEED_FILE),
        line: 1,
        rule: "bootstrap-preseed",
        message: `the ${host} hash of these pins is ${review.hash}, the preseed records ${String(preseed.reviews?.[host])}; ${FIX}`,
      });
    }
  }
  return findings;
}

function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** A points record as JSON with its keys sorted ("none" when it is not an object). */
function canonicalPoints(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "none";
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => compareKeys(a, b))),
  );
}
