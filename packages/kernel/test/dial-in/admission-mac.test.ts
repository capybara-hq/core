import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import {
  type AdmissionContext,
  signAdmission,
  verifyAdmission,
} from "../../src/dial-in/admission-mac.js";

/**
 * The admission MAC of an isolated dial-in item (G1, #2254 L1): keyed from the keyring, bound to
 * the whole context, constant-time, fail closed, the current key signing and previous keys
 * verifying only.
 */

const context: AdmissionContext = {
  orgId: randomUUID(),
  deviceId: randomUUID(),
  requestId: randomUUID(),
  connectionId: randomUUID(),
  dispatchGeneration: "[1,2]",
  expiresAt: 2_000_000,
  once: "",
};
const raw = '{"type":"isolated.req.v1"}';
const now = 1_000_000;
const master = randomBytes(32);

it("verifies its own MAC and nothing built from the bytes alone", () => {
  const keyring = createKeyring(master, []);
  const mac = signAdmission(keyring, context, raw);
  expect(verifyAdmission(keyring, context, raw, mac, now)).toBe(true);
  expect(verifyAdmission(keyring, context, `${raw} `, mac, now)).toBe(false);
  for (const bad of [undefined, "", "0".repeat(64), mac.toUpperCase(), `${mac}0`])
    expect(verifyAdmission(keyring, context, raw, bad, now)).toBe(false);
});

it("binds every part of the context", () => {
  const keyring = createKeyring(master, []);
  const mac = signAdmission(keyring, context, raw);
  for (const change of [
    { orgId: randomUUID() },
    { deviceId: randomUUID() },
    { requestId: randomUUID() },
    { connectionId: randomUUID() },
    { dispatchGeneration: "[1,3]" },
    { expiresAt: context.expiresAt + 1 },
    // a one-time approval added, or moved to another command or owner
    { once: `once\u0000${randomUUID()}\u0000${randomUUID()}` },
  ])
    expect(verifyAdmission(keyring, { ...context, ...change }, raw, mac, now)).toBe(false);
  // length-prefixed: moving bytes between adjacent parts changes the MAC
  const shifted = {
    ...context,
    connectionId: `${context.connectionId}[`,
    dispatchGeneration: "1,2]",
  };
  expect(verifyAdmission(keyring, shifted, raw, mac, now)).toBe(false);
});

it("refuses at and past the expiry it binds", () => {
  const keyring = createKeyring(master, []);
  const mac = signAdmission(keyring, context, raw);
  expect(verifyAdmission(keyring, context, raw, mac, context.expiresAt - 1)).toBe(true);
  expect(verifyAdmission(keyring, context, raw, mac, context.expiresAt)).toBe(false);
  expect(verifyAdmission(keyring, context, raw, mac, context.expiresAt + 1)).toBe(false);
});

it("signs with the current key, verifies previous keys, and not a retired one", () => {
  const old = createKeyring(master, []);
  const mac = signAdmission(old, context, raw);
  const rotated = createKeyring(randomBytes(32), [master]);
  expect(verifyAdmission(rotated, context, raw, mac, now)).toBe(true);
  // the rotated keyring signs with its new key, which the old one cannot verify
  expect(verifyAdmission(old, context, raw, signAdmission(rotated, context, raw), now)).toBe(false);
  // past rotation: the old master key is gone from the keyring
  const retired = createKeyring(randomBytes(32), []);
  expect(verifyAdmission(retired, context, raw, mac, now)).toBe(false);
});

it("fails closed when the keys cannot be read", () => {
  const keyring = createKeyring(master, []);
  const mac = signAdmission(keyring, context, raw);
  const broken = {
    ...keyring,
    deriveKey: () => {
      throw new Error("keyring unavailable");
    },
    toJSON: keyring.toJSON.bind(keyring),
  };
  expect(verifyAdmission(broken, context, raw, mac, now)).toBe(false);
});
