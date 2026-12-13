import { randomUUID } from "node:crypto";
import { type ModelRequest, statementDigestId } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { OutsideExecSubjectMismatch } from "../../src/background/launch.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { PushProviderHost } from "../../src/push/provider-host.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { PermissionCallGrants } from "../../src/sandbox/permission-call-grants.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { permissionCandidateHash } from "../../src/sandbox/review/permission-candidate.js";
import { coversExpansion } from "../../src/signing/live-delegation.js";
import { SignedOps } from "../../src/signing/signed-ops.js";
import {
  type SigningRequest,
  SigningRequests,
} from "../../src/signing/signing-requests.service.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { ToolAskReview } from "../../src/tools/tool-review.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { pinTestDeviceKey } from "../helpers/device-signing.js";
import { EnvelopeMachine } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createConv,
  createOrgWithProviders,
  enableExtensions,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";

const origin = "https://cap.example.test";
const home = "/home/owner";
const host = "db.corp:5432";
let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let kernel: TestKernel;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let req: Req;
let orgId: string;
let accountId: string;
let agentId: string;
let deviceId: string;

let conversationId: string;
let machine: EnvelopeMachine;
let signer: Awaited<ReturnType<typeof pinTestDeviceKey>>;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 4);
  db = legacyDbFor(raw);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  kernel = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["api", "worker", "gateway"],
        devices: { maxPersonal: 40 },
        http: { port: 0, publicUrl: origin },
      },
    ),
    {
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
    },
  );
  accountId = (
    await accountsFor(db).createLocal({
      login: "owner",
      password: PW,
      displayName: "Owner",
    })
  ).id;
  req = await session(kernel, "owner");
  orgId = await createOrgWithProviders(kernel, req);
  await enableExtensions(raw, orgId, "fake-dial-in");
  await waitFor(async () => kernel.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  const response = await req({
    method: "POST",
    url: orgPath("/agents"),
    payload: {
      definition: {
        name: "Coder",
        instructions: "Use the device.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([
          { kind: "builtin", name: "Bash" },
          { kind: "builtin", name: "Write" },
          { kind: "builtin", name: "Read" },
        ]),
      },
      visibility: "org",
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  agentId = response.json().agent.id;
});

beforeEach(async () => {
  const issued = await withOrgScope(orgId, () =>
    kernel.app.get(TransactionHost).run(async () => {
      const device = await kernel.app
        .get(DevicesService)
        .createDialIn(orgId, accountId, "fake-dial-in", `Box ${randomUUID().slice(0, 8)}`);
      deviceId = device.id;
      return kernel.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
    }),
  );

  machine = new EnvelopeMachine(
    `ws://127.0.0.1:${kernel.port}/device/connect`,
    issued.credential,
    (r) => {
      switch (r.op) {
        case "resume":
          return "resumed";
        case "signed":
          return { applied: true };
        case "exec": {
          const { command, scope } = r.args as {
            command: string;
            scope: { rules: { privateHosts: string[] } };
          };
          if (command === "curl db" && !scope.rules.privateHosts.includes(host))
            return {
              exitCode: 7,
              stdout: "",
              stderr: "",
              truncated: false,
              timedOut: false,
              network: { asks: [host], privateAccess: [] },
            };
          return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
        }
        default:
          return null;
      }
    },
    { hello: false },
  );
  await machine.opened;
  machine.hello({ outsideSandbox: true, openPublic: true, background: true, home });
  await machine.ready;
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", deviceId)
          .executeTakeFirst()
      )?.report != null,
  );
  conversationId = await createConv(req, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ device_id: deviceId, permission_profile: "request-approval" })
    .where("id", "=", conversationId)
    .execute();
});

