import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { CamelCasePlugin, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { conversationTopic, EventLog } from "../../src/conversations/event-log.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceGrant } from "../../src/devices/owner-decisions.dto.js";
import { ApiError } from "../../src/errors.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { ModelPurposesService } from "../../src/models/purposes.js";
import {
  prepareEmbedding,
  prepareImageGeneration,
  prepareModelStream,
} from "../../src/runtime/providers.js";
import { ExecutionRevoked, RunExecution } from "../../src/runtime/run-execution.js";
import { SCOPE_DENIED_TOOL_TEXT } from "../../src/tools/builtins/sandbox/common.js";
import { permissionCheckFailedText, ToolPipeline } from "../../src/tools/pipeline.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { truncateTables } from "../helpers/db.js";
import { sessionPrincipal } from "../helpers/http.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { permissionFixture } from "../helpers/permission-policy.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

let pg: TestContainer, redis: TestContainer, k: TestKernel, raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pg.url, poolMax: 8 },
      redis: { url: redis.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api"],
      ...MODEL_PLUGINS_CONFIG,
    }),
    {
      overrides: [{ provide: OUTBOX_DISPATCH_FAILS, useValue: () => true }],
      env: {},
      logger: createLogger("error", { write: () => {} }),
    },
  );
  raw = createDb(pg.url, 5);
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.audit_events, capybara.outbox",
  );
});

const fixture = (
  toolKey = "Read",
  input: Record<string, unknown> = { file_path: "/work/a" },
  staged = false,
) => permissionFixture(k, raw, toolKey, input, staged);

// Only automatic decisions use delegated authority. Human approvals exercise the owner path.
async function delegatedFixture(...args: Parameters<typeof fixture>) {
  const f = await fixture(...args);
  const directories = args[0] === "Write" ? ["/outside/reports"] : [];
  await f.delegate({ directories });
  const deviceGrant = DeviceGrant.parse({
    ...f.enrollment,
    ceilingRevision: 1,
    expectedRevision: 1,
    scope: { kinds: directories.length ? ["directory"] : [], directories },
  });
  return { ...f, deviceGrant };
}

const commandForCall = ({
  orgId,
  runId,
  callId,
}: {
  orgId: string;
  runId: string;
  callId: string;
}) => withOrgScope(orgId, () => k.app.get(ApprovalsService).commandForCall(runId, callId));

it("refuses model and tool dispatch after another execution takes over", async () => {
  const f = await fixture();
  const execution = k.app.get(RunExecution);
  const signal = new AbortController().signal;
  const embed = vi.fn(async () => ({ vectors: [[1]], usage: { inputTokens: 1 } }));
  const request = { model: "fixture", input: ["test"] };
  const invoke = await prepareEmbedding(
    { stream: vi.fn(), embed },
    {
      ...request,
      purpose: "embedding",
      provider: "fixture",
      orgId: f.orgId,
      extension: "fixture",
      embeddingPurpose: "test",
    },
    undefined,
    signal,
  );
  const replacement = await withOrgScope(f.orgId, () =>
    execution.claim(f.conversationId, f.runId, randomUUID()),
  );
  expect(replacement).not.toBeNull();
  await execution.withClaim(
    f.claim,
    () => true,
    async () => {
      await expect(invoke(request, { signal })).rejects.toBeInstanceOf(ExecutionRevoked);
      await expect(k.app.get(ToolPipeline).runStep(f.ctx)).rejects.toBeInstanceOf(ExecutionRevoked);
    },
  );
  expect(embed).not.toHaveBeenCalled();
  expect(f.effects()).toBe(0);
});

it("refuses claim validation inside an existing transaction after takeover", async () => {
  const f = await fixture();
  const execution = k.app.get(RunExecution);
  expect(
    await withOrgScope(f.orgId, () => execution.claim(f.conversationId, f.runId, randomUUID())),
  ).not.toBeNull();
  await execution.txHost.run(() =>
    execution.withClaim(
      f.claim,
      () => true,
      async () => {
        await expect(RunExecution.assertClaim()).rejects.toBeInstanceOf(ExecutionRevoked);
      },
    ),
  );
});

it.each(["chat", "image", "embedding"])(
  "keeps a replaced run's %s payload out of model request hooks",
  async (kind) => {
    const f = await fixture();
    const execution = k.app.get(RunExecution);
    const observed = vi.fn(async () => ({ allowed: true }));
    const hooks = { has: () => true, run: observed } as never;
    const signal = new AbortController().signal;
    const provider = { stream: vi.fn(), embed: vi.fn(), generateImage: vi.fn() };
    const site = { provider: "fixture", model: "fixture", orgId: f.orgId };
    const prepare = () => {
      if (kind === "chat")
        return prepareModelStream(
          provider,
          {
            model: site.model,
            system: [],
            messages: [],
            tools: [],
            maxOutputTokens: 10,
            params: {},
          },
          { ...site, hooks, purpose: "compaction", step: 1, attempt: 1 },
          signal,
        );
      if (kind === "image") return prepareImageGeneration(provider, vi.fn(), hooks, signal, site);
      return prepareEmbedding(
        provider,
        {
          ...site,
          input: ["private"],
          purpose: "embedding",
          extension: "fixture",
          embeddingPurpose: "test",
        },
        hooks,
        signal,
      );
    };
    expect(
      await withOrgScope(f.orgId, () => execution.claim(f.conversationId, f.runId, randomUUID())),
    ).not.toBeNull();
    await execution.withClaim(
      f.claim,
      () => true,
      async () => {
        await expect(prepare()).rejects.toBeInstanceOf(ExecutionRevoked);
      },
    );
    expect(observed).not.toHaveBeenCalled();
  },
);

