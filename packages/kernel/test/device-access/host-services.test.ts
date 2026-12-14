import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  DeviceAccessError,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceToolScope,
  deviceServiceFilesDigest,
  hostServiceArgsDigest,
  hostServiceStartSubject,
  keyFingerprint,
  type MachineConsent,
  machineConsentSubject,
  parseMachineConsentSubject,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import {
  createFakePasskey,
  FakeDialInMachine,
  type FakeHostRefusal,
  fakeHostServiceHandler,
  fakeHostServiceRunning,
  setFakeHostConsent,
  setFakeHostRefusal,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  type DeviceAccessCaller,
  DeviceAccessService,
} from "../../src/device-access/device-access.service.js";
import { HostServiceGate } from "../../src/device-access/host-gate.js";
import {
  hostServicesStopJobId,
  owedMarkMicros,
  oweHostServicesStop,
} from "../../src/device-access/host-service-stop.js";
import { HostServiceStopSweepJob } from "../../src/device-access/host-service-stop-sweep.js";
import {
  HOST_CONSENT_GENERIC_TEXT,
  HOST_CONSENT_NEVER_TEXT,
  HOST_NOT_OWNER_TEXT,
  HOST_SCOPE_TEXT,
  HostServiceAccess,
  hostConsentText,
} from "../../src/device-access/host-services.js";
import { issuePersonHandle } from "../../src/device-access/person-handles.js";
import { SignatureAsks } from "../../src/device-access/signature-asks.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { MachineConsents } from "../../src/dial-in/machine-consent.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { DeviceServices } from "../../src/sandbox/device-services.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { CommandReviewService } from "../../src/sandbox/review/review.service.js";
import { MachineConsentSigning } from "../../src/signing/machine-consent-signing.js";
import { SignedOps } from "../../src/signing/signed-ops.js";
import { SignedOpsSweep } from "../../src/signing/signed-ops-sweep.js";
import { SigningRequests } from "../../src/signing/signing-requests.service.js";
import { attachCallScope, markCallLive } from "../../src/tools/call-scope.js";
import {
  echoHostServiceSpec,
  echoServiceSpec,
} from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createAgent,
  createConv,
  createOrg,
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

/**
 * Host device services (local agents spec, Part 1): a platform extension's service on its owner's
 * personal machine, outside the device sandbox. Through the `fake-device-access` fixture (its
 * `host_echo` tool and `host-echo-page` action use the real ctx) and, for the refusals and the
 * person scope, through `DeviceAccessService` directly, on `fake-dial-in` devices whose
 * `FakeDialInMachine` answers the service ops like `capybara-device` (`fakeHostServiceHandler`).
 */

const EXT = "fake-device-access";
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const HOST_ECHO_TOOL = `plugin__${EXT}__host_echo`;
/** The id the machine knows the service by, and its consent key (`<extension>.<service>`). */
const KEY = `${EXT}.echo-host`;
/** What a start refused by the machine's default answer (Not now) says. */
const NOT_NOW_TEXT = hostConsentText({ reason: "not-now" }, KEY);
/** A consent report of the machine's owner (host services on, the echo service approved). */
const consentOf = (over: Partial<MachineConsent> = {}): MachineConsent => ({
  epoch: "epoch-1",
  revision: 1,
  outsideSandbox: "off",
  hostServices: "on",
  services: [{ id: KEY, digest: deviceServiceFilesDigest(echoHostServiceSpec().files) }],
  ...over,
});
const CALLER: DeviceAccessCaller = {
  extension: EXT,
  services: ["echo", "echo-host"],
  hostServices: ["echo-host"],
  loopbackPorts: false,
};

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let ownerId: string;
let orgId: string;
let wsUrl: string;
let access: DeviceAccessService;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
const open: FakeDialInMachine[] = [];
const logs: Record<string, unknown>[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        http: { publicUrl: "https://cap.example" },
        extensions: [MODEL_FAKE, FAKE_DEVICE_ACCESS],
        devices: { dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 } },
      },
    ),
    {
      bootstrap: { dir: bootstrap.dir },
      bootstrapManifest: bootstrap.manifest,
      logger: createLogger("info", { write: (line) => logs.push(JSON.parse(line)) }),
    },
  );
  access = scoped(k.app.get(DeviceAccessService));
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
  await enableExtensions(raw, orgId, "fake-dial-in", EXT);
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  wsUrl = `ws://127.0.0.1:${k.port}/device/connect`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of open.splice(0)) await m.close();
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** Runs `fn` in the test org's scope, as the kernel's entry points (org guard, run claims) do. */
const inOrg = <T>(fn: () => T): T => withOrgScope(orgId, fn);

/** `service` with every method called in the test org's scope ({@link inOrg}). */
function scoped<T extends object>(service: T): T {
  return new Proxy(service, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      return typeof value === "function"
        ? (...args: unknown[]) => inOrg(() => value.apply(target, args))
        : value;
    },
  });
}

interface Member {
  accountId: string;
  login: string;
  req: Req;
}

const newMember = async (): Promise<Member> => {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  return { accountId, login, req: await session(k, login) };
};

/** A device of a member's and its machine credential. */
interface Machine {
  deviceId: string;
  credential: string;
}

type Handler = ReturnType<typeof fakeHostServiceHandler>;

/**
 * Connects a fake machine for the device; its hello says whether its owner allows outside work,
 * plus `extra` hello fields. `wrap` wraps the machine's request handler (a test holding a start).
 */
async function connect(
  m: Machine,
  outsideSandbox = true,
  wrap: (h: Handler) => Handler = (h) => h,
  extra: Record<string, unknown> = {},
): Promise<FakeDialInMachine> {
  const machine = await FakeDialInMachine.connect({
    url: wsUrl,
    credential: m.credential,
    hello: { ...extra, revision: "r1", outsideSandbox },
  });
  open.push(machine);
  machine.onRequest(wrap(fakeHostServiceHandler(m.deviceId, EXT)));
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(m.deviceId))) !== null,
    10_000,
    "lease held",
  );
  // the provider stored the hello's report
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", m.deviceId)
          .executeTakeFirst()
      )?.report != null,
    10_000,
    "report stored",
  );
  return machine;
}

/**
 * A `fake-dial-in` device of `member`'s, with its machine connected (unless `connect: false`):
 * the machine's hello says whether its owner allows running outside the sandbox.
 */
async function machineOf(
  member: Member,
  opts: {
    outsideSandbox?: boolean;
    connect?: boolean;
    wrap?: (h: Handler) => Handler;
    hello?: Record<string, unknown>;
  } = {},
): Promise<Machine> {
  const device = await inOrg(() =>
    k.app.get(TransactionHost).run(async () => {
      const { id: deviceId } = await k.app
        .get(DevicesService)
        .createDialIn(orgId, member.accountId, "fake-dial-in", `Box ${randomUUID().slice(0, 6)}`);
      const issued = await k.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId: member.accountId,
        name: "box",
        os: "darwin",
        arch: "arm64",
        programVersion: "0.1.0",
      });
      return { deviceId, credential: issued.credential };
    }),
  );
  if (opts.connect !== false)
    await connect(device, opts.outsideSandbox ?? true, opts.wrap, opts.hello);
  return device;
}

async function enrollForConsent(me: Member, deviceId: string) {
  const signer = await createFakePasskey({ origin: "https://cap.example", rpId: "cap.example" });
  const { key } = signer;
  const probe = await signer.sign({
    v: 1,
    origin: "https://cap.example",
    orgId,
    deviceId,
    keysEpoch: "signing-epoch",
    kind: "machine-consent",
    subject: '{"switch":"outside-sandbox"}',
    lifetime: "device",
    issuedAt: 0,
    expiresAt: 1,
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
  });
  if (probe.signature.type !== "webauthn") throw new Error("Expected passkey");
  await db
    .insertInto("account_signing_keys")
    .values({
      org_id: orgId,
      account_id: me.accountId,
      key_id: key.keyId,
      kind: key.kind,
      alg: key.alg,
      public_key_spki: key.publicKeySpki,
      client_name: key.clientName,
      credential_id: probe.signature.credentialId,
    })
    .execute();
  const machine = await inOrg(() => k.app.get(DialInMachines).activeFor(deviceId));
  if (!machine) throw new Error("Expected a signed-in fixture machine");
  await inOrg(async () =>
    k.app.get(DialInMachines).recordKeys(machine.id, {
      keys: [{ keyId: key.keyId, fingerprint: await keyFingerprint(key.publicKeySpki) }],
      keysRevision: { epoch: "signing-epoch", revision: 0 },
    }),
  );
  return signer;
}

/** A conversation of `member`'s with an agent, bound to `deviceId`. */
async function conversationOn(member: Member, deviceId: string) {
  const agentId = await createAgent(member.req, orgId);
  const conversationId = await createConv(member.req, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ device_id: deviceId })
    .where("id", "=", conversationId)
    .execute();
  return { agentId, conversationId };
}

/** A tool call context as the pipeline makes it, in `conv` owned by `owner`. */
function callIn(
  conv: { agentId: string; conversationId: string },
  owner: string,
  over: Partial<ToolCallContext> = {},
  facts: { unattended?: boolean } = {},
): ToolCallContext {
  const call: ToolCallContext = {
    orgId,
    accountId: owner,
    ownerAccountId: owner,
    agentId: conv.agentId,
    conversationId: conv.conversationId,
    rootConversationId: conv.conversationId,
    callId: `call-${randomUUID().slice(0, 8)}`,
    idempotencyKey: randomUUID().replaceAll("-", "").padEnd(64, "0"),
    signal: AbortSignal.timeout(30_000),
    ...over,
  };
  attachCallScope(call, {
    runId: randomUUID(),
    step: 0,
    rootConversationId: conv.conversationId,
    unattended: facts.unattended === true,
    agentVersion: 1,
  });
  // live as while the pipeline runs the call's handler
  markCallLive(call);
  return call;
}

/** A person scope as a page action gets it: a kernel-issued handle (never revoked here). */
const person = (member: Member, deviceId: string): DevicePersonScope => ({
  person: issuePersonHandle(orgId, member.accountId),
  deviceId,
});

/** The refusal `p` rejects with, as `{ code, message }`. */
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DeviceAccessError);
    return { code: (e as DeviceAccessError).code, message: (e as DeviceAccessError).message };
  }
  throw new Error("expected a DeviceAccessError");
};

