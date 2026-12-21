import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { packageChart } from "../src/helm.js";

it.runIf(process.env.CAPYBARA_TEST_HELM === "1")(
  "packages and renders the core version from immutable index references",
  () => {
    const out = mkdtempSync(join(tmpdir(), "cap-helm-"));
    try {
      const version = JSON.parse(readFileSync("apps/capybara/package.json", "utf8")).version;
      const digest = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
      const blobs = new Map<string, Buffer>();
      const manifests = ["amd64", "arm64"].map((architecture) => {
        const body = Buffer.from(
          JSON.stringify({ config: { digest: digest(Buffer.from(architecture)) } }),
        );
        blobs.set(digest(body), body);
        return {
          digest: digest(body),
          platform: { architecture, os: "linux" },
          mediaType: "application/vnd.oci.image.manifest.v1+json",
        };
      });
      const index = Buffer.from(
        JSON.stringify({ manifests, annotations: { "org.opencontainers.image.version": version } }),
      );
      const release = { version, run: "1234", revision: "a".repeat(40) };
      const read = (ref: string) => {
        if (ref.endsWith(`@${digest(index)}`)) return index;
        if (ref.includes("@")) {
          const child = blobs.get(ref.slice(ref.indexOf("@") + 1));
          if (!child) throw Error("Unexpected manifest reference");
          return child;
        }
        expect(ref).toMatch(
          /^ghcr\.io\/capybara-hq\/capybara-(api|worker|gateway|web|extension-runtime):/,
        );
        expect(ref.endsWith(`:${version}`)).toBe(true);
        return index;
      };
      for (const role of ["api", "worker", "gateway", "web", "extension-runtime"]) {
        const image = `capybara-${role}`;
        const dir = join(out, "published", `published-index-${image}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, `${image}.json`),
          JSON.stringify({ ...release, image, digest: digest(index) }),
        );
      }
      const archive = packageChart(release, out, read);
      const show = (key: string) =>
        parse(execFileSync("helm", ["show", key, archive], { encoding: "utf8" }));
      expect(show("chart")).toMatchObject({
        version,
        appVersion: version,
        annotations: {
          "capybara.dev/run": release.run,
          "org.opencontainers.image.revision": release.revision,
          "capybara.dev/extension-index": digest(index),
        },
      });
      const values = show("values");
      for (const role of ["api", "worker", "gateway", "web"])
        expect(values.images[role].digest).toBe(digest(index));
      expect(values.isolation.platformDigests).toEqual({
        amd64: manifests[0]?.digest,
        arm64: manifests[1]?.digest,
      });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
);

it("refuses a missing publication record before contacting the registry", () => {
  const out = mkdtempSync(join(tmpdir(), "cap-helm-missing-"));
  try {
    const version = JSON.parse(readFileSync("apps/capybara/package.json", "utf8")).version;
    expect(() =>
      packageChart({ version, run: "1234", revision: "a".repeat(40) }, out, () => {
        throw Error("Unexpected registry lookup");
      }),
    ).toThrow(/published-index-capybara-api/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
