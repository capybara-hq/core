import { expect, it } from "vitest";
import {
  ConversationTargetInfoSchema,
  ExternalAnswerBody,
  selectedLocalMode,
} from "../../src/conversations/external/external.schemas.js";

it("accepts only a selected option id on the answer route", () => {
  expect(ExternalAnswerBody.parse({ optionId: "yes" })).toEqual({ optionId: "yes" });
  for (const extra of [
    { decision: "allow" },
    { answer: { decision: "deny" } },
    { signingRequestId: "old" },
    { byAccountId: "owner" },
    { launch: {} },
  ])
    expect(ExternalAnswerBody.safeParse({ optionId: "yes", ...extra }).success).toBe(false);
});
it("checks the launch descriptor against the shared agent mode table", () => {
  const label = { en: "Auto", zh: "自动" };
  const parse = (launch: unknown) =>
    ConversationTargetInfoSchema.safeParse({
      key: "agy",
      label,
      devices: [
        {
          deviceId: "one",
          ready: true,
          models: [],
          efforts: [],
          defaults: {},
          modes: [{ id: "auto", label, launch }],
        },
      ],
    });
  expect(parse({ agent: "agy", mode: "auto" }).success).toBe(true);
  expect(parse({ agent: "codex", mode: "auto" }).success).toBe(false);
  expect(parse({ agent: "agy", mode: "auto", initiator: "person" }).success).toBe(false);
});

it.each([
  ["claude", "manual"],
  ["codex", "read-only"],
  ["agy", "default"],
] as const)("uses the safe %s default only for absent selections", (agent, mode) => {
  expect(selectedLocalMode(agent)).toBe(mode);
  expect(selectedLocalMode(agent, "explicit", "configured")).toBe("explicit");
  expect(selectedLocalMode(agent, undefined, "configured")).toBe("configured");
});

function parsedIcon(icon: unknown) {
  return ConversationTargetInfoSchema.parse({
    key: "tool",
    label: { en: "Tool", zh: "工具" },
    devices: [],
    icon,
  }).icon;
}

it("accepts only named plugin icons on conversation targets", () => {
  for (const key of ["a", "agent-2", "x".repeat(64)]) expect(parsedIcon(key)).toBe(key);
  for (const value of [
    {},
    null,
    42,
    "",
    "a".repeat(65),
    "-key",
    "icon.svg",
    "a/b",
    "Alpha",
    "https://example.org/a.svg",
    "data:image/svg+xml,%3Csvg/%3E",
    "data:image/png;base64,AAAA",
  ])
    expect(parsedIcon(value), JSON.stringify(value)).toBeUndefined();
});

it("preserves bounded model effort lists including explicit opt-out", () => {
  const label = { en: "Tool", zh: "工具" };
  const parse = (efforts: unknown) =>
    ConversationTargetInfoSchema.safeParse({
      key: "tool",
      label,
      devices: [
        {
          deviceId: "mac",
          ready: true,
          models: [{ id: "model", label, efforts }],
          efforts: ["high"],
          modes: [],
          defaults: {},
        },
      ],
    });
  for (const efforts of [[], ["raw-id"], Array(50).fill("x".repeat(200))])
    expect(parse(efforts).data?.devices[0]?.models[0]).toHaveProperty("efforts", efforts);
  for (const invalid of [null, "high", [""], [42], ["x".repeat(201)], Array(51).fill("low")])
    expect(parse(invalid).success).toBe(false);
});
