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

function acceptsIcon(icon: string) {
  return ConversationTargetInfoSchema.safeParse({
    key: "tool",
    label: { en: "Tool", zh: "工具" },
    devices: [],
    icon,
  }).success;
}

it("reserves the 8192 character allowance for inline SVG target images", () => {
  const prefix = "data:image/svg+xml,";
  const svg = prefix + encodeURIComponent("<svg/>").padEnd(8192 - prefix.length, "a");
  expect(acceptsIcon(svg)).toBe(true);
  expect(acceptsIcon(svg + "a")).toBe(false);
  expect(
    acceptsIcon(
      "data:image/svg+xml;base64," +
        Buffer.from("<svg>" + " ".repeat(3000) + "</svg>").toString("base64"),
    ),
  ).toBe(true);
  const url = "https://example.org/icon.svg?".padEnd(2000, "x");
  expect(acceptsIcon(url)).toBe(true);
  expect(acceptsIcon(url + "x")).toBe(false);
});

it("rejects other data URLs even when short", () => {
  for (const icon of [
    "data:text/html,hi",
    "DATA:image/png;base64,AAAA",
    "data:,hi",
    "data:image/svg+xmlx,hi",
    " data:text/plain,hi",
    "da\nta:text/html,hi",
    "data:image/svg+xml,",
  ])
    expect(acceptsIcon(icon), icon).toBe(false);
});
