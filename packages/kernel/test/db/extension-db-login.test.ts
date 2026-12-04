import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createKeyring,
  extensionDbLoginAad,
  generateExtensionDbPassword,
  sealExtensionDbPassword,
  unsealExtensionDbPassword,
} from "../../src/ctx/secrets.js";
import {
  EXTENSION_DB_LOGIN_CHANGED_TOPIC,
  type ExtensionDbLoginRow,
  extensionDbIdentity,
  parseExtensionDbLoginChanged,
  publishExtensionDbLoginChanged,
} from "../../src/db/extension-db.js";
import { isAuthenticationFailure } from "../../src/db/extension-db-pool.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import {
  assertIsolatedDatabaseAuth,
  IsolatedAuthError,
} from "../../src/extensions/isolated/split-auth.js";

const keyring = createKeyring(randomBytes(32), []);
const url =
  "postgres://capybara_runtime:runtime-secret@db.internal:6432/capybara?sslmode=verify-full";
const slot = { database: "capybara", name: "db-left", revision: 1 };

describe("sealed extension database passwords", () => {
  it("generates 32 random bytes as base64url", () => {
    const a = generateExtensionDbPassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, "base64url")).toHaveLength(32);
    expect(generateExtensionDbPassword()).not.toBe(a);
  });

  it("round-trips under the AAD of the extension, its derived login and the revision", () => {
    const sealed = sealExtensionDbPassword(keyring, slot, "secret-password");
    expect(sealed.masterKeyId).toBe(keyring.currentId);
    expect(sealed.sealed.includes(Buffer.from("secret-password"))).toBe(false);
    expect(unsealExtensionDbPassword(keyring, slot, sealed)).toBe("secret-password");
    const aad = extensionDbLoginAad("db-left", extensionLoginName("capybara", "db-left"), 1);
    expect(keyring.unwrap(sealed.masterKeyId, sealed.sealed, aad).toString()).toBe(
      "secret-password",
    );
  });

  it("fails for another revision, extension, database or master key, naming no value", () => {
    const sealed = sealExtensionDbPassword(keyring, slot, "secret-password");
    for (const moved of [
      { ...slot, revision: 2 },
      { ...slot, name: "db-right" },
      { ...slot, database: "other" },
    ]) {
      expect(() => unsealExtensionDbPassword(keyring, moved, sealed)).toThrow(/decryption failed/);
    }
    const other = createKeyring(randomBytes(32), []);
    expect(() =>
      unsealExtensionDbPassword(other, slot, { ...sealed, masterKeyId: other.currentId }),
    ).toThrow(/decryption failed/);
    expect(() => unsealExtensionDbPassword(other, slot, sealed)).toThrow(/not found in keyring/);
    expect(() => sealExtensionDbPassword(keyring, { ...slot, revision: 0 }, "x")).toThrow(
      RangeError,
    );
  });
});

function rowOf(
  name: string,
  current: { revision: number; password: string } | undefined,
  pending?: { revision: number; password: string },
  state: ExtensionDbLoginRow["state"] = "ready",
): ExtensionDbLoginRow {
  const seal = (s: { revision: number; password: string }) =>
    sealExtensionDbPassword(
      keyring,
      { database: "capybara", name, revision: s.revision },
      s.password,
    );
  const c = current && seal(current);
  const p = pending && seal(pending);
  return {
    state,
    password_revision: current?.revision ?? 0,
    password_master_key_id: c?.masterKeyId ?? null,
    password_sealed: c?.sealed ?? null,
    pending_revision: pending?.revision ?? null,
    pending_master_key_id: p?.masterKeyId ?? null,
    pending_password_sealed: p?.sealed ?? null,
  };
}