afterEach(() => {
  vi.restoreAllMocks();
  machine?.close();
});
afterAll(async () => {
  await kernel?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

const orgPath = (p: string) => `/api/v1/orgs/${orgId}${p}`;
const devicePath = (p: string) => orgPath(`/devices/${deviceId}${p}`);
const run = (input: object) =>
  postMessage(req, orgId, conversationId, `tool:Bash:${JSON.stringify(input)}`);

async function enroll() {
  // The first start publishes the provider support that Full access consent binds.
  await run({ command: "echo ready", description: "Start device" });
  await waitForTerminal(db, conversationId, 1, 20000);
  signer = await pinTestDeviceKey(db, { orgId, accountId, deviceId, origin });
}
const nextAsk = () =>
  waitFor(async () =>
    db
      .selectFrom("approvals")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .where("status", "=", "pending")
      .executeTakeFirst(),
  );

async function assertRequest(request: SigningRequest) {
  const signed = await signer.sign(request.statement);
  const result = await req({
    method: "POST",
    url: orgPath(`/signing-requests/${request.id}/assertion`),
    payload: signed,
  });
  expect(result.statusCode, result.body).toBe(204);
  return signed;
}

const request = (payload: object) =>
  req({ method: "POST", url: devicePath("/delegations"), payload });
async function delegate(scope: object) {
  const response = await request(scope);
  expect(response.statusCode, response.body).toBe(201);
  return assertRequest(response.json().signingRequest);
}
const permissions = () => orgPath(`/conversations/${conversationId}/permissions`);
async function change(profile = "full-access") {
  const { revision, scopeRevision } = (await req({ method: "GET", url: permissions() })).json();
  return req({
    method: "PATCH",
    url: permissions(),
    payload: { profile, expectedRevision: revision, consentScopeRevision: scopeRevision },
  });
}
it("re-offers a stale replacement with a new challenge and the current grant identity", async () => {
  await enroll();
  const input = { conversationId, kinds: ["directory"] };
  const offer = (await request(input)).json().signingRequest;
  const winner = (await request(input)).json().signingRequest;
  const signed = await assertRequest(winner);
  expect(
    await db
      .selectFrom("device_signed_ops")
      .select("payload")
      .where("device_id", "=", deviceId)
      .execute(),
  ).toContainEqual({ payload: { type: "remember", approval: signed } });
  const frame = await waitFor(async () =>
    machine.frames.find((f) => f.type === "req" && f.op === "signed"),
  );
  expect(frame).toMatchObject({ args: { type: "remember", approval: signed } });
  const path = orgPath(`/signing-requests/${offer.id}`);
  const payload = await signer.sign(offer.statement);
  const submit = () => req({ method: "POST", url: `${path}/assertion`, payload });
  expect((await submit()).statusCode).toBe(409);
  const response = await req({ method: "POST", url: `${path}/review` });
  expect(response.statusCode, response.body).toBe(201);
  const refreshed = response.json().signingRequest;
  expect(refreshed).toMatchObject({
    id: offer.id,
    replacesDelegationId: winner.id,
    answerBy: offer.answerBy,
    statement: { subject: offer.statement.subject, expiresAt: offer.statement.expiresAt },
  });
  expect(refreshed.challenge).not.toBe(offer.challenge);
  expect((await submit()).json().error.code).toBe("approval_signature_invalid");
  await assertRequest(refreshed);
  expect((await req({ method: "POST", url: `${path}/review` })).statusCode).toBe(409);
});
it("keeps a bundled remember pending until its dedicated delivery succeeds", async () => {
  await enroll();
  const ops = kernel.app.get(SignedOps);
  const stalled = vi.spyOn(ops, "deliver").mockResolvedValue(undefined);
  try {
    const d = await delegate({ conversationId, kinds: ["outside-sandbox"] });
    const direct = await signer.sign({
      ...d.statement,
      nonce: Buffer.alloc(16, 7).toString("base64url"),
    });
    const send = vi.fn(async (_approvals: (typeof direct)[]) => "ok");
    const dispatch = (approval = direct) =>
      withOrgScope(orgId, () => ops.withPending(orgId, deviceId, [approval], send));
    await dispatch({ ...direct, keyId: "other" });
    expect(send).toHaveBeenLastCalledWith([{ ...direct, keyId: "other" }]);
    send.mockRejectedValueOnce(new Error("offline"));
    await expect(dispatch()).rejects.toThrow("offline");
    expect(await dispatch()).toBe("ok");
    expect(send).toHaveBeenLastCalledWith([direct, { ...d, rememberOnly: true }]);
    // A running service may return success without looking at its authority.
    await dispatch(d);
    expect(send).toHaveBeenLastCalledWith([d]);
    await dispatch();
    expect(send).toHaveBeenLastCalledWith([direct, { ...d, rememberOnly: true }]);
    const row = await db
      .selectFrom("device_signed_ops")
      .select(["seq", "acked_at"])
      .where("device_id", "=", deviceId)
      .where("kind", "=", "remember")
      .executeTakeFirstOrThrow();
    expect(row.acked_at).toBeNull();
    stalled.mockRestore();
    await withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq: row.seq }));
    await dispatch();
    expect(send).toHaveBeenLastCalledWith([direct]);
  } finally {
    stalled.mockRestore();
  }
});
it("full access switch on owner device waits for delegation", async () => {
  await enroll();
  for (const profile of ["full-access", "approve-for-me"]) {
    const { error } = (await change(profile)).json();
    expect(error.code).toBe("delegation_required");
    const offer = error.details[0].signingRequest as SigningRequest;
    expect(JSON.parse(offer.statement.subject).kinds).not.toContain("outside-sandbox");
    expect((await req({ method: "GET", url: permissions() })).json().profile).toBe(
      "request-approval",
    );
  }
  vi.spyOn(kernel.app.get(SignedOps), "deliver").mockResolvedValue(undefined);
  const signed = await delegate({ conversationId, kinds: ["outside-sandbox"] });
  expect(signed.statement.text?.en).toContain(
    "While this is on, Capybara can run commands outside the sandbox on this computer without asking you, until",
  );
  expect((await change()).statusCode).toBe(200);
  await run({
    command: "printf hello",
    description: "Print text",
    sandbox: "escalated",
    justification: "Check access",
  });
  await waitForTerminal(db, conversationId, 2, 20000);
  expect(machine.frames).toContainEqual(
    expect.objectContaining({
      op: "exec",
      args: expect.objectContaining({
        scope: expect.objectContaining({
          rules: expect.objectContaining({
            outsideSandbox: true,
            approvals: [signed],
          }),
        }),
      }),
    }),
  );
});
it("outside delegation roots becomes a person ask", async () => {
  await enroll();
  const signed = await delegate({
    conversationId,
    kinds: ["directory"],
    directories: [`${home}/repo`],
  });
  expect((await change()).statusCode).toBe(200);
  await run({ command: `cd ${home}/repo/src && pwd`, description: "Enter repository" });
  await waitForTerminal(db, conversationId, 2, 20000);
  expect(machine.frames.findLast((r) => r.type === "req" && r.op === "exec")).toMatchObject({
    args: { scope: { rules: { approvals: [signed] } } },
  });
  await run({ command: `cd ${home}/repo-other && pwd`, description: "Enter other repository" });
  expect((await nextAsk()).detail).toMatchObject({
    signingRequests: [{ statement: { kind: "directory", subject: `${home}/repo-other` } }],
  });
});
it("25 h conversation delegation refused", async () => {
  await enroll();
  expect(
    (await request({ conversationId, kinds: ["directory"], expiresAt: Date.now() + 25 * 3600000 }))
      .statusCode,
  ).toBe(400);
});
function scriptMessages(rewrite: (messages: ModelRequest["messages"]) => ModelRequest["messages"]) {
  const registry = kernel.app.get(ProviderRegistry);
  const resolve = registry.resolve.bind(registry);
  vi.spyOn(registry, "resolve").mockImplementation(async (...args) => {
    const result = await resolve(...args);
    const provider = result.provider;
    return {
      ...result,
      provider: {
        ...provider,
        stream(request, opts) {
          return provider.stream({ ...request, messages: rewrite(request.messages) }, opts);
        },
      },
    };
  });
}
const automationScenarios = [
  "ordinary",
  "sensitive",
  "private-fail",
  "private-wait",
  "private-covered-fail",
  "private-covered-wait",
  "private-expired-fail",
];
it.each(automationScenarios)("automation delegation checks %s", async (scenario) => {
  await enroll();
  const isPrivate = scenario.startsWith("private");
  const covered = scenario.includes("covered");
  const expiresDuringGrant = scenario === "private-expired-fail";
  const mode = scenario.endsWith("wait") ? "wait" : "fail";
  // model-fake recognizes tool directives at the start of the prompt only. Let it
  // see the directive after the scheduled-task header without changing recorded input.
  scriptMessages((messages) =>
    (covered ? followPrivateGrant(messages) : messages).map((m) =>
      m.role !== "user"
        ? m
        : {
            ...m,
            content: m.content.filter(
              (b) => b.type !== "text" || !b.text.startsWith("[Scheduled task "),
            ),
          },
    ),
  );
  const response = await req({
    method: "POST",
    url: orgPath("/automations"),
    payload: {
      agentId,
      deviceId,
      name: "Check",
      unattendedAsk: mode,
      prompt:
        "tool:Bash:" +
        JSON.stringify({
          command: isPrivate
            ? "curl db"
            : `cd /home/owner/repo && ${scenario === "sensitive" ? "sudo touch marker" : "pwd"}`,
          description: "Check repository",
        }),
      mode: "new",
      trigger: { kind: "cron", expr: "0 9 * * *" },
    },
  });
  expect(response.json().task, response.body).toMatchObject({ status: "paused" });
  const taskId = response.json().task.id;
  const resume = () => req({ method: "POST", url: orgPath(`/automations/${taskId}/resume`) });
  expect((await resume()).json().error).toMatchObject({
    code: "delegation_required",
    details: [{ deviceId }],
  });
  const paused = await req({
    method: "POST",
    url: orgPath(`/automations/${taskId}/run`),
    payload: {},
  });
  expect(paused.statusCode).toBe(409);
  expect(paused.json().error.code).toBe("delegation_required");
  const signed = await delegate(
    isPrivate
      ? {
          taskId,
          kinds: ["private-host"],
          hosts: [covered || expiresDuringGrant ? host : "other.corp:5432"],
        }
      : { taskId, kinds: ["directory"], directories: [`${home}/repo`] },
  );
  for (const text of [signed.statement.text?.en, signed.statement.text?.zh]) {
    expect(text).toContain("Check");
    expect(text).toContain("30");
    expect(text).not.toContain(taskId);
  }
  expect((await resume()).json().task.status).toBe("active");
  const fire = async () => {
    const result = await req({
      method: "POST",
      url: orgPath(`/automations/${taskId}/run`),
      payload: {},
    });
    const id = result.json().run.id;
    conversationId = await waitFor(
      async () =>
        (
          await db
            .selectFrom("automation_runs")
            .select("conversation_id")
            .where("id", "=", id)
            .executeTakeFirst()
        )?.conversation_id ?? null,
      20000,
      "scheduled conversation",
    );
  };
  if (expiresDuringGrant) {
    const approvals = kernel.app.get(ApprovalsService);
    const requestNetwork = approvals.requestNetwork.bind(approvals);
    vi.spyOn(approvals, "requestNetwork").mockImplementationOnce(async (input) => {
      await db
        .updateTable("device_delegations")
        .set({ created_at: new Date(Date.now() - 10000), expires_at: new Date(Date.now() - 1) })
        .where("task_id", "=", taskId)
        .execute();
      return requestNetwork(input);
    });
  }
  await fire();
  if (isPrivate && !covered && mode === "wait") {
    expect(await nextAsk()).toMatchObject({
      kind: "network",
      detail: {
        class: "private",
        signingRequests: [{ statement: { kind: "private-host", subject: host } }],
      },
    });
    return;
  }
  await waitForTerminal(db, conversationId, 1, 20000);
  if (covered) {
    const grant = await db
      .selectFrom("approvals")
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .where("kind", "=", "network")
      .executeTakeFirst();
    expect(grant).toMatchObject({
      status: "approved",
      scope: "once",
      detail: { decisionSource: "task-grant", grantedHosts: [host] },
    });
    const decision = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "approval_decided")
      .executeTakeFirstOrThrow();
    expect(decision.payload).toMatchObject({ decisionSource: "task-grant", approvalId: grant?.id });
    expect(machine.frames.findLast((f) => f.type === "req" && f.op === "exec")).toMatchObject({
      args: {
        command: "echo next",
        scope: { rules: { privateHosts: [host], approvals: [signed] } },
      },
    });
    return;
  }
  if (scenario === "sensitive") {
    const result = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "tool_result")
      .executeTakeFirstOrThrow();
    expect(result.payload).toMatchObject({ review: { decision: "deny", rule: "ask.sudo" } });
  }
  if (isPrivate) {
    const result = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "tool_result")
      .executeTakeFirstOrThrow();
    expect(result.payload).toMatchObject({
      content: expect.stringContaining("this scheduled run cannot ask for network access"),
    });
  }
  if (scenario !== "ordinary") {
    expect(machine.frames.findLast((f) => f.type === "req" && f.op === "exec")).toMatchObject({
      args: { command: isPrivate ? "curl db" : "echo ready" },
    });
    expect(
      await db
        .selectFrom("approvals")
        .select("id")
        .where("conversation_id", "=", conversationId)
        .execute(),
    ).toEqual([]);
    return;
  }
  expect(machine.frames.findLast((f) => f.type === "req" && f.op === "exec")).toMatchObject({
    args: { scope: { rules: { approvals: [signed] } } },
  });
  expect(
    await db
      .selectFrom("permission_call_grants")
      .select(["source", "profile"])
      .where("conversation_id", "=", conversationId)
      .execute(),
  ).toEqual([{ source: "task-grant", profile: "request-approval" }]);
  await db
    .updateTable("device_delegations")
    .set({ created_at: new Date(Date.now() - 10000), expires_at: new Date(Date.now() - 1) })
    .where("task_id", "=", taskId)
    .execute();
  expect(
    (await req({ method: "GET", url: devicePath("/delegations") })).json().delegations,
  ).toEqual([]);
  vi.spyOn(kernel.app.get(PushProviderHost), "any").mockResolvedValue(true);
  const fanouts = vi.spyOn(kernel.app.get(OutboxService), "addMany");
  await fire();
  const ask = await nextAsk();
  const inbox = await req({ method: "GET", url: orgPath("/inbox") });
  expect(inbox.json().items).toContainEqual(
    expect.objectContaining({ type: "tool_approval", id: ask.id }),
  );
  const event = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "approval_requested")
    .executeTakeFirstOrThrow();
  expect(fanouts.mock.calls.flatMap(([jobs]) => jobs)).toContainEqual(
    expect.objectContaining({
      name: "push-fanout",
      data: expect.objectContaining({
        source: { kind: "conversation", conversationId, seq: Number(event.seq) },
      }),
    }),
  );
  expect(ask.detail).toMatchObject({
    signingRequests: [{ statement: { kind: "directory" } }],
  });
});
const fetchPrivate = () => run({ command: "curl db", description: "Fetch" });
const lastExec = () => machine.frames.findLast((f) => f.type === "req" && f.op === "exec");

