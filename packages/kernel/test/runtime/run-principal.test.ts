import { expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import {
  currentExecutionClaim,
  modelSchedulingForRun,
  RunExecution,
} from "../../src/runtime/run-execution.js";
import { runPrincipalAccount } from "../../src/runtime/run-principal.js";

const run = {
  id: "child",
  trigger_account_id: "trigger",
  budget_run_id: "root",
  compact_origin: null,
};

it("keeps persisted triggers for direct runs and skips idle and absent triggers", async () => {
  const db = {} as KernelSchemaDb;
  expect(await runPrincipalAccount(db, run, "chat")).toBe("trigger");
  expect(
    await runPrincipalAccount(db, { ...run, trigger_account_id: null }, "external"),
  ).toBeUndefined();
  expect(
    await runPrincipalAccount(db, { ...run, compact_origin: "idle" }, "subagent"),
  ).toBeUndefined();
});

it.each(["root", null])(
  "follows a nested or legacy child to its persisted root (%s)",
  async (budget_run_id) => {
    let idle = false;
    const db = {
      selectFrom(table: string) {
        return {
          select() {
            return this;
          },
          where(_field: string, _op: string, id: string) {
            if (table === "subagent_dispatches") {
              expect(id).toBe("child");
              return { executeTakeFirst: async () => ({ budget_run_id: "root" }) };
            }
            expect(table).toBe("runs");
            expect(id).toBe("root");
            return {
              executeTakeFirstOrThrow: async () => ({
                trigger_account_id: "initiator",
                compact_origin: idle ? "idle" : null,
              }),
            };
          },
        };
      },
    } as unknown as KernelSchemaDb;
    const account = () => runPrincipalAccount(db, { ...run, budget_run_id }, "subagent");
    expect(await account()).toBe("initiator");
    idle = true;
    expect(await account()).toBeUndefined();
  },
);

it("retires scheduling context across execution loss and takeover without altering claims", async () => {
  const execution = new RunExecution(undefined as never, undefined as never, undefined as never);
  const claim = {
    orgId: "org",
    conversationId: "child",
    rootId: "root",
    runId: "run",
    executionId: "first",
  };
  let live = true;
  const first = await execution.withClaim(
    claim,
    () => live,
    async () => {
      const current = modelSchedulingForRun();
      expect(current?.claim).toBe(currentExecutionClaim());
      expect(currentExecutionClaim()).toEqual(claim);
      expect(current?.admission).toEqual({ accountId: "original", conversationId: "root" });
      live = false;
      expect(current?.live()).toBe(false);
      return current;
    },
    "original",
  );
  live = true;
  await execution.withClaim(
    { ...claim, executionId: "second" },
    () => true,
    async () => {
      expect(first?.live()).toBe(false);
      expect(modelSchedulingForRun()?.admission?.accountId).toBe("replacement");
    },
    "replacement",
  );
  expect(modelSchedulingForRun()).toBeUndefined();
});
