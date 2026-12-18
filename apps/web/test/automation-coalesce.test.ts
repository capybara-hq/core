import { describe, expect, it } from "vitest";
import { draftOf, draftValid, patchOf } from "../src/components/AutomationForm";
import type { Automation } from "../src/lib/automations";

const T = "2026-11-11T08:00:00.000Z";
const task = (over: Partial<Automation> = {}): Automation => ({
  deviceGrantRevision: 1,
  id: "s1",
  orgId: "o1",
  accountId: "a1",
  agentId: "ag1",
  name: "Alert triage",
  prompt: "Decide.",
  trigger: {
    kind: "event",
    source: "ops",
    types: ["alert.fired"],
    filter: [],
  } as Automation["trigger"],
  mode: "subject",
  conversationId: null,
  chat: null,
  model: null,
  effort: null,
  deviceId: null,
  unattendedAsk: null,
  origin: "person",
  status: "active",
  pauseReason: null,
  pausedBy: null,
  nextRunAt: null,
  jitterSeconds: 0,
  expiresAt: null,
  consecutiveFailures: 0,
  createdAt: T,
  updatedAt: T,
  templateRef: null,
  templateUpdate: null,
  coalesceSeconds: null,
  ...over,
});

describe("the coalescing field", () => {
  it("is read from the task: empty for the org's window", () => {
    expect(draftOf(task()).coalesce).toBe("");
    expect(draftOf(task({ coalesceSeconds: 5 })).coalesce).toBe("5");
  });

  it("accepts empty or a whole number from 1 to 86400", () => {
    const d = draftOf(task());
    expect(draftValid({ ...d, coalesce: "" })).toBe(true);
    expect(draftValid({ ...d, coalesce: "1" })).toBe(true);
    expect(draftValid({ ...d, coalesce: "86400" })).toBe(true);
    expect(draftValid({ ...d, coalesce: "0" })).toBe(false);
    expect(draftValid({ ...d, coalesce: "86401" })).toBe(false);
    expect(draftValid({ ...d, coalesce: "1.5" })).toBe(false);
  });

  it("a changed window is patched; cleared, it is null", () => {
    const saved = draftOf(task({ coalesceSeconds: 5 }));
    expect(patchOf(saved, { ...saved, coalesce: "30" })).toEqual({ coalesceSeconds: 30 });
    expect(patchOf(saved, { ...saved, coalesce: "" })).toEqual({ coalesceSeconds: null });
    expect(patchOf(saved, saved)).toEqual({});
  });
});