it("requires a transaction for fenced writes through derived and captured views", async () => {
  const f = await fixture();
  const db = k.app.get(KernelDb);
  const captured = db.db;
  const write = captured.updateTable("runs").set({ status: "running" }).where("id", "=", f.runId);
  const compiled = write.compile();
  const raw = sql`update capybara.runs set status = 'running' where id = ${f.runId}`;
  const rawCompiled = raw.compile(captured);
  await k.app.get(RunExecution).withClaim(
    f.claim,
    () => true,
    async () => {
      await db.selectFrom("runs").select("id").where("id", "=", f.runId).executeTakeFirstOrThrow();
      await sql`select 1`.execute(db.db);
      expect(() =>
        db
          .with("candidate", (q) => q.selectFrom("runs").select("id"))
          .insertInto("runs")
          .defaultValues()
          .compile(),
      ).toThrow(ExecutionRevoked);
      expect(() =>
        db
          .withRecursive("candidate", (q) => q.selectFrom("runs").select("id"))
          .deleteFrom("runs")
          .compile(),
      ).toThrow(ExecutionRevoked);
      expect(() => captured.withPlugin(new CamelCasePlugin()).deleteFrom("runs").compile()).toThrow(
        ExecutionRevoked,
      );
      expect(() =>
        db
          .with("removed", (q) => q.deleteFrom("runs").returning("id"))
          .selectFrom("removed")
          .selectAll()
          .compile(),
      ).toThrow(ExecutionRevoked);
      expect(() => write.compile()).toThrow(ExecutionRevoked);
      await expect(captured.executeQuery(compiled)).rejects.toBeInstanceOf(ExecutionRevoked);
      await expect(db.executeQuery(rawCompiled)).rejects.toBeInstanceOf(ExecutionRevoked);
      await expect(raw.execute(captured)).rejects.toBeInstanceOf(ExecutionRevoked);
      await expect(
        captured.connection().execute((conn) => conn.executeQuery(compiled)),
      ).rejects.toBeInstanceOf(ExecutionRevoked);
    },
  );
});

it("actual pipeline started event admits staged native operation", async () => {
  const f = await fixture("Read", { file_path: "/work/a" }, true);
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  const events = await f.db
    .selectFrom("conversation_events")
    .selectAll()
    .where("conversation_id", "=", f.conversationId)
    .orderBy("seq")
    .execute();
  expect(events.find((e) => e.type === "tool_call_started")?.payload).toMatchObject({
    callId: f.callId,
    toolKey: "Read",
  });
  const result = events.find((e) => e.type === "tool_result")?.payload;
  expect(
    result,
    JSON.stringify({ result, failures: f.failures.map((e) => String(e)) }),
  ).toMatchObject({ isError: false });
  const rows = await f.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("run_id", "=", f.runId)
    .execute();
  // A stat checks current authority but has no effect to journal.
  expect(rows).toEqual([]);
  expect(f.scopes[0]?.writeRoots).toEqual([f.workspace]);
  expect(f.effects()).toBe(1);
});

import { PermissionCallGrants } from "../../src/sandbox/permission-call-grants.js";

import { ApprovalsService } from "../../src/tools/approvals.service.js";

it.each(["Write", "Edit"])(
  "actual bare %s asks for the exact parent directory before start",
  async (tool) => {
    const f = await fixture(tool, { file_path: "/outside/reports/report.txt" }, true);
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: "request-approval" })
      .where("id", "=", f.conversationId)
      .execute();
    const result = await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(result.kind).toBe("suspended");
    const approval = await commandForCall(f);
    expect(approval?.command).toMatchObject({
      permissionScope: {
        writeDirectories: ["/outside/reports"],
        hosts: [],
      },
      targetPath: "/outside/reports/report.txt",
    });
    expect(f.effects()).toBe(0);
  },
);
it.each(["request-approval", "approve-for-me"] as const)(
  "inline project Python is a discretionary review in %s on the staged route (no review model: an ask)",
  async (profile) => {
    const f = await fixture("Bash", { command: "python -c 'import os; print(os.getcwd())'" }, true);
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: profile })
      .where("id", "=", f.conversationId)
      .execute();
    const result = await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(result.kind).toBe("suspended");
    expect(f.effects()).toBe(0);
    const ask = await commandForCall(f);
    expect(ask?.status).toBe("pending");
    // the consent ask proposes no reach: approved, the call would run under the base scope
    expect(ask?.command?.permissionCandidate).toBeUndefined();
  },
);

