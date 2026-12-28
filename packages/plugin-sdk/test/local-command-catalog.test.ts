import { describe, expect, it, vi } from "vitest";
import {
  type LocalCommandCatalogObservation,
  parseLocalCommandCatalogObservation as parse,
} from "../src/local-command-catalog.js";

const acp = (commands: unknown) => ({ state: "reported", source: "acp", commands });
const codex = (controls: unknown) => ({ state: "reported", source: "codex", controls });

describe("local command catalog observations", () => {
  it("preserves withdrawal, missing evidence and closed unavailable reasons", () => {
    for (const value of [
      { state: "unknown" },
      acp([]),
      codex([]),
      ...["unsupported", "disconnected", "stale", "pending-decision", "denied"].map((reason) => ({
        state: "unavailable",
        reason,
      })),
    ]) {
      expect(parse(value)).toStrictEqual(value);
    }
    for (const value of [
      null,
      {},
      { state: "unknown", commands: [] },
      { state: "unavailable", reason: "driver error" },
      { state: "unavailable", reason: "stale", error: "debug" },
      { ...acp([]), source: "other" },
    ])
      expect(parse(value)).toBeUndefined();
  });

  it("copies Claude names and ACP argument evidence without inferring actions", () => {
    const claude = {
      state: "reported",
      source: "claude",
      commands: [{ name: "goal.resume" }],
    } satisfies LocalCommandCatalogObservation;
    expect(parse(claude)).toStrictEqual(claude);
    const commands = [
      { name: "工具:Run-1.2_x", description: "原文" },
      { name: "exit", acceptsInput: false },
      { name: "goal", acceptsInput: true, hint: "" },
    ];
    const result = parse(acp(commands));
    expect(result).toStrictEqual(acp(commands));
    for (const entry of commands) entry.name = "changed";
    commands.pop();
    expect(result).toStrictEqual(
      acp([
        { name: "工具:Run-1.2_x", description: "原文" },
        { name: "exit", acceptsInput: false },
        { name: "goal", acceptsInput: true, hint: "" },
      ]),
    );
    expect(parse(acp([{ name: "/Ab" }]))).toStrictEqual(acp([{ name: "Ab" }]));
  });

  it("keeps reviewed Codex controls separate from provider commands and Stop", () => {
    const value = codex(["goal.read", "goal.set", "goal.pause", "goal.resume", "goal.clear"]);
    expect(parse(value)).toStrictEqual(value);
    for (const controls of [
      ["goal.stop"],
      ["thread/goal/set"],
      ["goal.read", "goal.read"],
      [{ action: "goal.set" }],
      ["goal.read", null],
    ])
      expect(parse(codex(controls))).toBeUndefined();
    for (const value of [
      { ...acp([]), controls: [] },
      { ...codex([]), commands: [] },
      { ...acp([]), threadId: "x" },
      { ...codex([]), authorized: true },
    ])
      expect(parse(value)).toBeUndefined();
    for (const fields of [
      { action: "goal.pause" },
      { method: "run" },
      { hint: "x" },
      { acceptsInput: false, hint: "" },
      { acceptsInput: "yes" },
      { acceptsInput: true, hint: 1 },
      { description: undefined },
    ])
      expect(parse(acp([{ name: "a", ...fields }]))).toBeUndefined();
  });

  it("rejects ambiguous names and invalid display text without retaining a prefix", () => {
    for (const name of [
      "",
      "/",
      "//a",
      "a/b",
      "a\\b",
      "-a",
      "a b",
      "a\n",
      "a\u202e",
      "a\ud800",
      "/STRASSE",
    ])
      expect(parse(acp([{ name: "Straße" }, { name }]))).toBeUndefined();
    for (const text of ["\0", "\n", "\u2028", "\udfff", "\u2066", null]) {
      expect(parse(acp([{ name: "a", description: text }]))).toBeUndefined();
      expect(parse(acp([{ name: "a", acceptsInput: true, hint: text }]))).toBeUndefined();
    }
  });

  it("enforces entry count and UTF-8 field boundaries", () => {
    const row = {
      name: "界".repeat(32),
      description: "😀".repeat(128),
      acceptsInput: true,
      hint: "é".repeat(128),
    };
    expect(parse(acp([row]))).toStrictEqual(acp([row]));
    for (const field of ["name", "description", "hint"] as const)
      expect(parse(acp([{ ...row, [field]: `${row[field]}a` }]))).toBeUndefined();
    const rows = Array.from({ length: 128 }, (_, i) => ({ name: String(i) }));
    expect(parse(acp(rows))).toStrictEqual(acp(rows));
    expect(parse(acp([...rows, { name: "extra" }]))).toBeUndefined();
  });

  it("counts escaped bytes in the serialized observation", () => {
    const rows = Array.from({ length: 64 }, (_, i) => ({
      name: String(i),
      description: '"'.repeat(239),
    }));
    const remaining = 32768 - Buffer.byteLength(JSON.stringify(acp(rows)));
    expect(remaining).toBeGreaterThanOrEqual(0);
    const first = rows[0];
    if (!first) throw new Error("Missing boundary fixture");
    first.description += "x".repeat(remaining);
    expect(parse(acp(rows))).toStrictEqual(acp(rows));
    first.name = "/0";
    expect(parse(acp(rows))).toBeUndefined();
    first.name = "0";
    first.description += "x";
    expect(parse(acp(rows))).toBeUndefined();
  });

  it("requires plain own data and dense lists without running accessors", () => {
    const get = vi.fn(() => "name");
    const row = { name: "a" };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const value of [
      revoked.proxy,
      Object.create(acp([])),
      Object.defineProperty(acp([]), "commands", { get }),
      acp([Object.create(row)]),
      acp([Object.defineProperty({}, "name", { get })]),
      acp([Object.defineProperty({ ...row }, "extra", { value: true })]),
      acp([{ ...row, [Symbol()]: 1 }]),
      acp(new Array(1)),
      acp(Object.assign([row], { extra: 1 })),
      acp(Object.defineProperty([], "0", { get })),
      codex(Object.setPrototypeOf([], {})),
      codex(Object.assign([], { [Symbol()]: 1 })),
    ])
      expect(parse(value)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });
});
