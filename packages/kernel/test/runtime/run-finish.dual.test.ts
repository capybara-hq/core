import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { UNCERTAIN_COMMAND_TEXT, UNKNOWN_RESULT_TEXT } from "../../src/runtime/context/pairing.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { operationIdFor } from "../../src/sandbox/operation-intents.js";
import { ToolPipeline } from "../../src/tools/pipeline.js";
import { gate, runConfig, startKernel, type TestKernel } from "../helpers/runs.js";
import { webCaller } from "../helpers/step-context.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let pg: TestContainer, redis: TestContainer, raw: ReturnType<typeof createDb>;
let a: TestKernel, b: TestKernel;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const boot = () => startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
  a = await boot();
  b = await boot();
  raw = createDb(pg.url, 5);
});
afterAll(async () => {
  await a?.close();
  await b?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function orphan(
  state: "completed" | "dispatching" | "admitted",
  input: unknown = { command: "echo recorded", description: "Show output" },
  spillSize?: number,
) {
  const seed = await seedConversation(raw);
  const { conversationId, accountId, orgId } = seed;
  const runId = randomUUID(),
    callId = randomUUID(),
    step = 1;
  const log = a.app.get(EventLog);
  await sql`INSERT INTO capybara.runs(id, conversation_id, trigger_account_id, status, agent_version, trigger_seq)
    VALUES (${runId}, ${conversationId}, ${accountId}, 'running', 1, 1)`.execute(raw);
  const outputId = randomUUID();
  const result = {
    stdout: spillSize ? "x".repeat(spillSize) : "durable stdout",
    stderr: "",
    exitCode: spillSize ? 1 : 0,
    timedOut: false,
    truncated: false,
  };
  if (spillSize) {
    const text = result.stdout + "\n[exit code: 1]";
    await sql`INSERT INTO capybara.tool_outputs (id,org_id,conversation_id,call_id,content,size_chars,line_count,expires_at)
      VALUES (${outputId},${orgId},${conversationId},${callId},${text},${text.length},2,now()+interval '1 day')`.execute(
      raw,
    );
  }
  await sql`INSERT INTO capybara.sandbox_operation_intents
    (operation_id, org_id, account_id, device_id, conversation_id, run_id, call_id, ordinal,
     method, input_hash, input, epochs, provider, provider_version, deadline, retain_until, state,
     execution_id, result, tag, rules, instance_id, instance_created_at, instance_handle)
    VALUES (${operationIdFor({ claim: { runId }, callId, ordinal: 0 })}, ${orgId}, ${accountId}, 'device',
      ${conversationId}, ${runId}, ${callId}, 0, 'exec', 'hash', ${JSON.stringify(spillSize ? { outputId, presentation: { deferHint: true, hint: "\n[sandbox] Denied", notices: [], lowered: "", clamped: false } } : {})}::jsonb, '{}', 'fake', '1', now(),
      now() + interval '1 day', ${state}, 'lost', ${state === "completed" ? JSON.stringify(result) : null}::jsonb,
      ${deviceExecTag(Date.now(), randomUUID())}, '{}', 'instance', now(), '{"id":"instance"}')`.execute(
    raw,
  );
  const scoped = <T>(fn: () => T) => withOrgScope(orgId, fn);
  await scoped(() =>
    log.append(conversationId, [
      {
        type: "assistant_message",
        runId,
        idemKey: assistantIdemKey(runId, step),
        payload: {
          step,
          stopReason: "tool_use",
          content: [{ type: "tool_call", id: callId, name: "Bash", input }],
        },
      },
      {
        type: "tool_call_started",
        runId,
        idemKey: `tool_started:${runId}:${callId}`,
        payload: { step, callId, toolKey: "Bash", specHash: "hash" },
      },
    ]),
  );
  return {
    outputId,
    abort: () => scoped(() => a.app.get(RunQueue).abortIfOrphaned(conversationId, runId, null)),
    resume: () =>
      scoped(() =>
        b.app.get(ToolPipeline).runStep({
          ...seed,
          runId,
          step,
          ...webCaller(accountId),
          agentVersion: 1,
          signal: new AbortController().signal,
          agent: {
            name: "Helper",
            avatarUrl: null,
            instructions: "Help.",
            model: { provider: "stub", model: "stub" },
            fallback: null,
            modelParams: {},
            fallbackParams: {},
            disabledSkills: [],
            disabledTools: [],
            toolPolicies: {},
          },
        }),
      ),
    check: async (expected: Record<string, unknown>) => {
      const events = await scoped(() => log.readAfter(conversationId, 0, 100));
      expect(events.map((e) => e.type)).toEqual([
        "assistant_message",
        "tool_call_started",
        "tool_result",
        "run_aborted",
      ]);
      expect(events[2]?.payload).toMatchObject({ step, callId, toolKey: "Bash", ...expected });
      if (!expected.recovery) expect(events[2]?.payload).not.toHaveProperty("recovery");
    },
  };
}

it.each([20000, 32000])("recovers the network refusal after a %i character spill", async (size) => {
  const run = await orphan("completed", undefined, size);
  if (size === 20000) await run.resume();
  expect(await run.abort()).toBe(true);
  await run.check({
    isError: false,
    outputId: run.outputId,
    content: expect.stringMatching(/\[sandbox\] Denied$/),
  });
});
const completed = {
  content: expect.stringContaining("durable stdout"),
  isError: false,
  view: { description: "Show output", exitCode: 0 },
};
it("pairs an orphan with its recorded command output before the abort", async () => {
  const run = await orphan("completed");
  expect(await run.abort()).toBe(true);
  await run.check(completed);
});
it("warns against repeating a dispatched command with no known outcome", async () => {
  const run = await orphan("dispatching");
  expect(await run.abort()).toBe(true);
  await run.check({ isError: true, recovery: "uncertain", content: UNCERTAIN_COMMAND_TEXT });
});
it("reports interruption for a command admitted but never dispatched", async () => {
  const run = await orphan("admitted");
  expect(await run.abort()).toBe(true);
  await run.check({ isError: true, content: UNKNOWN_RESULT_TEXT });
});
it("keeps recorded output even when the assistant input is malformed", async () => {
  const run = await orphan("completed", null);
  expect(await run.abort()).toBe(true);
  await run.check({ content: completed.content, isError: false });
});
it("writes the result once when another replica resumes before the terminal commit", async () => {
  const run = await orphan("completed");
  const entered = gate(),
    release = gate();
  const log = b.app.get(EventLog);
  const append = log.appendIn.bind(log);
  const spy = vi.spyOn(log, "appendIn").mockImplementationOnce(async (...args) => {
    entered.open();
    await release.promise;
    return append(...args);
  });
  const resume = run.resume();
  try {
    await Promise.race([
      entered.promise,
      resume.then(() => {
        throw new Error("Resume skipped recovery");
      }),
    ]);
    expect(await run.abort()).toBe(true);
  } finally {
    release.open();
    spy.mockRestore();
    await resume;
  }
  await run.check(completed);
});
it("skips recovery when the resuming replica already committed the result", async () => {
  const run = await orphan("completed");
  await run.resume();
  const recover = vi.spyOn(a.app.get(ToolPipeline), "recoverBashIn");
  try {
    expect(await run.abort()).toBe(true);
    expect(recover).not.toHaveBeenCalled();
  } finally {
    recover.mockRestore();
  }
  await run.check(completed);
});