it.each(["Write", "Edit"])(
  "human %s directory decision reaches the same actual call and all method scopes",
  async (tool) => {
    const f = await fixture(tool, { file_path: "/outside/reports/report.txt" }, true);
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: "request-approval" })
      .where("id", "=", f.conversationId)
      .execute();
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    const approval = await commandForCall(f);
    if (!approval) throw new Error("expected command approval");
    await withOrgScope(f.orgId, () =>
      k.app.get(ApprovalsService).decide(f.orgId, approval.id, sessionPrincipal(f.accountId), {
        decision: "approve",
        scope: "once",
      }),
    );
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(f.effects()).toBe(1);
    // The kernel probes the Git root before the tool runs. That stat gets no write authority.
    expect(f.scopes.map((scope) => scope.writeRoots)).toEqual([
      [],
      [f.workspace, "/outside/reports"].sort(),
    ]);
    const grants = await f.db
      .selectFrom("conversation_device_directories")
      .select(["path", "approval_id", "granted_by"])
      .where("org_id", "=", f.orgId)
      .where("device_id", "=", f.deviceId)
      .where("root_conversation_id", "=", f.conversationId)
      .where("revoked_at", "is", null)
      .execute();
    const [intent] = await f.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("run_id", "=", f.runId)
      .execute();
    expect(grants).toEqual([
      { path: "/outside/reports", approval_id: approval.id, granted_by: f.accountId },
    ]);
    expect(approval.command?.permissionScope?.writeDirectories).toEqual(grants.map((g) => g.path));
    expect(intent?.call_id).toBe(f.callId);
    expect(intent?.rules).toEqual(f.scopes.at(-1));
    expect(intent?.granted_hosts).toEqual([]);
  },
);

it("the activated ask path fails closed: a refused evidence or ask is a deny result, not a run error", async () => {
  const f = await fixture("Write", { file_path: "/outside/reports/report.txt" }, true);
  await f.db
    .updateTable("conversations")
    .set({ permission_profile: "request-approval" })
    .where("id", "=", f.conversationId)
    .execute();
  // the ask cannot be created (a conflicting card): the call is refused, the run goes on
  const request = vi
    .spyOn(k.app.get(ApprovalsService), "requestCommand")
    .mockRejectedValueOnce(new ApiError("conflict", "The call already has another card"));
  const result = await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  request.mockRestore();
  expect(result.kind).toBe("done");
  expect(f.effects()).toBe(0);
  const [refused] = await f.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("type", "=", "tool_result")
    .where("run_id", "=", f.runId)
    .execute();
  const payload = refused?.payload as { isError?: boolean; content?: string; review?: unknown };
  expect(payload.isError).toBe(true);
  expect(payload.content).toBe(permissionCheckFailedText("The call already has another card"));
  expect(payload.review).toMatchObject({ decision: "deny", by: "rule" });
});

it("a reused grant records its real source: the person's approval", async () => {
  const f = await fixture("Write", { file_path: "/outside/reports/report.txt" }, true);
  await f.db
    .updateTable("conversations")
    .set({ permission_profile: "request-approval" })
    .where("id", "=", f.conversationId)
    .execute();
  // the exact call already holds a human grant when it is reviewed (the review's lookup)
  vi.spyOn(k.app.get(PermissionCallGrants), "findForAdmission").mockResolvedValueOnce({
    id: randomUUID(),
    expansion: {
      writeDirectories: ["/outside/reports"],
      hosts: [],
    },
    scopeKind: "directories-and-hosts",
    source: "human",
  });
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  const [result] = await f.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("type", "=", "tool_result")
    .where("run_id", "=", f.runId)
    .execute();
  expect((result?.payload as { review?: unknown } | undefined)?.review).toMatchObject({
    decision: "allow",
    by: "person",
    decisionSource: "human",
  });
});

import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";

it("root change atomically supersedes pending discretionary cards and owes recheck", async () => {
  const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
  await f.db
    .updateTable("conversations")
    .set({ permission_profile: "request-approval" })
    .where("id", "=", f.conversationId)
    .execute();
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  const approval = await commandForCall(f);
  if (!approval) throw new Error("expected command approval");
  await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
      profile: "approve-for-me",
      deviceGrant: f.deviceGrant,
      expectedRevision: 0,
    }),
  );
  expect((await commandForCall(f))?.status).toBe("superseded");
  expect(
    await f.db
      .selectFrom("outbox")
      .select("job_id")
      .where("job_name", "=", "permission-approval-recheck")
      .execute(),
  ).toEqual([{ job_id: `permission-recheck-${f.conversationId}-1` }]);
  await expect(
    withOrgScope(f.orgId, () =>
      k.app.get(ApprovalsService).decide(f.orgId, approval.id, sessionPrincipal(f.accountId), {
        decision: "approve",
        scope: "once",
      }),
    ),
  ).rejects.toMatchObject({ code: "approval.already_decided" });
  expect(await f.db.selectFrom("permission_call_grants").selectAll().execute()).toEqual([]);
});

import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";