describe("extensionDbIdentity", () => {
  it("keeps single mode on db.url without reading a row", async () => {
    const identity = extensionDbIdentity({ url, mode: "single" });
    const single = { login: "capybara_runtime", url, separate: false };
    expect(identity.mode).toBe("single");
    expect(identity.login("db-left")).toEqual({ login: "capybara_runtime", separate: false });
    expect(await identity.resolve("db-left")).toEqual(single);
    expect(await identity.candidates("db-left")).toEqual([single]);
  });

  it("derives the login and endpoint from db.url and unseals the ready row's password", async () => {
    const rows = new Map<string, ExtensionDbLoginRow>([
      ["db-left", rowOf("db-left", { revision: 2, password: "left/password+2" })],
    ]);
    const secrets: string[][] = [];
    const identity = extensionDbIdentity(
      { url, mode: "split" },
      { rows: async (name) => rows.get(name), keyring, onSecrets: (v) => secrets.push(v) },
    );
    const login = extensionLoginName("capybara", "db-left");
    expect(identity.login("db-left")).toEqual({ login, separate: true });
    const resolved = await identity.resolve("db-left");
    expect(resolved).toMatchObject({ login, separate: true, dedicated: true, revision: 2 });
    const target = new URL(resolved.url);
    expect([target.hostname, target.port, target.pathname, target.search]).toEqual([
      "db.internal",
      "6432",
      "/capybara",
      "?sslmode=verify-full",
    ]);
    expect(target.username).toBe(login);
    expect(decodeURIComponent(target.password)).toBe("left/password+2");
    expect(resolved.url).not.toContain("runtime-secret");
    expect(secrets).toEqual([["left/password+2", resolved.url]]);
  });

  it("refuses with extension.db_login_not_ready unless the row is ready", async () => {
    const rows = new Map<string, ExtensionDbLoginRow>([
      ["db-pending", rowOf("db-pending", undefined, undefined, "pending")],
      ["db-disabled", rowOf("db-disabled", { revision: 1, password: "p" }, undefined, "disabled")],
      ["db-failed", rowOf("db-failed", { revision: 1, password: "p" }, undefined, "failed")],
    ]);
    const identity = extensionDbIdentity(
      { url, mode: "split" },
      { rows: async (name) => rows.get(name), keyring },
    );
    for (const name of ["db-missing", "db-pending", "db-disabled", "db-failed"]) {
      await expect(identity.resolve(name)).rejects.toMatchObject({
        code: "extension.db_login_not_ready",
        status: 409,
      });
      await expect(identity.candidates(name)).rejects.toMatchObject({
        code: "extension.db_login_not_ready",
      });
    }
    await expect(identity.resolve("../db-left")).rejects.toThrow(/Invalid extension name/);
    // without the kernel's rows and keyring, split mode resolves nothing
    await expect(extensionDbIdentity({ url, mode: "split" }).resolve("db-left")).rejects.toThrow(
      /only inside the kernel/,
    );
  });

  it("lists the current password, then the pending one, and refuses a moved row", async () => {
    const rows = new Map<string, ExtensionDbLoginRow>([
      [
        "db-left",
        rowOf("db-left", { revision: 1, password: "current" }, { revision: 2, password: "next" }),
      ],
    ]);
    // the right extension's ciphertext copied onto the left row fails: the AAD names the login
    rows.set("db-right", { ...rowOf("db-left", { revision: 1, password: "current" }) });
    const identity = extensionDbIdentity(
      { url, mode: "split" },
      { rows: async (name) => rows.get(name), keyring },
    );
    const [current, pending] = await identity.candidates("db-left");
    expect([current?.revision, pending?.revision]).toEqual([1, 2]);
    expect(decodeURIComponent(new URL(current?.url ?? "").password)).toBe("current");
    expect(decodeURIComponent(new URL(pending?.url ?? "").password)).toBe("next");
    expect(current?.login).toBe(pending?.login);
    expect((await identity.resolve("db-left")).revision).toBe(1);
    const moved = identity.resolve("db-right");
    await expect(moved).rejects.toThrow(
      "Cannot unseal the database password of extension db-right",
    );
    await expect(
      identity.resolve("db-right").catch((e: Error) => e.message),
    ).resolves.not.toContain("current");
  });
});

describe("the extension-db-login-changed hint", () => {
  it("publishes the name and revision only and parses nothing else", async () => {
    const published: [string, unknown][] = [];
    await publishExtensionDbLoginChanged(
      { publish: async (topic, payload) => void published.push([topic, payload]) },
      { name: "db-left", revision: 3 },
    );
    expect(published).toEqual([
      [EXTENSION_DB_LOGIN_CHANGED_TOPIC, { name: "db-left", revision: 3 }],
    ]);
    expect(parseExtensionDbLoginChanged({ name: "db-left", revision: 3 })).toEqual({
      name: "db-left",
      revision: 3,
    });
    for (const bad of [
      null,
      { name: "db-left" },
      { name: "Bad Name", revision: 1 },
      { name: "db-left", revision: 0 },
      { name: "db-left", revision: 1.5 },
    ]) {
      expect(parseExtensionDbLoginChanged(bad)).toBeUndefined();
    }
  });

  it("recognizes only PostgreSQL's invalid password as an authentication failure", () => {
    expect(isAuthenticationFailure(Object.assign(new Error("auth"), { code: "28P01" }))).toBe(true);
    expect(isAuthenticationFailure(Object.assign(new Error("limit"), { code: "53300" }))).toBe(
      false,
    );
    expect(isAuthenticationFailure(new Error("other"))).toBe(false);
  });
});

describe("isolated extensions in split mode", () => {
  it("refuses activation with isolated_auth in split mode only", () => {
    expect(() => assertIsolatedDatabaseAuth("single")).not.toThrow();
    expect(() => assertIsolatedDatabaseAuth("split")).toThrow(IsolatedAuthError);
    try {
      assertIsolatedDatabaseAuth("split");
    } catch (error) {
      expect(error).toMatchObject({ code: "isolated_auth" });
      expect((error as Error).message).toMatch(/^isolated_auth: /);
    }
  });
});
