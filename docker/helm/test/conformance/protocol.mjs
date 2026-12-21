import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const plugin = "h3-probe";
const connectorKey = "mcp__probe__lookup";

async function until(timeout, check) {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) return result;
    assert(Date.now() < end, "Timed out");
    await delay(1000);
  }
}

export async function run(
  { BASE, AGENT, ORG },
  { api, ready, replied, storage, timeout = 90000, stage = () => {} },
) {
  const nonce = randomUUID();
  const post = (path, body) => api("POST", BASE + path, body);
  stage("fixture import");
  const admin = "/api/v1/admin/catalog";
  const { stagingId, review } = await api("POST", `${admin}/import/file`);
  const revision = review.extension.revision;
  assert.deepEqual(revision.acknowledge, []);
  assert(stagingId && review.reviewHash && revision.hash);
  const { item, deploy } = await api("POST", `${admin}/imports/${stagingId}/confirm`, {
    reviewHash: review.reviewHash,
    fullAccessAcknowledgement: { reviewHash: revision.hash, realms: [] },
  });
  assert.equal(deploy.result, "enabled");
  assert(item.id);
  stage("isolated placement");
  await until(timeout, ready);
  await api("PUT", `${BASE}/catalog/${item.id}/switch`, { enabled: true });

  async function turn(text, toolKey) {
    const { conversation } = await post("/conversations", { agentId: AGENT });
    assert(conversation.id);
    const path = `/conversations/${conversation.id}`;
    await post(`${path}/messages`, { text });
    const approvals = new Set();
    return until(timeout, async () => {
      const { events } = await api("GET", `${BASE + path}/events?after=0`);
      assert(!events.some((e) => e.type === "run_failed" || e.type === "run_aborted"));
      for (const { payload } of events.filter((e) => e.type === "approval_requested")) {
        assert(toolKey && payload.toolKey === toolKey && payload.approvalId);
        if (approvals.has(payload.approvalId)) continue;
        assert.equal(approvals.size, 0);
        await post(`/approvals/${payload.approvalId}/decision`, { decision: "approve" });
        approvals.add(payload.approvalId);
      }
      return events.some((e) => e.type === "run_finished") && events;
    });
  }
  stage("model-fake");
  const echo = await turn(`echo:${nonce}`);
  assert(
    echo.some(
      (e) =>
        e.type === "assistant_message" &&
        e.payload.content.some((b) => b.type === "text" && b.text === nonce),
    ),
  );

  stage("object store");
  assert.equal(await storage(nonce), nonce);
  stage("channel verification");
  const { channel } = await post("/channels", {
    plugin,
    name: "Probe",
    agentId: AGENT,
    config: { nonce, orgId: ORG },
    unboundPolicy: "bind",
  });
  assert.equal(channel.botUserId, `verified-${nonce}`);
  assert.equal(channel.tenantId, nonce);
  assert(channel.id);
  stage("gateway inbound and channel reply");
  await until(timeout, () => replied(nonce));
  await api("DELETE", `${BASE}/channels/${channel.id}`);

  stage("connector discovery");
  const { connector } = await post("/connectors", {
    name: "Probe",
    slug: "probe",
    connector: "h3probe",
    endpoint: { url: "https://example.com/", nonce },
    auth: { type: "none" },
  });
  assert.equal(connector.status, "active");
  assert.deepEqual(
    connector.tools.map((t) => t.name),
    ["lookup"],
  );

  async function tool(key, input, denied = false) {
    const events = await turn(`tool:${key}:${JSON.stringify(input)}`, key);
    const results = events.filter((e) => e.type === "tool_result" && e.payload.toolKey === key);
    assert.equal(results.length, 1);
    const result = results[0].payload;
    assert.equal(result.isError, denied);
    if (denied)
      assert(
        events.some(
          ({ type, payload: p }) =>
            type === "hook_denied" &&
            p.plugin === plugin &&
            p.mount === "tool.preExecute" &&
            p.callId === result.callId &&
            p.cause === "deny" &&
            p.reason === "h3-denied",
        ),
      );
    return result.content;
  }
  stage("connector call and ctx.db");
  assert((await tool(connectorKey, {})).includes(`stored-${nonce}`));
  stage("WebFetch and ctx.net");
  const url = `https://example.org/${nonce}`;
  assert(
    (await tool("WebFetch", { url, prompt: "Read the page." })).includes(
      `The URL redirected to https://example.com/${nonce}`,
    ),
  );
  stage("policy hook");
  await tool("WebFetch", { url, prompt: "h3-deny" }, true);
  stage("final isolated placement");
  await until(timeout, ready);
}