it("canonicalizes IPv6 before issuing a delegation and sends its proof", async () => {
  await enroll();
  const signed = await delegate({
    conversationId,
    kinds: ["private-host"],
    hosts: ["[FD00::A]:5432"],
  });
  expect(JSON.parse(signed.statement.subject).hosts).toEqual(["[fd00::a]:5432"]);
  expect(signed.statement.text?.en).toContain("[fd00::a]:5432");
  expect((await change()).statusCode).toBe(200);
  await run({ command: "echo ipv6", description: "Check IPv6 rules" });
  await waitForTerminal(db, conversationId, 2, 20000);
  expect(lastExec()).toMatchObject({
    args: { scope: { rules: { privateHosts: ["[fd00::a]:5432"], approvals: [signed] } } },
  });
});

it.each([1, 32])(
  "fits 32 remembered hosts with a stalled delegation covering %i",
  async (count) => {
    await enroll();
    vi.spyOn(kernel.app.get(SignedOps), "deliver").mockResolvedValue(undefined);
    const hosts = Array.from({ length: 32 }, (_, i) => `db${i}.corp:5432`).sort();
    const remembered = [];
    for (const host of hosts) {
      const proof = await signer.privateHost(host);
      remembered.push(proof);
      await db
        .insertInto("device_private_hosts")
        .values({
          org_id: orgId,
          device_id: deviceId,
          granted_by: accountId,
          id: randomUUID(),
          host,
          signature: JSON.stringify(proof),
        })
        .execute();
    }
    const signed = await delegate({
      conversationId,
      kinds: ["private-host"],
      hosts: hosts.slice(0, count),
    });
    expect((await change()).statusCode).toBe(200);
    await run({ command: "echo combined", description: "Check proof limit" });
    await waitForTerminal(db, conversationId, 2, 20000);
    const expected = [signed, ...remembered.slice(count)];
    const frame = lastExec();
    expect(frame).toMatchObject({
      args: {
        command: "echo combined",
        scope: { rules: { privateHosts: hosts, approvals: expect.arrayContaining(expected) } },
      },
    });
    expect(frame).toHaveProperty("args.scope.rules.approvals.length", expected.length);
  },
);