it.each([true, false])(
  "reads check the deadline before dispatch without an intent (expired %s)",
  async (expired) => {
    const f = await fixture("Read", { file_path: "/work/a" }, true);
    const intents = k.app.get(SandboxOperationIntents);
    const read = intents.readRules.bind(intents);
    const calls = vi.spyOn(intents, "readRules").mockImplementation(async (ctx, i, ...rest) => {
      await k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
        profile: "request-approval",
        expectedRevision: 0,
      });
      return read(ctx, expired ? { ...i, deadlineMs: 0 } : i, ...rest);
    });
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(calls).toHaveBeenCalledTimes(1);
    expect(f.effects()).toBe(expired ? 0 : 1);
    expect(
      await f.db
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("run_id", "=", f.runId)
        .execute(),
    ).toEqual([]);
    if (expired) {
      expect(f.failures.map((e) => (e as Error).message)).toEqual([SCOPE_DENIED_TOOL_TEXT]);
      expect(f.warned.map(String).join(" ")).toContain("deadline elapsed");
    } else expect(f.scopes[0]?.writeRoots).toEqual([f.workspace]);
  },
);
it("legacy production route cannot skip review", async () => {
  const f = await delegatedFixture("Bash", { command: "python -c 'print(123)'" });
  const preview = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).get(f.orgId, f.conversationId, f.accountId),
  );
  if (!preview.scopeRevision) throw new Error("expected preview scopeRevision");
  const previewScopeRevision = preview.scopeRevision;
  await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
      profile: "full-access",
      deviceGrant: f.deviceGrant,
      consentScopeRevision: previewScopeRevision,
      expectedRevision: 0,
    }),
  );
  const result = await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  expect(result.kind).toBe("suspended");
  expect(f.effects()).toBe(0);
});

import { CommandReviewService } from "../../src/sandbox/review/review.service.js";

it.each(["allow", "ask", "deny"] as const)(
  "independent reviewer %s cannot replace the actual candidate authority",
  async (decision) => {
    const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
    let candidate: unknown;
    vi.spyOn(k.app.get(CommandReviewService), "review").mockImplementation(async (input) => {
      candidate = input.permissionCandidate;
      // Even a compromised adapter's extra output cannot replace the candidate.
      return {
        decision,
        by: "classifier",
        reason: "Exact directory considered",
        rule: null,
        permissionScope: { writeDirectories: ["/"] },
      };
    });
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    const events = await f.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("type", "=", "permission_reviewed")
      .where("run_id", "=", f.runId)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ ...(candidate as object), outcome: decision });
    const grants = await f.db.selectFrom("permission_call_grants").selectAll().execute();
    expect(grants).toHaveLength(decision === "allow" ? 1 : 0);
    if (decision === "allow") {
      expect(grants[0]?.expansion).toEqual(
        (candidate as { permissionScope: unknown }).permissionScope,
      );
      expect(f.effects()).toBe(1);
    } else {
      expect(f.effects()).toBe(0);
      if (decision === "ask") {
        const ask = await commandForCall(f);
        if (!ask) throw new Error("expected command approval");
        expect(ask.command?.permissionCandidate).toEqual(candidate);
        await withOrgScope(f.orgId, () =>
          k.app.get(ApprovalsService).decide(f.orgId, ask.id, sessionPrincipal(f.accountId), {
            decision: "approve",
            scope: "once",
          }),
        );
        await withOrgScope(f.orgId, () =>
          k.app.get(RunExecution).withClaim(
            f.claim,
            () => true,
            () => k.app.get(ToolPipeline).runStep(f.ctx),
          ),
        );
        expect(f.effects()).toBe(1);
      }
    }
  },
);

// A file call under an owner-denied device path (here ~/.ssh) is refused before any review: no
// directory proposal and no credential consent the device could never run.
it.each(["request-approval", "approve-for-me"] as const)(
  "a %s Read under ~/.ssh is refused with no approval asked",
  async (profile) => {
    const f = await fixture("Read", { file_path: "/home/owner/.ssh/id_rsa" }, true);
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: profile })
      .where("id", "=", f.conversationId)
      .execute();
    const review = vi.spyOn(k.app.get(CommandReviewService), "review");
    const result = await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(result.kind).not.toBe("suspended");
    expect(review).not.toHaveBeenCalled();
    expect(await commandForCall(f)).toBeFalsy();
    expect(f.effects()).toBe(0);
    const payload = (
      await f.db
        .selectFrom("conversation_events")
        .select("payload")
        .where("conversation_id", "=", f.conversationId)
        .where("type", "=", "tool_result")
        .executeTakeFirstOrThrow()
    ).payload as { content: unknown };
    expect(JSON.stringify(payload.content)).toMatch(/under ~\/\.ssh.*cannot be approved/);
  },
);

