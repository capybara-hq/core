import { describe, expect, it } from "vitest";
import { approvalCard, personFieldsCard } from "../../src/channels/cards.js";
import type { ApprovalView } from "../../src/tools/approvals.service.js";

const base = "https://cap.example";
const approvalId = "approval-1";
const conversationPath = "/chat/conversation-1";
const deps = (view: Partial<ApprovalView>): Parameters<typeof personFieldsCard>[0] =>
  ({
    approvals: {
      describe: async () => ({ id: approvalId, conversationPath, ...view }) as ApprovalView,
    },
  }) as unknown as Parameters<typeof personFieldsCard>[0];

describe("IM device review handoff", () => {
  it("machine-bound requests link to owner review", async () => {
    const d = deps({
      kind: "command",
      status: "pending",
      command: { machineId: "machine-1" } as NonNullable<ApprovalView["command"]>,
    });
    await expect(approvalCard(d, approvalId, base, "en")).resolves.toBeUndefined();
    await expect(personFieldsCard(d, approvalId, base, "en")).resolves.toEqual({
      kind: "bind",
      purpose: "review",
      text: "Review device access in Capybara",
      url: `${base}${conversationPath}?approval=${approvalId}`,
    });
  });

  it("non-widening IM ask stays answerable", async () => {
    const d = deps({
      kind: "command",
      status: "pending",
      decidedBy: null,
      scopes: ["once"],
      agent: { id: "agent-1", name: "Test" },
      summary: null,
      command: {
        deviceId: "device-1",
        deviceName: "Device",
        mode: "sandbox",
        kind: "command",
        command: "printf hello",
        rule: null,
        reason: "A sensitive command.",
      },
    });
    await expect(personFieldsCard(d, approvalId, base, "en")).resolves.toBeUndefined();
    await expect(approvalCard(d, approvalId, base, "en")).resolves.toMatchObject({
      kind: "approval",
      scopes: ["once"],
      state: "pending",
    });
  });
});