it("replaces the signed hosts between runs and persists the dispatched rules", async () => {
  await enroll();
  for (const [index, address] of [host, "other.corp:5432"].entries()) {
    const signed = await delegate({ conversationId, kinds: ["private-host"], hosts: [address] });
    if (!index) expect((await change()).statusCode).toBe(200);
    await run({ command: "echo replacement", description: "Check current hosts" });
    await waitForTerminal(db, conversationId, index + 2, 20000);
    const frame = lastExec();
    if (frame?.type !== "req") throw new Error("Missing exec");
    const { scope } = frame.args as { scope: { operationId: string; rules: unknown } };
    expect(scope.rules).toMatchObject({ privateHosts: [address], approvals: [signed] });
    const intent = await db
      .selectFrom("sandbox_operation_intents")
      .select("scope")
      .where("operation_id", "=", scope.operationId)
      .executeTakeFirstOrThrow();
    expect(intent.scope).toHaveProperty("rules", scope.rules);
  }
});

it("Full access sends the signed private host on the first exec of each user run", async () => {
  await enroll();
  vi.spyOn(kernel.app.get(SignedOps), "deliver").mockResolvedValue(undefined);
  const signed = await delegate({
    conversationId,
    kinds: ["private-host"],
    hosts: [host, "192.168.3.52:4556"],
  });
  expect(coversExpansion(signed, true, { writeDirectories: [], hosts: [] })).toBe(false);
  expect((await change()).statusCode).toBe(200);
  for (const count of [2, 3]) {
    const start = machine.frames.length;
    await fetchPrivate();
    expect((await waitForTerminal(db, conversationId, count, 20000)).at(-1)?.type).toBe(
      "run_finished",
    );
    const frame = lastExec();
    if (frame?.type !== "req") throw new Error("Missing exec");
    const { approvals } = (
      frame.args as { scope: { rules: { approvals: { rememberOnly?: true }[] } } }
    ).scope.rules;
    expect(approvals.filter((a) => !a.rememberOnly)).toEqual([signed]);
    expect(
      machine.frames.slice(start).filter((f) => f.type === "req" && f.op === "exec"),
    ).toMatchObject([
      {
        args: {
          command: "curl db",
          scope: { rules: { privateHosts: ["192.168.3.52:4556", host], approvals: [signed] } },
        },
      },
    ]);
  }
  expect(
    await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conversationId)
      .where("kind", "=", "network")
      .execute(),
  ).toEqual([]);
});