const startAudits = (deviceId: string) =>
  db
    .selectFrom("audit_events")
    .select(["actor_account_id", "org_id", "detail"])
    .where("action", "=", "device.host_service.started")
    .where("target", "=", deviceId)
    .orderBy("at")
    .execute();

/** The placement rows of the device (`device_host_services`). */
const placements = (deviceId: string) =>
  db
    .selectFrom("device_host_services")
    .select(["extension", "service", "digest", "started_at", "stop_owed_at"])
    .where("device_id", "=", deviceId)
    .execute();

const echo = (at: DeviceToolScope | DevicePersonScope, text: string) =>
  access
    .hostRequest(CALLER, at, {
      service: "echo-host",
      body: new TextEncoder().encode(text),
      timeoutMs: 10_000,
    })
    .then((b) => new TextDecoder().decode(b));

/** Sets the org's project reach cap (null: follow the platform) as its owner, on the web route. */
async function putOrgReach(projectReach: "workspace" | "paths" | "machine" | null) {
  const req = await session(k, "owner");
  const url = `/api/v1/orgs/${orgId}/settings/security`;
  const current = await req({ method: "GET", url });
  expect(current.statusCode, current.body).toBe(200);
  const saved = await req({
    method: "PATCH",
    url,
    payload: { expectedRevision: current.json().revision, projectReach },
  });
  expect(saved.statusCode, saved.body).toBe(200);
}