// The recorded review names who decided: the review model only for its own verdicts; a fixed
// rule's deny, a rule ask (the review model unmapped) and the fail-closed ask are the rules'.
it.each([
  ["allow", "classifier", "review-model"],
  ["ask", "classifier", "review-model"],
  ["deny", "classifier", "review-model"],
  ["ask", "rule", "rule"],
  ["deny", "rule", "rule"],
] as const)(
  "a reviewed candidate's %s by %s records decision source %s",
  async (decision, by, source) => {
    const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
    vi.spyOn(k.app.get(CommandReviewService), "review").mockResolvedValue({
      decision,
      by,
      reason: "Reviewed",
      rule: by === "rule" ? "fixed.rule" : null,
    });
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    const events = await f.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("type", "=", "permission_reviewed")
      .where("run_id", "=", f.runId)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ outcome: decision, decisionSource: source });
  },
);

it("owner refuses a directory proposal for file-only intent without lending parent authority", async () => {
  const f = await fixture("Write", { file_path: "/outside/reports/report.txt" }, true);
  await f.db
    .updateTable("conversations")
    .set({ permission_profile: "request-approval" })
    .where("id", "=", f.conversationId)
    .execute();
  const run = () =>
    withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
  await run();
  const ask = await commandForCall(f);
  if (!ask) throw new Error("expected command approval");
  expect(ask.command?.permissionScope?.writeDirectories).toEqual(["/outside/reports"]);
  // An enrolled owner sees the same conversation-wide directory scope on both surfaces.
  expect(ask.command?.directoryScope).toBe("conversation");
  const requested = await f.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", f.conversationId)
    .where("type", "=", "approval_requested")
    .execute();
  expect(requested.map((e) => (e.payload as { command?: unknown }).command)).toMatchObject([
    { directoryScope: "conversation" },
  ]);
  await withOrgScope(f.orgId, () =>
    k.app.get(ApprovalsService).decide(f.orgId, ask.id, sessionPrincipal(f.accountId), {
      decision: "deny",
      reason: "Only the target file was intended; I do not approve its directory.",
    }),
  );
  await run();
  expect(f.effects()).toBe(0);
  expect(await f.db.selectFrom("permission_call_grants").selectAll().execute()).toEqual([]);
  expect(
    await f.db
      .selectFrom("conversation_device_directories")
      .select("id")
      .where("root_conversation_id", "=", f.conversationId)
      .execute(),
  ).toEqual([]);
});
it("an owner exec publishes open public rules without granting private hosts", async () => {
  const f = await delegatedFixture("Bash", { command: "curl https://api.example.org/data" }, true);
  vi.spyOn(k.app.get(CommandReviewService), "review").mockResolvedValue({
    decision: "allow",
    by: "classifier",
    rule: null,
    reason: "Public network",
  });
  f.setEffectHook(async (rules, method) => {
    expect(method).toBe("exec");
    expect(rules).toMatchObject({ publicNetwork: "open", privateHosts: [] });
    expect(
      await f.db.selectFrom("approvals").selectAll().where("kind", "=", "network").execute(),
    ).toEqual([]);
  });
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  expect(f.failures).toEqual([]);
  expect(f.effects()).toBe(1);
  const ledger = await f.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("run_id", "=", f.runId)
    .executeTakeFirstOrThrow();
  expect(ledger.rules).toEqual(f.scopes[0]);
  expect(ledger.granted_hosts).toEqual([]);
});

it.each([false, true])(
  "stat read write use only their current call grant; change after first effect=%s",
  async (change) => {
    const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
    f.setNativeMethods(["stat", "readFile", "writeFile"]);
    vi.spyOn(k.app.get(CommandReviewService), "review").mockResolvedValue({
      decision: "allow",
      by: "classifier",
      rule: null,
      reason: "Exact directory approved",
    });
    if (change)
      f.setEffectHook(async (_scope, method) => {
        if (method === "stat")
          await k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
            profile: "request-approval",
            expectedRevision: 0,
          });
      });
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(f.effects()).toBe(change ? 1 : 3);
    const [gitProbe, ...methods] = f.scopes;
    expect(gitProbe?.writeRoots).toEqual([]);
    expect(methods).toHaveLength(change ? 2 : 3);
    const ledger = await f.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("run_id", "=", f.runId)
      .orderBy("ordinal")
      .execute();
    if (change) {
      expect(ledger).toEqual([]);
      expect(f.failures).toHaveLength(1);
      expect(methods[0]?.writeRoots).toContain("/outside/reports");
      expect(methods[1]?.writeRoots).not.toContain("/outside/reports");
    } else {
      expect(ledger.map((row) => row.method)).toEqual(["writeFile"]);
      expect(ledger[0]?.call_id).toBe(f.callId);
      expect(ledger[0]?.rules).toEqual(f.scopes.at(-1));
      expect(methods.every((s) => s.writeRoots.includes("/outside/reports"))).toBe(true);
    }
  },
);

