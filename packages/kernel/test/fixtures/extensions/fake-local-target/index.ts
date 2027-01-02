import {
  type ConversationTarget,
  type ConversationTargetCall,
  DeviceAccessError,
  defineExtension,
  localAgentModePolicy,
} from "@capybara-hq/plugin-sdk";
import { echoHostServiceSpec } from "../fake-device-access/index.js";

const label = { en: "Test agent", zh: "测试智能体" };
const service = {
  value: "agents",
  purpose: { en: "Use the local agent test service.", zh: "使用本地智能体测试服务。" },
};
export default defineExtension({
  name: "local-agents",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "conversation-target@1",
      purpose: { en: "Exercise local agent admissions.", zh: "测试本地智能体授权。" },
    },
  ],
  permissions: { deviceAccess: { services: [service], hostServices: [service] } },
  setup(ctx) {
    const request = async (
      a: ConversationTargetCall & { deviceId: string | null },
      body: unknown,
    ) => {
      if (!a.deviceId) throw Error("No device");
      const at = { person: a.person, deviceId: a.deviceId };
      await ctx.deviceAccess.ensureHostService(at, { ...echoHostServiceSpec(), name: "agents" });
      const raw = await ctx.deviceAccess.hostRequest(at, {
        service: "agents",
        body: new TextEncoder().encode(JSON.stringify(body)),
        timeoutMs: 10000,
      });
      if (!JSON.parse(new TextDecoder().decode(raw)).ok) throw Error("Refused");
    };
    const target: ConversationTarget = {
      localReadInputV1: { readLocalCommands: true, readLocalGoal: true },
      async readLocalCommands({ observation }) {
        return observation;
      },
      async readLocalGoal({ observation }) {
        return observation;
      },
      async targets({ orgId, accountId }) {
        const devices = await ctx.deviceAccess.personalDevices({ orgId, accountId });
        return (["claude", "codex", "agy"] as const).map((key) => {
          const { agent, mode } = localAgentModePolicy(key, "person");
          return {
            key,
            label,
            devices: devices.map(({ deviceId }) => ({
              deviceId,
              ready: true,
              defaults: {},
              models: [{ id: "opus", label }],
              efforts: ["high"],
              modes: [{ id: mode, label, launch: { agent, mode } }],
            })),
          };
        });
      },
      async start(a) {
        const { conversationId, messageId, text, mode, model, effort, targetKey: kind } = a;
        try {
          await request(a, {
            op: "start",
            conversationId,
            messageId,
            text,
            mode,
            model,
            effort,
            kind,
            cwd: null,
          });
        } catch (error) {
          if (!(error instanceof DeviceAccessError) || error.code !== "host_consent_missing")
            throw error;
          if (error.startReviewRequested) return;
          await ctx.conversations.appendExternal({
            orgId: a.orgId,
            conversationId,
            events: [{ type: "external_turn", payload: { state: "failed", code: error.code } }],
          });
        }
      },
      async send(a) {
        const { conversationId, messageId, text, interrupt } = a;
        if (text === "unverified restart")
          throw new DeviceAccessError("host_service_restarting", "Fixture target error");
        await request(a, { op: "send", conversationId, messageId, text, interrupt });
        return { code: "tree_gone" };
      },
      async answer(a) {
        const { conversationId, requestId, optionId } = a;
        await request(a, {
          op: "answer",
          conversationId,
          requestId,
          optionId,
          digest: a.digest,
          expiresAt: a.expiresAt,
        });
      },
      async stop(a) {
        if (!a.deviceId) throw Error("Missing device");
        await ctx.deviceAccess.hostRequest(
          { person: a.person, deviceId: a.deviceId },
          {
            service: "agents",
            timeoutMs: 10000,
            body: new TextEncoder().encode(
              JSON.stringify({ op: "stop", conversationId: a.conversationId }),
            ),
          },
        );
      },
      async deleted() {},
    };
    ctx.provide("conversation-target@1", target);
  },
});
