import { describe, expect, it } from "vitest";
import { personalManifest, publishedIndex } from "../src/personal-manifest.js";

const revision = "a".repeat(40),
  version = "0.1.0-rc.2";
const identity = { npm: "provider", entry: "./index.mjs", treeDigest: "c".repeat(64) };
const review = `bootstrap:v1:${"e".repeat(64)}`;
function build(change: Record<string, unknown> = {}) {
  let n = 0;
  return personalManifest({ version, revision, review, identity }, (role, arch) => ({
    digest: `sha256:${(++n).toString(16).padStart(64, "0")}`,
    revision,
    version,
    arch,
    os: "linux",
    title: `capybara-${role}`,
    identity,
    ...(role === "personal-store" && arch === "arm64" ? change : {}),
  }));
}
describe("personal release", () => {
  it("binds both platforms and launcher sources", () => {
    const manifest = build();
    expect(manifest.sources["docker/personal.sh"]).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.platforms.amd64.images.api).not.toBe(manifest.platforms.arm64.images.api);
    expect(manifest.platforms.arm64.identity).toEqual(identity);
  });
  it.each([
    { identity: {} },
    { arch: "amd64" },
    { version: "previous" },
    { revision: "previous" },
    { title: "wrong" },
    { digest: "latest" },
    { digest: `sha256:${"1".padStart(64, "0")}` },
    { os: "darwin" },
  ])("refuses inconsistent release evidence %j", (change) => expect(() => build(change)).toThrow());
});

it("requires same-run immutable index evidence matching the current version tag", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const record = { version, revision, digest, run: "42", image: "capybara-api" };
  const resolve = (record: unknown, observed: string) =>
    publishedIndex(record, { version, revision, run: "42", image: "capybara-api" }, observed);
  expect(resolve(record, digest)).toBe(digest);
  for (const change of [
    { version: "wrong" },
    { revision: "b".repeat(40) },
    { image: "capybara-web" },
    { run: "41" },
    { digest: "latest" },
  ])
    expect(() => resolve({ ...record, ...change }, digest)).toThrow();
  expect(() => resolve(record, `sha256:${"f".repeat(64)}`)).toThrow();
  expect(() => resolve(undefined, digest)).toThrow();
});