it("transition rollback preserves revision, pending decision, audit and outbox", async () => {
  const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
  await f.db
    .updateTable("conversations")
    .set({ permission_profile: "request-approval" })
    .where("id", "=", f.conversationId)
    .execute();
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  const events = k.app.get(EventLog),
    append = events.appendIn.bind(events);
  vi.spyOn(events, "appendIn").mockImplementation(async (...args) => {
    const result = await append(...args);
    if (
      args[1].some(
        (event) =>
          event.type === "approval_decided" &&
          (event.payload as { decision?: string }).decision === "superseded",
      )
    )
      throw new Error("Injected transition rollback");
    return result;
  });
  await expect(
    withOrgScope(f.orgId, () =>
      k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
        profile: "approve-for-me",
        deviceGrant: f.deviceGrant,
        expectedRevision: 0,
      }),
    ),
  ).rejects.toThrow("Injected transition rollback");
  expect(
    (
      await f.db
        .selectFrom("conversations")
        .select("permission_revision")
        .where("id", "=", f.conversationId)
        .executeTakeFirst()
    )?.permission_revision,
  ).toBe(0);
  expect((await commandForCall(f))?.status).toBe("pending");
  expect(
    await f.db
      .selectFrom("conversation_events")
      .select("seq")
      .where("type", "=", "permission_profile_changed")
      .execute(),
  ).toEqual([]);
  expect(
    await f.db
      .selectFrom("audit_events")
      .select("id")
      .where("action", "=", "conversation.permission_profile_changed")
      .execute(),
  ).toEqual([]);
  expect(
    await f.db
      .selectFrom("outbox")
      .select("id")
      .where("job_name", "=", "permission-approval-recheck")
      .execute(),
  ).toEqual([]);
});
it.each([
  "cat /home/owner/.ssh/id_rsa",
  "sudo true",
  "launchctl load /work/agent.plist",
  "rm -rf /",
])("Full retains fixed denial while skipping discretionary review: %s", async (command) => {
  const f = await delegatedFixture("Bash", { command }, true);
  const view = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).get(f.orgId, f.conversationId, f.accountId),
  );
  await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
      profile: "full-access",
      deviceGrant: f.deviceGrant,
      expectedRevision: 0,
      consentScopeRevision: view.scopeRevision ?? undefined,
    }),
  );
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  expect(f.effects()).toBe(command === "rm -rf /" ? 0 : 1);
  expect(await commandForCall(f)).toBeNull();
});
it("Full retains mandatory tool ask ahead of the staged discretionary branch", async () => {
  const f = await delegatedFixture("Bash", { command: "python generated.py" }, true);
  const registry = k.app.get(ToolRegistry),
    resolved = await withOrgScope(f.orgId, () =>
      registry.forAgent(f.orgId, { ...f.ctx.agent, source: "web" }),
    );
  vi.mocked(registry.forAgent).mockResolvedValue({
    ...resolved,
    tools: resolved.tools.map((tool) => ({
      ...tool,
      defaultPolicy: "ask" as const,
      spec: { ...tool.spec, annotations: { requiresUserInteraction: true } },
    })),
  });
  const view = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).get(f.orgId, f.conversationId, f.accountId),
  );
  await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
      profile: "full-access",
      deviceGrant: f.deviceGrant,
      expectedRevision: 0,
      consentScopeRevision: view.scopeRevision ?? undefined,
    }),
  );
  const result = await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  expect(result.kind).toBe("suspended");
  expect(f.effects()).toBe(0);
  expect(
    (
      await f.db
        .selectFrom("approvals")
        .select("kind")
        .where("run_id", "=", f.runId)
        .executeTakeFirst()
    )?.kind,
  ).toBe("tool");
});

it.each([
  ["request-approval", "Write", "/work/package.json"],
  ["approve-for-me", "Write", "/work/package.json"],
  ["request-approval", "Edit", "/work/generated.py"],
  ["approve-for-me", "Edit", "/work/generated.py"],
] as const)(
  "%s %s of %s uses base scope without reviewer or approval",
  async (profile, tool, path) => {
    const f = await fixture(tool, { file_path: path }, true);
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: profile })
      .where("id", "=", f.conversationId)
      .execute();
    const chat = vi.spyOn(k.app.get(ModelPurposesService), "chat");
    const result = await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    expect(result.kind).toBe("done");
    expect(f.effects()).toBe(1);
    expect(chat).not.toHaveBeenCalled();
    expect(await commandForCall(f)).toBeNull();
    expect(await f.db.selectFrom("permission_call_grants").selectAll().execute()).toEqual([]);
    expect(f.scopes[0]?.writeRoots).toEqual([f.workspace]);
  },
);

import { currentStore } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import { PermissionInstanceWrites } from "../../src/sandbox/permission-instance-writes.js";
import { PermissionTransitions } from "../../src/sandbox/permission-transitions.js";
import { PermissionApprovalJobs } from "../../src/tools/permission-approval-jobs.js";

