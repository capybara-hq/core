import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { admitInit, checkTree } from "../../src/extensions/isolated/personal-store/admission.js";
import { personalStorageTreeDigest } from "../../src/extensions/isolated/personal-store/identity.js";

const entry = "./dist/index.mjs";
const lane = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const init = { entry: "dist/index.mjs", nonce: lane, mode: "registration" };
it("admits only the exact entry and lane in its assigned class before child initialization", () => {
  const check = (value: unknown, slot = "control") => admitInit(value, slot, lane, entry);
  check(init);
  check({ ...init, mode: "setupCheck" });
  check({ ...init, mode: "deployment" }, "standard");
  for (const extra of [
    { mode: "deployment" },
    { mode: "org" },
    { entry: "other.js" },
    { nonce: "stale" },
    { orgId: "other" },
    { db: { login: "x", url: "pg" } },
    { modelProvider: true },
    { rls: "off" },
    { unknown: true },
  ]) {
    expect(() => check({ ...init, ...extra })).toThrow();
  }
  expect(() => check(init, "standard")).toThrow();
  expect(() => check(init, "extra")).toThrow();
});
it("checks every file without importing any module or following links", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slot-"));
  try {
    const code = "throw new Error()";
    const h = (s: string) => createHash("sha256").update(s).digest("hex");
    const digest = personalStorageTreeDigest(
      new Map([
        ["z", h("")],
        ["A", h(code)],
      ]),
    );
    expect(digest).toBe(
      h(
        JSON.stringify([
          ["A", h(code)],
          ["z", h("")],
        ]),
      ),
    );
    await writeFile(join(dir, "A"), code);
    expect(() => checkTree(dir, digest)).toThrow();
    await writeFile(join(dir, "z"), "");
    checkTree(dir, digest);
    await writeFile(join(dir, "z"), "different");
    expect(() => checkTree(dir, digest)).toThrow();
    await writeFile(join(dir, "z"), "");
    await symlink("A", join(dir, "other"));
    expect(() => checkTree(dir, digest)).toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
