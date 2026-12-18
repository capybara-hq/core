import { describe, expect, it } from "vitest";
import {
  AUTOMATION_TEMPLATE_LIMITS,
  type AutomationTemplate,
  automationTemplateHash,
  parseAutomationTemplate,
} from "../src/index.js";

const valid = {
  name: "alert-triage",
  title: { en: "Alert triage", zh: "告警分诊" },
  description: { en: "Triage each fired alert.", zh: "分诊每条告警。" },
  agent: "ops-triage",
  prompt: "Read the context and decide.",
  trigger: { kind: "event", types: ["alert.fired"], filter: [] },
  mode: "subject",
  grants: [{ toolKey: "ops_bridge__ack_alert", connector: "ops-bridge" }],
  unattendedAsk: "fail",
  coalesceSeconds: 1,
};

const parse = (o: unknown) => parseAutomationTemplate(JSON.stringify(o));
const errorsOf = (o: unknown): string[] => {
  const r = parse(o);
  return "errors" in r ? r.errors : [];
};

describe("parseAutomationTemplate", () => {
  it("parses a valid event template", () => {
    const r = parse(valid);
    expect(r).toEqual({ template: valid as AutomationTemplate });
  });

  it("parses a cron template in new mode", () => {
    const r = parse({ ...valid, trigger: { kind: "cron", expr: "7 * * * *" }, mode: "new" });
    expect("template" in r).toBe(true);
  });

  it("rejects a once trigger", () => {
    expect(errorsOf({ ...valid, trigger: { kind: "once", at: "2026-12-01T09:00" } })).not.toEqual(
      [],
    );
  });

  it("rejects subject mode with a cron trigger", () => {
    expect(errorsOf({ ...valid, trigger: { kind: "cron", expr: "7 * * * *" } })).toContain(
      "mode subject needs an event trigger",
    );
  });

  it("rejects network grants", () => {
    expect(errorsOf({ ...valid, grants: [{ toolKey: "network:example.com" }] })).toContain(
      "grants cannot name network hosts",
    );
  });

  it("rejects a bad name", () => {
    expect(errorsOf({ ...valid, name: "Bad_Name" })).not.toEqual([]);
  });

  it("rejects a prompt over the automation prompt limit", () => {
    expect(
      errorsOf({ ...valid, prompt: "x".repeat(AUTOMATION_TEMPLATE_LIMITS.promptChars + 1) }),
    ).not.toEqual([]);
  });

  it("rejects coalesceSeconds 0", () => {
    expect(errorsOf({ ...valid, coalesceSeconds: 0 })).not.toEqual([]);
  });

  it("caps coalesceSeconds at a day, like an automation's own setting", () => {
    expect(errorsOf({ ...valid, coalesceSeconds: 86_400 })).toEqual([]);
    expect(errorsOf({ ...valid, coalesceSeconds: 86_401 })).not.toEqual([]);
  });

  it("rejects text that is not JSON", () => {
    expect("errors" in parseAutomationTemplate("{")).toBe(true);
  });

  it("limits templates per plugin to 32", () => {
    expect(AUTOMATION_TEMPLATE_LIMITS.perPlugin).toBe(32);
  });
});

describe("automationTemplateHash", () => {
  it("is stable under key reordering", () => {
    const a = valid as AutomationTemplate;
    const b = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(valid).reverse())));
    expect(automationTemplateHash(b)).toBe(automationTemplateHash(a));
  });

  it("changes when the prompt changes", () => {
    const a = valid as AutomationTemplate;
    expect(automationTemplateHash({ ...a, prompt: "other" })).not.toBe(automationTemplateHash(a));
  });
});
