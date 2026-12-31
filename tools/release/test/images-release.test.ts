import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IMAGES, type TagState } from "../src/images.js";
import { imageOutputs, planImageRelease } from "../src/images-release.js";

let root: string;
const write = (dir: string, pkg: Record<string, unknown>) => {
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, "package.json"), JSON.stringify(pkg));
};

/** `packages/kernel/bootstrap.json` with one entry per source (npm pins at `npmVersion`). */
const writeBootstrap = (...sources: ("npm" | "workspace")[]) => writePins("0.1.0", ...sources);
const writePins = (npmVersion: string, ...sources: ("npm" | "workspace")[]) =>
  writeFileSync(
    join(root, "packages/kernel/bootstrap.json"),
    JSON.stringify({
      schemaVersion: 1,
      plugins: sources.map((source, i) => ({
        name: `boot-${i}`,
        source,
        version: source === "npm" ? npmVersion : "0.1.0",
        integrity: "sha512-x",
        ...(source === "npm"
          ? { npm: `@capybara-hq/plugin-boot-${i}` }
          : { path: `plugins/b${i}` }),
      })),
    }),
  );

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "images-release-"));
  write("apps/capybara", { name: "@capybara-hq/capybara", version: "0.1.1", private: true });
  write("packages/kernel", { name: "@capybara-hq/kernel", version: "0.1.1" });
  writeBootstrap("npm", "npm");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const present = async (): Promise<TagState> => "present";
const missing = async (): Promise<TagState> => "missing";
const quiet = () => {};

