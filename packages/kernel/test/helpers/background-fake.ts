import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import { expect } from "vitest";
import { type BackgroundTaskRow, BackgroundTaskStore } from "../../src/background/store.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { ExecutionClaim } from "../../src/runtime/run-execution.js";
import { BuiltinTools } from "../../src/tools/builtins/builtin-tools.js";
import type { BuiltinTool } from "../../src/tools/registry.js";
import { runClaimed } from "./managed-calls.js";
import type { TestKernel } from "./runs.js";

/** Read the provider's tag record for the exact execution the kernel acknowledged. */
async function fakeExecution(root: string, t: BackgroundTaskRow) {
  const ref = t.executionRef;
  if (
    !ref ||
    ref.instanceId !== t.instanceId ||
    ref.tag !== t.taskTag ||
    deviceExecTagTime(ref.tag) === null
  )
    throw new Error(`task ${t.id} has no managed execution`);
  const file = join(root, "instances", ref.instanceId, "tags", `${ref.tag}.json`);
  const raw = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  return raw === null
    ? null
    : (JSON.parse(raw) as { state: "running" | "exited"; pgid: number | null });
}

/** The process group that the fake started for this command, if known. */
async function pgidOf(root: string, t: BackgroundTaskRow): Promise<number> {
  const pgid = (await fakeExecution(root, t))?.pgid;
  return typeof pgid === "number" && Number.isSafeInteger(pgid) && pgid > 1 ? pgid : 0;
}

/** Whether a process of the task's group still runs. */
export async function fakeExecutionAlive(root: string, t: BackgroundTaskRow): Promise<boolean> {
  const pgid = await pgidOf(root, t);
  if (pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether the fake recorded the task's command exit. */
export async function fakeExecutionExited(root: string, t: BackgroundTaskRow): Promise<boolean> {
  return (await fakeExecution(root, t))?.state === "exited";
}

/** Kills the task's whole process group from outside the kernel (the supervisor loses it). */
export async function killFakeExecution(root: string, t: BackgroundTaskRow): Promise<void> {
  const pgid = await pgidOf(root, t);
  if (pgid <= 0) throw new Error(`task ${t.id} has no process group`);
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** Who launches: the conversation, its actor and the claimed run the call belongs to. */
export interface ManagedLauncher {
  orgId: string;
  accountId: string;
  agentId: string;
  conversationId: string;
  /** A sub-agent's root, whose device it uses. */
  sandboxConversationId?: string;
  runId: string;
  claim: ExecutionClaim;
}

/**
 * Starts `command` as a managed background task through the real `Bash` path (the call's
 * `tool_call_started` logged, under the run's claim); returns its row. `seconds` is its timeout.
 */
export async function launchManaged(
  k: TestKernel,
  raw: Kysely<unknown>,
  by: ManagedLauncher,
  command: string,
  seconds = 300,
): Promise<BackgroundTaskRow> {
  const bash = k.app
    .get(BuiltinTools)
    .list()
    .find((t) => t.spec.name === "Bash") as BuiltinTool;
  const r = await runClaimed(
    k,
    raw,
    bash,
    { command, description: `Run ${command}`, run_in_background: true, timeout: seconds * 1000 },
    {
      orgId: by.orgId,
      accountId: by.accountId,
      agentId: by.agentId,
      conversationId: by.conversationId,
      rootConversationId: by.sandboxConversationId ?? by.conversationId,
      ...(by.sandboxConversationId !== undefined && {
        sandboxConversationId: by.sandboxConversationId,
      }),
      callId: `call-${randomUUID().slice(0, 8)}`,
      runId: by.runId,
      executionClaim: by.claim,
      signal: AbortSignal.timeout(60_000),
    },
  );
  const text = "content" in r ? (r.content[0] as { text: string }).text : "";
  const id = /Started background task (bt_[a-z2-7]{6})/.exec(text)?.[1];
  expect(id, text).toBeDefined();
  return (await withOrgScope(by.orgId, () =>
    k.app.get(BackgroundTaskStore).get(id as string),
  )) as BackgroundTaskRow;
}
