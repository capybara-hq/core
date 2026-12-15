import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  cutoverDigest,
  cutoverMessage,
  type DirectoryApproval,
} from "../../src/devices/directory-cutover.js";
import {
  type Handoff,
  type Permit,
  parseCanonical,
  reserve,
} from "../../src/infra/cli/cutover-reservation.js";

const reviewer = generateKeyPairSync("ed25519");
const controller = generateKeyPairSync("ed25519");
const hash = cutoverDigest;
const root = mkdtempSync(join(tmpdir(), "directory-claims-"));

afterAll(() => rmSync(root, { recursive: true, force: true }));
const signature = (purpose: "permit" | "inventory" | "resume", body: unknown) =>
  sign(
    null,
    cutoverMessage(purpose, hash(body)),
    purpose === "permit" ? controller.privateKey : reviewer.privateKey,
  ).toString("base64");
function setup() {
  const state = mkdtempSync(join(root, "state-"));
  const manifest = {
    deployment: "deployment",
    database: "db",
    image: `sha256:${"a".repeat(64)}`,
    checkpointC: hash("C"),
    generation: "g1",
    roster: [],
    inventory: [],
  };
  const approval: DirectoryApproval = { manifest, signature: signature("inventory", manifest) };
  const permit: Permit = {
    deployment: manifest.deployment,
    database: manifest.database,
    image: manifest.image,
    checkpointC: manifest.checkpointC,
    generation: "g1",
    manifestDigest: hash(manifest),
    attempt: "one",
    slot: 0,
    volume: hash("unique"),
    configuration: hash("config"),
    reviewer: hash(reviewer.publicKey.export({ format: "der", type: "spki" }).toString("base64")),
    until: Date.now() + 60000,
    prior: null,
  };
  writeFileSync(join(state, "identity"), permit.volume);
  const admit = (
    p: Permit = permit,
    key = reviewer.publicKey,
    live: () => undefined = () => undefined,
  ) => {
    const signed = { permit: p, signature: signature("permit", p) };
    const auth = structuredClone(approval);
    if (p.prior) {
      const proof = {
        manifestDigest: p.manifestDigest,
        generation: p.generation,
        pages: 1,
        evidenceDigest: p.prior.reconciliation,
        handoff: hash(p),
      };
      auth.resume = { proof, signature: signature("resume", proof) };
    }
    return reserve(state, auth, signed, key, controller.publicKey, live);
  };
  const prior: Handoff = {
    previous: hash(permit),
    generation: "g1",
    attempt: "one",
    writeDeniedAt: 1,
    terminatedAt: 2,
    reconciledAt: 3,
    termination: hash("terminated"),
    reconciliation: hash("facts"),
    continuous: true,
  };
  const next = { ...permit, attempt: "two", slot: 1, prior };
  return { state, admit, permit, next, approval };
}
it("consumes one deployment slot across launchers and refuses same-generation replay", async () => {
  const { admit, permit, next } = setup();
  const competing = await Promise.allSettled(
    [permit, permit].map((p) => Promise.resolve().then(() => admit(p))),
  );
  expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const second = admit(next);
  expect(() => admit(next)).toThrow();
  expect(() => admit({ ...next, generation: "g2", attempt: "three" })).toThrow();
  second.assertHeld();
});
it("requires the exact predecessor for a different generation and invalidates the old writer", () => {
  const { admit, next } = setup();
  expect(() => admit(next)).toThrow();
  const first = admit();
  const second = admit({ ...next, generation: "g2" });
  expect(() => first.assertHeld()).toThrow();
  second.assertHeld();
});
it.each([
  { continuous: false },
  { termination: "" },
  { writeDeniedAt: 4 },
  { attempt: "wrong" },
  { generation: "g2" },
  { previous: hash("fork") },
])("blocks unverified handoff %o", (change) => {
  const { admit, next } = setup();
  admit();
  expect(() => admit({ ...next, prior: { ...next.prior, ...change } })).toThrow();
});
it("refuses stale deadlines, shared trust anchors, missing storage and torn writes", () => {
  const { admit, permit, state } = setup();
  expect(() => admit({ ...permit, until: Date.now() - 1 })).toThrow();
  expect(() => admit(permit, controller.publicKey)).toThrow();
  writeFileSync(join(state, "0"), "");
  expect(() => admit()).toThrow();
  unlinkSync(join(state, "identity"));
  expect(() => admit()).toThrow();
});
it("checks the shared record again before allowing any more work", () => {
  const { admit, state } = setup();
  const active = admit();
  writeFileSync(join(state, "0"), "torn");
  expect(() => active.assertHeld()).toThrow();
});

it("blocks a competing generation entering during the final live check", () => {
  const { admit, next } = setup();
  admit();
  let calls = 0;
  expect(() =>
    admit(next, reviewer.publicKey, () => {
      if (++calls === 2) admit({ ...next, attempt: "rival", generation: "g2" });
    }),
  ).toThrow();
  expect(calls).toBe(2);
  expect(() => admit(next)).toThrow();
});
it("rejects duplicate fields, trailing data and ambiguous key order", () => {
  for (const raw of ['{"a":1,"a":1}', '{"z":2,"a":1}', "{}\n"])
    expect(() => parseCanonical(raw)).toThrow();
});
