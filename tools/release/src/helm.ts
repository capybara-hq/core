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

export function packageChart(
  version: string,
  out: string,
  read: (ref: string) => Buffer = inspect,
) {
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
    const repo = `ghcr.io/capybara-hq/capybara-${role}`;
    const raw = read(`${repo}:${version}`);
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
      values.isolation.platformDigests = children;
    } else {
      if (values.images[role].repository !== repo) throw Error("Unexpected role repository");
      values.images[role].digest = hash(raw);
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