describe("planImageRelease", () => {
  it("auto: npmReleased comes from the registry; nothing on npm -> no ghcr lookups", async () => {
    let looked = 0;
    const p = await planImageRelease({
      mode: "auto",
      root,
      log: quiet,
      publishedVersions: async () => [],
      tagState: async () => {
        looked++;
        return "missing";
      },
    });
    expect(p).toMatchObject({ push: false, build: [] });
    expect(p.reason).toMatch(/nothing is on npm/);
    expect(looked).toBe(0);
  });

  it("auto: released on npm -> builds the missing images", async () => {
    const p = await planImageRelease({
      mode: "auto",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.0"],
      tagState: missing,
      listTags: async () => ["0.1.0", "latest"],
    });
    expect(p).toMatchObject({ version: "0.1.1", push: true });
    expect(p.build.map((t) => t.latest)).toEqual(IMAGES.map(() => true));
  });

  it("re-running an old failed run rebuilds that run's own version, without latest", async () => {
    // The old commit's tree says 0.1.1; main has moved on and 0.1.2 is already released.
    const asked: string[] = [];
    const p = await planImageRelease({
      mode: "auto",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.1", "0.1.2"],
      tagState: async (image, tag) => {
        asked.push(tag);
        return image === "capybara-web" ? "missing" : "present";
      },
      listTags: async () => ["0.1.0", "0.1.2", "latest"],
    });
    expect(p.version).toBe("0.1.1");
    expect(p.build).toEqual([expect.objectContaining({ image: "capybara-web", latest: false })]);
    expect(new Set(asked)).toEqual(new Set(["0.1.1"]));
  });

  it("never builds a version other than the apps/capybara version of its own tree", async () => {
    for (const mode of ["auto", "manual", "dry-run"] as const) {
      write("apps/capybara", { name: "@capybara-hq/capybara", version: "0.4.0", private: true });
      const asked = new Set<string>();
      const p = await planImageRelease({
        mode,
        root,
        log: quiet,
        publishedVersions: async () => ["0.3.0", "0.5.0"],
        tagState: async (_image, tag) => {
          asked.add(tag);
          return "missing";
        },
        listTags: async () => ["0.5.0", "9.9.9"],
      });
      expect(p.version, mode).toBe("0.4.0");
      expect(
        [...asked].every((t) => t === "0.4.0"),
        mode,
      ).toBe(true);
    }
  });

  it("manual: a higher existing tag keeps latest", async () => {
    const p = await planImageRelease({
      mode: "manual",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.1"],
      tagState: async (image) => (image === "capybara-web" ? "missing" : "present"),
      listTags: async () => ["0.1.1", "0.2.0"],
    });
    expect(p.build.map((t) => [t.image, t.latest])).toEqual([["capybara-web", false]]);
  });

  it("manual: the first release keeps latest although npm already shows it", async () => {
    // The real order: the `publish` job of the same run has already put 0.1.1 on npm, and none of
    // the four image packages exists yet, so every lookup is denied and there are no tags at all.
    const p = await planImageRelease({
      mode: "manual",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.1"],
      tagState: async () => "denied",
      listTags: async () => [],
    });
    expect(p.build).toHaveLength(IMAGES.length);
    expect(p.build.every((t) => t.latest)).toBe(true);
  });

  it("manual: re-running an old run while ghcr access is denied never tags latest", async () => {
    // Private packages or a token problem: every lookup is denied and listTags reads []. npm shows
    // a newer version than this tree's 0.1.1, so this is not the first release.
    const p = await planImageRelease({
      mode: "manual",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.1", "0.1.2"],
      tagState: async () => "denied",
      listTags: async () => [],
    });
    expect(p.build).toHaveLength(IMAGES.length);
    expect(p.build.some((t) => t.latest)).toBe(false);
  });

  it("manual: once some image package exists, a denied lookup drops latest", async () => {
    const p = await planImageRelease({
      mode: "manual",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.0", "0.1.1"],
      tagState: async (image) => (image === "capybara-web" ? "denied" : "missing"),
      listTags: async (image) => (image === "capybara-web" ? [] : ["0.1.0", "latest"]),
    });
    expect(Object.fromEntries(p.build.map((t) => [t.image, t.latest]))).toEqual({
      "capybara-api": true,
      "capybara-worker": true,
      "capybara-gateway": true,
      "capybara-web": false,
      "capybara-extension-runtime": true,
      "capybara-personal-store": true,
    });
  });

  it("bootstrap.json with a workspace entry: nothing planned in auto and manual, no lookups", async () => {
    writeBootstrap("npm", "workspace");
    for (const mode of ["auto", "manual"] as const) {
      let looked = 0;
      const p = await planImageRelease({
        mode,
        root,
        log: quiet,
        publishedVersions: async () => ["0.1.1"],
        tagState: async () => {
          looked++;
          return "missing";
        },
        listTags: async () => [],
      });
      expect(p, mode).toMatchObject({ push: false, build: [] });
      expect(p.reason, mode).toMatch(
        /^bootstrap\.json has workspace entries: images are released only with npm-pinned bootstrap plugins \(boot-1\)$/,
      );
      expect(looked, mode).toBe(0);
    }
    // A dry run still builds every image.
    const dry = await planImageRelease({ mode: "dry-run", root, log: quiet });
    expect(dry.build).toHaveLength(IMAGES.length);
  });

  it("a stable apps/capybara with an rc npm pin plans nothing (an rc image with it is fine)", async () => {
    writePins("0.1.0-rc.1", "npm", "npm");
    const deps = {
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.1"],
      tagState: missing,
      listTags: async () => [],
    };
    const p = await planImageRelease({ ...deps, mode: "manual" });
    expect(p).toMatchObject({ push: false, build: [] });
    expect(p.reason).toMatch(/boot-0@0\.1\.0-rc\.1, boot-1@0\.1\.0-rc\.1$/);
    write("apps/capybara", { name: "@capybara-hq/capybara", version: "0.1.1-rc.0", private: true });
    expect((await planImageRelease({ ...deps, mode: "manual" })).push).toBe(true);
  });

  it("bootstrap.json entries that are not objects fail the plan", async () => {
    writeFileSync(
      join(root, "packages/kernel/bootstrap.json"),
      JSON.stringify({ schemaVersion: 1, plugins: ["openai-compatible"] }),
    );
    await expect(
      planImageRelease({
        mode: "manual",
        root,
        log: quiet,
        publishedVersions: async () => ["0.1.1"],
        tagState: missing,
        listTags: async () => [],
      }),
    ).rejects.toThrow(/bootstrap\.json: plugins\[0\] is not an object/);
  });

  it("an unreadable bootstrap.json fails the plan instead of opening the gate", async () => {
    writeFileSync(join(root, "packages/kernel/bootstrap.json"), "{}");
    await expect(
      planImageRelease({
        mode: "manual",
        root,
        log: quiet,
        publishedVersions: async () => ["0.1.1"],
        tagState: missing,
        listTags: async () => [],
      }),
    ).rejects.toThrow(/bootstrap\.json/);
  });

  it("manual: the first release as 0.1.0-rc.0 builds every image without latest", async () => {
    write("apps/capybara", { name: "@capybara-hq/capybara", version: "0.1.0-rc.0", private: true });
    write("packages/kernel", { name: "@capybara-hq/kernel", version: "0.1.0-rc.0" });
    const p = await planImageRelease({
      mode: "manual",
      root,
      log: quiet,
      // The `publish` job of the same run has already put the rc on npm.
      publishedVersions: async () => ["0.1.0-rc.0"],
      tagState: async () => "denied",
      listTags: async () => [],
    });
    expect(p).toMatchObject({ version: "0.1.0-rc.0", push: true, latest: false });
    expect(p.build).toHaveLength(IMAGES.length);
    expect(p.build.some((t) => t.latest)).toBe(false);
  });

  it("dry-run: no lookups at all", async () => {
    const p = await planImageRelease({
      mode: "dry-run",
      root,
      tagState: present,
      publishedVersions: async () => {
        throw new Error("npm must not be asked");
      },
    });
    expect(p).toMatchObject({ push: false });
    expect(p.build).toHaveLength(IMAGES.length);
  });

  it("rejects partial recovery from commit B after commit A tagged a subset, and resumes cleanly on commit A", async () => {
    const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const partialTagState = async (image: string) =>
      image === "capybara-api" || image === "capybara-worker" ? "present" : "missing";
    const inspected: string[] = [];

    await expect(
      planImageRelease({
        mode: "auto",
        root,
        log: quiet,
        sourceRevision: shaB,
        publishedVersions: async () => ["0.1.0"],
        tagState: partialTagState,
        tagRevision: async (image) => {
          inspected.push(image);
          return shaA;
        },
        listTags: async () => [],
      }),
    ).rejects.toThrow(/partial image recovery refused/);
    expect(inspected).toEqual(["capybara-api", "capybara-worker"]);

    const resumed = await planImageRelease({
      mode: "auto",
      root,
      log: quiet,
      sourceRevision: shaA,
      publishedVersions: async () => ["0.1.0"],
      tagState: partialTagState,
      tagRevision: async () => shaA,
      listTags: async () => [],
    });
    expect(resumed.push).toBe(true);
    expect(resumed.build.map((t) => t.image)).not.toContain("capybara-api");
    expect(resumed.build.map((t) => t.image)).not.toContain("capybara-worker");
    expect(resumed.build).toHaveLength(IMAGES.length - 2);
  });

  it("skips tagRevision lookups when no partial recovery is occurring", async () => {
    let revisionCalls = 0;
    const tagRevision = async () => {
      revisionCalls += 1;
      return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    };
    await planImageRelease({
      mode: "auto",
      root,
      log: quiet,
      sourceRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      publishedVersions: async () => ["0.1.0"],
      tagState: missing,
      tagRevision,
      listTags: async () => [],
    });
    await planImageRelease({
      mode: "auto",
      root,
      log: quiet,
      sourceRevision: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      publishedVersions: async () => ["0.1.0"],
      tagState: present,
      tagRevision,
      listTags: async () => [],
    });
    expect(revisionCalls).toBe(0);
  });
});

describe("imageOutputs", () => {
  it("one key=value line per output, the matrix as single-line JSON", async () => {
    const p = await planImageRelease({
      mode: "manual",
      root,
      log: quiet,
      publishedVersions: async () => ["0.1.0"],
      tagState: async (image) => (image === "capybara-api" ? "missing" : "present"),
      listTags: async () => [],
    });
    expect(imageOutputs(p)).toBe(
      [
        "version=0.1.1",
        "push=true",
        "all_tagged=false",
        "latest=true",
        "build=true",
        'matrix=[{"image":"capybara-api","dockerfile":"docker/kernel.Dockerfile","roles":"api","cache":"kernel","latest":true}]',
        "",
      ].join("\n"),
    );
  });
});
