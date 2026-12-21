// Synthetic release and Docker responses for the launcher smoke. No daemon calls.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { personalManifest } from "../../tools/release/src/personal-manifest.ts";

const [home, root] = process.argv.slice(2);
const read = (p) => JSON.parse(readFileSync(p));
const seed = read("docker/bootstrap-preseed.json");
const hash = (s) => createHash("sha256").update(s).digest("hex");
const version = read("apps/capybara/package.json").version;
const revision = "1".repeat(40);
const identity = seed.personalStorage;
const manifest = personalManifest(
  { version, revision, identity, review: seed.reviews.personal_storage },
  (role, arch) => ({
    title: `capybara-${role}`,
    os: "linux",
    arch,
    version,
    revision,
    identity,
    digest: `sha256:${hash(role + arch)}`,
  }),
);
for (const file of Object.keys(manifest.sources)) {
  const dest = join(root, file);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(file, dest);
}
writeFileSync(join(home, "personal.json"), JSON.stringify(manifest));
const env = Object.entries(manifest.platforms.arm64.images).map(
  ([role, d]) =>
    `export PERSONAL_${role === "personal-store" ? "STORE" : role.toUpperCase()}_DIGEST=${d}`,
);
writeFileSync(
  join(home, "digest.env"),
  [...env, `export PERSONAL_REVIEW=${manifest.review}`].join("\n"),
);
