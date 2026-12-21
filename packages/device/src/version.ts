import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PROGRAM_BIN_PATH = fileURLToPath(
  new URL("../bin/capybara-device.mjs", import.meta.url),
);

/** The version of this package (src/ and dist/ both sit one level below package.json). */
const pkg = (() => {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    return JSON.parse(raw) as { version: string; engines?: { node?: string } };
  } catch {
    return { version: "0.0.0" };
  }
})();
export const PROGRAM_VERSION = pkg.version;
export const NODE_ENGINE = pkg.engines?.node;