it.each(["uncovered", "expired", "revoked"])(
  "Full access asks for a private host when %s",
  async (state) => {
    await enroll();
    await delegate({
      conversationId,
      kinds: ["private-host"],
      hosts: [state === "uncovered" ? "other.corp:5432" : host],
    });
    expect((await change()).statusCode).toBe(200);
    if (state !== "uncovered") {
      await fetchPrivate();
      await waitForTerminal(db, conversationId, 2, 20000);
      expect(lastExec()).toMatchObject({ args: { scope: { rules: { privateHosts: [host] } } } });
      await db
        .updateTable("device_delegations")
        .set(
          state === "expired"
            ? { created_at: new Date(Date.now() - 10000), expires_at: new Date(Date.now() - 1) }
            : { revoked_at: new Date() },
        )
        .where("conversation_id", "=", conversationId)
        .execute();
    }
    await fetchPrivate();
    expect(await nextAsk()).toMatchObject({
      kind: "network",
      detail: { signingRequests: [{ statement: { kind: "private-host", subject: host } }] },
    });
    expect(lastExec()).toMatchObject({
      args: {
        command: "curl db",
        scope: { rules: { privateHosts: state === "uncovered" ? ["other.corp:5432"] : [] } },
      },
    });
  },
);

it("Approve for me reviews a covered private address before granting it for this run", async () => {
  await enroll();
  const signed = await delegate({ conversationId, kinds: ["private-host"], hosts: [host] });
  const review = vi
    .spyOn(kernel.app.get(ToolAskReview), "review")
    .mockResolvedValue({ decision: "allow", reason: "Test address" });
  scriptMessages(followPrivateGrant);
  expect((await change("approve-for-me")).statusCode).toBe(200);
  await run({ command: "curl db", description: "Fetch" });
  await waitForTerminal(db, conversationId, 2, 20000);
  expect(review).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Reach a private network address" }),
  );
  const row = await db
    .selectFrom("approvals")
    .selectAll()
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "network")
    .executeTakeFirstOrThrow();
  expect(machine.frames.findLast((f) => f.type === "req" && f.op === "exec")).toMatchObject({
    args: { command: "echo next", scope: { rules: { privateHosts: [host], approvals: [signed] } } },
  });
  expect(row).toMatchObject({
    status: "approved",
    scope: "once",
    detail: { decisionSource: "review-model", grantedHosts: [host] },
  });
  expect(
    await db
      .selectFrom("device_private_hosts")
      .select("id")
      .where("device_id", "=", deviceId)
      .execute(),
  ).toEqual([]);
});
it("replacing a delegation retires its digest and a repeated assertion cannot restore it", async () => {
  await enroll();
  const prepared = await request({ conversationId, kinds: ["outside-sandbox"] });
  const first = prepared.json().signingRequest;
  const signed = await assertRequest(first);
  const other = await accountsFor(db).createLocal({
    login: "former",
    password: PW,
    displayName: "Former",
  });
  await db
    .updateTable("device_delegations")
    .set({ account_id: other.id })
    .where("id", "=", first.id)
    .execute();
  const offer = (
    await request({
      conversationId,
      kinds: ["directory"],
      directories: [`${home}/repo`],
    })
  ).json().signingRequest;
  expect(offer.replacesOtherAccount).toBe(true);
  expect(offer).not.toHaveProperty("replacesDelegationId");
  expect(JSON.stringify(offer)).not.toContain(other.id);
  expect(JSON.stringify(offer)).not.toContain(first.id);
  expect(
    (await req({ method: "GET", url: devicePath("/delegations") })).json().delegations,
  ).toEqual([]);
  const second = await assertRequest(offer);
  const retry = await req({
    method: "POST",
    url: orgPath(`/signing-requests/${first.id}/assertion`),
    payload: signed,
  });
  expect(retry.statusCode).toBe(204);
  expect(
    await withOrgScope(orgId, () =>
      kernel.app.get(SigningRequests).result(orgId, accountId, first.id),
    ),
  ).toBeNull();
  expect(
    (await req({ method: "GET", url: devicePath("/delegations") })).json().delegations,
  ).toEqual([{ id: expect.any(String), keyId: second.keyId, statement: second.statement }]);
  const rows = await db
    .selectFrom("device_signed_ops")
    .select("payload")
    .where("device_id", "=", deviceId)
    .execute();
  expect(rows).toContainEqual({
    payload: { type: "revocations", digests: [await statementDigestId(signed.statement)] },
  });
});

