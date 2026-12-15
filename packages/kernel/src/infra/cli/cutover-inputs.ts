import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isOfficialImage } from "../../config/auto-approve.js";
import { resolveConfig, selectConfigSource } from "../../config/load.js";
import {
  cutoverDigest,
  cutoverMessage,
  type DirectoryApproval,
} from "../../devices/directory-cutover.js";
import { approvalSchema, parseCanonical, reserve, signedPermit } from "./cutover-reservation.js";

const root = "/run/capybara-cutover";
const configPath = `${root}/config.json`;
function gate(ok: unknown): asserts ok {
  if (!ok) throw new Error("Maintenance configuration refused");
}
const schema = z.strictObject({
  db: z.strictObject({ url: z.string(), mode: z.literal("split"), rls: z.literal("enforce") }),
  redis: z.strictObject({ url: z.literal("redis://127.0.0.1:1") }),
  masterKey: z.string(),
  masterKeyPrevious: z.tuple([]).optional(),
});
const imageEnv = new Map([
  ["CAPYBARA_ROLES", "api"],
  ["CAPYBARA_EXTENSION_HOST__DIR", "/var/lib/capybara/plugins"],
  ["CAPYBARA_BOOTSTRAP__DIR", "/app/bootstrap"],
  ["NODE_ENV", "production"],
  ["HOME", "/var/lib/capybara"],
]);
export async function loadMaintenanceConfig(env: NodeJS.ProcessEnv, path: string) {
  gate(
    env.CAPYBARA_CONFIG_SOURCE === "file" &&
      env.CAPYBARA_CONFIG_FILE === path &&
      env.NODE_ENV === "production" &&
      env.CAPYBARA_ROLES === "api",
  );
  for (const [key, value] of Object.entries(env)) {
    if (
      [
        "CAPYBARA_CONFIG_SOURCE",
        "CAPYBARA_CONFIG_FILE",
        "HOSTNAME",
        "PATH",
        "NODE_VERSION",
        "YARN_VERSION",
      ].includes(key)
    )
      continue;
    gate(imageEnv.has(key) && value === imageEnv.get(key));
  }
  const raw = await selectConfigSource(env).load();
  const parsed = schema.parse(raw);
  gate(isDeepStrictEqual(parsed, parseCanonical(readFileSync(path, "utf8"))));
  const url = new URL(parsed.db.url);
  gate(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.username === "capybara_runtime" &&
      url.hostname &&
      url.pathname.length > 1 &&
      !url.search &&
      !url.hash,
  );
  const config = resolveConfig(parsed, env);
  gate(
    config.db.url === parsed.db.url &&
      config.db.rls === "enforce" &&
      config.db.mode === "split" &&
      config.redis.url === parsed.redis.url &&
      config.masterKey === parsed.masterKey &&
      config.masterKeyPrevious.length === 0,
  );
  return { config, digest: cutoverDigest(parsed) };
}

export function verifyMounts(text: string) {
  const expected = new Map(
    ["config.json", "trust.json", "approval.json", "control", "state"].map((name) => [
      `${root}/${name}`,
      name === "state" ? "rw" : "ro",
    ]),
  );
  for (const line of text.trim().split("\n")) {
    const fields = line.split(" ");
    const point = fields[4],
      options = fields[5];
    gate(point && options);
    if (
      [
        "/",
        "/etc/hosts",
        "/etc/hostname",
        "/etc/resolv.conf",
        "/var/lib/capybara/plugins",
      ].includes(point) ||
      /^\/(proc|sys|dev)(\/|$)/.test(point)
    )
      continue;
    gate(expected.has(point) && expected.get(point) === options.split(",")[0]);
    expected.delete(point);
  }
  gate(!expected.size);
}
function restricted(name: string) {
  const path = `${root}/${name}`;
  const stat = lstatSync(path);
  gate(
    realpathSync(path) === path &&
      stat.isFile() &&
      (stat.mode & 0o337) === 0 &&
      stat.size <= 64 * 1024 * 1024,
  );
  return readFileSync(path, "utf8");
}
function mounts() {
  gate(isOfficialImage() && process.getuid?.() === 10001);
  verifyMounts(readFileSync("/proc/self/mountinfo", "utf8"));
  gate(readdirSync("/var/lib/capybara/plugins").length === 0);
}
export async function deploymentInputs(env: NodeJS.ProcessEnv) {
  mounts();
  const source = restricted("config.json");
  const { config, digest } = await loadMaintenanceConfig(env, configPath);
  const trust = restricted("trust.json");
  const keys = z
    .strictObject({ reviewer: z.string(), controller: z.string() })
    .parse(parseCanonical(trust));
  const key = (s: string) =>
    createPublicKey({ key: Buffer.from(s, "base64"), format: "der", type: "spki" });
  const controller = key(keys.controller);
  const reviewer = key(keys.reviewer);
  const inventory = restricted("approval.json");
  const parsed = approvalSchema.parse(parseCanonical(inventory));
  const approval: DirectoryApproval = {
    manifest: parsed.manifest,
    signature: parsed.signature,
    ...(parsed.resume ? { resume: parsed.resume } : {}),
  };
  const permit = restricted("control/permit.json");
  const signed = signedPermit.parse(parseCanonical(permit));
  gate(signed.permit.configuration === digest);
  const current = cutoverDigest(signed.permit);
  const signal = liveSignal(current, controller);
  function live(): undefined {
    mounts();
    gate(
      source === restricted("config.json") &&
        trust === restricted("trust.json") &&
        permit === restricted("control/permit.json"),
    );
    signal(restricted("control/live.json"));
  }
  return {
    config,
    claim: () => ({
      approval,
      reservation: reserve(`${root}/state`, approval, signed, reviewer, controller, live),
    }),
  };
}

// Remember any gap for this attempt. Only a new signed handoff can start another run.
export function liveSignal(current: string, controller: KeyObject) {
  let last = 0;
  let valid = true;
  return (text: string) => {
    gate(valid);
    valid = false;
    const pulse = z
      .strictObject({ issuedAt: z.number().int(), signature: z.string() })
      .parse(parseCanonical(text));
    const age = Date.now() - pulse.issuedAt;
    gate(
      pulse.issuedAt >= last &&
        age >= 0 &&
        age < 5000 &&
        verify(
          null,
          cutoverMessage("live", cutoverDigest({ current, issuedAt: pulse.issuedAt })),
          controller,
          Buffer.from(pulse.signature, "base64"),
        ),
    );
    last = pulse.issuedAt;
    valid = true;
  };
}
