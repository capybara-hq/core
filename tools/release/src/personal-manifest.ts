// Run with Node's type stripping on the exact release checkout. No package installation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "../../..");
const sources = [
  "apps/capybara/package.json",
  "packages/plugin-sdk/package.json",
  "packages/kernel/package.json",
  "packages/kernel/bootstrap.json",
  "packages/kernel/src/packages/sigstore-trusted-root.json",
  "docker/bootstrap-preseed.json",
  "docker/personal.sh",
  "docker/personal.pl",
  "docker/compose.personal.yaml",
  "docker/db-roles.sql",
  ".github/workflows/release.yml",
];
const roles = ["api", "worker", "gateway", "web", "personal-store"] as const;
type Role = (typeof roles)[number];
type Arch = "amd64" | "arm64";
interface Release {
  version: string;
  revision: string;
  review: string;
  identity: Record<string, string>;
}
interface Evidence {
  title: string;
  version: string;
  revision: string;
  os: string;
  arch: string;
  digest: string;
  identity?: unknown;
}

export function personalManifest(
  { version, revision, review, identity }: Release,
  inspect: (role: Role, arch: Arch) => Evidence,
) {
  assert.match(revision, /^[0-9a-f]{40}$/);
  assert.match(review, /^bootstrap:v1:[0-9a-f]{64}$/);
  assert(identity && typeof identity === "object");
  const seen = new Set<string>();
  function platform(arch: Arch) {
    const images = {} as Record<Role, string>;
    for (const role of roles) {
      const image = inspect(role, arch);
      assert.equal(image.os, "linux");
      assert.equal(image.arch, arch);
      assert.equal(image.title, `capybara-${role}`);
      assert.equal(image.version, version);
      assert.equal(image.revision, revision);
      assert.match(image.digest, /^sha256:[a-f0-9]{64}$/);
      assert(!seen.has(image.digest));
      seen.add(image.digest);
      if (role === "personal-store") assert.deepEqual(image.identity, identity);
      images[role] = image.digest;
    }
    return { images, identity };
  }
  const platforms = { amd64: platform("amd64"), arm64: platform("arm64") };
  return {
    version,
    revision,
    review,
    sources: Object.fromEntries(
      sources.map((path) => [
        path,
        createHash("sha256")
          .update(readFileSync(join(root, path)))
          .digest("hex"),
      ]),
    ),
    platforms,
  };
}

function docker(...args: string[]) {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

interface Publication {
  image: string;
  version: string;
  revision: string;
  run: string;
}

// Only the publishing job's Buildx result authorizes an index. A mutable version tag
// can veto a release if it moved, but cannot select the bytes that get signed.
export function publishedIndex(record: unknown, expected: Publication, observed: string) {
  assert.match(observed, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(record, { ...expected, digest: observed });
  return (record as Publication & { digest: string }).digest;
}

function inspectPublished(version: string, role: Role, arch: Arch): Evidence {
  const name = `capybara-${role}`;
  const repo = `ghcr.io/capybara-hq/${name}`;
  const { GITHUB_SHA: revision, GITHUB_RUN_ID: run, RUNNER_TEMP: temp } = process.env;
  assert(revision && run && temp);
  const published = JSON.parse(readFileSync(join(temp, "published", `${name}.json`), "utf8"));
  const description = docker("buildx", "imagetools", "inspect", `${repo}:${version}`);
  const observed = description.match(/^Digest:\s+(sha256:[0-9a-f]{64})\s*$/m)?.[1];
  assert(observed);
  const pinned = publishedIndex(published, { image: name, version, revision, run }, observed);
  const index = JSON.parse(docker("buildx", "imagetools", "inspect", "--raw", `${repo}@${pinned}`));
  const matches = index.manifests.filter(
    (m: { platform?: { os: string; architecture: string } }) =>
      m.platform?.os === "linux" && m.platform.architecture === arch,
  );
  assert.equal(matches.length, 1);
  const digest = matches[0].digest;
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  const image = `${repo}@${digest}`;
  const platform = `linux/${arch}`;
  docker("pull", "--platform", platform, image);
  const [config] = JSON.parse(docker("image", "inspect", image));
  const labels = config.Config.Labels;
  const evidence: Evidence = {
    title: labels["org.opencontainers.image.title"],
    revision: labels["org.opencontainers.image.revision"],
    version: labels["org.opencontainers.image.version"],
    arch: config.Architecture,
    os: config.Os,
    digest,
  };
  assert.equal(labels["org.opencontainers.image.source"], "https://github.com/capybara-hq/core");
  if (role === "personal-store") {
    // Never execute an image in the signing job.
    const dir = mkdtempSync(join(tmpdir(), "identity-"));
    try {
      const id = docker("create", "--network", "none", "--platform", platform, image);
      try {
        const file = join(dir, "identity.json");
        docker("cp", `${id}:/app/identity.json`, file);
        evidence.identity = JSON.parse(readFileSync(file, "utf8"));
      } finally {
        docker("rm", "-v", id);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return evidence;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { VERSION: version, GITHUB_SHA: revision } = process.env;
  assert(version && revision);
  const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
  assert.equal(version, read("apps/capybara/package.json").version);
  const preseed = read("docker/bootstrap-preseed.json");
  const identity = preseed.personalStorage;
  assert.equal(identity.sdkVersion, read("packages/plugin-sdk/package.json").version);
  const record = personalManifest(
    { version, revision, identity, review: preseed.reviews.personal_storage },
    (role, arch) => inspectPublished(version, role, arch),
  );
  writeFileSync("personal.json", `${JSON.stringify(record)}\n`, { flag: "wx" });
}
