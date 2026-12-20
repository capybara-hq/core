import { fileURLToPath } from "node:url";
import type { ModelCase } from "../src/model-comparison.js";
import type { ModelUpstream } from "../src/packed-model.js";

export const dir = fileURLToPath(new URL("./fixtures/comparison-model/", import.meta.url));

const chat = (text: string): ModelCase => ({
  kind: "chat",
  request: {
    model: "chat",
    system: [],
    tools: [],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    maxOutputTokens: 32,
    params: {},
  },
});
export const cases: ModelCase[] = [
  chat("hello"),
  { kind: "embedding", request: { model: "embed", input: ["hello"], dimensions: 2 } },
  chat("limit"),
];
export const expected = [
  {
    type: "message_complete",
    content: [{ type: "text", text: "hello" }],
    stopReason: "end_turn",
    usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  },
  { vectors: [[0.25, 0.75]], usage: { inputTokens: 1 } },
  { errorKind: "rate_limited" },
];
export function upstream(seen: string[]): ModelUpstream {
  return {
    hosts: ["comparison.example"],
    routes({ path }) {
      seen.push(path);
      if (path === "/chat") return { status: 200, json: "hello" };
      if (path === "/embed") return { status: 200, json: [0.25, 0.75] };
      if (path === "/limit") return { status: 429, json: {} };
      return { status: 404, json: {} };
    },
  };
}
