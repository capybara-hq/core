import { randomBytes, randomUUID } from "node:crypto";
import { delegationSubject, type SignedStatement } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";

export async function seedSigningDelegation(
  db: KernelSchemaDb,
  input: { orgId: string; accountId: string; deviceId: string; keyId: string },
) {
  const { orgId, accountId, deviceId, keyId } = input;
  const agentId = randomUUID();
  const taskId = randomUUID();
  const id = randomUUID();
  const now = Date.now();
  await db
    .insertInto("agents")
    .values({
      id: agentId,
      org_id: orgId,
      owner_account_id: accountId,
      visibility: "private",
      current_version: 1,
    })
    .execute();
  await db
    .insertInto("automations")
    .values({
      id: taskId,
      org_id: orgId,
      account_id: accountId,
      agent_id: agentId,
      name: "Signed task",
      prompt: "Check",
      trigger: JSON.stringify({ kind: "cron", cron: "0 3 * * *" }),
      mode: "new",
    })
    .execute();
  const expiresAt = now + 900_000;
  const statement: SignedStatement = {
    v: 1,
    origin: "https://cap.example.test",
    orgId,
    deviceId,
    keysEpoch: "test-epoch",
    kind: "delegation",
    lifetime: "device",
    subject: delegationSubject({
      deviceId,
      kinds: ["outside-sandbox"],
      taskId,
      notBefore: now,
      expiresAt,
    }),
    issuedAt: now,
    expiresAt,
    nonce: randomBytes(16).toString("base64url"),
  };
  await db
    .insertInto("device_delegations")
    .values({
      id,
      org_id: orgId,
      account_id: accountId,
      device_id: deviceId,
      task_id: taskId,
      conversation_id: null,
      statement: JSON.stringify(statement),
      signature: JSON.stringify({ keyId, signature: { type: "app", signature: "test" } }),
      expires_at: new Date(expiresAt),
    })
    .execute();
  return { id, statement };
}
