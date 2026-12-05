/**
 * Computes the Compose quickstart's bootstrap review preseed (see bootstrap-preseed.ts).
 *
 *   pnpm release:bootstrap-preseed [--write] [--dir <offline bootstrap directory>]
 *
 * Reads every pin of packages/kernel/bootstrap.json from `--dir` when a file there has its sha512,
 * else from the npm registry (CAPYBARA_PACKAGES__NPM_REGISTRY for a mirror), verified against the
 * pin. Prints the preseed; `--write` also writes docker/bootstrap-preseed.json and the default of
 * CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS in docker/compose.yaml. `pnpm version-packages` runs it with
 * `--write`, so every release's compose.yaml carries the hashes of its own pins.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  KernelConfigSchema,
  loadBootstrapManifest,
  resolveBootstrapPackages,
} from "@capybara-hq/kernel";
import { computePreseed, PreseedError, writePreseed } from "./bootstrap-preseed.js";

const root = resolve(import.meta.dirname, "../../..");

const { values } = parseArgs({
  options: { write: { type: "boolean" }, dir: { type: "string" } },
  strict: true,
});

try {
  const manifest = await loadBootstrapManifest({});
  // The registry, its token and the size limit as a kernel reads them (defaults otherwise)
  const shape = KernelConfigSchema.shape;
  const registry = process.env.CAPYBARA_PACKAGES__NPM_REGISTRY;
  const packages = shape.packages.parse(registry !== undefined ? { npmRegistry: registry } : {});
  const archives = await resolveBootstrapPackages(manifest, {
    ...(values.dir !== undefined && { dir: resolve(values.dir) }),
    config: {
      packages,
      marketplaces: shape.marketplaces.parse({}),
      net: shape.net.parse({}),
    },
  });
  const preseed = await computePreseed({ manifest, archives, maxBytes: packages.maxBytes });
  console.log(JSON.stringify(preseed, null, 2));
  if (values.write) {
    await writePreseed(root, preseed);
    console.log("wrote docker/bootstrap-preseed.json and docker/compose.yaml");
  }
} catch (e) {
  console.error(
    `bootstrap preseed: ${e instanceof PreseedError || e instanceof Error ? e.message : String(e)}`,
  );
  process.exit(1);
}