it.each([
  { writer: "profile", rollback: false },
  { writer: "profile", rollback: true },
  { writer: "instance", rollback: false },
  { writer: "instance", rollback: true },
] as const)(
  "$writer transition hints respect commit (rollback=$rollback) and a mandatory child wait",
  async ({ writer, rollback }) => {
    const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: "request-approval" })
      .where("id", "=", f.conversationId)
      .execute();
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ToolPipeline).runStep(f.ctx),
      ),
    );
    const childId = randomUUID(),
      childRunId = randomUUID();
    await f.db
      .insertInto("conversations")
      .values({
        id: childId,
        org_id: f.orgId,
        agent_id: f.agentId,
        account_id: f.accountId,
        title: null,
        last_seq: 0,
        consumed_seq: 0,
        created_at: new Date(),
        updated_at: new Date(),
        kind: "subagent",
        source: "subagent",
        parent_conversation_id: f.conversationId,
      })
      .execute();
    await f.db
      .insertInto("runs")
      .values({
        id: childRunId,
        conversation_id: childId,
        status: "waiting",
        agent_version: 1,
        trigger_account_id: f.accountId,
        trigger_seq: 0,
      })
      .execute();
    for (const callId of ["child-first", "child-last"]) {
      await withOrgScope(f.orgId, () =>
        k.app.get(ApprovalsService).requestCommand({
          orgId: f.orgId,
          conversationId: childId,
          runId: childRunId,
          callId,
          step: 1,
          requestedFor: f.accountId,
          scopes: ["once"],
          detail: {
            deviceId: f.deviceId,
            deviceName: "Laptop",
            mode: "auto",
            kind: "command",
            command: "python generated.py",
            rule: null,
            reason: "Requires review",
          },
        }),
      );
    }
    await f.db
      .insertInto("approvals")
      .values({
        id: "mandatory",
        org_id: f.orgId,
        conversation_id: childId,
        run_id: childRunId,
        call_id: "mandatory-call",
        attempt: 1,
        tool_key: "mandatory",
        spec_hash: "spec",
        connector_id: null,
        requested_for: f.accountId,
        approver_role: null,
        scope: null,
        decided_by: null,
        expires_at: new Date(Date.now() + 3600000),
      })
      .execute();
    if (writer === "instance")
      await f.db
        .updateTable("conversations")
        .set({ permission_profile: "full-access" })
        .where("id", "=", f.conversationId)
        .execute();
    const instance = await f.db
      .selectFrom("device_instances")
      .select("generation")
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    const before = await f.db
      .selectFrom("conversations")
      .select(["id", "last_seq", "permission_revision"])
      .where("id", "in", [f.conversationId, childId])
      .orderBy("id")
      .execute();
    const log = k.app.get(EventLog),
      notify = log.notify.bind(log);
    const observed: {
      conversationId: string;
      seq: number;
      inTransaction: boolean;
      committedSeq: number;
    }[] = [];
    vi.spyOn(log, "notify").mockImplementation(async (conversationId, seq) => {
      const committed = await f.db
        .selectFrom("conversations")
        .select("last_seq")
        .where("id", "=", conversationId)
        .executeTakeFirstOrThrow();
      observed.push({
        conversationId,
        seq,
        inTransaction: currentStore() !== undefined,
        committedSeq: Number(committed.last_seq),
      });
      await notify(conversationId, seq);
    });
    const outbox = k.app.get(OutboxService),
      add = outbox.add.bind(outbox);
    vi.spyOn(outbox, "add").mockImplementation(async (job) => {
      const result = await add(job);
      if (job.name === "permission-approval-recheck") {
        expect(observed).toEqual([]);
      }
      return result;
    });
    if (rollback) {
      const transitions = k.app.get(PermissionTransitions),
        record = transitions.recordLocked.bind(transitions);
      vi.spyOn(transitions, "recordLocked").mockImplementation(async (...args) => {
        await record(...args);
        expect(currentStore()?.hooks.length).toBeGreaterThan(0);
        expect(observed).toEqual([]);
        throw new Error("rollback transition fixture");
      });
    }
    const bus = k.app.get<ExtensionContext["bus"]>(KERNEL_BUS),
      messages: { conversationId: string; message: unknown }[] = [];
    const offs = await Promise.all(
      [f.conversationId, childId].map((conversationId) =>
        bus.subscribe(conversationTopic(conversationId), (message) => {
          messages.push({ conversationId, message });
        }),
      ),
    );
    try {
      const writing = withOrgScope(f.orgId, () =>
        writer === "profile"
          ? k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
              profile: "approve-for-me",
              deviceGrant: f.deviceGrant,
              expectedRevision: 0,
            })
          : k.app
              .get(PermissionInstanceWrites)
              .commitHandle(
                f.orgId,
                f.deviceId,
                instance.generation,
                { ...DEFAULT_SANDBOX_ROOTS, workspace: "/changed" },
                {},
                new AbortController().signal,
              ),
      );
      if (rollback) await expect(writing).rejects.toThrow("rollback transition fixture");
      else await writing;
      const after = await f.db
        .selectFrom("conversations")
        .select(["id", "last_seq", "permission_revision"])
        .where("id", "in", [f.conversationId, childId])
        .orderBy("id")
        .execute();
      const jobs = await f.db
        .selectFrom("outbox")
        .select("job_id")
        .where("job_name", "=", "permission-approval-recheck")
        .execute();
      if (rollback) {
        expect(after).toEqual(before);
        expect(observed).toEqual([]);
        expect(messages).toEqual([]);
        expect(jobs).toEqual([]);
      } else {
        expect(observed).toHaveLength(2);
        for (const row of after) {
          expect(observed.find((e) => e.conversationId === row.id)).toEqual({
            conversationId: row.id,
            seq: Number(row.last_seq),
            committedSeq: Number(row.last_seq),
            inTransaction: false,
          });
        }
        await expect.poll(() => messages.length).toBe(2);
        for (const row of after)
          expect(messages).toContainEqual({
            conversationId: row.id,
            message: { kind: "events", toSeq: Number(row.last_seq) },
          });
        expect(jobs).toEqual([{ job_id: `permission-recheck-${f.conversationId}-1` }]);
        await withOrgScope(f.orgId, () =>
          k.app
            .get(PermissionApprovalJobs)
            .recheck({ orgId: f.orgId, rootConversationId: f.conversationId, revision: 1 }),
        );
        expect(
          (
            await f.db
              .selectFrom("runs")
              .select("status")
              .where("id", "=", childRunId)
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("waiting");
        expect(
          (
            await f.db
              .selectFrom("approvals")
              .select("status")
              .where("id", "=", "mandatory")
              .executeTakeFirstOrThrow()
          ).status,
        ).toBe("pending");
        expect(
          (
            await f.db
              .selectFrom("conversations")
              .select("last_seq")
              .where("id", "=", childId)
              .executeTakeFirstOrThrow()
          ).last_seq,
        ).toEqual(after.find((row) => row.id === childId)?.last_seq);
      }
      const cards = await f.db
        .selectFrom("approvals")
        .select("status")
        .where("kind", "=", "command")
        .execute();
      expect(cards).toHaveLength(3);
      expect(cards.every((card) => card.status === (rollback ? "pending" : "superseded"))).toBe(
        true,
      );
      expect(f.effects()).toBe(0);
    } finally {
      await Promise.all(offs.map((off) => off()));
    }
  },
);

