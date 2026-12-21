import assert from "node:assert/strict";
import test from "node:test";
import { run } from "./protocol.mjs";

const env = { BASE: "/api/v1/orgs/org", ORG: "org", AGENT: "agent" };
const plugin = "h3-probe";
const id = "12345678-1234-4123-8123-123456789012";

async function simulate(missing) {
  let text, approved, nonce;
  const api = async (_method, path, body) => {
    const route = path.replace(env.BASE, "");
    if (route.endsWith("/file"))
      return {
        stagingId: id,
        review: {
          reviewHash: "review",
          extension: {
            revision: { hash: "revision", acknowledge: missing === "isolation" ? ["server"] : [] },
          },
        },
      };
    if (route.endsWith("/confirm")) return { item: { id }, deploy: { result: "enabled" } };
    if (route.endsWith("/switch")) return {};
    if (route === "/channels") {
      nonce = body.config.nonce;
      return {
        channel: {
          id,
          botUserId: missing === "channel" ? "" : `verified-${nonce}`,
          tenantId: nonce,
        },
      };
    }
    if (route.startsWith("/channels/")) return {};
    if (route === "/connectors")
      return {
        connector: { status: "active", tools: missing === "list" ? [] : [{ name: "lookup" }] },
      };
    if (route === "/conversations") {
      approved = false;
      return { conversation: { id } };
    }
    if (route.endsWith("/messages")) {
      text = body.text;
      return {};
    }
    if (route.endsWith("/decision")) {
      approved = true;
      return {};
    }
    if (route.includes("/events?")) {
      const events = [];
      const add = (type, payload = {}) => events.push({ type, payload });
      if (text.startsWith("echo:"))
        add("assistant_message", {
          content: [{ type: "text", text: missing === "model" ? "" : text.slice(5) }],
        });
      else {
        const toolKey = text.split(":")[1];
        const denied = text.includes("h3-deny");
        if (!approved && (missing === "approval" || missing === "approve"))
          return {
            events: [
              {
                type: "approval_requested",
                payload: { approvalId: id, toolKey: missing === "approval" ? "other" : toolKey },
              },
            ],
          };
        if (denied && missing !== "policy")
          add("hook_denied", {
            mount: "tool.preExecute",
            plugin,
            cause: "deny",
            reason: "h3-denied",
            callId: "c",
          });
        const web = toolKey === "WebFetch";
        add("tool_result", {
          callId: "c",
          toolKey,
          isError: denied,
          content:
            missing === (web ? "fetch" : "db")
              ? ""
              : web
                ? `The URL redirected to https://example.com/${nonce}`
                : `stored-${nonce}`,
        });
      }
      if (missing !== "terminal") add("run_finished");
      return { events };
    }
    throw Error(route);
  };
  let checks = 0;
  await run(env, {
    api,
    replied: async (value) => value === nonce && missing !== "gateway",
    ready: async () => {
      checks++;
      if (missing === "final") return checks === 1;
      if (missing === "recover") return checks !== 2;
      return missing !== "placement";
    },
    storage: async (value) => (missing === "storage" ? "" : value),
    timeout: ["approve", "recover"].includes(missing) ? 10000 : 0,
  });
  if (missing === "recover") assert.equal(checks, 3);
}

test("all deployed protocol responses required", () => simulate());
test("approve only the requested tool", () => simulate("approve"));
test("wait for final placement to recover", () => simulate("recover"));
for (const key of [
  "final",
  "isolation",
  "channel",
  "gateway",
  "model",
  "list",
  "db",
  "fetch",
  "policy",
  "approval",
  "storage",
  "placement",
  "terminal",
])
  test(`reject missing or invalid ${key}`, () => assert.rejects(simulate(key)));
