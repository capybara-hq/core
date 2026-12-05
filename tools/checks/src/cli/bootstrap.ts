import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  KernelConfigSchema,
  loadBootstrapManifest,
  resolveBootstrapPackages,
} from "@capybara-hq/kernel";
import { SANDBOX_RUNTIME_SOURCE } from "@capybara-hq/plugin-sdk";
import { DEFAULT_NPM_REGISTRY } from "@capybara-hq/plugin-tools/pack";
import { BOOTSTRAP_COMPOSE_FILES, checkBootstrap, SANDBOX_PROXY_HAPROXY } from "../bootstrap.js";
import { checkBootstrapPreseed, checkBootstrapPreseedHashes } from "../bootstrap-preseed.js";
import { report, root } from "./report.js";

// `--write` updates stale versions and integrities in bootstrap.json instead of reporting them.
// `--network` and `--write` also check publisher proof and check the npm entries against the registry (`--registry`, default
// CAPYBARA_PACKAGES__NPM_REGISTRY or the public registry) and the official marketplace commit
// (`--marketplace-url` reads it from a mirror repository instead of `marketplace.url`);
// CAPYBARA_PACKAGES__NPM_TOKEN is sent to a private registry's origin. The compose files' git build
// contexts of the plugins repository are checked against marketplace.commit (offline), and with
// --network their Dockerfiles, the device-docker plugin's copy of the socket proxy config there and
// the image's SHA256SUMS against the SDK runtime digests (SANDBOX_RUNTIME_SOURCE: the staged set
// or a digest it accepts).
const { values } = parseArgs({
  options: {
    write: { type: "boolean", default: false },
    network: { type: "boolean", default: false },
    registry: { type: "string" },
    "marketplace-url": { type: "string" },
  },
});
const registry =
  values.registry ?? (process.env.CAPYBARA_PACKAGES__NPM_REGISTRY || DEFAULT_NPM_REGISTRY);
const marketplaceUrl = values["marketplace-url"];
const npmToken = process.env.CAPYBARA_PACKAGES__NPM_TOKEN || undefined;

report(
  values.network || values.write
    ? "Bootstrap manifest (with npm and the marketplace)"
    : "Bootstrap manifest",
  await checkBootstrap(join(root, "packages/kernel/bootstrap.json"), root, {
    write: values.write,
    fixedSet: true,
    composeFiles: BOOTSTRAP_COMPOSE_FILES.map((f) => join(root, f)),
    haproxyFile: join(root, SANDBOX_PROXY_HAPROXY),
    sandboxRuntime: {
      files: SANDBOX_RUNTIME_SOURCE.files,
      accepted: SANDBOX_RUNTIME_SOURCE.accepted,
    },
    ...((values.network || values.write) && {
      network: {
        registry,
        verifyPublisher: true,
        reportProof: (revision, digest) =>
          console.log(`Verified publisher ${revision} (${digest})`),
        ...(marketplaceUrl !== undefined && { marketplaceUrl }),
        ...(npmToken !== undefined && { npmToken }),
      },
    }),
  }),
);

// The Compose quickstart's review preseed (plan task 1.3f): offline, it was computed for these pins
// and this kernel's contracts; with --network, its hashes are recomputed from the downloaded pins.
// Not with --write: pnpm version-packages regenerates the preseed right after it moved the pins.
if (!values.write) {
  const findings = await checkBootstrapPreseed(root);
  if (values.network) {
    const manifest = await loadBootstrapManifest({});
    const shape = KernelConfigSchema.shape;
    const packages = shape.packages.parse({
      npmRegistry: registry,
      ...(npmToken !== undefined && { npmToken }),
    });
    const archives = await resolveBootstrapPackages(manifest, {
      config: { packages, marketplaces: shape.marketplaces.parse({}), net: shape.net.parse({}) },
    });
    findings.push(...(await checkBootstrapPreseedHashes(root, archives, packages.maxBytes)));
  }
  report(
    values.network ? "Bootstrap review preseed (recomputed)" : "Bootstrap review preseed",
    findings,
  );
}
