import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

interface Descriptor {
  platform?: { architecture: string; os: string };
  digest: string;
  mediaType: string;
}
export function platforms(index: { manifests: Descriptor[] }) {
  function child(arch: string) {
    const entries = index.manifests.filter(
      (d) => d.platform?.architecture === arch && d.platform.os === "linux",
    );
    const d = entries[0];
    if (
      !d ||
      entries.length !== 1 ||
      !/^sha256:[0-9a-f]{64}$/.test(d.digest) ||
      ![
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].includes(d.mediaType)
    )
      throw Error(`Expected exactly one image manifest for linux/${arch}`);
    return d.digest;
  }
  const amd64 = child("amd64"),
    arm64 = child("arm64");
  if (amd64 === arm64) throw Error("Platform manifests must differ");
  return { amd64, arm64 };
}

function inspect(ref: string) {
  return execFileSync("docker", ["buildx", "imagetools", "inspect", "--raw", ref]);
}
const hash = (raw: Buffer) => `sha256:${createHash("sha256").update(raw).digest("hex")}`;

interface Release {
  version: string;
  revision: string;
  run: string;
}

export function publication(record: unknown, release: Release, image: string, observed: string) {
  assert.match(release.revision, /^[0-9a-f]{40}$/);
  assert.match(release.run, /^[1-9][0-9]*$/);
  assert.match(observed, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(
    record,
    { ...release, image, digest: observed },
    `Publication mismatch for ${image}`,
  );
  return observed;
}

export function packageChart(
  release: Release,
  out: string,
  read: (ref: string) => Buffer = inspect,
) {
  const { version } = release;
  if (
    !version ||
    version !== JSON.parse(readFileSync("apps/capybara/package.json", "utf8")).version
  )
    throw Error("Wrong core version");
  const chart = join(out, "capybara");
  cpSync("docker/helm/capybara", chart, { recursive: true, errorOnExist: true, force: false });
  const file = join(chart, "values.yaml");
  const values = parse(readFileSync(file, "utf8"));
  for (const role of ["api", "worker", "gateway", "web", "extension-runtime"]) {
    const image = `capybara-${role}`;
    const repo = `ghcr.io/capybara-hq/${image}`;
    const proof = join(out, "published", `published-index-${image}`, `${image}.json`);
    const record = JSON.parse(readFileSync(proof, "utf8"));
    // The tag may veto the run's publication, but cannot substitute another index.
    const pin = publication(record, release, image, hash(read(`${repo}:${version}`)));
    const raw = read(`${repo}@${pin}`);
    if (hash(raw) !== pin) throw Error(`Wrong published index for ${image}`);
    const index = JSON.parse(raw.toString());
    if (index.annotations?.["org.opencontainers.image.version"] !== version)
      throw Error(`Version mismatch for ${role}`);
    const children = platforms(index);
    for (const digest of Object.values(children)) {
      const child = read(`${repo}@${digest}`);
      if (hash(child) !== digest || !JSON.parse(child.toString()).config?.digest)
        throw Error(`Invalid child manifest for ${role}`);
    }
    if (role === "extension-runtime") {
      if (values.isolation.kubernetes.imageRepository !== repo)
        throw Error("Unexpected runtime repository");
      const metadata = join(chart, "Chart.yaml");
      const manifest = parse(readFileSync(metadata, "utf8"));
      manifest.annotations = {
        ...manifest.annotations,
        "capybara.dev/run": release.run,
        "org.opencontainers.image.revision": release.revision,
        "capybara.dev/extension-index": pin,
      };
      writeFileSync(metadata, stringify(manifest));
      values.isolation.platformDigests = children;
    } else {
      if (values.images[role].repository !== repo) throw Error("Unexpected role repository");
      values.images[role].digest = pin;
    }
  }
  writeFileSync(file, stringify(values));
  execFileSync(
    "helm",
    ["package", chart, "--destination", out, "--version", version, "--app-version", version],
    { stdio: "inherit" },
  );
  const archive = join(out, `capybara-${version}.tgz`);
  execFileSync("helm", [
    "template",
    "capybara",
    archive,
    "-f",
    "docker/helm/capybara/ci/default-values.yaml",
  ]);
  return archive;
}