it("first send cannot select automatic permissions before a conversation exists to sign", async () => {
  const result = await req({
    method: "POST",
    url: orgPath("/conversations/first-message"),
    payload: {
      agentId,
      deviceId,
      message: { text: "Hello", clientMessageId: randomUUID() },
      permission: { profile: "approve-for-me" },
    },
  });
  expect(result.json().error?.code, result.body).toBe("delegation_required");
});

it("defaults new owner conversations to Request approval", async () => {
  const created = await req({
    method: "POST",
    url: orgPath("/conversations"),
    payload: { agentId, deviceId },
  });
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().conversation.id;
  const current = await req({ method: "GET", url: orgPath(`/conversations/${id}/permissions`) });
  expect(current.json().profile).toBe("request-approval");
});

it("Approve for me signs only the chosen scope and still asks outside it", async () => {
  await enroll();
  const pending = await change("approve-for-me");
  const request = pending.json().error.details[0].signingRequest;
  await assertRequest(request);
  expect((await change("approve-for-me")).statusCode).toBe(200);
  await run({ command: "cd /home/owner/new && pwd", description: "Check another directory" });
  expect((await nextAsk()).detail).toMatchObject({
    signingRequests: [{ statement: { kind: "directory", subject: "/home/owner/new" } }],
  });
});