/** Sets the platform's project reach cap (null: the default) as a super admin. */
async function putPlatformReach(ceiling: "workspace" | "paths" | "machine" | null) {
  const res = await (await superAdmin())({
    method: "PUT",
    url: "/api/v1/admin/settings",
    payload: { devicesProjectReach: { ceiling } },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** Sets the org's outside-sandbox switch as its owner (null: back to allowed). */
async function putOrgOutside(outsideSandbox: "off" | null) {
  const res = await (await session(k, "owner"))({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/settings`,
    payload: { outsideSandbox: outsideSandbox ?? "allowed" },
  });
  expect(res.statusCode, res.body).toBe(200);
}

/** Sets the platform's outside-sandbox ceiling as a super admin (null: the default). */
async function putPlatformOutside(permission: "off" | null) {
  const res = await (await superAdmin())({
    method: "PUT",
    url: "/api/v1/admin/settings",
    payload: { devicesOutsideSandbox: { permission } },
  });
  expect(res.statusCode, res.body).toBe(200);
}

let superAdminLogin: string | undefined;
async function superAdmin(): Promise<Req> {
  if (superAdminLogin === undefined) {
    superAdminLogin = `sa-${randomUUID().slice(0, 8)}`;
    await accountsFor(db).createLocal({
      login: superAdminLogin,
      password: PW,
      displayName: "Platform admin",
      superAdmin: true,
    });
  }
  return session(k, superAdminLogin);
}

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

/** Runs the fixture's `host_echo` tool in `conv` and returns its result text. */
async function runTool(member: Member, conv: { conversationId: string }, input: object) {
  await postMessage(
    member.req,
    orgId,
    conv.conversationId,
    `tool:${HOST_ECHO_TOOL}:${JSON.stringify(input)}`,
  );
  const n = ofType(await eventsOf(db, conv.conversationId), "tool_result").length + 1;
  await waitFor(
    async () => ofType(await eventsOf(db, conv.conversationId), "tool_result").length >= n,
    30_000,
    "tool result",
  );
  await waitForTerminal(db, conv.conversationId, n, 30_000);
  return ofType(await eventsOf(db, conv.conversationId), "tool_result").map((e) => e.payload)[
    n - 1
  ];
}

/** The same echo service on other files (an upgraded extension). */
const v2 = (): DeviceServiceSpec => {
  const v1 = echoHostServiceSpec();
  const script = new TextDecoder().decode(v1.files["echo.mjs"]);
  return { ...v1, files: { "echo.mjs": new TextEncoder().encode(`${script}\n// v2\n`) } };
};

describe("host signatures", () => {
  it.each([
    "host-call",
    "delegation",
    "decline",
    "start",
    "mutate",
    "delegation-denied",
    "delegation-expired",
  ])("waits for a signature decision and resumes the same call (%s)", async (kind) => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const signer = await enrollForConsent(me, deviceId);
    const conv = await conversationOn(me, deviceId);
    const { conversationId } = conv;
    if (kind === "start") setFakeHostConsent(deviceId, KEY, true);
    const base = `/api/v1/orgs/${orgId}`;
    await postMessage(
      me.req,
      orgId,
      conversationId,
      `tool:${HOST_ECHO_TOOL}:${JSON.stringify({ deviceId, text: kind === "start" ? "started" : `sign-${kind}` })}`,
    );
    const ask = await waitFor(
      async () =>
        (await db
          .selectFrom("approvals")
          .selectAll()
          .where("conversation_id", "=", conversationId)
          .where("kind", "=", "signature")
          .executeTakeFirst()) ?? null,
    );
    const url = `${base}/approvals/${ask.id}/decision`;
    const decide = (decision: string) =>
      me.req({
        method: "POST",
        url,
        payload: { decision, ...(decision === "approve" && { scope: "once" }) },
      });
    const [request] = (
      ask.detail as {
        signingRequests: import("../../src/signing/signing-requests.service.js").SigningRequest[];
      }
    ).signingRequests;
    if (!request) throw Error("Missing signing request");
    const statement = request.statement;
    const view = await me.req({ method: "GET", url: `${base}/approvals/${ask.id}` });
    expect(view.json().approval).toMatchObject({
      kind: "signature",
      summary: statement.text,
      signingRequests: [request],
    });
    if (kind === "start") {
      expect(statement.kind).toBe("host-service");
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    } else {
      expect(statement.text?.en).toContain("Run tests");
      expect(statement.text?.en).toContain(`~/.capybara/workspace/${deviceId}`);
      expect(statement.text?.en).toContain(conversationId);
    }
    if (kind === "mutate")
      expect(statement).toMatchObject({
        kind: "host-call",
        service: KEY,
        scope: { action: "tests" },
      });
    let reviewed = statement;
    if (kind === "delegation") {
      // Another tab replaces the grant while this tool approval is still pending.
      const offer = await me.req({
        method: "POST",
        url: `${base}/devices/${deviceId}/delegations`,
        payload: { conversationId, kinds: ["directory"] },
      });
      expect(offer.statusCode, offer.body).toBe(201);
      const other = offer.json().signingRequest;
      const accepted = await me.req({
        method: "POST",
        url: `${base}/signing-requests/${other.id}/assertion`,
        payload: await signer.sign(other.statement),
      });
      expect(accepted.statusCode, accepted.body).toBe(204);
      const review = (caller: Req, org = orgId) =>
        caller({
          method: "POST",
          url: `/api/v1/orgs/${org}/signing-requests/${request.id}/review`,
        });
      expect((await review((await newMember()).req)).statusCode).toBe(404);
      const otherOrg = await createOrg(me.req, "Separate org");
      expect((await review(me.req, otherOrg)).statusCode).toBe(404);
      const refreshed = await review(me.req);
      expect(refreshed.statusCode, refreshed.body).toBe(201);
      expect(refreshed.json().signingRequest).toMatchObject({
        id: request.id,
        answerBy: request.answerBy,
        replacesDelegationId: other.id,
        statement: { subject: statement.subject },
      });
      reviewed = refreshed.json().signingRequest.statement;
      expect(reviewed.nonce).not.toBe(statement.nonce);
    }
    const approval = await signer.sign(reviewed);
    if (kind !== "decline") {
      expect((await decide("approve")).json().error.code).toBe("signature_required");
      const res = await me.req({
        method: "POST",
        url: `${base}/signing-requests/${request.id}/assertion`,
        payload: approval,
      });
      expect(res.statusCode, res.body).toBe(204);
    }
    const grant = () =>
      db
        .selectFrom("device_delegations")
        .select("id")
        .where("id", "=", request.id)
        .executeTakeFirst();
    if (kind.startsWith("delegation")) expect(await grant()).toBeUndefined();
    const stored = () =>
      inOrg(() => k.app.get(SigningRequests).result(orgId, me.accountId, request.id));
    if (kind === "delegation") {
      const rejected = await me.req({
        method: "POST",
        url,
        payload: { decision: "approve", scope: "session" },
      });
      expect(rejected.json().error.code).toBe("approval.scope_not_allowed");
      expect(await grant()).toBeUndefined();
    }
    if (kind === "delegation-expired") {
      await db
        .updateTable("approvals")
        .set({ expires_at: new Date(Date.now() - 1000) })
        .where("id", "=", ask.id)
        .execute();
      expect((await decide("approve")).json().error.code).toBe("approval.already_decided");
      expect(await grant()).toBeUndefined();
      expect(await stored()).toBeNull();
      return;
    }
    const deny = kind === "decline" || kind === "delegation-denied";
    const decision = await decide(deny ? "deny" : "approve");
    expect(decision.statusCode, decision.body).toBe(200);
    await waitForTerminal(db, conversationId, 1, 30000);
    const result =
      ofType(await eventsOf(db, conversationId), "tool_result")[0]?.payload.content ?? "";
    if (kind === "delegation-denied") expect(await stored()).toBeNull();
    if (kind.startsWith("delegation")) expect(Boolean(await grant())).toBe(kind === "delegation");
    if (kind === "start") expect(result).toBe("started");
    else if (deny) expect(result).toContain("approval_denied");
    else
      expect(JSON.parse(result)).toEqual({
        approval,
        live: kind === "delegation" ? [approval] : [],
      });
  });
  it("refuses a signing ask without keys or with an unknown template field", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const conv = await conversationOn(me, deviceId);
    expect((await runTool(me, conv, { deviceId, text: "sign-call" }))?.content).toContain(
      "signature_unavailable",
    );
    await enrollForConsent(me, deviceId);
    expect((await runTool(me, conv, { deviceId, text: "sign-invalid" }))?.content).toContain(
      "invalid_request",
    );
  });
  it("resumes a second ask without replaying the spent first signature", async () => {
    const me = await newMember();
    const spent: string[] = [];
    const { deviceId } = await machineOf(me, {
      wrap: (h) => async (body) => {
        const b = body as {
          op: string;
          body: string;
          approvals: { statement: { nonce: string } }[];
        };
        if (b.op !== "service.request") return h(body);
        const nonce = b.approvals[0]?.statement.nonce;
        if (!nonce || spent.includes(nonce))
          return { ok: false, error: { kind: "error", message: "replayed" } };
        spent.push(nonce);
        return { ok: true, result: { body: b.body } };
      },
    });
    const signer = await enrollForConsent(me, deviceId);
    const { conversationId } = await conversationOn(me, deviceId);
    await postMessage(
      me.req,
      orgId,
      conversationId,
      `tool:${HOST_ECHO_TOOL}:${JSON.stringify({ deviceId, text: "sign-twice" })}`,
    );
    const base = `/api/v1/orgs/${orgId}`;
    const nonces: string[] = [];
    for (const action of ["A", "B"]) {
      const ask = await waitFor(
        async () =>
          (await db
            .selectFrom("approvals")
            .selectAll()
            .where("conversation_id", "=", conversationId)
            .where("kind", "=", "signature")
            .where("status", "=", "pending")
            .executeTakeFirst()) ?? null,
      );
      const request = (
        ask.detail as {
          signingRequests: import("../../src/signing/signing-requests.service.js").SigningRequest[];
        }
      ).signingRequests[0];
      if (!request) throw Error("Missing request");
      expect(request.statement.scope).toEqual({ action });
      expect(spent).toEqual(nonces);
      nonces.push(request.statement.nonce);
      const res = await me.req({
        method: "POST",
        url: `${base}/signing-requests/${request.id}/assertion`,
        payload: await signer.sign(request.statement),
      });
      expect(res.statusCode, res.body).toBe(204);
      expect(
        await db
          .selectFrom("device_signed_ops")
          .select("payload")
          .where("device_id", "=", request.statement.deviceId)
          .where("kind", "=", "remember")
          .execute(),
      ).toContainEqual({
        payload: {
          type: "remember",
          approval: expect.objectContaining({ statement: request.statement }),
        },
      });
      const decided = await me.req({
        method: "POST",
        url: `${base}/approvals/${ask.id}/decision`,
        payload: { decision: "approve", scope: "once" },
      });
      expect(decided.statusCode, decided.body).toBe(200);
    }
    await waitForTerminal(db, conversationId, 1, 30000);
    expect(ofType(await eventsOf(db, conversationId), "tool_result")[0]?.payload.content).toBe(
      "AB",
    );
    expect(spent).toEqual(nonces);
  });
  it("rejects extension asks for mixed delegations", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const conv = await conversationOn(me, deviceId);
    expect((await runTool(me, conv, { deviceId, text: "sign-mixed" }))?.content).toContain(
      "invalid_request",
    );
  });
  it.each([
    [
      "exposes only the local scope to the extension but sends every scope to the host service",
      "on",
      false,
    ],
    ["rejects another account's delegation even with the same device and conversation", "on", true],
    ["offers combined consent when host services are off", "off", false],
  ] as const)("%s", async (_title, hostServices, wrongAccount) => {
    const me = await newMember();
    const seen: unknown[] = [];
    const { deviceId } = await machineOf(me, {
      hello: { consent: consentOf({ hostServices, services: [] }) },
      wrap: (h) => async (body) => {
        const b = body as { host?: boolean; op: string; approvals?: unknown };
        if (b.host || b.op === "service.request") seen.push(b.approvals);
        return h(body);
      },
    });
    const signer = await enrollForConsent(me, deviceId);
    const conv = await conversationOn(me, deviceId);
    const at = { call: callIn(conv, me.accountId), deviceId };
    const base = `/api/v1/orgs/${orgId}`;
    const res = await me.req({
      method: "POST",
      url: `${base}/devices/${deviceId}/delegations`,
      payload: {
        conversationId: conv.conversationId,
        kinds: ["host-service"],
        services: [KEY, "other.daemon"],
        serviceScopes: { [KEY]: { allowed: true }, "other.daemon": { private: "secret" } },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const request = res.json().signingRequest;
    const signed = await signer.sign(request.statement);
    vi.spyOn(k.app.get(SignedOps), "deliver").mockResolvedValue(undefined);
    const accepted = await me.req({
      method: "POST",
      url: `${base}/signing-requests/${request.id}/assertion`,
      payload: signed,
    });
    expect(accepted.statusCode, accepted.body).toBe(204);
    const spec = echoHostServiceSpec();
    const approvals = await access.delegations(CALLER, at, { service: spec.name });
    expect(approvals).toHaveLength(1);
    expect(JSON.stringify(approvals)).not.toMatch(/other\.daemon|secret/);
    expect(JSON.parse(approvals[0]?.statement.subject ?? "{}").serviceScopes).toEqual({
      [KEY]: { allowed: true },
    });
    if (wrongAccount) {
      const asks = k.app.get(SignatureAsks);
      const other = await newMember();
      const bound = { ...at, orgId, accountId: other.accountId };
      expect(await inOrg(() => asks.live(bound, KEY))).toEqual([]);
      await expect(inOrg(() => asks.forMachine(bound, KEY, [signed]))).rejects.toMatchObject({
        code: "approval_signature_invalid",
      });
      expect(seen).toEqual([]);
      return;
    }
    const req = {
      service: spec.name,
      body: new TextEncoder().encode("hello"),
      timeoutMs: 1000,
      approvals,
    };
    for (const wrong of [
      person(me, deviceId),
      { call: callIn(await conversationOn(me, deviceId), me.accountId), deviceId },
    ]) {
      await expect(
        access.ensureHostService(CALLER, wrong, spec, { approvals }),
      ).rejects.toMatchObject({ code: "approval_signature_invalid" });
      await expect(access.hostRequest(CALLER, wrong, req)).rejects.toMatchObject({
        code: "approval_signature_invalid",
      });
    }
    if (hostServices === "off") {
      await expect(access.ensureHostService(CALLER, at, spec, { approvals })).rejects.toMatchObject(
        {
          code: "signature_required",
          details: { signingRequestId: expect.any(String) },
        },
      );
      expect(seen).toEqual([]);
      return;
    }
    setFakeHostConsent(deviceId, KEY, true);
    await access.ensureHostService(CALLER, at, spec, { approvals });
    // The running ensure and an opaque request can both ignore the authority proof.
    await access.ensureHostService(CALLER, at, spec, { approvals });
    await access.hostRequest(CALLER, at, req);
    expect(seen).toEqual([[signed], [signed]]);
    expect(
      await db
        .selectFrom("device_signed_ops")
        .select("acked_at")
        .where("device_id", "=", deviceId)
        .where("kind", "=", "remember")
        .execute(),
    ).toEqual([{ acked_at: null }]);
    // Verification needs the original signed subject, including the other service's scope.
    const [delivered] = seen[1] as (typeof signed)[];
    expect(JSON.parse(delivered?.statement.subject ?? "{}").serviceScopes).toEqual({
      [KEY]: { allowed: true },
      "other.daemon": { private: "secret" },
    });
    await db
      .updateTable("device_delegations")
      .set({ revoked_at: new Date(), revoked_reason: "key_removed" })
      .where("id", "=", request.id)
      .execute();
    await expect(access.hostRequest(CALLER, at, req)).rejects.toMatchObject({
      code: "approval_signature_invalid",
    });
    await expect(access.ensureHostService(CALLER, at, spec, { approvals })).rejects.toMatchObject({
      code: "approval_signature_invalid",
    });
    await access.stopHostService(CALLER, at, spec.name);
    await expect(
      access.ensureHostService(CALLER, at, spec, { approvals: [signed] }),
    ).rejects.toMatchObject({ code: "approval_signature_invalid" });
  });
  it("forwards a page action's approvals unchanged through both provider methods", async () => {
    const me = await newMember();
    const seen: unknown[] = [];
    const { deviceId } = await machineOf(me, {
      wrap: (h) => async (body) => {
        const b = body as { op: string; host?: boolean; approvals?: unknown };
        if (b.host || b.op === "service.request") seen.push(b.approvals);
        return h(body);
      },
    });
    const signer = await enrollForConsent(me, deviceId);
    setFakeHostConsent(deviceId, KEY, true);
    const spec = echoHostServiceSpec();
    const now = Date.now();
    const approval = await signer.sign({
      v: 1,
      deviceId,
      orgId,
      origin: "https://cap.example",
      keysEpoch: "signing-epoch",
      kind: "host-service",
      lifetime: "call",
      nonce: "AAAAAAAAAAAAAAAAAAAAAA",
      service: KEY,
      subject: await hostServiceStartSubject({
        filesDigest: deviceServiceFilesDigest(spec.files),
        argsDigest: await hostServiceArgsDigest(spec.args),
      }),
      issuedAt: now,
      expiresAt: now + 60000,
    });
    const tooMany = Array(33).fill(approval);
    const at = person(me, deviceId);
    await expect(
      access.ensureHostService(CALLER, at, spec, { approvals: tooMany }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      access.hostRequest(CALLER, at, {
        service: spec.name,
        body: new Uint8Array(),
        timeoutMs: 1000,
        approvals: tooMany,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const res = await me.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/ui/actions/${EXT}/host-echo-page`,
      payload: { actionId: "run", payload: { deviceId, text: "echo", approvals: [approval] } },
    });
    expect(res.json().toast.en).toBe("echo");
    expect(seen).toEqual([[approval], [approval]]);
  });
  it("offers a single combined machine consent when host services are off", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, {
      hello: { consent: consentOf({ hostServices: "off", services: [] }) },
    });
    await enrollForConsent(me, deviceId);
    const at = person(me, deviceId);
    const spec = { ...echoHostServiceSpec(), args: ["--test"] };
    await expect(access.ensureHostService(CALLER, at, spec)).rejects.toMatchObject({
      code: "signature_required",
      details: { signingRequestId: expect.any(String) },
    });
    const requests = await inOrg(() =>
      k.app.get(SigningRequests).listDevice(orgId, me.accountId, deviceId),
    );
    expect(requests.map((r) => r.statement.kind)).toEqual(["machine-consent"]);
    expect(JSON.parse(requests[0]?.statement.subject ?? "{}")).toMatchObject({
      switch: "host-services",
      service: KEY,
      argsDigest: await hostServiceArgsDigest(spec.args),
    });
  });
  it("requires an enrolled key, offers a page start bound to args and forwards the signed answer once", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const at = person(me, deviceId);
    const spec = echoHostServiceSpec();
    setFakeHostConsent(deviceId, KEY, true);
    const start = () => access.ensureHostService(CALLER, at, spec);
    await expect(start()).rejects.toMatchObject({ code: "signature_unavailable" });
    const signer = await enrollForConsent(me, deviceId);
    await expect(start()).rejects.toMatchObject({
      code: "signature_required",
      details: { signingRequestId: expect.any(String) },
    });
    const requests = k.app.get(SigningRequests);
    const [r] = await inOrg(() => requests.listDevice(orgId, me.accountId, deviceId));
    if (!r) throw Error("Missing page start");
    await expect(start()).rejects.toMatchObject({ details: { signingRequestId: r.id } });
    expect(r.statement).toMatchObject({
      kind: "host-service",
      service: KEY,
      subject: await hostServiceStartSubject({
        filesDigest: deviceServiceFilesDigest(spec.files),
        argsDigest: await hostServiceArgsDigest(spec.args),
      }),
    });
    const approval = await signer.sign(r.statement);
    await inOrg(() => requests.assert(orgId, me.accountId, r.id, approval));
    await expect(
      access.ensureHostService(CALLER, at, { ...spec, args: ["other"] }),
    ).rejects.toMatchObject({ code: "signature_required" });
    const asks = vi.spyOn(k.app.get(SignatureAsks), "start");
    await start();
    expect(await asks.mock.results.at(-1)?.value).toEqual([approval]);
    await access.stopHostService(CALLER, at, spec.name);
    await expect(start()).rejects.toMatchObject({ code: "signature_required" });
  });
});
describe("host device services", () => {
  // These placement, consent and stop scenarios assume an already authorized start.
  beforeEach(() => {
    const start = vi.spyOn(SignatureAsks.prototype, "start").mockResolvedValue([]);
    return () => start.mockRestore();
  });

  it("starts a host service from a tool call of the owner, without a command review record", async () => {
    const review = vi.spyOn(k.app.get(CommandReviewService), "review");
    const me = await newMember();
    const m = await machineOf(me);
    setFakeHostConsent(m.deviceId, KEY, true);
    // the conversation has no device of its own: the tool chooses the owner's machine
    const conv = await conversationOn(me, (await machineOf(me, { connect: false })).deviceId);
    const r = await runTool(me, conv, { text: "hello host", deviceId: m.deviceId });
    expect(r?.isError).not.toBe(true);
    expect(r?.content).toBe("hello host");
    // no command review ran, and none is recorded on the call
    expect(review).not.toHaveBeenCalled();
    expect(r?.review).toBeUndefined();
    expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
    const audits = await startAudits(m.deviceId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_account_id: me.accountId, org_id: orgId });
    expect(audits[0]?.detail).toMatchObject({
      deviceId: m.deviceId,
      extension: EXT,
      service: "echo-host",
      digest: deviceServiceFilesDigest(echoHostServiceSpec().files),
    });
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "device.service_started")
        .where("target", "=", m.deviceId)
        .execute(),
    ).toEqual([]);
    // where it runs is recorded as state
    expect(await placements(m.deviceId)).toEqual([
      expect.objectContaining({
        extension: EXT,
        service: "echo-host",
        digest: deviceServiceFilesDigest(echoHostServiceSpec().files),
        stop_owed_at: null,
      }),
    ]);
  });

  it("starts a host service from a page action with a person scope", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const { token } = await apiTokensFor(db).createPersonal(me.accountId, { name: "cli" });
    const denied = await k.http.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/ui/actions/${EXT}/host-echo-page`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        actionId: "consent-details",
        payload: { deviceId, text: "from token", fromSession: true },
      },
    });
    expect(denied.statusCode, denied.body).toBe(200);
    expect(denied.json().toast.en).toContain("invalid_request");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    expect(await startAudits(deviceId)).toHaveLength(0);
    // no conversation exists: the page action names the device, the kernel names the person
    const res = await me.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/ui/actions/${EXT}/host-echo-page`,
      payload: { actionId: "run", payload: { deviceId, text: "from the page" } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ toast: { zh: "from the page", en: "from the page" } });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    expect(await startAudits(deviceId)).toHaveLength(1);
  });

  it("passes validated host consent details to the extension page action", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const blocked = await machineOf(me, {
      hello: { consent: consentOf({ hostServices: "never" }) },
    });
    const consentDetails = async (deviceId: string) => {
      const res = await me.req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/ui/actions/${EXT}/host-echo-page`,
        payload: { actionId: "consent-details", payload: { deviceId } },
      });
      expect(res.statusCode, res.body).toBe(200);
      return JSON.parse(res.json().toast.en);
    };
    const cases = [
      [{ reason: "pending" }, { reason: "pending" }],
      [
        { reason: "timeout", prompt: "0a1b2c3d" },
        { reason: "timeout", prompt: "0a1b2c3d" },
      ],
      [{ reason: "timeout", prompt: "invalid-prompt" }, { reason: "timeout" }],
      [{ reason: "unknown-reason", prompt: "0a1b2c3d" }, undefined],
    ] as const;
    try {
      for (const [answer, details] of cases) {
        setFakeHostRefusal(deviceId, KEY, answer);
        expect(await consentDetails(deviceId)).toStrictEqual({
          code: "host_consent_missing",
          ...(details !== undefined && { details }),
        });
      }
    } finally {
      setFakeHostRefusal(deviceId, KEY, null);
    }
    expect(await consentDetails(blocked.deviceId)).toStrictEqual({
      code: "host_consent_missing",
      details: { reason: "never" },
    });
  });

  it.each(["on", "off"] as const)(
    "page-started consent with host services %s signs the start's files and entry in one request",
    async (hostServices) => {
      const me = await newMember();
      const { deviceId } = await machineOf(me, {
        hello: { consent: consentOf({ hostServices, services: [] }) },
      });
      await enrollForConsent(me, deviceId);
      setFakeHostRefusal(deviceId, KEY, { reason: "not-now" });
      try {
        const spec = echoHostServiceSpec();
        const getId = async () => {
          try {
            await access.ensureHostService(CALLER, person(me, deviceId), spec);
          } catch (err) {
            expect(err).toMatchObject({
              code: "host_consent_missing",
              details: { reason: "not-now", signingRequestId: expect.any(String) },
            });
            return (err as DeviceAccessError).details?.signingRequestId;
          }
          throw new Error("The start should have asked for consent");
        };
        const requestId = await getId();
        expect(await getId()).toBe(requestId);
        const response = await me.req({
          method: "GET",
          url: `/api/v1/orgs/${orgId}/devices/${deviceId}/signing-requests`,
        });
        expect(response.statusCode, response.body).toBe(200);
        const { signingRequests } = response.json();
        expect(signingRequests).toEqual([
          expect.objectContaining({
            id: requestId,
            statement: expect.objectContaining({ kind: "machine-consent", lifetime: "device" }),
          }),
        ]);
        const [request] = signingRequests;
        expect(parseMachineConsentSubject(request.statement.subject)).toEqual({
          ...(hostServices === "off" && { switch: "host-services" }),
          service: KEY,
          digest: deviceServiceFilesDigest(spec.files),
          entry: spec.entry,
          // the start's arguments are bound with its files (the machine checks the same digest)
          argsDigest: await hostServiceArgsDigest(spec.args),
        });
      } finally {
        setFakeHostRefusal(deviceId, KEY, null);
      }
    },
  );

  it("raises a conversation card for a refused start and offers nothing for never", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { hello: { consent: consentOf({ services: [] }) } });
    await enrollForConsent(me, deviceId);
    const conversation = await conversationOn(me, deviceId);
    const at = { call: callIn(conversation, me.accountId), deviceId };
    setFakeHostRefusal(deviceId, KEY, { reason: "never" });
    try {
      await expect(
        access.ensureHostService(CALLER, at, echoHostServiceSpec()),
      ).rejects.toMatchObject({ code: "host_consent_missing", details: { reason: "never" } });
      expect(
        ofType(await eventsOf(db, conversation.conversationId), "machine_consent_requested"),
      ).toHaveLength(0);
      setFakeHostRefusal(deviceId, KEY, { reason: "not-now" });
      await expect(
        access.ensureHostService(CALLER, at, echoHostServiceSpec()),
      ).rejects.toMatchObject({ code: "host_consent_missing", details: { reason: "not-now" } });
      expect(
        ofType(await eventsOf(db, conversation.conversationId), "machine_consent_requested"),
      ).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ kind: "machine-consent" }) }),
      ]);
    } finally {
      setFakeHostRefusal(deviceId, KEY, null);
    }
  });

  it.each([
    ["on", "running"],
    ["never", "host_consent_missing"],
    ["expired snapshot", "request_unavailable"],
    ["oversized snapshot", "request_unavailable"],
    ["different digest", "approval_signature_invalid"],
    ["different entry", "approval_signature_invalid"],
    ["different args", "approval_signature_invalid"],
    ["new epoch", "request_unavailable"],
    ["new epoch during admission", "signature_unavailable"],
  ] as const)("checks an acknowledged host retry with %s", async (scenario, outcome) => {
    const me = await newMember();
    let starts = 0;
    let records = 0;
    let snapshotKey = "";
    const spec = echoHostServiceSpec();
    spec.files["alternate.js"] = spec.files[spec.entry] ?? new Uint8Array();
    const { deviceId } = await machineOf(me, {
      hello: { consent: consentOf({ services: [] }) },
      wrap: (handle) => async (body) => {
        const req = body as { op: string; host?: boolean };
        if (req.op === "signed") {
          records++;
          if (scenario === "expired snapshot") {
            await redis.pexpireat(snapshotKey, Date.now() - 1);
          }
          if (
            scenario === "different digest" ||
            scenario === "different entry" ||
            scenario === "different args"
          ) {
            const snapshot = JSON.parse((await redis.get(snapshotKey)) ?? "null");
            if (scenario === "different digest")
              snapshot.spec.files[spec.entry] = Buffer.from("changed contents").toString("base64");
            else if (scenario === "different args") snapshot.spec.args = ["changed"];
            else snapshot.spec.entry = "alternate.js";
            // Changing the cached subject too must not change what the device acknowledged.
            const files = Object.fromEntries(
              Object.entries(snapshot.spec.files as Record<string, string>).map(([path, bytes]) => [
                path,
                Buffer.from(bytes, "base64"),
              ]),
            );
            snapshot.subject = machineConsentSubject({
              service: KEY,
              entry: snapshot.spec.entry,
              digest: deviceServiceFilesDigest(files),
              argsDigest: await hostServiceArgsDigest(snapshot.spec.args),
            });
            await redis.set(snapshotKey, JSON.stringify(snapshot), "KEEPTTL");
          }
          if (scenario === "new epoch") {
            const active = await inOrg(() => k.app.get(DialInMachines).activeFor(deviceId));
            if (!active) throw new Error("Fixture machine disconnected");
            await inOrg(() =>
              k.app.get(DialInMachines).recordKeys(active.id, {
                keys: [],
                keysRevision: { epoch: "replacement-epoch", revision: 0 },
              }),
            );
          }
          if (scenario === "never") {
            const active = await inOrg(() => k.app.get(DialInMachines).activeFor(deviceId));
            if (!active) throw new Error("Fixture machine disconnected");
            await inOrg(() =>
              k.app
                .get(MachineConsents)
                .record(active.id, consentOf({ hostServices: "never", revision: 2 })),
            );
          }
          setFakeHostRefusal(deviceId, KEY, null);
          setFakeHostConsent(deviceId, KEY, true);
          return { applied: true };
        }
        if (req.op === "service.ensure" && req.host) starts++;
        return handle(body);
      },
    });
    const signer = await enrollForConsent(me, deviceId);
    setFakeHostRefusal(deviceId, KEY, { reason: "not-now" });
    try {
      if (scenario === "new epoch during admission") {
        const requests = k.app.get(SigningRequests);
        const read = requests.hostRetry.bind(requests);
        vi.spyOn(requests, "hostRetry").mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          if (!snapshot) throw new Error("The original enrollment should still be live");
          await k.app.get(DialInMachines).recordKeys(snapshot.machineId, {
            keys: [
              {
                keyId: signer.key.keyId,
                fingerprint: await keyFingerprint(signer.key.publicKeySpki),
              },
            ],
            keysRevision: { epoch: "replacement-after-lookup", revision: 0 },
          });
          return snapshot;
        });
      }
      if (scenario === "oversized snapshot")
        vi.spyOn(k.app.get(DialInRelay), "capacity").mockResolvedValue({
          maxFrameBytes: 64 * 1024 + 32,
        });
      const at = person(me, deviceId);
      await expect(access.ensureHostService(CALLER, at, spec)).rejects.toMatchObject({
        details: { signingRequestId: expect.any(String) },
      });
      const list = await me.req({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/devices/${deviceId}/signing-requests`,
      });
      const [request] = list.json().signingRequests;
      snapshotKey = `signing:request:${orgId}:${me.accountId}:${request.id}:host-start`;
      expect(await redis.exists(snapshotKey)).toBe(scenario === "oversized snapshot" ? 0 : 1);
      const approval = await signer.sign(request.statement);
      const url = `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`;
      for (const _ of scenario.startsWith("new epoch") ? [0] : [0, 1]) {
        const reply = await me.req({ method: "POST", url, payload: approval });
        expect(reply.statusCode, reply.body).toBe(204);
      }
      const retryAudit = await waitFor(
        async () =>
          await db
            .selectFrom("audit_events")
            .select("detail")
            .where("org_id", "=", orgId)
            .where("action", "=", "device.machine_consent_retry")
            .where("target", "=", deviceId)
            .executeTakeFirst(),
        5000,
        "retry audit",
      );
      expect(retryAudit?.detail).toMatchObject({ outcome });
      expect({ records, starts }).toEqual({ records: 1, starts: scenario === "on" ? 2 : 1 });
      expect(await startAudits(deviceId)).toHaveLength(scenario === "on" ? 1 : 0);
    } finally {
      setFakeHostRefusal(deviceId, KEY, null);
    }
  });

  it("audits a retry whose device was already removed", async () => {
    const deviceId = randomUUID();
    await inOrg(() =>
      k.app.get(HostServiceAccess).retryConsentedStart({ orgId, deviceId, seq: "1" }),
    );
    const event = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("org_id", "=", orgId)
      .where("target", "=", deviceId)
      .where("action", "=", "device.machine_consent_retry")
      .executeTakeFirstOrThrow();
    expect(event.detail).toEqual({ deviceId, seq: "1", outcome: "device_gone" });
  });

  it("keeps the machine refusal when the signing offer fails", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const offer = vi
      .spyOn(k.app.get(MachineConsentSigning), "offer")
      .mockRejectedValue(new Error("Redis unavailable"));
    setFakeHostRefusal(deviceId, KEY, { reason: "timeout", prompt: "0a1b2c3d" });
    try {
      await expect(
        access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
      ).rejects.toMatchObject({
        code: "host_consent_missing",
        details: { reason: "timeout", prompt: "0a1b2c3d" },
      });
      expect(offer).toHaveBeenCalledOnce();
      expect(logs).toContainEqual(
        expect.objectContaining({
          msg: "Could not offer signed host service consent",
          deviceId,
          service: KEY,
        }),
      );
    } finally {
      setFakeHostRefusal(deviceId, KEY, null);
    }
  });

  it("deduplicates by origin and always indexes the page request", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { hello: { consent: consentOf({ services: [] }) } });
    await enrollForConsent(me, deviceId);
    const [first, second] = await Promise.all([
      conversationOn(me, deviceId),
      conversationOn(me, deviceId),
    ]);
    setFakeHostRefusal(deviceId, KEY, { reason: "not-now" });
    const start = async (at: DeviceToolScope | DevicePersonScope) => {
      try {
        await access.ensureHostService(CALLER, at, echoHostServiceSpec());
      } catch (err) {
        if (err instanceof DeviceAccessError && err.details?.signingRequestId)
          return err.details.signingRequestId;
        throw err;
      }
      throw new Error("Expected a consent refusal");
    };
    try {
      const firstId = await start({ call: callIn(first, me.accountId), deviceId });
      const pageId = await start(person(me, deviceId));
      const secondId = await start({ call: callIn(second, me.accountId), deviceId });
      expect(new Set([firstId, pageId, secondId]).size).toBe(3);
      expect(await start({ call: callIn(first, me.accountId), deviceId })).toBe(firstId);
      expect(await start(person(me, deviceId))).toBe(pageId);
      const list = await me.req({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/devices/${deviceId}/signing-requests`,
      });
      expect(list.json().signingRequests).toEqual([expect.objectContaining({ id: pageId })]);
    } finally {
      setFakeHostRefusal(deviceId, KEY, null);
    }
  });

  it("requeues stalled signed ops for connected machines only", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, {
      wrap: (handle) => (body) =>
        (body as { op: string }).op === "signed" ? { applied: true } : handle(body),
    });
    const offline = await machineOf(me, { connect: false });
    for (const id of [deviceId, offline.deviceId]) {
      await db
        .insertInto("device_signed_ops")
        .values({
          org_id: orgId,
          device_id: id,
          seq: "1",
          kind: "revocations",
          created_at: new Date(Date.now() - 180_000),
          payload: JSON.stringify({
            type: "revocations",
            digests: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
          }),
        })
        .execute();
    }
    expect(await k.app.get(SignedOpsSweep).runOnce()).toBe(1);
    const row = (id: string) =>
      db
        .selectFrom("device_signed_ops")
        .select("acked_at")
        .where("org_id", "=", orgId)
        .where("device_id", "=", id)
        .where("seq", "=", "1")
        .executeTakeFirstOrThrow();
    await waitFor(
      async () => (await row(deviceId)).acked_at !== null,
      5000,
      "sweep redelivered the operation",
    );
    expect((await row(offline.deviceId)).acked_at).toBeNull();
  });

  it("refuses a person scope a tool handler builds or keeps past its page action", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    // a scope of plain strings (and a look-alike handle) built in the tool handler
    const forged = await runTool(me, conv, { text: "x", deviceId, forge: "person" });
    expect(forged?.content).toBe(`invalid_request: ${HOST_SCOPE_TEXT}`);
    // a real handle, kept by the extension after its page action ended
    const res = await me.req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/ui/actions/${EXT}/host-echo-page`,
      payload: { actionId: "run", payload: {} },
    });
    expect(res.statusCode, res.body).toBe(200);
    const kept = await runTool(me, conv, { text: "x", deviceId, forge: "kept" });
    expect(kept?.content).toBe(`invalid_request: ${HOST_SCOPE_TEXT}`);
    // a bare tool call context is not a scope either
    expect(
      (
        await refusal(
          access.ensureHostService(
            CALLER,
            callIn(conv, me.accountId) as unknown as DeviceToolScope,
            echoHostServiceSpec(),
          ),
        )
      ).code,
    ).toBe("invalid_request");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("a call kept after its handler settled is refused", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    // the first call runs as it should; the extension keeps its context
    expect((await runTool(me, conv, { text: "first", deviceId }))?.content).toBe("first");
    await access.stopHostService(CALLER, person(me, deviceId), "echo-host");
    // a later handler reuses the kept context: no longer live
    const kept = await runTool(me, conv, { text: "x", deviceId, forge: "keptCall" });
    expect(kept?.content).toBe(`invalid_request: ${HOST_SCOPE_TEXT}`);
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("a call built from strings is refused", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    const built = await runTool(me, conv, { text: "x", deviceId, forge: "strings" });
    expect(built?.content).toBe(`invalid_request: ${HOST_SCOPE_TEXT}`);
    // a copy of a live call is not the live call either
    const live = callIn(conv, me.accountId);
    expect(
      (
        await refusal(
          access.ensureHostService(CALLER, { call: { ...live }, deviceId }, echoHostServiceSpec()),
        )
      ).code,
    ).toBe("invalid_request");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("a switch-off during a start still owes the stop", async () => {
    const me = await newMember();
    // the machine holds a host start until the test releases it
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    const { deviceId } = await machineOf(me, {
      wrap: (h) => async (body) => {
        const b = body as { op?: string; host?: boolean; ifRunning?: boolean };
        if (b.op === "service.ensure" && b.host === true && b.ifRunning !== true) {
          entered();
          await held;
        }
        return h(body);
      },
    });
    setFakeHostConsent(deviceId, KEY, true);
    const configs = scoped(k.app.get(OrgExtensionConfigs));
    try {
      const start = access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec());
      await reached;
      // the switch-off commits while the machine is starting the service
      await configs.put(orgId, EXT, { enabled: false }, ownerId);
      release();
      expect((await start).state).toBe("running");
      // the stop the switch-off owed is delivered after the start: nothing keeps running
      await waitFor(
        async () => !fakeHostServiceRunning(deviceId, KEY),
        30_000,
        "host service stopped after the start",
      );
      await waitFor(
        async () => (await placements(deviceId)).length === 0,
        10_000,
        "placement removed",
      );
    } finally {
      release();
      await configs.put(orgId, EXT, { enabled: true }, ownerId);
    }
  });

  it("a switch-off held open across a start still stops the service", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const configs = scoped(k.app.get(OrgExtensionConfigs));
    // the switch-off's transaction writes the org's row and marks placements (none yet), then
    // stays open (as an uninstall that goes on removing other components does)
    let commit: () => void = () => {};
    const committing = new Promise<void>((r) => {
      commit = r;
    });
    let written: () => void = () => {};
    const switched = new Promise<void>((r) => {
      written = r;
    });
    const switchOff = inOrg(() =>
      k.app.get(TransactionHost).run(async () => {
        await configs.put(orgId, EXT, { enabled: false }, ownerId);
        written();
        await committing;
      }),
    );
    try {
      await switched;
      // the start reads the committed (still enabled) state at admission, then its recheck after
      // the intent row waits for the open switch-off
      const start = access
        .ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec())
        .then(
          (st) => ({ ok: true as const, st }),
          (e: unknown) => ({ ok: false as const, e }),
        );
      let settled = false;
      void start.then(() => {
        settled = true;
      });
      await waitFor(
        async () =>
          settled ||
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND query ILIKE '%orgs%FOR SHARE%'`.execute(raw)
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the start waits for the switch-off",
      );
      commit();
      await switchOff;
      const outcome = await start;
      // refused (or, had it started, stopped): nothing runs with the extension off
      if (!outcome.ok) expect((outcome.e as DeviceAccessError).code).toBe("capability_missing");
      await waitFor(
        async () => !fakeHostServiceRunning(deviceId, KEY),
        30_000,
        "nothing left running",
      );
      await waitFor(
        async () => (await placements(deviceId)).length === 0,
        10_000,
        "no placement left",
      );
    } finally {
      commit();
      await switchOff.catch(() => {});
      await configs.put(orgId, EXT, { enabled: true }, ownerId);
    }
  });

  it("refuses host specs and host service names on the ordinary device service path", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    const call = callIn(conv, me.accountId);
    // a host spec through ensureService, under a sandboxed service's name
    expect(
      (await refusal(access.ensureService(CALLER, call, { ...echoServiceSpec(), host: true })))
        .code,
    ).toBe("host_not_declared");
    // a host service's name through ensureService and request
    expect((await refusal(access.ensureService(CALLER, call, echoHostServiceSpec()))).code).toBe(
      "host_not_declared",
    );
    expect(
      (
        await refusal(
          access.request(CALLER, call, {
            service: "echo-host",
            body: new Uint8Array(1),
            timeoutMs: 1000,
          }),
        )
      ).code,
    ).toBe("host_not_declared");
    // and the kernel's own device service path refuses a host spec before the device
    const services = scoped(k.app.get(DeviceServices));
    expect(
      (
        await refusal(
          services.ensure(
            {
              orgId,
              deviceId,
              holderConversationId: conv.conversationId,
              actor: { accountId: me.accountId, conversationId: conv.conversationId },
            },
            { ...echoHostServiceSpec(), name: KEY },
            AbortSignal.timeout(10_000),
          ),
        )
      ).code,
    ).toBe("host_not_declared");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("runs for an unattended automation", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    const at = { call: callIn(conv, me.accountId, {}, { unattended: true }), deviceId };
    const st = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    expect(st).toMatchObject({ name: "echo-host", state: "running" });
    expect(await echo(at, "nobody watching")).toBe("nobody watching");
  });

  it("refuses a group-thread member who is not the owner", async () => {
    const me = await newMember();
    const other = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    // a run another member triggered in the owner's conversation
    const call = callIn(conv, me.accountId, { accountId: other.accountId });
    expect(
      await refusal(access.ensureHostService(CALLER, { call, deviceId }, echoHostServiceSpec())),
    ).toEqual({ code: "not_owner", message: HOST_NOT_OWNER_TEXT });
    expect(await refusal(echo({ call, deviceId }, "x"))).toMatchObject({ code: "not_owner" });
    // the call's word is not enough: the conversation must be the trigger account's own
    const forged = callIn(conv, me.accountId, {
      accountId: other.accountId,
      ownerAccountId: other.accountId,
    });
    expect(
      await refusal(
        access.ensureHostService(CALLER, { call: forged, deviceId }, echoHostServiceSpec()),
      ),
    ).toEqual({ code: "not_owner", message: HOST_NOT_OWNER_TEXT });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    expect(await startAudits(deviceId)).toEqual([]);
  });

  it("refuses a shared or another person's device", async () => {
    const me = await newMember();
    const other = await newMember();
    const theirs = (await machineOf(other)).deviceId;
    setFakeHostConsent(theirs, KEY, true);
    // a person scope naming another person's device
    expect(
      (await refusal(access.ensureHostService(CALLER, person(me, theirs), echoHostServiceSpec())))
        .code,
    ).toBe("not_personal_device");
    // a tool call of the owner choosing someone else's device
    const conv = await conversationOn(me, (await machineOf(me, { connect: false })).deviceId);
    expect(
      (
        await refusal(
          access.ensureHostService(
            CALLER,
            { call: callIn(conv, me.accountId), deviceId: theirs },
            echoHostServiceSpec(),
          ),
        )
      ).code,
    ).toBe("not_personal_device");
    // a handle of someone outside the org
    const outsider = (
      await accountsFor(db).createLocal({
        login: `x-${randomUUID().slice(0, 8)}`,
        password: PW,
        displayName: "X",
      })
    ).id;
    expect(
      (
        await refusal(
          access.ensureHostService(
            CALLER,
            { person: issuePersonHandle(orgId, outsider), deviceId: theirs },
            echoHostServiceSpec(),
          ),
        )
      ).code,
    ).toBe("not_personal_device");
    expect(fakeHostServiceRunning(theirs, KEY)).toBe(false);
  });

  it("maps never to host_consent_missing", async () => {
    const me = await newMember();
    let asked = 0;
    // the machine reports that its owner chose not to be asked
    const { deviceId } = await machineOf(me, {
      hello: { consent: consentOf({ hostServices: "never" }) },
      wrap: (h) => (body) => {
        const op = (body as { op?: unknown }).op;
        if (typeof op === "string" && op.startsWith("service.")) asked++;
        return h(body);
      },
    });
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    const before = logs.length;
    for (const call of [
      () => access.ensureHostService(CALLER, at, echoHostServiceSpec()),
      () => echo(at, "x"),
    ])
      expect(await refusal(call())).toEqual({
        code: "host_consent_missing",
        message: HOST_CONSENT_NEVER_TEXT,
      });
    const logged = expect.objectContaining({
      level: "info",
      orgId,
      deviceId,
      service: KEY,
      reason: "never",
      msg: "Host service refused for consent",
    });
    expect(logs.slice(before).filter((line) => line.context === HostServiceAccess.name)).toEqual([
      logged,
      logged,
    ]);
    // refused by the kernel: nothing reached the machine, nothing was placed
    expect(asked).toBe(0);
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    expect(await placements(deviceId)).toEqual([]);
    expect(await inOrg(() => k.app.get(HostServiceGate).refusal(orgId, deviceId))).toBe("never");
  });

  it("org outsideSandbox off no longer closes the gate", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { outsideSandbox: false });
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
      state: "running",
    });
    try {
      // no platform or org setting reaches the host gate: the running service keeps running and
      // owes no stop, and the next start still reaches the machine
      await putOrgOutside("off");
      await putPlatformOutside("off");
      await putOrgReach("paths");
      await putPlatformReach("paths");
      expect(await placements(deviceId)).toEqual([
        expect.objectContaining({ service: "echo-host", stop_owed_at: null }),
      ]);
      expect(await inOrg(() => k.app.get(HostServiceGate).refusal(orgId, deviceId))).toBeNull();
      expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
        state: "running",
      });
      expect(await echo(at, "still open")).toBe("still open");
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    } finally {
      await putPlatformOutside(null);
      await putOrgOutside(null);
      await putPlatformReach(null);
      await putOrgReach(null);
    }
  });

  it("maps the machine's consent refusal to the kernel's text", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const at = person(me, deviceId);
    const known = [
      "never",
      "timeout",
      "pending",
      "not-now",
      "declined",
      "changed",
      "revoked",
      "full",
      "rate_limited",
    ] as const;
    const cases: [FakeHostRefusal, string][] = [
      ...known.map((reason): [FakeHostRefusal, string] => [
        { reason },
        hostConsentText({ reason }, KEY),
      ]),
      // a headless machine's queued question names its prompt id
      [
        { reason: "timeout", prompt: "0a1b2c3d" },
        hostConsentText({ reason: "timeout", prompt: "0a1b2c3d" }, KEY),
      ],
      // a prompt id of another shape is never repeated; the reason still says what to do
      [{ reason: "timeout", prompt: "x; rm -rf ~" }, hostConsentText({ reason: "timeout" }, KEY)],
      // an unknown reason (or none) reads as the generic refusal, never the provider's message
      [{ reason: "bogus" }, HOST_CONSENT_GENERIC_TEXT],
    ];
    try {
      for (const [answer, text] of cases) {
        setFakeHostRefusal(deviceId, KEY, answer);
        const before = logs.length;
        expect(await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()))).toEqual({
          code: "host_consent_missing",
          message: text,
        });
        const refusals = logs
          .slice(before)
          .filter((line) => line.context === HostServiceAccess.name && line.deviceId === deviceId);
        expect(refusals).toEqual([
          expect.objectContaining({
            level: "info",
            msg: "Host service refused for consent",
            orgId,
            deviceId,
            service: KEY,
            reason: answer.reason === "bogus" ? "unknown" : answer.reason,
          }),
        ]);
        expect(refusals[0]?.prompt).toBe(answer.prompt === "0a1b2c3d" ? answer.prompt : undefined);
        expect(refusals[0]).not.toHaveProperty("err");
      }
    } finally {
      setFakeHostRefusal(deviceId, KEY, null);
    }
    expect(await placements(deviceId)).toEqual([]);
  });

  it("a stop owed while the delivery job runs is still delivered", async () => {
    const me = await newMember();
    // the first machine holds its first stop until the test releases it
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    let first = true;
    const slow = await machineOf(me, {
      wrap: (h) => async (body) => {
        if ((body as { op?: string }).op === "service.stop" && first) {
          first = false;
          entered();
          await held;
        }
        return h(body);
      },
    });
    const other = await machineOf(me);
    for (const m of [slow, other]) setFakeHostConsent(m.deviceId, KEY, true);
    await access.ensureHostService(CALLER, person(me, slow.deviceId), echoHostServiceSpec());
    /** Owes the stop of the extension's host services in the org, as a switch-off does. */
    const owe = () =>
      inOrg(() =>
        k.app
          .get(TransactionHost)
          .run(() =>
            oweHostServicesStop(
              k.app.get(KernelDb).db,
              k.app.get(OutboxService),
              { extension: EXT, orgId },
              "a test",
            ),
          ),
      );
    try {
      // the first delivery reads the slow machine's owed stop and waits on it
      await owe();
      await reached;
      // meanwhile the other machine starts the service and its stop is owed too: a second
      // delivery owed while the first one still runs
      await access.ensureHostService(CALLER, person(me, other.deviceId), echoHostServiceSpec());
      expect(fakeHostServiceRunning(other.deviceId, KEY)).toBe(true);
      await owe();
      // the first delivery read its rows before this mark: the second one is a job of its own
      // (the maintenance worker may run it only after the first finishes)
      release();
      for (const m of [slow, other]) {
        await waitFor(
          async () => !fakeHostServiceRunning(m.deviceId, KEY),
          30_000,
          "host service stopped",
        );
        await waitFor(
          async () => (await placements(m.deviceId)).length === 0,
          10_000,
          "placement removed",
        );
      }
    } finally {
      release();
    }
  });

  it("a consent report held open across a start refuses it", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { hello: { consent: consentOf() } });
    setFakeHostConsent(deviceId, KEY, true);
    const machineId = (
      await db
        .selectFrom("device_machines")
        .select("id")
        .where("device_id", "=", deviceId)
        .where("revoked_at", "is", null)
        .executeTakeFirstOrThrow()
    ).id;
    // the report's transaction holds the device's authority lock, records hostServices never and
    // owes the stops it withdraws (none yet), then stays open
    let commit: () => void = () => {};
    const committing = new Promise<void>((r) => {
      commit = r;
    });
    let written: () => void = () => {};
    const recorded = new Promise<void>((r) => {
      written = r;
    });
    const reporting = inOrg(() =>
      k.app.get(TransactionHost).run(async () => {
        expect(
          await k.app
            .get(MachineConsents)
            .record(machineId, consentOf({ revision: 2, hostServices: "never" })),
        ).toBe(true);
        written();
        await committing;
      }),
    );
    try {
      await recorded;
      const start = access
        .ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec())
        .then(
          (st) => ({ ok: true as const, st }),
          (e: unknown) => ({ ok: false as const, e }),
        );
      let settled = false;
      void start.then(() => {
        settled = true;
      });
      // the admission's gate read waits for the open report (its shared authority lock)
      await waitFor(
        async () =>
          settled ||
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`.execute(raw)
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the start waits for the report",
      );
      expect(settled).toBe(false);
      commit();
      await reporting;
      const outcome = await start;
      expect(outcome.ok).toBe(false);
      expect((outcome as { e: DeviceAccessError }).e).toMatchObject({
        code: "host_consent_missing",
        message: HOST_CONSENT_NEVER_TEXT,
      });
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
      expect(await placements(deviceId)).toEqual([]);
    } finally {
      commit();
      await reporting.catch(() => {});
    }
  });

  it("refuses an undeclared service or a spec that is not a host spec", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    // echo is a device service, not a host service
    expect(
      (
        await refusal(
          access.ensureHostService(CALLER, at, { ...echoHostServiceSpec(), name: "echo" }),
        )
      ).code,
    ).toBe("host_not_declared");
    const { host: _host, ...sandboxed } = echoHostServiceSpec();
    expect((await refusal(access.ensureHostService(CALLER, at, sandboxed))).code).toBe(
      "host_not_declared",
    );
    expect(
      (
        await refusal(
          access.ensureHostService(CALLER, at, { ...echoHostServiceSpec(), env: { A: "1" } }),
        )
      ).code,
    ).toBe("invalid_request");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("reports host_consent_missing with the machine's answer, and starts after consent", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const at = person(me, deviceId);
    expect(await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()))).toEqual({
      code: "host_consent_missing",
      message: NOT_NOW_TEXT,
    });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    // a start refused before anything ran leaves no placement
    expect(await placements(deviceId)).toEqual([]);
    // the owner allows it on the machine: it allows the files the start asked for
    setFakeHostConsent(deviceId, KEY, true);
    expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
      name: "echo-host",
      state: "running",
    });
    expect(await echo(at, "allowed")).toBe("allowed");
  });

  it("asks again after an upgrade changes the files", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const at = person(me, deviceId);
    await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()));
    setFakeHostConsent(deviceId, KEY, true);
    const first = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    expect(first.state).toBe("running");
    // the consent was for the old files: the new ones need it again, the old process keeps running
    expect(await refusal(access.ensureHostService(CALLER, at, v2()))).toEqual({
      code: "host_consent_missing",
      message: NOT_NOW_TEXT,
    });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    // the old process is still placed
    expect(await placements(deviceId)).toHaveLength(1);
    setFakeHostConsent(deviceId, KEY, true);
    const second = await access.ensureHostService(CALLER, at, v2());
    expect(second.state).toBe("running");
    expect(second.filesDigest).toBe(deviceServiceFilesDigest(v2().files));
    expect(
      (await startAudits(deviceId)).map((a) => (a.detail as { digest: string }).digest),
    ).toEqual([
      deviceServiceFilesDigest(echoHostServiceSpec().files),
      deviceServiceFilesDigest(v2().files),
    ]);
  });

  it("stops the host service when the extension is switched off in the org", async () => {
    const me = await newMember();
    const online = await machineOf(me);
    const away = await machineOf(me);
    for (const m of [online, away]) {
      setFakeHostConsent(m.deviceId, KEY, true);
      await access.ensureHostService(CALLER, person(me, m.deviceId), echoHostServiceSpec());
      expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
    }
    // the second machine goes away (its host service keeps running on it)
    const awayMachine = open.pop() as FakeDialInMachine;
    await awayMachine.close();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(away.deviceId))) === null,
      15_000,
      "away machine released",
    );
    const configs = scoped(k.app.get(OrgExtensionConfigs));
    await configs.put(orgId, EXT, { enabled: false }, ownerId);
    try {
      await waitFor(
        async () => !fakeHostServiceRunning(online.deviceId, KEY),
        30_000,
        "host service stopped",
      );
      await waitFor(
        async () => (await placements(online.deviceId)).length === 0,
        10_000,
        "placement removed",
      );
      // further calls are refused
      const at = person(me, online.deviceId);
      expect((await refusal(echo(at, "x"))).code).toBe("capability_missing");
      expect(
        (await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()))).code,
      ).toBe("capability_missing");
      // the away machine's stop stays owed, and reaches it when it connects again
      expect(fakeHostServiceRunning(away.deviceId, KEY)).toBe(true);
      expect(await placements(away.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: expect.any(Date) }),
      ]);
      await connect(away);
      await waitFor(
        async () => !fakeHostServiceRunning(away.deviceId, KEY),
        30_000,
        "owed stop delivered on reconnect",
      );
      await waitFor(
        async () => (await placements(away.deviceId)).length === 0,
        10_000,
        "owed placement removed",
      );
    } finally {
      await configs.put(orgId, EXT, { enabled: true }, ownerId);
    }
  });

  it("writes device.host_service.started once per process", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    const a = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    // running on these files: found, not started again
    const [b, c] = await Promise.all([
      access.ensureHostService(CALLER, at, echoHostServiceSpec()),
      access.ensureHostService(CALLER, at, echoHostServiceSpec()),
    ]);
    expect(b.startedAt).toBe(a.startedAt);
    expect(c.startedAt).toBe(a.startedAt);
    expect(await startAudits(deviceId)).toHaveLength(1);
    // stopped (its placement goes with it) and started again: a new process, a new row
    await access.stopHostService(CALLER, at, "echo-host");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    expect(await placements(deviceId)).toEqual([]);
    // the fake's start times are milliseconds: the next start must not share one
    await waitFor(async () => Date.now() > Date.parse(a.startedAt as string), 1_000, "clock", 1);
    const d = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    const audits = await startAudits(deviceId);
    expect(audits).toHaveLength(2);
    expect(audits.map((x) => (x.detail as { startedAt: string }).startedAt)).toEqual([
      a.startedAt,
      d.startedAt,
    ]);
  });

  it("personalDevices lists only the person's personal devices with their consent", async () => {
    const me = await newMember();
    const other = await newMember();
    const on = (await machineOf(me, { hello: { consent: consentOf() } })).deviceId;
    const never = (
      await machineOf(me, { hello: { consent: consentOf({ hostServices: "never" }) } })
    ).deviceId;
    const unreported = (await machineOf(me)).deviceId;
    const offline = (await machineOf(me, { connect: false })).deviceId;
    await machineOf(other);
    const byId = new Map(
      (await access.personalDevices(CALLER, { orgId, accountId: me.accountId })).map((d) => [
        d.deviceId,
        d,
      ]),
    );
    expect([...byId.keys()].sort()).toEqual([on, never, unreported, offline].sort());
    // the machine's own switch as it last reported it; null before it reported one
    expect(byId.get(on)).toMatchObject({ hostServices: "on", online: true });
    expect(byId.get(never)).toMatchObject({ hostServices: "never", online: true });
    expect(byId.get(unreported)).toMatchObject({ hostServices: null, online: true });
    expect(byId.get(offline)).toMatchObject({ hostServices: null, online: false });
    for (const d of byId.values()) expect(typeof d.name).toBe("string");
    // someone outside the org has none
    expect(await access.personalDevices(CALLER, { orgId, accountId: randomUUID() })).toEqual([]);
  });
});

/** Starts the host service on a connected machine of a new member's; the member and machine. */
async function running(opts: { wrap?: (h: Handler) => Handler } = {}) {
  const me = await newMember();
  const m = await machineOf(me, opts);
  setFakeHostConsent(m.deviceId, KEY, true);
  await access.ensureHostService(CALLER, person(me, m.deviceId), echoHostServiceSpec());
  expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
  return { me, m, machine: open[open.length - 1] as FakeDialInMachine };
}

/**
 * Records the device's placements before a delivery that can find an owed stop.
 */
function spyOnDelivery(deviceId: string) {
  const host = k.app.get(HostServiceAccess);
  const seen: Awaited<ReturnType<typeof placements>>[] = [];
  const deliver = host.deliverOwedStops.bind(host);
  vi.spyOn(host, "deliverOwedStops").mockImplementation(async (data) => {
    if (data.deviceId === deviceId || data.deviceId === undefined) {
      const snapshot = await placements(deviceId);
      if (snapshot.some((row) => row.stop_owed_at !== null)) seen.push(snapshot);
    }
    return deliver(data);
  });
  return seen;
}

describe("owed host service stops", () => {
  // These placement, consent and stop scenarios assume an already authorized start.
  beforeEach(() => {
    const start = vi.spyOn(SignatureAsks.prototype, "start").mockResolvedValue([]);
    return () => start.mockRestore();
  });

  it("a machine that stays connected gets a stop whose delivery job ran out of retries", async () => {
    let failing = true;
    let stopsTried = 0;
    const { m } = await running({
      wrap: (h) => async (body) => {
        if ((body as { op?: string }).op === "service.stop") {
          stopsTried++;
          if (failing) throw new Error("the machine could not stop it");
        }
        return h(body);
      },
    });
    const queue = k.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
    try {
      // owed in the org, as a switch-off owes it
      await inOrg(() =>
        k.app
          .get(TransactionHost)
          .run(() =>
            oweHostServicesStop(
              k.app.get(KernelDb).db,
              k.app.get(OutboxService),
              { orgId },
              "a test",
            ),
          ),
      );
      const { mark } = await db
        .selectFrom("device_host_services")
        .select(owedMarkMicros.as("mark"))
        .where("device_id", "=", m.deviceId)
        .executeTakeFirstOrThrow();
      const deliveryId = hostServicesStopJobId({ orgId }, mark);
      await waitFor(async () => stopsTried > 0, 30_000, "stop tried");
      // Let the active attempt fail while preventing the queue from claiming this delivery again.
      await queue.pause();
      try {
        const job = await waitFor(
          async () => {
            const delivery = await queue.getJob(deliveryId);
            return delivery?.attemptsMade && !(await delivery.isActive()) ? delivery : null;
          },
          30_000,
          "delivery attempt failed",
        );
        // Model the queue dropping this delivery after it runs out of attempts.
        await job.remove();
        expect(await queue.getJob(deliveryId)).toBeUndefined();
      } finally {
        await queue.resume();
      }
      expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(true);
      expect(await placements(m.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: expect.any(Date) }),
      ]);
      // nothing else owes it while the machine stays connected: only the sweep, once the stop
      // has been owed long enough
      failing = false;
      const sweep = k.app.get(HostServiceStopSweepJob);
      await db
        .updateTable("device_host_services")
        .set({ stop_owed_at: sql<Date>`stop_owed_at - interval '20 minutes'` })
        .where("device_id", "=", m.deviceId)
        .execute();
      expect(await sweep.runOnce()).toBeGreaterThanOrEqual(1);
      await waitFor(
        async () => !fakeHostServiceRunning(m.deviceId, KEY),
        30_000,
        "host service stopped",
      );
      await waitFor(
        async () => (await placements(m.deviceId)).length === 0,
        10_000,
        "placement removed",
      );
    } finally {
      failing = false;
    }
  });

  it("the sweep leaves an away machine's owed stop to its next connect", async () => {
    const { m, machine } = await running();
    await machine.close();
    open.pop();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
      15_000,
      "machine released",
    );
    await db
      .updateTable("device_machines")
      .set({ last_seen_at: sql<Date>`now() - interval '1 hour'` })
      .where("device_id", "=", m.deviceId)
      .execute();
    await db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now() - interval '20 minutes'` })
      .where("device_id", "=", m.deviceId)
      .execute();
    const seen = spyOnDelivery(m.deviceId);
    await k.app.get(HostServiceStopSweepJob).runOnce();
    // no delivery of this device was owed: it is owed on the machine's next connect
    expect(seen).toEqual([]);
    await connect(m);
    await waitFor(
      async () => !fakeHostServiceRunning(m.deviceId, KEY),
      30_000,
      "owed stop delivered on reconnect",
    );
  });

  it("an extension disabled on the deployment stops its host services in every org", async () => {
    const { m } = await running();
    const seen = spyOnDelivery(m.deviceId);
    // the deployment-wide owe ExtensionAdminOps.setState("disabled") makes in its transaction
    // (the fixture is config-loaded, so it has no install row to disable)
    await k.app
      .get(TransactionHost)
      .run(() =>
        oweHostServicesStop(
          k.app.get(KernelDb).db,
          k.app.get(OutboxService),
          { extension: EXT },
          "a test",
        ),
      );
    await waitFor(
      async () => !fakeHostServiceRunning(m.deviceId, KEY),
      30_000,
      "host service stopped",
    );
    await waitFor(
      async () => (await placements(m.deviceId)).length === 0,
      10_000,
      "placement removed",
    );
    // the platform-scoped job (no org) found the row owed and stopped it in the device's org
    expect(seen[0]).toEqual([expect.objectContaining({ stop_owed_at: expect.any(Date) })]);
    expect(vi.mocked(k.app.get(HostServiceAccess).deliverOwedStops)).toHaveBeenCalledWith({
      extension: EXT,
    });
  });

  it("deleting the device owes its host services' stop and closes its machine", async () => {
    const { me, m, machine } = await running();
    const seen = spyOnDelivery(m.deviceId);
    const res = await me.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${m.deviceId}`,
    });
    expect(res.statusCode, res.body).toBe(202);
    // the deletion's transaction marked the placement owed and owed its delivery
    await waitFor(async () => seen.length > 0, 30_000, "delivery owed");
    expect(seen[0]).toEqual([expect.objectContaining({ stop_owed_at: expect.any(Date) })]);
    // the machine is closed as deleted, and the delivery settles the placement of the deleted
    // device: capybara-device stops every host service at that terminal close (packages/device,
    // "start: the program's end stops host services")
    expect((await machine.closed).reason).toMatch(/deleted/);
    await waitFor(
      async () => (await placements(m.deviceId)).length === 0,
      10_000,
      "placement settled",
    );
  });

  it("removing the person from the org owes their host services' stop", async () => {
    const { me, m } = await running();
    const seen = spyOnDelivery(m.deviceId);
    const res = await (await session(k, "owner"))({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/members/${me.accountId}`,
    });
    expect(res.statusCode, res.body).toBe(204);
    await waitFor(async () => seen.length > 0, 30_000, "delivery owed");
    expect(seen[0]).toEqual([expect.objectContaining({ stop_owed_at: expect.any(Date) })]);
    await waitFor(
      async () => (await placements(m.deviceId)).length === 0,
      10_000,
      "placement settled",
    );
  });

  it("disabling the account revokes the live socket and owes its host service stop", async () => {
    const { me, m, machine } = await running();
    const seen = spyOnDelivery(m.deviceId);
    // An unrelated stop job can scan this placement before account disable commits.
    await inOrg(() => k.app.get(HostServiceAccess).deliverOwedStops({ orgId }));
    const res = await (await superAdmin())({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${me.accountId}`,
      payload: { status: "disabled" },
    });
    expect(res.statusCode, res.body).toBe(200);
    await waitFor(async () => seen.length > 0, 30_000, "delivery owed");
    expect(seen[0]).toEqual([expect.objectContaining({ stop_owed_at: expect.any(Date) })]);
    // A terminal close stops the real program's services (staged-device.test.ts).
    // If the close beat the service acknowledgement, the stop must remain owed.
    expect(await machine.closed).toEqual({ code: 4003, reason: "the machine was disconnected" });
    if (fakeHostServiceRunning(m.deviceId, KEY)) {
      expect(await placements(m.deviceId)).toEqual([
        expect.objectContaining({ stop_owed_at: expect.any(Date) }),
      ]);
    }
  });

  it("disabling the account keeps the stop owed while the machine is away", async () => {
    const { me, m, machine } = await running();
    await machine.close();
    open.pop();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
      15_000,
      "machine released",
    );
    const host = k.app.get(HostServiceAccess);
    const deliver = host.deliverOwedStops.bind(host);
    let delivered = 0;
    vi.spyOn(host, "deliverOwedStops").mockImplementation(async (data) => {
      try {
        return await deliver(data);
      } finally {
        if (data.deviceId === m.deviceId) delivered++;
      }
    });
    const res = await (await superAdmin())({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${me.accountId}`,
      payload: { status: "disabled" },
    });
    expect(res.statusCode, res.body).toBe(200);
    await waitFor(async () => delivered > 0, 30_000, "delivery tried");
    // the device is not deleted and no machine confirmed the stop: the row stays owed (its
    // program stops the service itself when its next connect is refused)
    expect(await placements(m.deviceId)).toEqual([
      expect.objectContaining({ stop_owed_at: expect.any(Date) }),
    ]);
  });

  it("refuses an extension from an org-owned catalog item", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const itemId = randomUUID();
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name: EXT,
        package_name: `@acme/plugin-${EXT}`,
        publisher: "Acme",
        description: "d",
        latest_version: "1.0.0",
        policy: "allow",
        owner_org_id: orgId,
      })
      .execute();
    await db
      .insertInto("extension_catalog_sources")
      .values({ plugin: EXT, item_id: itemId })
      .execute();
    try {
      const r = await refusal(
        access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
      );
      expect(r.code).toBe("host_not_declared");
      expect(r.message).toMatch(/organization's own plugin/);
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
      expect(await placements(deviceId)).toEqual([]);
    } finally {
      await db.deleteFrom("extension_catalog_sources").where("item_id", "=", itemId).execute();
      await db.deleteFrom("catalog_items").where("id", "=", itemId).execute();
    }
  });
});
