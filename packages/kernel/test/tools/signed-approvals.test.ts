import { randomBytes, randomUUID } from "node:crypto";
import {
  keyFingerprint,
  outsideSandboxConsentMessage,
  outsideSandboxSubject,
  SandboxScopeDeniedError,
  signedApprovalRefusalMessage,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import {
  createFakePasskey,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { outsideExecSubject } from "../../src/background/launch.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { launchRefusedText } from "../../src/sandbox/operation-intents.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import type { SigningRequest } from "../../src/signing/signing-requests.service.js";
import { mapSandboxError } from "../../src/tools/builtins/sandbox/common.js";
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
        devices: { maxPersonal: 20 },
        http: { port: 0, publicUrl: origin },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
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
        disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
      },
      visibility: "org",
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  agentId = response.json().agent.id;
});

beforeEach(async () => {
  consent = undefined;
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
          return { applied: true };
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

it("machine refusal head becomes the fixed text", () => {
  const message = signedApprovalRefusalMessage(
    { reason: "full", kind: "private-host" },
    "untrusted",
  );
  const text =
    "This computer has no space for another remembered approval. Ask the user to remove an existing approval and retry.";
  expect(mapSandboxError(new SandboxScopeDeniedError(message), undefined)).toMatchObject({
    message: text,
  });
  expect(launchRefusedText("denied", message)).toBe(text);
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
    expect(
      Boolean(result?.payload.content.includes("The user can also allow it from Capybara.")),
    ).toBe(reason === "timeout");
  },
);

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

it("re-enrollment offers a fresh signature for a recorded project", async () => {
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
  await mirror(epoch, 0);
  const pending = await req({ method: "GET", url: devicePath("/signing-requests") });
  expect(pending.statusCode, pending.body).toBe(200);
  const offered = (pending.json() as { signingRequests: SigningRequest[] }).signingRequests[0];
  if (!offered) throw new Error("Expected a renewed project signing request");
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
});

it("a signed directory is carried for the conversation", async () => {
  await enroll();
  await run({ command: `cd ${home}/repo && pwd`, description: "Enter repository" });
  const ask = await nextAsk();
  const signed = await assertRequest(firstSigningRequest(ask));
  expect(signed.statement).toMatchObject({
    kind: "directory",
    lifetime: "conversation",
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