it("Request approval retires the signature even for cached results", async () => {
  await enroll();
  await db
    .updateTable("conversations")
    .set({ title: "Release notes" })
    .where("id", "=", conversationId)
    .execute();
  await db
    .updateTable("accounts")
    .set({ time_zone: "Asia/Shanghai" })
    .where("id", "=", accountId)
    .execute();
  const offer = (await request({ conversationId, kinds: ["directory"] })).json().signingRequest;
  const signed = await assertRequest(offer);
  for (const text of [signed.statement.text?.en, signed.statement.text?.zh]) {
    expect(text).toContain("Release notes");
    expect(text).toContain("GMT+8");
    expect(text).not.toMatch(/T[0-9]{2}:[0-9]{2}:|[0-9a-f]{8}-/);
  }
  expect((await change()).statusCode).toBe(200);
  expect(
    await withOrgScope(orgId, () =>
      kernel.app.get(SigningRequests).result(orgId, accountId, offer.id),
    ),
  ).not.toBeNull();
  expect((await change("request-approval")).statusCode).toBe(200);
  expect(
    await withOrgScope(orgId, () =>
      kernel.app.get(SigningRequests).result(orgId, accountId, offer.id),
    ),
  ).toBeNull();
  expect(
    await db
      .selectFrom("device_signed_ops")
      .select("payload")
      .where("device_id", "=", deviceId)
      .execute(),
  ).toContainEqual({
    payload: { type: "revocations", digests: [await statementDigestId(signed.statement)] },
  });
});

