import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  ConversationTargetInfoSchema,
  ExternalAnswerBody,
} from "../../src/conversations/external/external.schemas.js";

it("keeps a mode's signing fields and rejects malformed claims instead of dropping them", () => {
  const label = { zh: "询问", en: "Ask" };
  const target = (scope: unknown) =>
    ConversationTargetInfoSchema.safeParse({
      key: "echo",
      label,
      devices: [
        {
          deviceId: "box",
          ready: true,
          models: [],
          efforts: [],
          modes: [{ id: "ask", label, signing: { text: "ask", scope } }],
          defaults: {},
        },
      ],
    });
  expect(target({ id: "$conversationId" }).data?.devices[0]?.modes[0]?.signing).toEqual({
    text: "ask",
    scope: { id: "$conversationId" },
  });
  expect(target({ count: 0.5 }).success).toBe(false);
});
it("accepts only a signing request reference on the answer route", () => {
  const answer = { optionId: "ok", signingRequestId: randomUUID() };
  expect(ExternalAnswerBody.parse(answer)).toEqual(answer);
  expect(ExternalAnswerBody.safeParse({ ...answer, approval: {} }).success).toBe(false);
  expect(ExternalAnswerBody.safeParse({ ...answer, signingRequestId: "invalid" }).success).toBe(
    false,
  );
});
