import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { expect, vi } from "vitest";
import { AgentDefinitionSchema } from "../../src/agents/definition.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { REVOCATION_BOUND_MS } from "../../src/extensions/grant-epoch.js";
import { PermissionLease } from "../../src/extensions/revocation-leases.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { ToolPipeline } from "../../src/tools/pipeline.js";
import type { ToolPolicy } from "../../src/tools/registry.js";
import { eventsOf } from "./runs.js";
import { webCaller } from "./step-context.js";

/** One model step calling the same extension tool twice in an existing test organization. */
export async function seedTwoToolCalls(
  app: Pick<INestApplication, "get">,
  db: KernelSchemaDb,
  orgId: string,
  toolKey: string,
) {
  const accountId = randomUUID();
  const agentId = randomUUID();
  const conversationId = randomUUID();
  const runId = randomUUID();
  const agent = AgentDefinitionSchema.parse({
    name: "Fixture",
    model: { provider: "stub", model: "test" },
  });
  const eventLog = app.get(EventLog);
  await db.insertInto("accounts").values({ id: accountId, display_name: "Tool caller" }).execute();
  await withOrgScope(orgId, async () => {
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: accountId, role: "admin" })
      .execute();
    await db
      .insertInto("agents")
      .values({
        id: agentId,
        org_id: orgId,
        owner_account_id: accountId,
        visibility: "org",
        current_version: 1,
      })
      .execute();
    await db
      .insertInto("conversations")
      .values({
        id: conversationId,
        org_id: orgId,
        agent_id: agentId,
        account_id: accountId,
        source: "web",
      })
      .execute();
    await db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conversationId,
        status: "running",
        agent_version: 1,
        trigger_account_id: accountId,
        trigger_seq: 0,
      })
      .execute();
    await eventLog.append(conversationId, [
      {
        type: "assistant_message",
        runId,
        idemKey: assistantIdemKey(runId, 1),
        payload: {
          step: 1,
          content: ["first", "second"].map((id) => ({
            type: "tool_call",
            id,
            name: toolKey,
            input: {},
          })),
          stopReason: "tool_use",
        },
      },
    ]);
  });
  return {
    conversationId,
    run: () =>
      withOrgScope(orgId, () =>
        app.get(ToolPipeline).runStep({
          orgId,
          conversationId,
          runId,
          step: 1,
          agentId,
          agentVersion: 1,
          agent,
          accountId,
          ...webCaller(accountId),
          signal: new AbortController().signal,
        }),
      ),
  };
}

/** Pause the real registration check after it confirmed the ordinary tool key. */
export async function expectSilentCallbackFenced(options: {
  app: Pick<INestApplication, "get">;
  db: KernelSchemaDb;
  orgId: string;
  plugin: string;
  tool: string;
  revoke: () => Promise<unknown>;
  readDefaultPolicy: () => Promise<ToolPolicy>;
}) {
  const { app, db, orgId, plugin, tool, revoke, readDefaultPolicy } = options;
  const toolKey = `plugin__${plugin}__${tool}`;
  const step = await seedTwoToolCalls(app, db, orgId, toolKey);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const check = PermissionLease.prototype.check;
  let held = false;
  const spy = vi.spyOn(PermissionLease.prototype, "check").mockImplementation(function (
    this: PermissionLease,
    key: string,
  ) {
    const decision = check.call(this, key);
    if (held || this.plugin !== plugin || key !== `permissions.tools:${tool}`) return decision;
    held = true;
    return Promise.resolve(decision).then(async (allowed) => {
      expect(allowed).toBe(true);
      enter();
      await released;
      return allowed;
    });
  });
  const pending = step.run();
  try {
    await Promise.race([
      entered,
      pending.then(() => {
        throw new Error("Registration check never reached");
      }),
    ]);
    await revoke();
    // When the sibling drops the hint, its registered policy converges through the grant epoch.
    await expect.poll(readDefaultPolicy, { timeout: REVOCATION_BOUND_MS }).toBe("ask");
    release();
    expect(await pending).toMatchObject({ kind: "suspended", waitingFor: { kind: "approval" } });
    const events = await withOrgScope(orgId, () => eventsOf(db, step.conversationId));
    expect(
      events.filter(({ type }) => type === "tool_result").map(({ payload }) => payload),
    ).toEqual([
      expect.objectContaining({
        callId: "first",
        isError: true,
        content: expect.stringMatching(/retry/i),
      }),
    ]);
    expect(events.find(({ type }) => type === "approval_requested")?.payload).toMatchObject({
      callId: "second",
      toolKey,
    });
  } finally {
    release();
    spy.mockRestore();
    await pending.catch(() => {});
  }
}
