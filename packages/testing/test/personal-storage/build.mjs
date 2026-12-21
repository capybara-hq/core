// Same native stages as docker/personal-store/lifecycle.mjs. Only the release package
// comes from the synthetic archive. Build a second supervisor without idle PING support.
import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundle } from "../../../../docker/personal-store/build.mjs";

const dir = process.argv[2];
const native = "docker/personal-store";
const app = join(dir, "app");
const identity = JSON.parse(readFileSync(join(app, "identity.json"), "utf8"));
await bundle(app, identity);
cpSync(native, join(dir, native), { recursive: true });
const source = readFileSync("docker/kernel.Dockerfile", "utf8");
const start = source.indexOf("FROM sources AS personal-package");
const end = source.indexOf("\nFROM ", start + 1);
assert(start > 0 && end > start);
const legacy = readFileSync(join(native, "slot.c"), "utf8");
const old = legacy.replace("if (!parse_ping(", "if (1 || !parse_ping(");
assert.notEqual(old, legacy);
writeFileSync(join(dir, "legacy.c"), old);
const dockerfile =
  source.slice(0, start) +
  "FROM scratch AS personal-package\nCOPY app /personal-out\n" +
  source.slice(end);
writeFileSync(
  join(dir, "Dockerfile"),
  dockerfile.replace(/^# syntax=.*\n/, "") +
    `
FROM personal-native AS legacy-native
COPY legacy.c ./
RUN gcc -O2 -Wall -Werror legacy.c -o /legacy
FROM personal-store AS legacy
COPY --from=legacy-native /legacy /slot
`,
);
