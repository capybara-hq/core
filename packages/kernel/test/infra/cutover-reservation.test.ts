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
  liveSignal,
  loadMaintenanceConfig,
  verifyMounts,
} from "../../src/infra/cli/cutover-inputs.js";
import {
  type Handoff,
  type Permit,
  parseCanonical,
  reserve,
} from "../../src/infra/cli/cutover-reservation.js";
import { canonicalJson } from "../../src/tools/canonical-json.js";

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
function setup(image = `sha256:${"a".repeat(64)}`) {
  const state = mkdtempSync(join(root, "state-"));
  const manifest = {
    controller: hash(
      controller.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    ),
    volume: hash("unique"),
    configuration: hash("config"),
    deployment: "deployment",
    database: "db",
    image,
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

const base = {
  db: { url: "postgres://capybara_runtime:secret@host/capybara", mode: "split", rls: "enforce" },
  redis: { url: "redis://127.0.0.1:1" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
};
// Native capybara-api image config (amd64 and arm64), Docker's non-TTY
// defaults and only the two dedicated configuration selectors.
const apiEnv = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  NODE_VERSION: "24.22.1",
  YARN_VERSION: "1.22.22",
  NODE_ENV: "production",
  CAPYBARA_ROLES: "api",
  CAPYBARA_EXTENSION_HOST__DIR: "/var/lib/capybara/plugins",
  CAPYBARA_BOOTSTRAP__DIR: "/app/bootstrap",
  HOME: "/var/lib/capybara",
  HOSTNAME: "maintenance",
  CAPYBARA_CONFIG_SOURCE: "file",
  CAPYBARA_CONFIG_FILE: join(root, "config.json"),
};

it("accepts the released API image environment for the one-shot command", async () => {
  writeFileSync(apiEnv.CAPYBARA_CONFIG_FILE, canonicalJson(base));
  const { config } = await loadMaintenanceConfig(apiEnv, apiEnv.CAPYBARA_CONFIG_FILE);
  expect(config.roles).toEqual(["api"]);
  expect(config.db.url).toBe(base.db.url);
});

it.each([
  undefined,
  "",
  "worker",
  "gateway",
  "api,worker,gateway",
  "api,worker",
  '["api"]',
  " api",
])("rejects a missing or non-native API image role (%s)", async (role) => {
  const env: NodeJS.ProcessEnv = { ...apiEnv };
  if (role === undefined) delete env.CAPYBARA_ROLES;
  else env.CAPYBARA_ROLES = role;
  writeFileSync(apiEnv.CAPYBARA_CONFIG_FILE, canonicalJson(base));
  await expect(loadMaintenanceConfig(env, apiEnv.CAPYBARA_CONFIG_FILE)).rejects.toThrow(
    "Maintenance configuration refused",
  );
});

it("uses ordinary file validation with an exact environment and rejects inherited keys", async () => {
  const run = (v: unknown, extra: NodeJS.ProcessEnv = {}) => {
    writeFileSync(apiEnv.CAPYBARA_CONFIG_FILE, canonicalJson(v));
    return loadMaintenanceConfig({ ...apiEnv, ...extra }, apiEnv.CAPYBARA_CONFIG_FILE);
  };
  for (const diff of [
    { masterKey: null },
    { masterKey: "invalid" },
    { masterKeyPrevious: [base.masterKey] },
    { redis: { url: "" } },
    { redis: { url: "redis://live" } },
    { db: { ...base.db, mode: "single" } },
    { db: { ...base.db, provisionerUrl: "secret" } },
    { db: { ...base.db, url: `${base.db.url}?options=extra` } },
  ])
    await expect(run({ ...base, ...diff })).rejects.toThrow();
  for (const extra of [
    { CAPYBARA_DB__URL: "override" },
    { CAPYBARA_CONFIG_SOURCE: "nacos" },
    { TERM: "xterm" },
    { PGOPTIONS: "override" },
    { NODE_OPTIONS: "override" },
  ])
    await expect(run(base, extra)).rejects.toThrow();
});
it("requires independent read-only input mounts and only one writable claim volume", () => {
  const mounts = ["config.json", "approval.json", "trust.json", "control", "state"]
    .map(
      (name, i) =>
        `${i + 1} 0 0:1 / /run/capybara-cutover/${name} ${i === 4 ? "rw" : "ro"} - ext4 /dev/x rw`,
    )
    .join("\n");
  verifyMounts(mounts);
  verifyMounts(`${mounts}\n6 0 0:1 / /var/lib/capybara/plugins rw - ext4 /dev/x rw`);
  for (const invalid of [
    mounts.replace("control ro", "control rw"),
    mounts.replace("state rw", "state ro"),
    `${mounts}\n1 0 0:1 / /secrets ro - ext4 /dev/x ro`,
    `${mounts}\n${mounts}`,
  ])
    expect(() => verifyMounts(invalid)).toThrow();
});

it("rejects stale, disconnected or replayed controller observation", () => {
  const current = hash("claim");
  const pulse = (issuedAt: number, permit = current) =>
    canonicalJson({
      issuedAt,
      signature: sign(
        null,
        cutoverMessage("live", hash({ current: permit, issuedAt })),
        controller.privateKey,
      ).toString("base64"),
    });
  const start = Date.now();
  for (const invalid of [
    pulse(start - 5000),
    pulse(start + 60000),
    pulse(start, hash("other")),
    "{}",
  ]) {
    const guard = liveSignal(current, controller.publicKey);
    guard(pulse(start - 100));
    expect(() => guard(invalid)).toThrow();
    expect(() => guard(pulse(start))).toThrow();
  }
  const guard = liveSignal(current, controller.publicKey);
  guard(pulse(start));
  expect(() => guard(pulse(start - 1))).toThrow();
});

it.each(["controller", "volume", "configuration"])(
  "refuses a substituted %s with otherwise valid controller authorization",
  (field) => {
    const { approval, state, permit } = setup();
    const signer = field === "controller" ? generateKeyPairSync("ed25519") : controller;
    if (field === "volume") {
      permit.volume = hash("new");
      writeFileSync(join(state, "identity"), permit.volume);
    }
    if (field === "configuration") permit.configuration = hash("different");
    const signed = {
      permit,
      signature: sign(null, cutoverMessage("permit", hash(permit)), signer.privateKey).toString(
        "base64",
      ),
    };
    expect(() =>
      reserve(state, approval, signed, reviewer.publicKey, signer.publicKey, () => undefined),
    ).toThrow();
  },
);

it.each(["capybara-api:latest", "sha256:abc", `sha256:${"A".repeat(64)}`])(
  "rejects a noncanonical image digest even with both signatures (%s)",
  (image) => {
    const { admit } = setup(image);
    expect(() => admit()).toThrow();
  },
);
