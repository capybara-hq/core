import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { initTUF } from "@sigstore/tuf";
import { checkTrustMaterial } from "../sigstore-root.js";
import { root } from "./report.js";

const { values } = parseArgs({ options: { write: { type: "boolean" } } });
const directory = join(root, "packages/kernel/src/packages");
const rootsFile = join(directory, "sigstore-trusted-root.json");
const keysFile = join(directory, "npm-publish-keys.json");
const cache = await mkdtemp(join(tmpdir(), "capybara-sigstore-tuf-"));

function requireCoverage(anchor: unknown, keys: unknown, label: string): void {
  const failing = checkTrustMaterial(anchor, keys, new Date());
  if (failing.length > 0) {
    throw new Error(`${label} has gaps in the next 30 days: ${failing.join(", ")}`);
  }
}

try {
  const tuf = await initTUF({ cachePath: cache });
  const [rootTarget, npmTarget] = await Promise.all([
    tuf.getTarget("trusted_root.json"),
    tuf.getTarget("registry.npmjs.org/keys.json"),
  ]);
  const trusted = JSON.parse(rootTarget);
  const npm = JSON.parse(npmTarget) as { keys: { keyUsage: string }[] };
  const keys = { keys: npm.keys.filter((key) => key.keyUsage === "npm:attestations") };
  requireCoverage(trusted, keys, "Authenticated Sigstore TUF data");

  if (values.write) {
    await Promise.all([
      writeFile(rootsFile, `${JSON.stringify(trusted, null, 2)}\n`),
      writeFile(keysFile, `${JSON.stringify(keys, null, 2)}\n`),
    ]);
    console.log("Refreshed bundled Sigstore trust material from TUF");
  } else {
    const [bundled, bundledKeys] = await Promise.all([
      readFile(rootsFile, "utf8").then((file) => JSON.parse(file)),
      readFile(keysFile, "utf8").then((file) => JSON.parse(file)),
    ]);
    requireCoverage(bundled, bundledKeys, "Bundled Sigstore trust material");
    if (!isDeepStrictEqual(bundled, trusted) || !isDeepStrictEqual(bundledKeys, keys)) {
      throw new Error(
        "Bundled Sigstore trust material differs from TUF; run pnpm gen:sigstore-root",
      );
    }
    console.log("Bundled Sigstore trust material matches TUF and covers the next 30 days");
  }
} finally {
  await rm(cache, { recursive: true, force: true });
}