// approval-only profiles design, "Kernel: decision, admission and records": Full access grants a
// crossing by itself, recorded exactly once (the grant, its permission_reviewed event and the audit
// row), and admission takes the grant as the call's evidence
it("Full access: an outside directory is auto-granted once, recorded, audited and admitted", async () => {
  const f = await delegatedFixture("Write", { file_path: "/outside/reports/report.txt" }, true);
  const view = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).get(f.orgId, f.conversationId, f.accountId),
  );
  if (!view.scopeRevision) throw new Error("expected view scopeRevision");
  const viewScopeRevision = view.scopeRevision;
  await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, f.accountId, {
      profile: "full-access",
      deviceGrant: f.deviceGrant,
      expectedRevision: 0,
      consentScopeRevision: viewScopeRevision,
    }),
  );
  const review = vi.spyOn(k.app.get(CommandReviewService), "review");
  const notify = vi.spyOn(k.app.get(EventLog), "notify");
  const result = await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () => k.app.get(ToolPipeline).runStep(f.ctx),
    ),
  );
  expect(result.kind).toBe("done");
  // the fixed denies still ran first; nobody was asked
  expect(review).toHaveBeenCalledTimes(1);
  expect(await commandForCall(f)).toBeNull();
  const grants = await f.db.selectFrom("permission_call_grants").selectAll().execute();
  expect(grants).toHaveLength(1);
  expect(grants[0]).toMatchObject({
    source: "full-access",
    scope_kind: "directories-and-hosts",
    approval_id: null,
    decided_by: null,
    call_id: f.callId,
  });
  const reviewed = await f.db
    .selectFrom("conversation_events")
    .select(["seq", "payload"])
    .where("type", "=", "permission_reviewed")
    .where("run_id", "=", f.runId)
    .execute();
  expect(reviewed).toHaveLength(1);
  expect(reviewed[0]?.payload).toMatchObject({
    outcome: "allow",
    decisionSource: "full-access",
    crossing: "directory",
    permissionScope: { writeDirectories: ["/outside/reports"] },
  });
  expect(grants[0]?.review_event_seq).toBe(Number(reviewed[0]?.seq));
  // the event is announced after its commit, like every other event
  expect(notify).toHaveBeenCalledWith(f.conversationId, Number(reviewed[0]?.seq));
  const audits = await f.db
    .selectFrom("audit_events")
    .selectAll()
    .where("action", "=", "permission.crossing_auto_granted")
    .execute();
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({
    org_id: f.orgId,
    actor_account_id: f.accountId,
    target: f.deviceId,
  });
  expect(audits[0]?.detail).toMatchObject({ kind: "directory", callId: f.callId });
  // admission took the grant as this call's evidence
  const intents = await f.db
    .selectFrom("sandbox_operation_intents")
    .select(["call_id", "state", "rules"])
    .where("run_id", "=", f.runId)
    .execute();
  expect(intents.length).toBeGreaterThan(0);
  expect(intents.every((i) => i.call_id === grants[0]?.call_id)).toBe(true);
  expect(f.effects()).toBeGreaterThan(0);
  const toolResult = await f.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("type", "=", "tool_result")
    .where("run_id", "=", f.runId)
    .executeTakeFirstOrThrow();
  expect((toolResult.payload as { review?: unknown }).review).toMatchObject({
    decision: "allow",
    decisionSource: "full-access",
    crossing: "directory",
  });
});
