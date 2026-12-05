import { defineExtension, type ExtensionManifest } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { type AdmissionGrant, planAdmission, SERVING } from "../../src/extensions/approvals.js";

/**
 * Admission (plan task 1.5a): each revision by its own grant, then the dependency rules the legacy
 * path had (a `requires` whose providers are all not admitted blocks; `permissions.storage` without
 * an admitted object-store provider blocks). No automatic approval and no older-version rule.
 */

const ext = (
  name: string,
  o: { provides?: string[]; requires?: string[]; optional?: string[]; storage?: boolean } = {},
): ExtensionManifest =>
  defineExtension({
    name,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: (o.provides ?? []) as never,
    ...(o.requires && { requires: o.requires as never }),
    ...(o.optional && { optional: o.optional as never }),
    permissions: o.storage ? { storage: true } : {},
    setup() {},
  });

const refused = (
  status: AdmissionGrant["status"],
  detail = `${status} detail`,
): AdmissionGrant => ({
  status,
  wouldServe: false,
  detail,
});

describe("planAdmission", () => {
  it("admits a revision whose own grant serves it, partially revoked and scope widened included", () => {
    const grants = new Map<string, AdmissionGrant>([
      ["aa", SERVING],
      ["bb", { status: "partially_revoked", wouldServe: true }],
      ["cc", { status: "scope_exceeds_grant", wouldServe: true }],
    ]);
    expect(planAdmission([ext("aa"), ext("bb"), ext("cc")], grants)).toEqual([
      { plugin: "aa", action: "load" },
      { plugin: "bb", action: "load" },
      { plugin: "cc", action: "load" },
    ]);
  });

  it.each([
    "missing_grant",
    "missing_purposes",
    "awaiting_acknowledgement",
    "realm_uncovered",
    "auto_refused",
    "unknown_digest",
    "unreadable",
  ] as const)("keeps a %s revision pending with its status and detail", (status) => {
    expect(planAdmission([ext("aa")], new Map([["aa", refused(status)]]))).toEqual([
      {
        plugin: "aa",
        action: "pending",
        pending: {
          plugin: "aa",
          version: "1.0.0",
          reason: "grant",
          status,
          detail: `${status} detail`,
        },
      },
    ]);
  });

  it("keeps a revision without any decision pending (fail closed)", () => {
    expect(planAdmission([ext("aa")], new Map())).toMatchObject([
      { action: "pending", pending: { reason: "grant", status: "missing_grant" } },
    ]);
  });

  it("blocks a dependent whose required providers are all not admitted, not an optional one", () => {
    const provider = ext("pp", { provides: ["channel@1"] });
    const needs = ext("nn", { requires: ["channel@1"] });
    const wants = ext("ww", { optional: ["channel@1"] });
    const grants = new Map([
      ["pp", refused("missing_grant")],
      ["nn", SERVING],
      ["ww", SERVING],
    ]);
    expect(planAdmission([provider, needs, wants], grants)).toEqual([
      expect.objectContaining({ plugin: "pp", action: "pending" }),
      {
        plugin: "nn",
        action: "pending",
        pending: {
          plugin: "nn",
          version: "1.0.0",
          reason: "dependency",
          blockedBy: [{ extensionPoint: "channel@1", providers: ["pp"] }],
        },
      },
      { plugin: "ww", action: "load" },
    ]);
    // one admitted provider is enough
    const second = ext("qq", { provides: ["channel@1"] });
    expect(
      planAdmission([provider, second, needs], new Map([...grants, ["qq", SERVING]])).at(-1),
    ).toEqual({ plugin: "nn", action: "load" });
  });

  it("blocks permissions.storage without an admitted object-store provider", () => {
    const user = ext("uu", { storage: true });
    expect(planAdmission([user], new Map([["uu", SERVING]]))).toEqual([
      {
        plugin: "uu",
        action: "pending",
        pending: {
          plugin: "uu",
          version: "1.0.0",
          reason: "dependency",
          blockedBy: [{ extensionPoint: "object-store@1", providers: [] }],
        },
      },
    ]);
    const store = ext("ss", { provides: ["object-store@1"] });
    expect(
      planAdmission(
        [store, user],
        new Map([
          ["ss", refused("missing_grant")],
          ["uu", SERVING],
        ]),
      )[1],
    ).toMatchObject({ action: "pending", pending: { blockedBy: [{ providers: ["ss"] }] } });
    expect(
      planAdmission(
        [store, user],
        new Map([
          ["ss", SERVING],
          ["uu", SERVING],
        ]),
      )[1],
    ).toEqual({ plugin: "uu", action: "load" });
  });
});