it.each(["cwd", "env", "timeoutMs", "outputPath", "retainUntilMs"])(
  "rejects a changed %s even under a delegation",
  async (field) => {
    await enroll();
    await delegate({ conversationId, kinds: ["outside-sandbox"] });
    expect((await change()).statusCode).toBe(200);
    const background = field === "outputPath" || field === "retainUntilMs";
    const method = background ? "backgroundStart" : "exec";
    const intents = kernel.app.get(SandboxOperationIntents);
    const pending = intents.pending.bind(intents);
    const spy = vi.spyOn(intents, "pending").mockImplementation((...args) => {
      if (args[3] === method)
        args[4] = {
          ...(args[4] as object),
          [field]: field === "env" ? { X: "changed" } : field.endsWith("Ms") ? 1 : "/changed",
        };
      return pending(...args);
    });
    await run({
      command: "printf hello",
      description: "Print",
      sandbox: "escalated",
      justification: "Check access",
      run_in_background: background,
    });
    await waitForTerminal(db, conversationId, 2, 20000);
    const i = spy.mock.calls.findIndex((args) => args[3] === method);
    await expect(spy.mock.results[i]?.value).rejects.toBeInstanceOf(OutsideExecSubjectMismatch);
  },
);

it("checks scope again when issuing an automatic grant", async () => {
  await enroll();
  await delegate({ conversationId, kinds: ["directory"], directories: [`${home}/repo`] });
  expect((await change()).statusCode).toBe(200);
  const grants = kernel.app.get(PermissionCallGrants);
  const issue = grants.issueLocked.bind(grants);
  const spy = vi
    .spyOn(grants, "issueLocked")
    .mockImplementation(({ candidateHash: _, ...proposal }, decision) => {
      const changed = {
        ...proposal,
        permissionScope: { writeDirectories: [`${home}/other`], hosts: [] },
      };
      return issue({ ...changed, candidateHash: permissionCandidateHash(changed) }, decision);
    });
  await run({ command: `cd ${home}/repo && pwd`, description: "Enter repository" });
  await waitForTerminal(db, conversationId, 2, 20000);
  await expect(spy.mock.results[0]?.value).rejects.toMatchObject({ code: "delegation_required" });
});

function followPrivateGrant(messages: ModelRequest["messages"]): ModelRequest["messages"] {
  // Scheduled runs may append context after the tool result.
  const lastUser = messages.findLastIndex(
    (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result"),
  );
  const last = messages[lastUser];
  if (
    last?.role !== "user" ||
    !last.content.some((b) => b.type === "tool_result" && b.content.includes("db.corp"))
  )
    return messages;
  return [
    ...messages.slice(0, lastUser),
    {
      role: "user",
      content: [
        {
          type: "text",
          text: 'tool:Bash:{"command":"echo next","description":"Check next command"}',
        },
      ],
    },
  ];
}
