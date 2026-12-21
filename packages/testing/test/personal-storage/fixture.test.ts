import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkTree } from "../../../kernel/src/extensions/isolated/personal-store/admission.js";
import { personalStoragePlacement } from "../../../kernel/src/extensions/personal-storage.js";
import { assertRefusal } from "./containers.js";
import { fixture } from "./fixture.js";

it("binds the synthetic npm pin to a complete personal review and the exact slot tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ps6-"));
  try {
    const { candidate, identity, review } = await fixture(dir);
    checkTree(join(dir, "app/extension"), identity.treeDigest);
    expect(review.entries[0]?.display?.personalStorage?.treeDigest).toBe(identity.treeDigest);
    expect(review.complete).toBe(true);
    expect(personalStoragePlacement(candidate, identity)).toEqual(identity);
    expect(
      personalStoragePlacement(candidate, { ...identity, treeDigest: "0".repeat(64) }),
    ).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("accepts only the expected gate failure before listen", () => {
  const denied = { listened: false, refusal: "Object storage readiness failed during backend" };
  assertRefusal("endpoint", denied);
  expect(() => assertRefusal("endpoint", { ...denied, listened: true })).toThrow();
  expect(() => assertRefusal("endpoint", { ...denied, port: 3080 })).toThrow();
  expect(() => assertRefusal("legacy", denied)).toThrow();
  expect(() => assertRefusal("absent", { listened: false, refusal: "Docker failed" })).toThrow();
});
