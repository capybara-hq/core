import { randomBytes, randomUUID } from "node:crypto";
import {
  keyFingerprint,
  outsideSandboxConsentMessage,
  outsideSandboxSubject,
  SandboxScopeDeniedError,
  SIGNED_ADMISSION_REASONS,
  signedApprovalRefusalMessage,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import {
  createFakePasskey,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  OutsideExecSubjectMismatch,
  outsideExecSigningText,
  outsideExecSubject,
} from "../../src/background/launch.js";
import { approvalCard, personFieldsCard } from "../../src/channels/cards.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { launchRefusedText, SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SIGNATURE_REFUSAL_TEXT } from "../../src/sandbox/signature-refusal-text.js";
import { projectSignatureState } from "../../src/signing/project-signature-state.js";
import type { SigningRequest } from "../../src/signing/signing-requests.service.js";
import { SigningRequests } from "../../src/signing/signing-requests.service.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { mapSandboxError } from "../../src/tools/builtins/sandbox/common.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { EnvelopeMachine } from "../helpers/dial-in-machine.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createConv,
  createOrgWithProviders,
  enableExtensions,
  eventsOf,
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
let machineId: string;
let conversationId: string;
let machine: EnvelopeMachine;
let signer: Awaited<ReturnType<typeof createFakePasskey>>;
let deniedWrites: string[] | undefined;
let projectRecord:
  | { applied: true }
  | { applied: false; reason: "revoked" | "expired" | "malformed" | "replayed" }
  | undefined;
let consent: "timeout" | "never" | undefined;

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
  deniedWrites = undefined;
  consent = undefined;
  projectRecord = { applied: true };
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
  machineId = issued.machineId;
  machine = new EnvelopeMachine(
    `ws://127.0.0.1:${kernel.port}/device/connect`,
    issued.credential,
    (r) => {
      switch (r.op) {
        case "resume":
          return "resumed";
        case "browseList":
          return { entries: [], truncated: false };
        case "signed":
          return (r.args as { type: string }).type === "record" ? projectRecord : { applied: true };
        case "readFile":
          return { data: Buffer.from("project file").toString("base64"), truncated: false };
        case "stat": {
          const { path } = r.args as { path: string };
          if (path === projectRoot) return { size: 0, isDir: true };
          return path === `${projectRoot}/README.md` ? { size: 12, isDir: false } : null;
        }
        case "writeFile":
        case "prepareWriteFile":
          return { ok: true };
        case "backgroundStart":
          return {
            error: {
              kind: "scopeDenied",
              message: signedApprovalRefusalMessage(
                { reason: "full", kind: "outside-sandbox" },
                "Provider text",
              ),
            },
          };
        case "exec": {
          const args = r.args as ExecFrame;
          if (args.scope.rules?.outsideSandbox && consent) {
            return {
              error: {
                kind: "scopeDenied",
                message: outsideSandboxConsentMessage({ reason: consent }, "machine message"),
              },
            };
          }
          if (args.command === "pwd" && deniedWrites !== undefined)
            return {
              exitCode: 1,
              stdout: "",
              stderr: "Operation not permitted",
              timedOut: false,
              truncated: false,
              ...(deniedWrites.length && {
                dropped: deniedWrites,
                droppedCount: deniedWrites.length,
              }),
            };
          const allowed = args.scope.rules?.privateHosts.includes(host) ?? false;
          return {
            exitCode: args.command === "curl db" && !allowed ? 7 : 0,
            stdout: allowed ? "reached" : "",
            stderr: "",
            truncated: false,
            timedOut: false,
            network: {
              asks: args.command === "curl db" && !allowed ? [host] : [],
              privateAccess: [],
            },
          };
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

afterEach(() => machine?.close());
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

type ExecFrame = {
  command: string;
  scope: { rules?: import("@capybara-hq/plugin-sdk").OperationRules };
};
async function enroll() {
  signer = await createFakePasskey({ origin, rpId: new URL(origin).host, keyId: randomUUID() });
  const epoch = randomUUID();
  const now = Date.now();
  const { key } = signer;
  const { signature } = await signer.sign(
    {
      v: 1,
      orgId,
      deviceId,
      origin,
      keysEpoch: epoch,
      kind: "private-host",
      subject: host,
      lifetime: "device",
      issuedAt: now,
      expiresAt: now + 600_000,
      nonce: randomBytes(16).toString("base64url"),
    },
    { signCount: 0 },
  );
  if (signature.type !== "webauthn") throw new Error("Expected a passkey");
  await db
    .insertInto("account_signing_keys")
    .values({
      org_id: orgId,
      account_id: accountId,
      key_id: key.keyId,
      kind: key.kind,
      alg: key.alg,
      public_key_spki: key.publicKeySpki,
      credential_id: signature.credentialId,
      client_name: key.clientName,
    })
    .execute();
  await mirror(epoch, 1);
}

async function mirror(epoch: string, revision: number) {
  const { key } = signer;
  await withOrgScope(orgId, async () =>
    kernel.app.get(DialInMachines).recordKeys(machineId, {
      keys: [{ keyId: key.keyId, fingerprint: await keyFingerprint(key.publicKeySpki) }],
      keysRevision: { epoch, revision },
    }),
  );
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

const requestsOf = (row: { detail: unknown }) =>
  (row.detail as { signingRequests: SigningRequest[] }).signingRequests;
function firstSigningRequest(row: { detail: unknown }): SigningRequest {
  const [request] = requestsOf(row);
  if (!request) throw new Error("Expected an approval signing request");
  return request;
}
const decide = (id: string, scope: string) =>
  req({
    method: "POST",
    url: orgPath(`/approvals/${id}/decision`),
    payload: { decision: "approve", scope },
  });

it("approve without assertion is refused on an owner device", async () => {
  await enroll();
  await run({ command: "curl db", description: "Reach database" });
  const ask = await nextAsk();
  expect(requestsOf(ask)[0]?.statement.kind).toBe("private-host");
  await withOrgScope(orgId, async () => {
    const approvals = kernel.app.get(ApprovalsService);
    const view = await approvals.describe(ask.id);
    expect(view?.signingRequests).toEqual(requestsOf(ask));
    expect(requestsOf(ask)[0]?.statement.text?.en).toContain(host);
    const deps = { approvals, db, registry: kernel.app.get(ToolRegistry) };
    expect(await approvalCard(deps, ask.id, origin, "en")).toBeUndefined();
    expect(await personFieldsCard(deps, ask.id, origin, "en")).toMatchObject({
      kind: "bind",
      text: "Sign in Capybara",
      url: expect.stringContaining(`approval=${ask.id}`),
    });
  });
  expect((await decide(ask.id, "always")).json().error.code).toBe("signature_required");
});

it("approved private host stores the signature and the next operation carries it", async () => {
  await enroll();
  await run({ command: "curl db", description: "Reach database" });
  const ask = await nextAsk();
  const signed = await assertRequest(firstSigningRequest(ask));
  const approved = await decide(ask.id, "always");
  expect(approved.statusCode, approved.body).toBe(200);
  await waitForTerminal(db, conversationId, 1, 20_000);
  expect(
    await db
      .selectFrom("device_private_hosts")
      .select("signature")
      .where("device_id", "=", deviceId)
      .executeTakeFirst(),
  ).toEqual({ signature: signed });
  await run({ command: "curl db", description: "Reach database again" });
  await waitForTerminal(db, conversationId, 2, 20_000);
  expect(machine.frames.at(-1)).toMatchObject({
    args: {
      scope: {
        rules: { privateHosts: [host], approvals: [signed] },
      },
    },
  });
});

it("outside-sandbox subject includes env", async () => {
  const args = { command: "printf hello", cwd: home, timeoutMs: 1000, env: { TEST: "one" } };
  expect(await outsideExecSubject(args)).toBe(await outsideSandboxSubject(args));
  const text = outsideExecSigningText({ ...args, env: { TEST: "one", LARGE: "v".repeat(81) } });
  expect(text.en).toContain('TEST="one"');
  expect(text.en).toContain("LARGE=[masked]");
  for (const part of [args.command, args.cwd, String(args.timeoutMs)])
    expect(text.en).toContain(part);
  expect(await outsideExecSubject(args)).not.toBe(
    await outsideExecSubject({
      ...args,
      env: { TEST: "two" },
    }),
  );
});

it("device without keys refuses widening with signature_unavailable", async () => {
  await run({ command: "curl db", description: "Reach database" });
  await waitForTerminal(db, conversationId, 1, 20_000);
  expect(await eventsOf(db, conversationId)).toContainEqual(
    expect.objectContaining({
      type: "tool_result",
      payload: expect.objectContaining({
        content: expect.stringContaining(
          "Connect a signing key: run capybara-device keys add on the computer.",
        ),
      }),
    }),
  );
});

it("every machine refusal head becomes fixed runtime and launch text", () => {
  for (const reason of SIGNED_ADMISSION_REASONS) {
    const message = signedApprovalRefusalMessage(
      { reason, kind: "private-host" },
      "untrusted provider detail",
    );
    const fixed = SIGNATURE_REFUSAL_TEXT[reason];
    expect(mapSandboxError(new SandboxScopeDeniedError(message), undefined)).toMatchObject({
      message: fixed,
    });
    expect(launchRefusedText("denied", message)).toBe(fixed);
    expect(fixed).not.toContain("untrusted");
  }
  expect(mapSandboxError(new OutsideExecSubjectMismatch(), undefined)).toMatchObject({
    message: expect.stringContaining("Ask a super admin to check the deployment logs"),
  });
});

it.each(["timeout", "never"] as const)(
  "outside-sandbox consent %s on a keyed device offers signing only when allowed",
  async (reason) => {
    await enroll();
    consent = reason;
    await run({
      command: "printf hello",
      description: "Print test text",
      sandbox: "escalated",
      justification: "Test the computer consent",
      timeout: 1000,
    });
    const ask = await nextAsk();
    const signing = firstSigningRequest(ask);
    const signed = await assertRequest(signing);
    expect(signed.statement.kind).toBe("outside-sandbox");
    const approved = await decide(ask.id, "once");
    expect(approved.statusCode, approved.body).toBe(200);
    await waitForTerminal(db, conversationId, 1, 20_000);
    const exec = machine.frames.find((f) => f.type === "req" && f.op === "exec");
    expect(exec?.type === "req" && exec.args).not.toHaveProperty("env");
    expect(exec).toMatchObject({
      args: {
        timeoutMs: 1000,
        scope: {
          rules: {
            outsideSandbox: true,
            approvals: [signed],
          },
        },
      },
    });
    const events = await eventsOf(db, conversationId);
    const offered = events.find((e) => e.type === "machine_consent_requested");
    const result = events.find((e) => e.type === "tool_result");
    expect(Boolean(offered)).toBe(reason === "timeout");
    if (offered) expect(offered.payload).toMatchObject({ signingRequest: { reason } });
    expect(
      Boolean(result?.payload.content.includes("The user can also allow it from Capybara.")),
    ).toBe(reason === "timeout");
  },
);

it("a shorter remaining run budget requires a fresh outside-sandbox statement", async () => {
  await enroll();
  await run({
    command: "printf hello",
    description: "Print",
    sandbox: "escalated",
    justification: "Test approval",
    timeout: 180_000,
  });
  const first = await nextAsk();
  const old = firstSigningRequest(first);
  await assertRequest(old);

  const config = kernel.app.get(KernelConfigService);
  const before = config.get();
  const spy = vi.spyOn(config, "get").mockReturnValue({
    ...before,
    runtime: { ...before.runtime, maxRunSeconds: 120 },
  });
  try {
    const approved = await decide(first.id, "once");
    expect(approved.statusCode, approved.body).toBe(200);
    const second = await nextAsk();
    expect(second.id).not.toBe(first.id);
    const replacement = firstSigningRequest(second);
    expect(replacement.statement.subject).not.toBe(old.statement.subject);
    const view = await withOrgScope(orgId, () =>
      kernel.app.get(ApprovalsService).describe(second.id),
    );
    const exec = view?.command?.outsideExec;
    expect(exec?.timeoutMs).toBeLessThanOrEqual(120_000);
    if (!exec) throw new Error("Expected the replacement's effect fields");
    expect(await outsideExecSubject(exec)).toBe(replacement.statement.subject);
    expect(machine.frames.some((f) => f.type === "req" && f.op === "exec")).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

it("a public host is reachable without a signing or approval ask", async () => {
  await run({ command: "curl https://example.com", description: "Reach a public host" });
  await waitForTerminal(db, conversationId, 1, 20_000);
  expect(machine.frames.some((f) => f.type === "req" && f.op === "exec")).toBe(true);
  expect(
    await db
      .selectFrom("approvals")
      .select("id")
      .where("conversation_id", "=", conversationId)
      .execute(),
  ).toEqual([]);
});

it("project add owes a record op; removal owes its revocation", async () => {
  await enroll();
  const path = devicePath("/projects");
  const added = await req({ method: "POST", url: path, payload: { path: "repo" } });
  expect(added.statusCode, added.body).toBe(409);
  const request = added.json().error.details[0].signingRequest as SigningRequest;
  expect(request.statement).toMatchObject({
    kind: "directory",
    subject: `${home}/repo`,
    lifetime: "device",
  });
  const signed = await assertRequest(request);
  const applied = await req({
    method: "POST",
    url: path,
    payload: { path: "repo", signingRequestId: request.id },
  });
  expect(applied.statusCode, applied.body).toBe(201);
  const ops = () =>
    db
      .selectFrom("device_signed_ops")
      .select("payload")
      .where("device_id", "=", deviceId)
      .orderBy("seq")
      .execute();
  expect(await ops()).toEqual([{ payload: { type: "record", approval: signed } }]);
  const removed = await req({ method: "DELETE", url: `${path}/repo` });
  expect(removed.statusCode, removed.body).toBe(204);
  expect((await ops())[1]?.payload).toEqual({
    type: "revocations",
    digests: [await statementDigestId(signed.statement)],
  });
});

it("a background start sends the signed output path, retention, and command timeout", async () => {
  await enroll();
  await run({
    command: "printf hello",
    description: "Print test text",
    sandbox: "escalated",
    justification: "Test signed background launch",
    timeout: 3456,
    run_in_background: true,
  });
  const ask = await nextAsk();
  const signed = await assertRequest(firstSigningRequest(ask));
  const approved = await decide(ask.id, "once");
  expect(approved.statusCode, approved.body).toBe(200);
  await waitForTerminal(db, conversationId, 1, 20_000);
  const frame = machine.frames.find((f) => f.type === "req" && f.op === "backgroundStart");
  if (frame?.type !== "req") throw new Error("Expected a background start");
  const sent = frame.args as ExecFrame & {
    cwd: string;
    timeoutMs: number;
    outputPath: string;
    retainUntilMs: number;
  };
  expect(sent).not.toHaveProperty("env");
  expect(signed.statement.text?.en).toContain(sent.outputPath);
  expect(signed.statement.text?.en).toContain(new Date(sent.retainUntilMs).toISOString());
  expect(signed.statement.subject).toBe(
    await outsideSandboxSubject({
      command: sent.command,
      cwd: sent.cwd,
      timeoutMs: sent.timeoutMs,
      background: { outputPath: sent.outputPath, retainUntilMs: sent.retainUntilMs },
    }),
  );
  const task = await db
    .selectFrom("background_tasks")
    .select("lost_reason")
    .where("conversation_id", "=", conversationId)
    .executeTakeFirstOrThrow();
  expect(task.lost_reason).toBe(
    `launch refused: ${launchRefusedText(
      "denied",
      signedApprovalRefusalMessage({ reason: "full", kind: "outside-sandbox" }, "Provider text"),
    )}`,
  );
});

it("re-enrollment retries a lost project renewal after a same-epoch reconnect", async () => {
  await enroll();
  const path = devicePath("/projects");
  const response = await req({ method: "POST", url: path, payload: { path: "repo" } });
  expect(response.statusCode, response.body).toBe(409);
  const request = response.json().error.details[0].signingRequest as SigningRequest;
  await assertRequest(request);
  expect(
    (
      await req({
        method: "POST",
        url: path,
        payload: { path: "repo", signingRequestId: request.id },
      })
    ).statusCode,
  ).toBe(201);

  const epoch = randomUUID();
  const renewal = vi
    .spyOn(kernel.app.get(SigningRequests), "offerUnsignedProjects")
    .mockRejectedValueOnce(new Error("Redis unavailable after commit"));
  let offered: SigningRequest;
  try {
    await mirror(epoch, 0);
    await mirror(epoch, 0);
    offered = await waitFor(
      async () => {
        const pending = await req({ method: "GET", url: devicePath("/signing-requests") });
        expect(pending.statusCode, pending.body).toBe(200);
        return (pending.json() as { signingRequests: SigningRequest[] }).signingRequests[0];
      },
      15_000,
      "renewal retried after the lost first offer",
    );
    expect(renewal).toHaveBeenCalledTimes(2);
  } finally {
    renewal.mockRestore();
  }
  expect(offered).toMatchObject({
    projectName: "repo",
    statement: { keysEpoch: epoch, subject: request.statement.subject },
  });
  const signed = await assertRequest(offered);
  expect(
    await db
      .selectFrom("device_projects")
      .select("signature")
      .where("device_id", "=", deviceId)
      .executeTakeFirst(),
  ).toEqual({ signature: signed });
  const records = await db
    .selectFrom("device_signed_ops")
    .select("payload")
    .where("device_id", "=", deviceId)
    .where("kind", "=", "record")
    .execute();
  expect(records).toContainEqual({ payload: { type: "record", approval: signed } });
});

it("a signed directory is carried for the conversation", async () => {
  await enroll();
  await run({ command: `cd ${home}/repo && pwd`, description: "Enter repository" });
  const ask = await nextAsk();
  const signed = await assertRequest(firstSigningRequest(ask));
  expect(signed.statement).toMatchObject({
    kind: "directory",
    lifetime: "conversation",
    text: { en: `Allow writing in ${home}/repo for this conversation.` },
    subject: `${home}/repo`,
  });
  const approved = await decide(ask.id, "once");
  expect(approved.statusCode, approved.body).toBe(200);
  await waitForTerminal(db, conversationId, 1, 20_000);
  expect(
    await db
      .selectFrom("conversation_device_directories")
      .select("signature")
      .where("device_id", "=", deviceId)
      .executeTakeFirst(),
  ).toEqual({ signature: signed });
  expect(machine.frames.find((f) => f.type === "req" && f.op === "exec")).toMatchObject({
    args: { scope: { rules: { approvals: [signed] } } },
  });
});

const noKeyText = "Connect a signing key: run capybara-device keys add on the computer.";
const projectRoot = `${home}/repo`;

function writeProject() {
  return postMessage(
    req,
    orgId,
    conversationId,
    `tool:Write:${JSON.stringify({
      file_path: `${projectRoot}/new.txt`,
      content: "contents",
    })}`,
  );
}

async function bindLegacyProject() {
  await db
    .insertInto("device_projects")
    .values({ device_id: deviceId, name: "repo", path: projectRoot, created_by: accountId })
    .execute();
  await db
    .updateTable("conversations")
    .set({ project_name: "repo" as never, project_path: projectRoot as never })
    .where("id", "=", conversationId)
    .execute();
}

async function toolContent() {
  return (await eventsOf(db, conversationId)).filter((e) => e.type === "tool_result").at(-1)
    ?.payload.content;
}

it("outside-sandbox and directory widening require a key", async () => {
  await run({
    command: "printf hello",
    description: "Print",
    sandbox: "escalated",
    justification: "Test approval",
  });
  await waitForTerminal(db, conversationId, 1, 20_000);
  expect(await toolContent()).toBe(noKeyText);
  await writeProject();
  await waitForTerminal(db, conversationId, 2, 20_000);
  expect(await toolContent()).toBe(noKeyText);
  const add = await req({
    method: "POST",
    url: devicePath("/projects"),
    payload: { path: "repo" },
  });
  expect(add.json().error).toMatchObject({ code: "signature_unavailable", message: noKeyText });
});

it("a project without keys only loses write reach", async () => {
  await bindLegacyProject();
  await run({ command: "pwd", description: "Show current directory" });
  await waitForTerminal(db, conversationId, 1, 20_000);
  const exec = machine.frames.find((f) => f.type === "req" && f.op === "exec");
  if (exec?.type !== "req") throw new Error("Expected an in-sandbox command");
  expect((exec.args as ExecFrame).scope.rules?.writeRoots).not.toContain(projectRoot);
  await postMessage(
    req,
    orgId,
    conversationId,
    `tool:Read:${JSON.stringify({ file_path: `${projectRoot}/README.md` })}`,
  );
  await waitForTerminal(db, conversationId, 2, 20_000);
  expect(await toolContent()).toContain("project file");
  await writeProject();
  await waitForTerminal(db, conversationId, 3, 20_000);
  expect(await toolContent()).toBe(noKeyText);
  expect(machine.frames.some((f) => f.type === "req" && f.op === "writeFile")).toBe(false);
});

it("the first project write offers signing and a record must be applied before admitting the root", async () => {
  await enroll();
  await bindLegacyProject();
  const initial = await req({ method: "GET", url: devicePath("/signing-requests") });
  expect(initial.json()).toEqual({ signingRequests: [] });

  await writeProject();
  await waitForTerminal(db, conversationId, 1, 20_000);
  expect(await toolContent()).toBe("This project needs your signature; allow it from Capybara");
  const card = (await eventsOf(db, conversationId)).find(
    (e) => e.type === "project_signature_requested",
  );
  if (!card) throw new Error("Expected a conversation project signing card");
  expect(card.payload.reason).toBe("missing");
  projectRecord = undefined;
  const signed = await assertRequest(card.payload.signingRequest as unknown as SigningRequest);
  expect(await eventsOf(db, conversationId)).toContainEqual(
    expect.objectContaining({
      type: "project_signature_completed",
      payload: { signingRequestId: card.payload.signingRequest.id },
    }),
  );
  const delivery = await machine.next((f) => f.type === "req" && f.op === "signed");
  if (delivery.type !== "req") throw new Error("Expected a delivery");
  const status = (now?: number) =>
    projectSignatureState(
      db,
      { orgId, deviceId, path: projectRoot, signature: signed, epoch: signed.statement.keysEpoch },
      now,
    );
  expect(await status()).toBe("pending");
  expect(await status(signed.statement.expiresAt)).toBe("failed");
  await writeProject();
  await waitForTerminal(db, conversationId, 2, 20_000);
  expect(await toolContent()).toContain("waiting for the computer");
  expect(machine.frames.some((f) => f.type === "req" && f.op === "writeFile")).toBe(false);
  machine.respond(delivery.id, { applied: true });
  await waitFor(async () => (await status()) === "applied", 20_000, "project record applied");
  expect(await status(signed.statement.expiresAt)).toBe("applied");

  await writeProject();
  await waitForTerminal(db, conversationId, 3, 20_000);
  expect(machine.frames.some((f) => f.type === "req" && f.op === "writeFile")).toBe(true);
});

it.each(["revoked", "expired", "replayed", "malformed"] as const)(
  "a %s project record refusal re-offers a signature",
  async (reason) => {
    await enroll();
    await bindLegacyProject();
    await writeProject();
    await waitForTerminal(db, conversationId, 1, 20_000);
    const card = (await eventsOf(db, conversationId)).find(
      (e) => e.type === "project_signature_requested",
    );
    if (!card) throw new Error("Expected a conversation project signing card");
    projectRecord = { applied: false, reason };
    const signed = await assertRequest(card.payload.signingRequest as unknown as SigningRequest);
    const replacement = await waitFor(
      async () =>
        (await eventsOf(db, conversationId)).find(
          (e) => e.type === "project_signature_requested" && e.payload.reason === "failed",
        ),
      20_000,
      "project record signing re-offered",
    );
    if (replacement.type !== "project_signature_requested")
      throw new Error("Expected a replacement signing card");
    expect(replacement.payload.signingRequest.id).not.toBe(card.payload.signingRequest.id);
    expect(
      await projectSignatureState(db, {
        orgId,
        deviceId,
        path: projectRoot,
        signature: signed,
        epoch: signed.statement.keysEpoch,
      }),
    ).toBe("failed");
  },
);

it("a signing request without its committed approval cannot be asserted", async () => {
  await enroll();
  const request = await withOrgScope(orgId, () =>
    kernel.app.get(SigningRequests).create({
      orgId,
      deviceId,
      accountId,
      conversationId,
      approvalId: randomUUID(),
      statement: {
        v: 1,
        orgId,
        deviceId,
        origin,
        kind: "private-host",
        subject: host,
        lifetime: "device",
        conversationId,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        nonce: randomBytes(16).toString("base64url"),
      },
    }),
  );
  const result = await req({
    method: "POST",
    url: orgPath(`/signing-requests/${request.id}/assertion`),
    payload: await signer.sign(request.statement),
  });
  expect(result.statusCode, result.body).toBe(404);
});

it("removing the final alias revokes applied, lost-ack and expired directory records", async () => {
  await enroll();
  const url = devicePath("/projects");
  const add = async (name: string) => {
    const payload = { path: "repo", name };
    const ask = await req({ method: "POST", url, payload });
    const request = ask.json().error.details[0].signingRequest as SigningRequest;
    const signed = await assertRequest(request);
    const added = await req({
      method: "POST",
      url,
      payload: { ...payload, signingRequestId: request.id },
    });
    expect(added.statusCode, added.body).toBe(201);
    return statementDigestId(signed.statement);
  };
  const records = () =>
    db
      .selectFrom("device_signed_ops")
      .selectAll()
      .where("device_id", "=", deviceId)
      .orderBy("seq")
      .execute();
  const applied = await add("first");
  await waitFor(async () => (await records())[0]?.acked_at);
  projectRecord = undefined;
  const lost = await add("second");
  await waitFor(() =>
    Promise.resolve(
      machine.frames.filter((f) => f.type === "req" && f.op === "signed").length >= 2,
    ),
  );
  const expired = await add("third");
  await db
    .updateTable("device_signed_ops")
    .set({ failed_reason: "expired" })
    .where("device_id", "=", deviceId)
    .where("seq", "=", "3")
    .execute();
  for (const name of ["first", "second", "third"]) {
    expect((await req({ method: "DELETE", url: `${url}/${name}` })).statusCode).toBe(204);
  }
  expect((await records()).slice(3).map((row) => row.payload)).toEqual([
    { type: "revocations", digests: [applied, lost, expired] },
  ]);
});

it("a changed command at admission reports a kernel error without another signing prompt", async () => {
  await enroll();
  await run({
    command: "printf hello",
    description: "Print",
    sandbox: "escalated",
    justification: "Test admission",
    timeout: 1000,
  });
  const ask = await nextAsk();
  await assertRequest(firstSigningRequest(ask));
  const intents = kernel.app.get(SandboxOperationIntents);
  const pending = intents.pending.bind(intents);
  const spy = vi.spyOn(intents, "pending").mockImplementation((...args) => {
    if (args[3] === "exec") args[4] = { ...(args[4] as object), cwd: "/changed" };
    return pending(...args);
  });
  try {
    expect((await decide(ask.id, "once")).statusCode).toBe(200);
    await waitForTerminal(db, conversationId, 1, 20_000);
    expect(await toolContent()).toContain("Ask a super admin to check the deployment logs");
    expect(
      (await eventsOf(db, conversationId)).filter((e) => e.type === "approval_requested"),
    ).toHaveLength(1);
    expect(machine.frames.some((f) => f.type === "req" && f.op === "exec")).toBe(false);
    const index = spy.mock.calls.findIndex((args) => args[3] === "exec");
    await expect(spy.mock.results[index]?.value).rejects.toBeInstanceOf(OutsideExecSubjectMismatch);
  } finally {
    spy.mockRestore();
  }
});

it("only a device-reported dropped write inside the project offers permanent access", async () => {
  await enroll();
  await bindLegacyProject();
  let count = 0;
  for (const paths of [
    [],
    [`${projectRoot}2/other`, `${projectRoot}/../other`],
    [`${projectRoot}/out.txt`],
  ]) {
    deniedWrites = paths;
    await run({ command: "pwd", description: "Check the working directory" });
    await waitForTerminal(db, conversationId, ++count, 20_000);
    const cards = (await eventsOf(db, conversationId)).filter(
      (e) => e.type === "project_signature_requested",
    );
    expect(cards).toHaveLength(count === 3 ? 1 : 0);
  }
});
