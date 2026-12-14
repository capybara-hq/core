import { expect, it } from "vitest";
import {
  ConversationTargetInfoSchema,
  ExternalAnswerBody,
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
