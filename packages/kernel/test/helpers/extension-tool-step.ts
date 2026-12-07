import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import { AgentDefinitionSchema } from "../../src/agents/definition.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { assistantIdemKey } from "../../src/runtime/model-call.js";
import { ToolPipeline } from "../../src/tools/pipeline.js";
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
