import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkImageTag, syncImageTag } from "../src/image-tag.js";
import { checkCopiedFiles, checkReleaseMetadata } from "../src/release-metadata.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/release-metadata/${name}`, import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("checkReleaseMetadata", () => {
  it("passes when published packages carry repository metadata and the rest are private", () => {
    expect(checkReleaseMetadata(fixture("clean"))).toEqual([]);
  });

  it("reports missing / wrong repository, description, homepage, files and public must-be-private packages", () => {
    const root = fixture("violations");
    const f = checkReleaseMetadata(root).map((x) => [
      relative(root, x.file).split("\\").join("/"),
      x.rule,
    ]);
    expect(f).toEqual([
      ["apps/web/package.json", "release-image-version"],
      [".changeset/config.json", "release-image-version"],
      ["docker/compose.yaml", "release-image-tag"],
      ["docker/.env.example", "release-image-tag"],
      ["packages/testing/src/isolation/runtime-image.ts", "release-image-tag"],
      ["packages/testing/isolation/extension-engine-proxy.haproxy.cfg", "release-copied-file"],
      ["packages/testing/src/isolation/stack.ts", "release-copied-file"],
      ["apps/capybara/package.json", "release-kernel-pin"],
      ["packages/design/package.json", "release-private"],
      ["packages/no-files-homepage/package.json", "release-homepage"],
      ["packages/no-files-homepage/package.json", "release-files"],
      ["packages/no-repo/package.json", "release-readme"],
      ["packages/no-repo/package.json", "release-notice"],
      ["packages/no-repo/package.json", "release-repository"],
      ["packages/stale-notice/package.json", "release-notice"],
    ]);
  });

  it("requires apps/capybara and testing to pin the kernel at workspace:*", () => {
    const f = checkReleaseMetadata(fixture("violations")).find(
      (x) => x.rule === "release-kernel-pin",
    );
    expect(f?.message).toContain("found workspace:^");
  });

  it("says whether the NOTICE is missing or differs from the repository's", () => {
    const msg = (dir: string) =>
      checkReleaseMetadata(fixture("violations")).find(
        (x) => x.rule === "release-notice" && x.file.includes(dir),
      )?.message;
    expect(msg("no-repo")).toMatch(/needs a copy of the repository NOTICE/);
    expect(msg("stale-notice")).toMatch(/differs from the repository NOTICE/);
  });

  it("names the expected repository directory in the message", () => {
    const f = checkReleaseMetadata(fixture("violations")).find(
      (x) =>
        x.file === join(fixture("violations"), "packages/no-repo/package.json") &&
        x.rule === "release-repository",
    );
    expect(f?.message).toContain('"directory": "packages/no-repo"');
  });

  it("names both versions when the image tag source and the web app differ", () => {
    const f = checkReleaseMetadata(fixture("violations")).find(
      (x) => x.file === join(fixture("violations"), "apps/web/package.json"),
    );
    expect(f?.message).toContain("0.1.0");
    expect(f?.message).toContain("0.2.0");
  });

  it("points at the stale compose default and names both versions", () => {
    const root = fixture("violations");
    const f = checkImageTag(root);
    expect(f.map((x) => [relative(root, x.file).split("\\").join("/"), x.line])).toEqual([
      ["docker/compose.yaml", 5],
      ["docker/.env.example", 2],
      ["packages/testing/src/isolation/runtime-image.ts", 2],
    ]);
    expect(f[0]?.message).toContain('"0.1.0"');
    expect(f[0]?.message).toContain("0.2.0");
  });

  it("syncImageTag rewrites every default to the apps/capybara version", () => {
    const dir = mkdtempSync(join(tmpdir(), "image-tag-"));
    try {
      cpSync(fixture("violations"), dir, { recursive: true });
      expect(syncImageTag(dir).sort()).toEqual([
        "docker/.env.example",
        "docker/compose.yaml",
        "packages/testing/src/isolation/runtime-image.ts",
      ]);
      expect(checkImageTag(dir)).toEqual([]);
      expect(readFileSync(join(dir, "docker/compose.yaml"), "utf8")).not.toContain("0.1.0");
      expect(readFileSync(join(dir, "docker/.env.example"), "utf8")).toBe(
        "# Image version\n# CAPYBARA_VERSION=0.2.0\n",
      );
      expect(
        readFileSync(join(dir, "packages/testing/src/isolation/runtime-image.ts"), "utf8"),
      ).toContain('"ghcr.io/capybara-hq/capybara-extension-runtime:0.2.0"');
      // Idempotent: nothing left to change.
      expect(syncImageTag(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the copy that differs from its repository source and the stale pinned image", () => {
    const root = fixture("violations");
    const f = checkCopiedFiles(root);
    expect(f.map((x) => relative(root, x.file).split("\\").join("/"))).toEqual([
      "packages/testing/isolation/extension-engine-proxy.haproxy.cfg",
      "packages/testing/src/isolation/stack.ts",
    ]);
    expect(f[0]?.message).toContain("docker/extension-engine-proxy/haproxy.cfg");
    expect(f[1]?.message).toContain(`haproxy:3.2-alpine@sha256:${"b".repeat(64)}`);
  });

  it("reports a moved source, a moved pinned value and a moved image tag file", () => {
    const dir = mkdtempSync(join(tmpdir(), "copied-file-moved-"));
    try {
      cpSync(fixture("clean"), dir, { recursive: true });
      expect(checkCopiedFiles(dir)).toEqual([]);
      expect(checkImageTag(dir)).toEqual([]);
      rmSync(join(dir, "docker/extension-engine-proxy/haproxy.cfg"));
      rmSync(join(dir, "docker/compose.extension-isolation.yaml"));
      rmSync(join(dir, "packages/testing/src/isolation/runtime-image.ts"));
      expect(checkCopiedFiles(dir).map((x) => relative(dir, x.file))).toEqual([
        "docker/extension-engine-proxy/haproxy.cfg",
        "docker/compose.extension-isolation.yaml",
      ]);
      expect(checkImageTag(dir).map((x) => [relative(dir, x.file), x.message])).toEqual([
        ["packages/testing/src/isolation/runtime-image.ts", expect.stringContaining("is missing")],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a missing copy and accepts a byte-identical one", () => {
    const dir = mkdtempSync(join(tmpdir(), "copied-file-"));
    try {
      cpSync(fixture("violations"), dir, { recursive: true });
      const copy = join(dir, "packages/testing/isolation/extension-engine-proxy.haproxy.cfg");
      rmSync(copy);
      const copyFindings = () =>
        checkCopiedFiles(dir).filter((x) => x.file.endsWith(".haproxy.cfg"));
      expect(copyFindings().map((x) => x.message)).toEqual([
        expect.stringContaining("must be a byte-identical copy"),
      ]);
      cpSync(join(dir, "docker/extension-engine-proxy/haproxy.cfg"), copy);
      expect(copyFindings()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes on the repository", () => {
    expect(checkReleaseMetadata(repoRoot)).toEqual([]);
  });
});
