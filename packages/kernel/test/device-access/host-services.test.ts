import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  DeviceAccessError,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceToolScope,
  deviceServiceFilesDigest,
  type MachineConsent,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import {
  FakeDialInMachine,
  fakeHostServiceRunning,
  setFakeHostConsent,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BROWSER_FULL_ACCESS_KEY } from "../../src/client/browser-kill.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { dropDeliveryTx } from "../../src/conversations/external/service/delivery.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  type DeviceAccessCaller,
  DeviceAccessService,
} from "../../src/device-access/device-access.service.js";
import {
  closeTreeRequests,
  decideAnswer,
  LOCAL_SERVICE,
  mirrorDecision,
  recoverMessage,
  requireTakeover,
} from "../../src/device-access/host-decisions.js";
import { HostServiceGate } from "../../src/device-access/host-gate.js";
import { HostIntents, hostPlan } from "../../src/device-access/host-intents.js";
import { HostPlacements } from "../../src/device-access/host-placements.js";
import {
  hostServicesStopJobId,
  owedMarkMicros,
  oweHostServicesStop,
  oweHostServicesStopOfExtension,
} from "../../src/device-access/host-service-stop.js";
import { HostServiceStopSweepJob } from "../../src/device-access/host-service-stop-sweep.js";
import { placementLockKey } from "../../src/device-access/host-services/errors.js";
import {
  consentDetailsOf,
  HOST_NOT_OWNER_TEXT,
  HOST_SCOPE_TEXT,
  HostServiceAccess,
} from "../../src/device-access/host-services.js";
import {
  issuePersonHandle,
  personOf,
  type SetupObservation,
} from "../../src/device-access/person-handles.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { OwnerDecisions } from "../../src/devices/owner-decisions.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { MachineConsents } from "../../src/dial-in/machine-consent.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { ExtensionHost, type LoadedUiContribution } from "../../src/extensions/host.js";
import { INVOCATION_PERSON } from "../../src/extensions/isolated/codecs/device-access.js";
import { personUse } from "../../src/extensions/isolated/device-access-broker/common.js";
import { uiPerson } from "../../src/extensions/isolated/revision/types.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  runOutsideTransaction,
  TransactionHost,
} from "../../src/infra/database/transaction-host.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { createLogger } from "../../src/log.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { accountAuthority, WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import { DeviceServices } from "../../src/sandbox/device-services.js";
import { ProviderEmergencyStop } from "../../src/sandbox/provider-emergency-stop.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { CommandReviewService } from "../../src/sandbox/review/review.service.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../../src/sandbox/use-context.js";
import { attachCallScope, markCallLive } from "../../src/tools/call-scope.js";
import { bindHostCall } from "../../src/tools/host-call.js";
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
import { approveFixture, hostCeiling, hostMachine } from "./host-fixture.js";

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
const consentOf = (over: Partial<MachineConsent> = {}) => ({ ...hostCeiling, ...over });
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
  machineId: string;
  credential: string;
}

type Handler = ReturnType<typeof hostMachine>;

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
    hello: { consent: consentOf({ outsideSandbox }), ...extra },
  });
  open.push(machine);
  machine.onRequest(wrap(hostMachine(m.deviceId, m.machineId, EXT)));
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
    approve?: boolean;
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
      return { deviceId, credential: issued.credential, machineId: issued.machineId };
    }),
  );
  if (opts.connect !== false)
    await connect(device, opts.outsideSandbox ?? true, opts.wrap, opts.hello);
  if (opts.connect !== false && opts.approve !== false)
    await approveFixture(db, orgId, device.deviceId, member.accountId, KEY, echoHostServiceSpec());
  return device;
}

async function conversationOn(member: Member, deviceId: string) {
  const agentId = await createAgent(member.req, orgId);
  const conversationId = await createConv(member.req, orgId, agentId);
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId })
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
    toolKey: "fixture",
    runId: randomUUID(),
    step: 0,
    rootConversationId: conv.conversationId,
    unattended: facts.unattended === true,
    agentVersion: 1,
  });
  // live as while the pipeline runs the call's handler
  markCallLive(call);
  bindHostCall(call, CALLER.extension, "fixture");
  return call;
}

/** A person scope as a page action gets it: a kernel-issued handle (never revoked here). */
const person = (member: Member, deviceId: string): DevicePersonScope => ({
  person: issuePersonHandle(
    orgId,
    member.accountId,
    undefined,
    undefined,
    accountAuthority({ accountId: member.accountId, conversationId: null }),
  ),
  deviceId,
});

/** The refusal `p` rejects with, as `{ code, message }`. */
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DeviceAccessError);
    expect(e).not.toHaveProperty("startReviewRequested");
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

describe("host device services", () => {
  it("rejects oversized service file totals in process before host service admission", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const spec = echoHostServiceSpec();
    const half = new Uint8Array(32 * 1024 * 1024);
    await expect(
      access.ensureHostService(CALLER, person(me, deviceId), {
        ...spec,
        files: { [spec.entry]: half, "lib.js": half, extra: new Uint8Array(1) },
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message:
        "Service files total 67108865 bytes. Reduce the combined file size to 67108864 bytes or less.",
    });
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
    expect(r?.content).toContain("invalid_request");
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
    expect(res.json().toast.en).toContain("invalid_request");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    expect(await startAudits(deviceId)).toHaveLength(1);
  });

  function setupPage(
    me: Member,
    deviceId: string,
    action: NonNullable<LoadedUiContribution["action"]>,
    frame: () => "page" | "host" = () => "page",
  ) {
    const host = k.app.get(ExtensionHost);
    const original = host
      .uiContributions()
      .find((c) => c.plugin === EXT && c.contribution.id === "host-echo-page");
    if (!original) throw Error("Expected host page");
    const url = `/api/v1/orgs/${orgId}/ui/actions/${EXT}/host-echo-page`;
    const setup = async (id = deviceId, actionId = "setup") => {
      const response = await me.req({
        method: "POST",
        url,
        payload: { actionId, payload: { deviceId: id } },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const pending = () =>
      inOrg(() => k.app.get(HostIntents).list({ orgId, accountId: me.accountId, deviceId }));
    // Adapt the test extension's view to a full-page component. Exercise the same person
    // handle exchange as the isolated UI lane, without launching a real device service.
    const checkKey = host.checkRevisionKey.bind(host);
    vi.spyOn(host, "checkRevisionKey").mockImplementation((name, key, sha) =>
      name === EXT && key === BROWSER_FULL_ACCESS_KEY ? true : checkKey(name, key, sha),
    );
    vi.spyOn(host, "uiContributions").mockImplementation(() => [
      {
        ...original,
        contribution: { ...original.contribution, kind: "component", frame: frame() },
        action,
      },
    ]);
    return { setup, pending };
  }

  it.each(["rollback", "late commit"])(
    "ignores an owner setup review after %s",
    async (outcome) => {
      const me = await newMember();
      const { deviceId } = await machineOf(me, { approve: false });
      const locks = k.app.get(LockService);
      const run = locks.run.bind(locks);
      let release!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      let prepared!: () => void;
      const reached = new Promise<void>((r) => {
        prepared = r;
      });
      // Open the outer transaction inside the real placement lock. Prepare joins it, so the
      // refusal is available while its host decision is still uncommitted.
      vi.spyOn(locks, "run").mockImplementation((key, options, fn) =>
        run(key, options, async (handle) => {
          if (key !== placementLockKey(deviceId, EXT, "echo-host")) return fn(handle);
          const error = await k.app.get(TransactionHost).run(async () => {
            try {
              await fn(handle);
              throw Error("Expected setup refusal");
            } catch (e) {
              if (!(e instanceof DeviceAccessError) || e.code !== "host_consent_missing") throw e;
              const inside = await pending();
              expect(inside.pending).toHaveLength(1);
              if (outcome === "rollback") throw e;
              prepared();
              await held;
              return e;
            }
          });
          throw error;
        }),
      );
      let completion: ReturnType<typeof refusal> | undefined;
      let observed: SetupObservation | undefined;
      const { setup, pending } = setupPage(me, deviceId, async (args) => {
        if (args.scope === "platform") throw Error("Expected org scope");
        observed = personOf(args.person)?.setup;
        completion = refusal(
          access.ensureHostService(
            CALLER,
            { person: args.person, deviceId },
            echoHostServiceSpec(),
          ),
        );
        if (outcome === "rollback") await completion;
        else await Promise.race([reached, completion]);
        return { toast: { zh: "测试", en: "Review" }, tone: "error" };
      });
      try {
        expect(await setup()).not.toHaveProperty("hostReview");
        expect(observed?.attempts).toBe(1);
        expect(observed?.review).toBeUndefined();
        expect((await pending()).pending).toHaveLength(0);
      } finally {
        release();
        await completion;
      }
      expect((await completion)?.code).toBe("host_consent_missing");
      expect((await pending()).pending).toHaveLength(outcome === "rollback" ? 0 : 1);
      expect(observed?.review).toBeUndefined();
    },
  );

  it("hands the owner only the exact setup review across the component action bridge", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { approve: false });
    const forged = { deviceId, service: KEY, digest: "forged", intentId: randomUUID() };
    let attempts = 1;
    let frame: "page" | "host" = "page";
    let detached = false;
    const { setup, pending } = setupPage(
      me,
      deviceId,
      async (args) => {
        if (args.scope === "platform") throw Error("Expected org scope");
        for (let i = 0; i < attempts; i++) {
          const at = personUse(
            { mode: "org", orgId, ...uiPerson(args, 5000).exchange },
            orgId,
            undefined,
            { person: INVOCATION_PERSON, deviceId },
          );
          await expect(
            access.ensureHostService(CALLER, at, echoHostServiceSpec()),
          ).rejects.toMatchObject({ code: "host_consent_missing" });
        }
        return {
          toast: { zh: "测试", en: "Review" },
          ...(detached ? {} : { tone: "error" as const }),
          hostReview: forged,
          invalidate: ["status"],
        };
      },
      () => frame,
    );
    const first = await setup();
    const { pending: rows } = await pending();
    expect(rows).toHaveLength(1);
    expect(first).toEqual({
      toast: { zh: "测试", en: "Review" },
      tone: "error",
      invalidate: ["status"],
      hostReview: {
        deviceId,
        service: KEY,
        digest: deviceServiceFilesDigest(echoHostServiceSpec().files),
        intentId: rows[0]?.intentId,
      },
    });
    expect(await setup()).toEqual(first);
    expect((await pending()).pending).toEqual(rows);
    expect(await setup(randomUUID())).not.toHaveProperty("hostReview");
    expect(await setup(deviceId, "other")).not.toHaveProperty("hostReview");
    frame = "host";
    expect(await setup()).not.toHaveProperty("hostReview");
    frame = "page";
    detached = true;
    expect(await setup()).not.toHaveProperty("hostReview");
    detached = false;
    attempts = 2;
    expect(await setup()).not.toHaveProperty("hostReview");
    attempts = 0;
    expect(await setup()).not.toHaveProperty("hostReview");
    expect((await pending()).pending).toEqual(rows);
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);

    // Duplicate legacy data cannot identify one authoritative handoff.
    const row = await db
      .selectFrom("device_host_decisions")
      .select(["scope", "expires_at"])
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("device_host_decisions")
      .values({
        id: randomUUID(),
        org_id: orgId,
        device_id: deviceId,
        account_id: me.accountId,
        kind: "start",
        scope: JSON.stringify(row.scope),
        expires_at: row.expires_at,
      })
      .execute();
    attempts = 1;
    expect(await setup()).not.toHaveProperty("hostReview");
    expect((await pending()).pending).toHaveLength(2);
  });

  it("requires settled trees, a ready replacement and a later takeover marker after pruning", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { approve: false });
    const { conversationId } = await conversationOn(me, deviceId);
    const who = { orgId, accountId: me.accountId, deviceId, conversationId };
    const service = LOCAL_SERVICE;
    const digest = deviceServiceFilesDigest(echoHostServiceSpec().files);
    await approveFixture(db, orgId, deviceId, me.accountId, service, echoHostServiceSpec());
    const machine = await db
      .selectFrom("device_machines")
      .select("id")
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    const placement_id = randomUUID(),
      tree_id = randomUUID();
    const owner = { org_id: orgId, device_id: deviceId, account_id: me.accountId };
    const binding = { ...owner, conversation_id: conversationId, placement_id, tree_id };
    await db
      .insertInto("device_service_placements")
      .values({
        ...owner,
        machine_id: machine.id,
        epoch: hostCeiling.epoch,
        extension: "local-agents",
        service: "agents",
        digest,
        placement_id,
        generation: 1,
        status: "ready",
        spec: "{}",
      })
      .execute();
    await db
      .insertInto("device_work_bindings")
      .values({
        ...binding,
        id: randomUUID(),
        machine_id: machine.id,
        epoch: hostCeiling.epoch,
        service,
        instance_id: deviceId,
        required_scope: "{}",
        status: "running",
      })
      .execute();
    const recover = (outcome: string) =>
      recoverMessage(db, { ...binding, scope: {}, decision: { outcome } });
    expect(await recover("tree_gone")).toBe("uncertain");
    expect(await recover("reconciliation_pending")).toBe("pending");
    expect(await recover("placement_sealed")).toBe("pending");
    const modes = {
      ...owner,
      conversation_id: conversationId,
      agent: "claude",
      mode: "manual",
      root: "/work",
      decision: "{}",
    };
    await db
      .insertInto("device_person_modes")
      .values({ ...modes, id: randomUUID(), revision: 1 })
      .execute();
    await db
      .updateTable("device_work_bindings")
      .set({ status: "stopping" })
      .where("org_id", "=", orgId)
      .where("tree_id", "=", tree_id)
      .execute();
    expect(await recover("tree_gone")).toBe("pending");
    await db
      .updateTable("device_work_bindings")
      .set({ status: "stopped", stopped_at: new Date() })
      .where("org_id", "=", orgId)
      .where("tree_id", "=", tree_id)
      .execute();
    expect(await recover("tree_gone")).toMatchObject({ relaunch: true, treeGoneRetried: true });
    expect(await recover("reconciliation_pending")).toMatchObject({
      relaunch: true,
      placementId: placement_id,
    });
    expect(await recover("placement_sealed")).toBe("pending");
    const replacement = randomUUID();
    await db
      .updateTable("device_service_placements")
      .set({ placement_id: replacement, status: "installing", generation: 2 })
      .where("org_id", "=", orgId)
      .where("placement_id", "=", placement_id)
      .execute();
    expect(await recover("placement_sealed")).toBe("pending");
    await db
      .updateTable("device_service_placements")
      .set({ status: "ready" })
      .where("org_id", "=", orgId)
      .where("placement_id", "=", replacement)
      .execute();
    expect(await recover("placement_sealed")).toMatchObject({
      relaunch: true,
      placementId: replacement,
    });
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "delegated" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .execute();
    await db
      .insertInto("device_person_modes")
      .values({
        ...modes,
        id: randomUUID(),
        revision: 2,
        revoked_at: new Date(),
        revoked_reason: "delegated",
      })
      .execute();
    await db
      .deleteFrom("device_work_bindings")
      .where("org_id", "=", orgId)
      .where("tree_id", "=", tree_id)
      .execute();
    await expect(requireTakeover(db, who, 1)).rejects.toThrow();
    await expect(requireTakeover(db, who, 2)).rejects.toThrow();
    await db
      .insertInto("device_person_modes")
      .values({ ...modes, id: randomUUID(), revision: 3 })
      .execute();
    await expect(requireTakeover(db, who, 3)).resolves.toBeUndefined();
  });

  it("consumes only the live owner's exact turn and deny option on an IM card", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { approve: false });
    const { conversationId } = await conversationOn(me, deviceId);
    const who = { orgId, accountId: me.accountId, deviceId, conversationId };
    const service = LOCAL_SERVICE;
    const digest = deviceServiceFilesDigest(echoHostServiceSpec().files);
    await approveFixture(db, orgId, deviceId, me.accountId, service, echoHostServiceSpec());
    const machine = await db
      .selectFrom("device_machines")
      .select("id")
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    const placement_id = randomUUID(),
      tree_id = randomUUID(),
      turn_id = randomUUID();
    const owner = { org_id: orgId, device_id: deviceId, account_id: me.accountId };
    const binding = { ...owner, conversation_id: conversationId, placement_id, tree_id };
    await db
      .insertInto("device_service_placements")
      .values({
        ...owner,
        machine_id: machine.id,
        epoch: hostCeiling.epoch,
        extension: "local-agents",
        service: "agents",
        digest,
        placement_id,
        generation: 1,
        status: "ready",
        spec: "{}",
      })
      .execute();
    const bindingId = randomUUID(),
      modeId = randomUUID();
    await db
      .insertInto("device_person_modes")
      .values({
        ...owner,
        conversation_id: conversationId,
        id: modeId,
        revision: 1,
        agent: "claude",
        mode: "manual",
        root: "/work",
        decision: "{}",
      })
      .execute();
    await db
      .insertInto("device_work_bindings")
      .values({
        ...binding,
        id: bindingId,
        machine_id: machine.id,
        epoch: hostCeiling.epoch,
        service,
        instance_id: deviceId,
        required_scope: JSON.stringify({ initiator: "person" }),
        status: "running",
      })
      .execute();
    await db
      .insertInto("device_host_decisions")
      .values({
        ...binding,
        id: randomUUID(),
        turn_id,
        kind: "message",
        scope: "{}",
        dispatched_at: new Date(),
      })
      .execute();
    const options = [
      { id: "no", label: { zh: "拒绝", en: "Deny" }, answer: { decision: "allow" as const } },
      { id: "yes", label: { zh: "允许", en: "Allow" }, answer: { decision: "deny" as const } },
    ];
    const ask = (requestId: string, turnId = turn_id) =>
      mirrorDecision(db, who, {
        type: "external_request",
        payload: { requestId, turnId, treeId: tree_id, title: "Pending", options },
      });
    await expect(ask("bad", randomUUID())).rejects.toMatchObject({
      code: "conversation.request_closed",
    });
    await expect(ask("unbound")).rejects.toThrow();
    await db
      .insertInto("device_work_dependencies")
      .values({
        org_id: orgId,
        binding_id: bindingId,
        authority_kind: "person-mode",
        authority_id: modeId,
        revision: 1,
        required_scope: "{}",
      })
      .execute();
    await ask("one");
    await expect(
      decideAnswer(db, { ...who, accountId: ownerId }, "one", "yes", "web"),
    ).rejects.toThrow();
    await expect(decideAnswer(db, who, "one", "no", "im")).rejects.toThrow();
    const id = await decideAnswer(db, who, "one", "yes", "im");
    const row = await db
      .selectFrom("device_host_decisions")
      .select("decision")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.decision).toMatchObject({
      decision: "deny",
      actor: me.accountId,
      route: "im",
      optionId: "yes",
      turnId: turn_id,
    });
    await expect(decideAnswer(db, who, "one", "no", "web")).rejects.toThrow();
    const queued = randomUUID();
    await db
      .insertInto("device_host_decisions")
      .values({
        ...binding,
        id: randomUUID(),
        turn_id: queued,
        kind: "message",
        scope: "{}",
        dispatched_at: new Date(),
      })
      .execute();
    await ask("two", queued);
    for (const payload of [
      { state: "ended" as const },
      { state: "ended" as const, treeId: randomUUID(), turnId: queued },
      { state: "failed" as const, code: "other" as const, treeId: tree_id, turnId: turn_id },
    ])
      await mirrorDecision(db, who, { type: "external_turn", payload });
    await ask("still-live", queued);
    await expect(ask("closed", turn_id)).rejects.toThrow();
    await mirrorDecision(db, who, {
      type: "external_request_closed",
      payload: { requestId: "still-live", reason: "expired" },
    });
    await expect(decideAnswer(db, who, "still-live", "yes", "web")).rejects.toThrow();
    await closeTreeRequests(db, orgId, tree_id);
    await expect(decideAnswer(db, who, "two", "no", "web")).rejects.toThrow();
  });

  it("lists only starts bound to the current enrollment after lowering outsideSandbox", async () => {
    const me = await newMember();
    const { deviceId, machineId } = await machineOf(me, { approve: false });
    setFakeHostConsent(deviceId, KEY, true);
    await expect(
      access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
    ).rejects.toMatchObject({ code: "host_consent_missing" });
    const url = `/api/v1/orgs/${orgId}/devices/${deviceId}/host-decisions`;
    const list = () => me.req({ method: "GET", url });
    const [old] = (await list()).json().pending;
    const lower = consentOf({ revision: 2, outsideSandbox: false });
    expect(await inOrg(() => k.app.get(MachineConsents).record(machineId, lower))).toBe(true);
    for (const allow of [true, false]) {
      const res = await me.req({ method: "POST", url, payload: { intentId: old.intentId, allow } });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe("conflict");
    }

    // Seed same-service siblings directly so a new page request cannot supersede the old row.
    const row = await db
      .selectFrom("device_host_decisions")
      .select(["scope", "expires_at"])
      .where("id", "=", old.intentId)
      .executeTakeFirstOrThrow();
    const current = { ...(row.scope as object), ceilingRevision: lower.revision };
    const intentId = randomUUID();
    await db
      .insertInto("device_host_decisions")
      .values(
        [current, { ...current, machineId: randomUUID() }, { ...current, epoch: "epoch-2" }].map(
          (scope, i) => ({
            id: i === 0 ? intentId : randomUUID(),
            org_id: orgId,
            device_id: deviceId,
            account_id: me.accountId,
            kind: "start" as const,
            scope: JSON.stringify(scope),
            expires_at: row.expires_at,
          }),
        ),
      )
      .execute();
    const result = await list();
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ pending: [{ ...old, intentId }] });
    expect(
      await db
        .selectFrom("device_host_decisions")
        .select(["closed_at", "decision"])
        .where("id", "=", old.intentId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ closed_at: null, decision: null });

    await db
      .updateTable("device_machines")
      .set({ consent_revision: 3 })
      .where("id", "=", machineId)
      .execute();
    const unready = await list();
    expect(unready.statusCode).toBe(409);
    expect(unready.json().error.code).toBe("conflict");
  });

  it("allows a host denial but refuses approval while the provider drains", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { approve: false });
    setFakeHostConsent(deviceId, KEY, true);
    await expect(
      access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
    ).rejects.toMatchObject({ code: "host_consent_missing" });
    const url = `/api/v1/orgs/${orgId}/devices/${deviceId}/host-decisions`;
    const [{ intentId }] = (await me.req({ method: "GET", url })).json().pending;
    const id = randomUUID();
    await db
      .insertInto("device_withdrawals")
      .values({ org_id: orgId, id, scope: "org-provider", provider: "fake-dial-in" })
      .execute();
    try {
      const decide = (allow: boolean) =>
        me.req({ method: "POST", url, payload: { intentId, allow } });
      expect((await decide(true)).statusCode).toBe(409);
      const denied = await decide(false);
      expect(denied.statusCode, denied.body).toBe(201);
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    } finally {
      await db
        .deleteFrom("device_withdrawals")
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
    }
  });

  async function localStart(hostServices = true) {
    await enableExtensions(raw, orgId, "local-agents");
    const me = await newMember();
    const { deviceId, machineId } = await machineOf(me, {
      approve: false,
      hello: { consent: consentOf({ hostServices }) },
    });
    const { conversationId } = await conversationOn(me, deviceId);
    const messageId = randomUUID();
    const caller = {
      ...CALLER,
      extension: "local-agents",
      services: ["agents"],
      hostServices: ["agents"],
    };
    const scope = (member: Member) => ({
      deviceId,
      person: issuePersonHandle(
        orgId,
        member.accountId,
        deviceId,
        { call: "start", conversationId, messageId },
        accountAuthority({ accountId: member.accountId, conversationId }),
      ),
    });
    const ensure = (at = scope(me), files = echoHostServiceSpec()) =>
      access.ensureHostService(caller, at, { ...files, name: "agents" });
    const reviews = () =>
      db
        .selectFrom("device_host_decisions")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where("kind", "=", "start")
        .execute();
    return { me, deviceId, machineId, conversationId, messageId, scope, ensure, reviews };
  }

  it.each([true, false])(
    "refreshes only the owner's conversations on committed first review and decision (allow=%s)",
    async (allow) => {
      const { me, deviceId, ensure, reviews } = await localStart();
      const who = { orgId, accountId: me.accountId, deviceId };
      const intents = scoped(k.app.get(HostIntents));
      const publish = vi.spyOn(k.app.get(InvalidationHints), "publish");
      const changes = () =>
        publish.mock.calls.filter(([, hint]) => hint.kind === "conversation-state");
      const expected = [[acctTopic(me.accountId)], { kind: "conversation-state" }];

      await expect(ensure(person(me, deviceId))).rejects.toMatchObject({
        code: "host_consent_missing",
      });
      const [setup] = (await intents.list(who)).pending;
      if (!setup) throw Error("Missing setup review");
      await intents.decide(who, setup.intentId, false);
      expect(changes()).toEqual([]);

      await expect(ensure()).rejects.toMatchObject({ startReviewRequested: true });
      expect(changes()).toEqual([expected]);
      const [review] = await reviews();
      if (!review) throw Error("Missing first review");
      await expect(ensure()).rejects.toMatchObject({ code: "host_consent_missing" });
      expect(changes()).toEqual([expected]);

      const rollback = Error("rollback decision");
      await expect(
        inOrg(() =>
          k.app.get(TransactionHost).run(async () => {
            await intents.decide(who, review.id, allow);
            expect(changes()).toEqual([expected]);
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
      expect(changes()).toEqual([expected]);
      await intents.decide(who, review.id, allow);
      expect(changes()).toEqual([expected, expected]);
    },
  );

  it("signals only creation of the exact first start review, even with an unrelated setup review", async () => {
    const { me, deviceId, machineId, conversationId, messageId, scope, ensure, reviews } =
      await localStart();
    expect((await refusal(ensure(person(me, deviceId)))).code).toBe("host_consent_missing");
    expect(await reviews()).toEqual([]);
    const outbox = vi.spyOn(k.app.get(OutboxService), "add");
    const first = ensure();
    await expect(first).rejects.toMatchObject({
      code: "host_consent_missing",
      startReviewRequested: true,
    });
    await expect(first).rejects.not.toMatchObject({ details: expect.anything() });
    const rows = await reviews();
    expect(rows).toMatchObject([
      {
        device_id: deviceId,
        account_id: me.accountId,
        turn_id: messageId,
        decision: null,
        closed_at: null,
        scope: {
          service: LOCAL_SERVICE,
          machineId,
          epoch: hostCeiling.epoch,
          ceilingRevision: 1,
          digest: deviceServiceFilesDigest(echoHostServiceSpec().files),
          revisions: [0, 0],
        },
      },
    ]);
    const [row] = rows;
    if (!row) throw Error("Missing start review");
    expect(outbox).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: `ext-start-${conversationId}-1-consent-${row.id}-expiry`,
        runAt: row.expires_at,
      }),
    );
    expect((await refusal(ensure())).code).toBe("host_consent_missing");
    expect((await refusal(ensure(scope(await newMember())))).code).toBe("not_personal_device");
    // Simulate an earlier approval without a surviving device grant.
    await db
      .updateTable("device_host_decisions")
      .set({
        closed_at: new Date(),
        decision: JSON.stringify({ actor: me.accountId, allow: true }),
      })
      .where("id", "=", row.id)
      .execute();
    expect((await refusal(ensure())).code).toBe("host_consent_missing");
    expect((await refusal(ensure(scope(me), v2()))).code).toBe("host_consent_missing");
    await db
      .updateTable("device_host_decisions")
      .set({ scope: JSON.stringify({ ...(row.scope as object), machineId: randomUUID() }) })
      .where("id", "=", row.id)
      .execute();
    expect((await refusal(ensure())).code).toBe("host_consent_missing");
    expect(await reviews()).toHaveLength(1);
    expect(await placements(deviceId)).toEqual([]);
  });

  it("refuses a new review after the first message was delivered", async () => {
    const { conversationId, ensure, reviews } = await localStart();
    await db
      .updateTable("conversations")
      .set({ external_delivered_seq: "1" })
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .execute();
    expect((await refusal(ensure())).code).toBe("host_consent_missing");
    expect(await reviews()).toEqual([]);
  });

  it("refuses a new review for changed files after an unsent message claim", async () => {
    const { conversationId, messageId, deviceId, me, ensure, reviews } = await localStart();
    await approveFixture(db, orgId, deviceId, me.accountId, LOCAL_SERVICE, echoHostServiceSpec());
    await db
      .insertInto("device_host_decisions")
      .values({
        id: randomUUID(),
        org_id: orgId,
        account_id: me.accountId,
        device_id: deviceId,
        conversation_id: conversationId,
        turn_id: messageId,
        kind: "message",
        placement_id: randomUUID(),
        tree_id: randomUUID(),
        scope: "{}",
        dispatched_at: new Date(),
        closed_at: new Date(),
        decision: JSON.stringify({ outcome: "unsent", launch: true }),
      })
      .execute();
    expect((await refusal(ensure(undefined, v2()))).code).toBe("host_consent_missing");
    expect(await reviews()).toEqual([]);
  });

  it("serializes new review creation with an ordinary last-attempt drop", async () => {
    const { conversationId, ensure, reviews } = await localStart();
    const reader = k.app.get(KernelDb);
    const { attempt } = await inOrg(() =>
      k.app.get(TransactionHost).run(async () => {
        const dropped = await dropDeliveryTx(
          reader,
          k.app.get(EventLog),
          k.app.get(OutboxService),
          { orgId, conversationId, call: "start", seq: 1 },
          1,
        );
        expect(dropped).not.toBeNull();
        // Hold the drop open until the independent ensure either finishes or waits on it.
        const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() pid`.execute(reader.db);
        const [holder] = rows;
        if (!holder) throw Error("Missing drop transaction");
        let settled = false;
        const done = () => {
          settled = true;
        };
        const attempt = runOutsideTransaction(() => ensure());
        void attempt.then(done, done);
        await waitFor(
          async () => {
            if (settled) return true;
            const blocked = await sql`
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder.pid}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%conversations%'
            `.execute(raw);
            return blocked.rows.length > 0;
          },
          10000,
          "ensure waiting on drop",
        );
        return { attempt };
      }),
    );
    expect((await refusal(attempt)).code).toBe("host_consent_missing");
    expect(await reviews()).toEqual([]);
  });

  it("does not signal a start review when the machine ceiling is disabled", async () => {
    const { ensure, reviews } = await localStart(false);
    expect((await refusal(ensure())).code).toBe("host_consent_missing");
    expect(await reviews()).toEqual([]);
  });

  it("rolls back the start review without signalling when its expiry job cannot commit", async () => {
    const { ensure, reviews, conversationId } = await localStart();
    const outbox = k.app.get(OutboxService);
    const add = outbox.add.bind(outbox);
    const publish = vi.spyOn(k.app.get(InvalidationHints), "publish");
    const rollback = Error("expiry failed");
    vi.spyOn(outbox, "add").mockImplementation(async (job) => {
      const added = await add(job);
      if (job.jobId.startsWith(`ext-start-${conversationId}-1-consent-`)) throw rollback;
      return added;
    });
    await expect(ensure()).rejects.toBe(rollback);
    expect(publish).not.toHaveBeenCalledWith(expect.anything(), { kind: "conversation-state" });
    expect(await reviews()).toEqual([]);
  });

  it.each(["sdk", "malformed"])(
    "strips a start review flag supplied by an in-process device provider (%s)",
    async (kind) => {
      const me = await newMember();
      const { deviceId } = await machineOf(me);
      const fake = vi.fn(async () => {
        const refusal = new DeviceAccessError("host_consent_missing", "provider refusal", {
          startReviewRequested: true,
        });
        if (kind === "malformed") refusal.name = "ProviderError";
        throw refusal;
      });
      const sandbox = k.app.get(SandboxService);
      const dispatch = sandbox.withDeviceServices.bind(sandbox);
      vi.spyOn(sandbox, "withDeviceServices").mockImplementationOnce((ctx, admit, fn, signal) =>
        dispatch(
          ctx,
          admit,
          (h, p, sig, receipt) => fn(h, { ...p, ensureService: fake }, sig, receipt),
          signal,
        ),
      );
      const failed = access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec());
      expect((await refusal(failed)).code).toBe("host_consent_missing");
      expect(fake).toHaveBeenCalledOnce();
      await expect(failed).rejects.not.toHaveProperty("cause.startReviewRequested");
    },
  );

  it("keeps the start intent for a malformed flagged object thrown during install", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const install = vi.fn().mockRejectedValue({
      code: "host_consent_missing",
      startReviewRequested: true,
    });
    const sandbox = k.app.get(SandboxService);
    const dispatch = sandbox.withDeviceServices.bind(sandbox);
    vi.spyOn(sandbox, "withDeviceServices")
      .mockImplementationOnce(dispatch) // Let the ifRunning probe finish normally.
      .mockImplementationOnce((ctx, admit, fn, signal) =>
        dispatch(
          ctx,
          admit,
          (h, p, sig, receipt) => fn(h, { ...p, ensureService: install }, sig, receipt),
          signal,
        ),
      );
    const failed = access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec());
    expect((await refusal(failed)).code).toBe("provider_unavailable");
    expect(install).toHaveBeenCalledOnce();
    expect(await placements(deviceId)).toEqual([
      { extension: EXT, service: "echo-host", digest: null, started_at: null, stop_owed_at: null },
    ]);
    const start = await db
      .selectFrom("device_host_service_starts")
      .select("state")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    expect(start.state).toBe("waiting");
  });

  it("keeps an open file review stable across page refreshes without extending it", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { approve: false });
    setFakeHostConsent(deviceId, KEY, true);
    const request = async (args: string[] = []) => {
      await expect(
        access.ensureHostService(CALLER, person(me, deviceId), { ...echoHostServiceSpec(), args }),
      ).rejects.toMatchObject({ code: "host_consent_missing" });
    };
    const url = `/api/v1/orgs/${orgId}/devices/${deviceId}/host-decisions`;
    const list = async () => (await me.req({ method: "GET", url })).json().pending;
    const decide = (intentId: string, allow: boolean) =>
      me.req({ method: "POST", url, payload: { intentId, allow } });
    await request();
    const [first] = await list();
    await request();
    expect(await list()).toEqual([first]);
    // The file digest is unchanged but the launch arguments differ.
    await request(["changed"]);
    const [second] = await list();
    expect(second.digest).toBe(first.digest);
    expect(second.intentId).not.toBe(first.intentId);
    expect((await decide(first.intentId, true)).statusCode).toBe(409);
    await db
      .updateTable("device_host_decisions")
      .set({ expires_at: new Date(0) })
      .where("id", "=", second.intentId)
      .execute();
    await request(["changed"]);
    const [third] = await list();
    expect(third.intentId).not.toBe(second.intentId);
    expect((await decide(second.intentId, true)).statusCode).toBe(409);
    expect((await decide(third.intentId, false)).statusCode).toBe(201);
    await request(["changed"]);
    expect((await list())[0].intentId).not.toBe(third.intentId);
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("binds first start to the owner session and immutable pending files exactly once", async () => {
    const me = await newMember(),
      other = await newMember();
    const { deviceId } = await machineOf(me, { approve: false });
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    await expect(access.ensureHostService(CALLER, at, echoHostServiceSpec())).rejects.toMatchObject(
      { code: "host_consent_missing" },
    );
    const url = `/api/v1/orgs/${orgId}/devices/${deviceId}/host-decisions`;
    const list = await me.req({ method: "GET", url });
    expect(list.statusCode, list.body).toBe(200);
    const [{ intentId, digest }] = list.json().pending;
    expect(digest).toBe(deviceServiceFilesDigest(echoHostServiceSpec().files));
    await expect(
      access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
    ).rejects.toMatchObject({ code: "host_consent_missing" });
    const payload = { intentId, allow: true };
    const { token } = await apiTokensFor(db).createPersonal(me.accountId, { name: "cli" });
    expect(
      (
        await k.http.inject({
          url,
          method: "POST",
          payload,
          headers: { authorization: `Bearer ${token}` },
        })
      ).statusCode,
    ).toBe(403);
    expect((await other.req({ method: "POST", url, payload })).statusCode).toBeGreaterThanOrEqual(
      400,
    );
    expect(
      (await me.req({ method: "POST", url, payload: { ...payload, digest: "forged" } })).statusCode,
    ).toBe(400);
    expect((await me.req({ method: "POST", url, payload })).statusCode).toBe(201);
    expect((await me.req({ method: "POST", url, payload })).statusCode).toBe(409);
    await waitFor(
      async () =>
        fakeHostServiceRunning(deviceId, KEY) && (await startAudits(deviceId)).length === 1,
      10000,
      "reviewed start and audit committed",
    );
    expect(await startAudits(deviceId)).toHaveLength(1);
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
    expect((await runTool(me, conv, { text: "first", deviceId }))?.content).toContain(
      "invalid_request",
    );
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

  it.each(["probe", "install"])("logs only bounded diagnostics on %s failure", async (stage) => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const gate = k.app.get(HostServiceGate);
    const real = gate.admit.bind(gate);
    let checks = 0;
    vi.spyOn(gate, "admit").mockImplementation(async (...args) => {
      if (++checks === (stage === "probe" ? 1 : 2))
        throw new DOMException("/private/key-in-error", "TimeoutError");
      return real(...args);
    });
    const before = logs.length;
    await expect(
      access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
    ).rejects.toThrow();
    const entries = logs.slice(before).filter((row) => row.stage === `host.${stage}`);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ reason: "TRANSPORT_UNAVAILABLE" });
    expect(JSON.stringify(entries)).not.toContain("/private/key-in-error");
  });

  it.each(["first", "previous", "overlap"])(
    "clears only a proven unsent first install on final gate refusal (%s)",
    async (scenario) => {
      const me = await newMember();
      const { deviceId } = await machineOf(me);
      const at = person(me, deviceId);
      setFakeHostConsent(deviceId, KEY, true);
      const ensure = () => access.ensureHostService(CALLER, at, echoHostServiceSpec());
      if (scenario === "previous") await ensure();
      const gate = k.app.get(HostServiceGate);
      const real = gate.admit.bind(gate);
      let checks = 0;
      vi.spyOn(gate, "admit").mockImplementation(async (...args) => {
        if (++checks === 2) {
          const marker = await db
            .selectFrom("device_service_placements")
            .select("install_dispatched_at")
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .executeTakeFirstOrThrow();
          expect(marker.install_dispatched_at).toBeInstanceOf(Date);
          if (scenario === "overlap")
            await db
              .updateTable("device_service_placements")
              .set({ install_dispatched_at: sql<Date>`install_dispatched_at+interval '1 second'` })
              .where("org_id", "=", orgId)
              .where("device_id", "=", deviceId)
              .execute();
          await db
            .updateTable("device_owner_consents")
            .set({ revoked_at: new Date(), revoked_reason: "withdrawn" })
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("kind", "=", "service")
            .execute();
        }
        return real(...args);
      });
      await expect(ensure()).rejects.toMatchObject({ code: "host_consent_missing" });
      const p = await db
        .selectFrom("device_service_placements")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .executeTakeFirstOrThrow();
      expect(p.install_dispatched_at === null).toBe(scenario === "first");
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(scenario === "previous");
      if (scenario === "first") {
        await db
          .updateTable("device_service_placements")
          .set({ status: "sealed" })
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .execute();
        expect(
          await inOrg(() =>
            k.app.get(HostServiceAccess).rotate(
              {
                orgId,
                deviceId,
                extension: EXT,
                service: "echo-host",
                placementId: p.placement_id,
              },
              false,
            ),
          ),
        ).toBe(true);
      }
    },
  );

  it.each(["lost reply", "removed intent"])(
    "keeps a possible install fenced after %s",
    async (scenario) => {
      const me = await newMember();
      const { deviceId } = await machineOf(me);
      setFakeHostConsent(deviceId, KEY, true);
      const gate = k.app.get(HostServiceGate);
      const real = gate.admit.bind(gate);
      let checks = 0;
      vi.spyOn(gate, "admit").mockImplementation(async (...args) => {
        const result = await real(...args);
        if (++checks === 2) {
          if (scenario === "lost reply") throw new Error("reply lost after provider invocation");
          await db
            .deleteFrom("device_host_services")
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .execute();
        }
        return result;
      });
      await expect(
        access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
      ).rejects.toThrow();
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
      const p = await db
        .selectFrom("device_service_placements")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .executeTakeFirstOrThrow();
      expect(p.install_dispatched_at).toBeInstanceOf(Date);
      expect(p.status).toBe("installing");
      expect(await placements(deviceId)).toHaveLength(scenario === "removed intent" ? 0 : 1);
    },
  );

  it("discards a detached installation reply and admits the replacement after owner retirement", async () => {
    const me = await newMember();
    const { deviceId, machineId } = await machineOf(me);
    const at = person(me, deviceId);
    setFakeHostConsent(deviceId, KEY, true);
    const gate = k.app.get(HostServiceGate);
    const real = gate.admit.bind(gate);
    let checks = 0;
    let fresh: Machine | undefined;
    vi.spyOn(gate, "admit").mockImplementation(async (...args) => {
      const result = await real(...args);
      if (++checks === 2) {
        expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
        const issued = await inOrg(() =>
          k.app.get(DialInMachines).issue({
            orgId,
            deviceId,
            accountId: me.accountId,
            name: "replacement",
            os: "linux",
            arch: "arm64",
            programVersion: "1",
          }),
        );
        fresh = { deviceId, ...issued };
      }
      return result;
    });
    await expect(access.ensureHostService(CALLER, at, echoHostServiceSpec())).rejects.toMatchObject(
      { code: "host_service_restarting" },
    );
    expect(await placements(deviceId)).toHaveLength(0);
    if (!fresh) throw Error("No replacement enrollment");
    const newHost = randomUUID();
    setFakeHostConsent(newHost, KEY, true);
    const next = fresh;
    await connect(next, true, () => hostMachine(newHost, next.machineId, EXT));
    expect(
      await db
        .selectFrom("device_enrollment_debts")
        .select("machine_id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("service", "=", KEY)
        .execute(),
    ).toEqual([{ machine_id: machineId }]);
    const who = { orgId, deviceId, accountId: me.accountId };
    const dispatch = () =>
      inOrg(() =>
        k.app
          .get(DialInMachines)
          .dispatchGeneration({ ...who, machineId: next.machineId }, next.credential, false),
      );
    expect(await dispatch()).toBeUndefined();
    const decisions = scoped(k.app.get(OwnerDecisions));
    const { retirement } = await decisions.list(who);
    if (!retirement) throw Error("Missing detached installation");
    expect(retirement.machineId).toBe(machineId);
    await decisions.retire(who, retirement);
    const previous = await db
      .selectFrom("device_machines")
      .select("legacy_retirement")
      .where("org_id", "=", orgId)
      .where("id", "=", machineId)
      .executeTakeFirstOrThrow();
    expect(previous.legacy_retirement).toMatchObject({
      outcome: "owner_acknowledged_uncertain",
      enrollmentDebts: expect.arrayContaining([
        expect.objectContaining({ service: KEY, machine_id: machineId }),
      ]),
    });
    expect(await dispatch()).toBeDefined();
    await approveFixture(db, orgId, deviceId, me.accountId, KEY, echoHostServiceSpec());
    expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
      state: "running",
    });
    const current = await db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    expect(current).toMatchObject({ machine_id: next.machineId, generation: 2, status: "ready" });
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
      await expect(start).rejects.toMatchObject({ code: "host_service_restarting" });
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

  it("refuses a consented host service for a computer-free tool call", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const agentId = await createAgent(me.req, orgId);
    const conversationId = await createConv(me.req, orgId, agentId, "none");
    const at = { call: callIn({ agentId, conversationId }, me.accountId), deviceId };
    await expect(access.ensureHostService(CALLER, at, echoHostServiceSpec())).rejects.toMatchObject(
      { code: "no_device" },
    );
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });
  it("refuses unscoped host requests from an unattended automation", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    const at = { call: callIn(conv, me.accountId, {}, { unattended: true }), deviceId };
    const st = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    expect(st).toMatchObject({ name: "echo-host", state: "running" });
    await expect(echo(at, "nobody watching")).rejects.toMatchObject({ code: "invalid_request" });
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
            {
              person: issuePersonHandle(
                orgId,
                outsider,
                undefined,
                undefined,
                accountAuthority({ accountId: outsider, conversationId: null }),
              ),
              deviceId: theirs,
            },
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
      hello: { consent: consentOf({ hostServices: false }) },
      wrap: (h) => (body) => {
        const op = (body as { op?: unknown }).op;
        if (typeof op === "string" && op.startsWith("service.")) asked++;
        return h(body);
      },
    });
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    for (const call of [
      () => access.ensureHostService(CALLER, at, echoHostServiceSpec()),
      () => echo(at, "x"),
    ])
      expect((await refusal(call())).code).toBe("host_consent_missing");
    // refused by the kernel: nothing reached the machine, nothing was placed
    expect(asked).toBe(0);
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    expect(await placements(deviceId)).toEqual([]);
    expect(await inOrg(() => k.app.get(HostServiceGate).consent(orgId, deviceId))).toBe(false);
  });

  it("keeps owner host consent independent of platform and org public network narrowing", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me, { outsideSandbox: false });
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
      state: "running",
    });
    const admin = await superAdmin();
    const owner = await session(k, "owner");
    const url = `/api/v1/orgs/${orgId}/settings`;
    const platform = async (hosts: string[]) => {
      const response = await admin({
        method: "PUT",
        url: "/api/v1/admin/settings",
        payload: { devicesNetwork: { mode: "allowlist", hosts } },
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    const restrict = async (hosts: string[] | null) => {
      const response = await owner({
        method: "PATCH",
        url,
        payload: { deviceNetwork: hosts === null ? null : { hosts } },
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    const network = async () => {
      const response = await owner({ method: "GET", url });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().effectiveNetwork;
    };
    for (const payload of [
      { devicesOutsideSandbox: { permission: "off" } },
      { devicesProjectReach: { ceiling: "paths" } },
    ]) {
      const rejected = await admin({ method: "PUT", url: "/api/v1/admin/settings", payload });
      expect(rejected.statusCode, rejected.body).toBe(400);
    }
    const outside = await owner({ method: "PATCH", url, payload: { outsideSandbox: "off" } });
    expect(outside.statusCode, outside.body).toBe(400);
    const security = await owner({ method: "GET", url: `${url}/security` });
    expect(security.statusCode, security.body).toBe(200);
    const reach = await owner({
      method: "PATCH",
      url: `${url}/security`,
      payload: {
        expectedRevision: security.json().revision,
        projectReach: "paths",
      },
    });
    expect(reach.statusCode, reach.body).toBe(400);
    try {
      await platform(["a.example.org", "b.example.org"]);
      await restrict(["a.example.org"]);
      expect(await network()).toEqual({ mode: "allowlist", hosts: ["a.example.org"] });
      await platform([]);
      expect(await network()).toEqual({ mode: "allowlist", hosts: [] });
      expect(await placements(deviceId)).toEqual([
        expect.objectContaining({ service: "echo-host", stop_owed_at: null }),
      ]);
      expect(await inOrg(() => k.app.get(HostServiceGate).consent(orgId, deviceId))).toBe(true);
      expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
        state: "running",
      });
      await expect(echo(at, "still open")).rejects.toMatchObject({ code: "invalid_request" });
      expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    } finally {
      await platform([]);
      await restrict(null);
    }
  });

  it("ignores provider-supplied consent metadata outside the closed protocol", () => {
    expect(consentDetailsOf({ details: { reason: "disabled", digest: "spoofed" } })).toEqual({
      reason: "disabled",
    });
    expect(consentDetailsOf({ details: { reason: "prompt" } })).toBeUndefined();
  });
  it("keeps detached host debt after re-enrollment between stop dispatch and reply", async () => {
    const me = await newMember();
    const { deviceId, machineId } = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    const original = await db
      .selectFrom("device_service_placements")
      .select("placement_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    const sandbox = k.app.get(SandboxService);
    const dispatch = sandbox.withDeviceServices.bind(sandbox);
    vi.spyOn(sandbox, "withDeviceServices").mockImplementationOnce(async (...args) => {
      const result = await dispatch(...args);
      // Delay the exact provider response until the new enrollment has committed.
      const fresh = await inOrg(() =>
        k.app.get(DialInMachines).issue({
          orgId,
          deviceId,
          accountId: me.accountId,
          name: "replacement",
          os: "linux",
          arch: "arm64",
          programVersion: "1",
        }),
      );
      expect(fresh.machineId).not.toBe(machineId);
      return result;
    });
    await expect(access.stopHostService(CALLER, at, "echo-host")).rejects.toMatchObject({
      code: "host_service_restarting",
    });
    expect(
      await db
        .selectFrom("device_enrollment_debts")
        .select(["machine_id", "placement_id"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("service", "=", KEY)
        .execute(),
    ).toEqual([{ machine_id: machineId, placement_id: original.placement_id }]);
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
        if ((body as { op?: string }).op === "service.stopHost" && first) {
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
            .record(machineId, consentOf({ revision: 2, hostServices: false })),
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

  it("asks again after an upgrade changes the files", async () => {
    const me = await newMember();
    const { deviceId } = await machineOf(me);
    const at = person(me, deviceId);
    setFakeHostConsent(deviceId, KEY, true);
    const first = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    expect(first.state).toBe("running");
    // the consent was for the old files: the new ones need it again, the old process keeps running
    expect(await refusal(access.ensureHostService(CALLER, at, v2()))).toMatchObject({
      code: "host_consent_missing",
    });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    const pending = await me.req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/devices/${deviceId}/host-decisions`,
    });
    expect(pending.json().pending).toMatchObject([
      { digest: deviceServiceFilesDigest(v2().files) },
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
    const never = (await machineOf(me, { hello: { consent: consentOf({ hostServices: false }) } }))
      .deviceId;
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
    const machine = await db
      .selectFrom("device_machines")
      .select("last_seen_at")
      .where("device_id", "=", on)
      .executeTakeFirstOrThrow();
    expect(byId.get(on)?.lastSeenAt).toEqual(machine.last_seen_at?.toISOString());
    expect(byId.get(offline)?.lastSeenAt).toBeNull();
    // the machine's own switch as it last reported it; null before it reported one
    expect(byId.get(on)).toMatchObject({ hostServices: true, online: true });
    expect(byId.get(never)).toMatchObject({ hostServices: false, online: true });
    expect(byId.get(unreported)).toMatchObject({ hostServices: true, online: true });
    expect(byId.get(offline)).toMatchObject({ hostServices: null, online: false });
    for (const d of byId.values()) expect(typeof d.name).toBe("string");
    // someone outside the org has none
    expect(await access.personalDevices(CALLER, { orgId, accountId: randomUUID() })).toEqual([]);
  });

  it("personalDevices shows each host service's latest start outcome to its person only", async () => {
    const me = await newMember();
    const other = await newMember();
    // The machine's real start request (not the ifRunning probe) records what the person sees
    // while the machine is asked, before it answers
    let waiting: unknown;
    const { deviceId } = await machineOf(me, {
      wrap: (h) => async (body) => {
        const b = body as { op?: string; host?: boolean; ifRunning?: boolean };
        if (b.op === "service.ensure" && b.host === true && b.ifRunning !== true)
          waiting ??= (await startsOf())?.[0];
        return h(body);
      },
    });
    await machineOf(other);
    const at = person(me, deviceId);
    async function startsOf(caller = CALLER, accountId = me.accountId) {
      return (await access.personalDevices(caller, { orgId, accountId })).find(
        (d) => d.deviceId === deviceId,
      )?.hostServiceStarts;
    }
    expect(await startsOf()).toEqual([]);

    // The owner denies the start on the machine: waiting while the machine is asked, then denied
    setFakeHostConsent(deviceId, KEY, false);
    expect((await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()))).code).toBe(
      "host_consent_missing",
    );
    expect(waiting).toMatchObject({ service: "echo-host", state: "waiting", version: null });
    const [denied] = (await startsOf()) ?? [];
    expect(denied).toMatchObject({ service: "echo-host", state: "denied", version: null });
    expect(Date.parse(denied?.at ?? "")).toBeGreaterThanOrEqual(
      Date.parse((waiting as { at: string }).at),
    );

    // The next start replaces it
    setFakeHostConsent(deviceId, KEY, true);
    await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    const [running] = (await startsOf()) ?? [];
    expect(running).toMatchObject({ service: "echo-host", state: "running", version: null });
    // Only the revision of the started placement counts, even with a replacement pending.
    const placement = db.updateTable("device_service_placements").where("device_id", "=", deviceId);
    await placement
      .set({
        spec: sql<string>`jsonb_set(spec, '{caller,revision}', '{"version":"1.2.3","sha512":"abc"}')`,
        next_spec: JSON.stringify({ caller: { revision: { version: "2.0.0" } } }),
      })
      .execute();
    expect((await startsOf())?.[0]?.version).toBe("1.2.3");
    const sha = "e".repeat(64);
    await db
      .insertInto("extension_packages")
      .values({
        sha256: sha,
        name: EXT,
        package_name: "test-service",
        version: "1.5.0",
        size: 1,
        section: "{}",
        blob_store: "pg",
        source: "file",
        source_ref: "fixture",
        uploaded_by: null,
      })
      .execute();
    await placement
      .set({
        spec: sql<string>`jsonb_set(spec, '{caller}', ${JSON.stringify({ sha256: sha })}::jsonb)`,
      })
      .execute();
    expect((await startsOf())?.[0]?.version).toBe("1.5.0");
    await placement
      .set({
        spec: sql<string>`jsonb_set(spec, '{caller}', ${JSON.stringify({ sha256: "f".repeat(64) })}::jsonb)`,
      })
      .execute();
    expect((await startsOf())?.[0]?.version).toBeNull();
    expect(Date.parse(running?.at ?? "")).toBeGreaterThan(Date.parse(denied?.at ?? ""));

    // Only for the calling extension's own declared host services, and only to the person
    expect(await startsOf({ ...CALLER, hostServices: [] })).toEqual([]);
    await expect(startsOf({ ...CALLER, extension: "another-extension" })).rejects.toMatchObject({
      code: "capability_missing",
    });
    expect(
      (await access.personalDevices(CALLER, { orgId, accountId: other.accountId })).flatMap(
        (d) => d.hostServiceStarts,
      ),
    ).toEqual([]);

    // A confirmed stop removes it with the service's row
    await access.stopHostService(CALLER, at, "echo-host");
    expect(await placements(deviceId)).toEqual([]);
    expect(await startsOf()).toEqual([]);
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

/** Capture the live placement before revocation removes it from ordinary stop delivery. */
async function captureHostDebt(m: Machine) {
  const p = await db
    .selectFrom("device_service_placements")
    .select(["placement_id", "epoch"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", m.deviceId)
    .where("machine_id", "=", m.machineId)
    .executeTakeFirstOrThrow();
  const debts = () =>
    db
      .selectFrom("device_enrollment_debts")
      .select(["placement_id", "machine_id", "service", "epoch"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", m.deviceId)
      .execute();
  const expected = [{ ...p, machine_id: m.machineId, service: KEY }];
  return async () => {
    expect(await debts()).toEqual(expected);
    expect(await placements(m.deviceId)).toEqual([]);
    await inOrg(() =>
      k.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: m.deviceId }),
    );
    expect(await debts()).toEqual(expected);
  };
}

/**
 * Records the device's placements before a delivery that can find an owed stop.
 */
function spyOnDelivery(deviceId: string) {
  const host = k.app.get(HostServiceAccess);
  const seen: Awaited<ReturnType<typeof placements>>[] = [];
  const deliver = host.deliverOwedStops.bind(host);
  vi.spyOn(host, "deliverOwedStops").mockImplementation(async (data, emergency) => {
    if (data.deviceId === deviceId || data.deviceId === undefined) {
      const snapshot = await placements(deviceId);
      if (snapshot.some((row) => row.stop_owed_at !== null)) seen.push(snapshot);
    }
    return deliver(data, emergency);
  });
  return seen;
}

describe("owed host service stops", () => {
  it.each(["epoch before send", "epoch before receipt", "revision before receipt"] as const)(
    "ordinary dispatched host stop checks the enrollment on a change of %s",
    async (change) => {
      const sameEpoch = change === "revision before receipt";
      const beforeSend = change === "epoch before send";
      const update = async (
        machineId: string,
        epoch = sameEpoch ? hostCeiling.epoch : "epoch-2",
      ) => {
        const consent = consentOf({ epoch, revision: 2 });
        await db
          .updateTable("device_machines")
          .set({ consent: JSON.stringify(consent), consent_revision: consent.revision })
          .where("org_id", "=", orgId)
          .where("id", "=", machineId)
          .returning("id")
          .executeTakeFirstOrThrow();
      };
      let stops = 0;
      const { m } = await running({
        wrap: (h) => async (body) => {
          const reply = await h(body);
          if ((body as { op?: string }).op === "service.stopHost") {
            stops++;
            if (!beforeSend && stops === 1) await update(m.machineId);
          }
          return reply;
        },
      });
      const original = await db
        .updateTable("device_host_services")
        .set({ stop_owed_at: new Date() })
        .where("org_id", "=", orgId)
        .where("device_id", "=", m.deviceId)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (beforeSend) await update(m.machineId);
      const delivery = inOrg(() =>
        k.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: m.deviceId }),
      );
      if (sameEpoch) {
        await delivery;
        expect(await placements(m.deviceId)).toEqual([]);
      } else {
        await expect(delivery).rejects.toThrow("owed host service stop");
        expect(
          await db
            .selectFrom("device_host_services")
            .selectAll()
            .where("org_id", "=", orgId)
            .where("device_id", "=", m.deviceId)
            .execute(),
        ).toEqual([original]);
      }
      expect(stops).toBe(beforeSend ? 0 : 1);
      expect(fakeHostServiceRunning(m.deviceId, KEY)).toBe(beforeSend);
      if (!sameEpoch) {
        // Restore the original enrollment and drain only this fixture before later org-wide jobs.
        await update(m.machineId, hostCeiling.epoch);
        await inOrg(() =>
          k.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: m.deviceId }),
        );
        expect(await placements(m.deviceId)).toEqual([]);
      }
    },
  );
  it("retires an unsent sealed install without contacting an offline machine", async () => {
    const me = await newMember();
    const { deviceId, machineId } = await machineOf(me, { connect: false });
    const placementId = randomUUID();
    const spec = echoHostServiceSpec();
    const plan = hostPlan(CALLER, spec);
    await db
      .insertInto("device_service_placements")
      .values({
        org_id: orgId,
        device_id: deviceId,
        account_id: me.accountId,
        machine_id: machineId,
        epoch: hostCeiling.epoch,
        extension: EXT,
        service: spec.name,
        digest: plan.digest,
        placement_id: placementId,
        generation: 1,
        status: "sealed",
        spec: JSON.stringify(plan),
        install_dispatched_at: null,
      })
      .execute();
    const key = { orgId, deviceId, extension: EXT, service: spec.name, placementId };
    const retired = await inOrg(() => k.app.get(HostServiceAccess).rotate(key, false));
    expect(retired).toBe(true);
    const row = await db
      .selectFrom("device_service_placements")
      .select(["status", "install_dispatched_at"])
      .where("org_id", "=", orgId)
      .where("placement_id", "=", placementId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "retired", install_dispatched_at: null });
  });
  it.each(["switch", "revision"] as const)(
    "owes dependent offline person and dispatching tree stops before service retirement on %s loss",
    async (loss) => {
      const me = await newMember();
      const { deviceId, machineId } = await machineOf(me, { connect: false });
      const placement = randomUUID();
      const base = {
        machine_id: machineId,
        epoch: hostCeiling.epoch,
        org_id: orgId,
        device_id: deviceId,
        account_id: me.accountId,
        instance_id: deviceId,
        service: LOCAL_SERVICE,
        placement_id: placement,
        required_scope: JSON.stringify({ initiator: "person" }),
      };
      const trees = (["running", "dispatching", "running"] as const).map((status, i) => ({
        ...base,
        id: randomUUID(),
        tree_id: randomUUID(),
        status,
        placement_id: i === 2 ? randomUUID() : placement,
      }));
      const rollback = Error("test rollback");
      await expect(
        inOrg(() =>
          k.app.get(TransactionHost).run(async () => {
            const tx = k.app.get(KernelDb).db;
            const outbox = k.app.get(OutboxService);
            await tx
              .insertInto("device_host_services")
              .values({
                org_id: orgId,
                device_id: deviceId,
                extension: "local-agents",
                service: "agents",
                placement_id: placement,
              })
              .execute();
            await tx.insertInto("device_work_bindings").values(trees).execute();
            await tx
              .insertInto("device_host_decisions")
              .values(
                trees.map((t) => ({
                  org_id: orgId,
                  device_id: deviceId,
                  account_id: me.accountId,
                  id: t.id,
                  kind: "request" as const,
                  scope: "{}",
                  placement_id: t.placement_id,
                  tree_id: t.tree_id,
                })),
              )
              .execute();
            if (loss === "switch")
              await oweHostServicesStop(
                tx,
                outbox,
                { orgId, extension: "local-agents" },
                "fixture switch",
              );
            else
              await oweHostServicesStopOfExtension(
                tx,
                outbox,
                null,
                "local-agents",
                "fixture grant",
                ["agents"],
              );
            for (const tree of trees) {
              const matching = tree.placement_id === placement;
              const row = await tx
                .selectFrom("device_work_bindings")
                .select(["status", "stop_reason"])
                .where("org_id", "=", orgId)
                .where("id", "=", tree.id)
                .executeTakeFirstOrThrow();
              expect(row).toEqual(
                matching
                  ? { status: "stopping", stop_reason: "service_withdrawn" }
                  : { status: "running", stop_reason: null },
              );
              const request = await tx
                .selectFrom("device_host_decisions")
                .select("closed_at")
                .where("org_id", "=", orgId)
                .where("id", "=", tree.id)
                .executeTakeFirstOrThrow();
              expect(request.closed_at !== null).toBe(matching);
              const job = await tx
                .selectFrom("outbox")
                .select("data")
                .where("org_id", "=", orgId)
                .where("job_id", "=", `device-grant-stop-${tree.id}-1`)
                .executeTakeFirst();
              if (matching)
                expect(job?.data).toMatchObject({
                  kind: "stop",
                  id: tree.id,
                  revision: 1,
                  deviceId,
                });
              else expect(job).toBeUndefined();
            }
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
      expect(await placements(deviceId)).toEqual([]);
    },
  );

  it("keeps the original fenced debt when a deleted offline machine cannot prove a stop", async () => {
    const { me, m, machine } = await running();
    await machine.close();
    await db
      .updateTable("device_machines")
      .set({ legacy_settlement_fence: randomUUID(), legacy_settlement_boot_id: "prior" })
      .where("id", "=", m.machineId)
      .execute();
    await db
      .updateTable("device_host_services")
      .set({ placement_id: null, stop_owed_at: new Date() })
      .where("org_id", "=", orgId)
      .where("device_id", "=", m.deviceId)
      .execute();
    const res = await me.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${m.deviceId}`,
    });
    expect(res.statusCode, res.body).toBe(202);
    const before = await placements(m.deviceId);
    expect(before).toEqual([expect.objectContaining({ stop_owed_at: expect.any(Date) })]);
    await inOrg(() =>
      k.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: m.deviceId }),
    );
    expect(await placements(m.deviceId)).toEqual(before);
  });
  /** The private exact stop every owed or retiring stop goes through. */
  type StopSpy = { stopExact(k: unknown, use: SandboxUseContext): Promise<void> };
  it("delivers owed stops as the worker, never the owner", async () => {
    const { me, m } = await running();
    // the stops this delivery makes (a background start retry may use the device meanwhile)
    const uses = vi.spyOn(k.app.get(HostServiceAccess) as never as StopSpy, "stopExact");
    try {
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
      await inOrg(() =>
        k.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: m.deviceId }),
      );
      // this device's stops (the org's other devices from earlier tests may be owed stops too)
      const mine = uses.mock.calls.filter(([, use]) => use.deviceId === m.deviceId);
      expect(mine.length).toBeGreaterThan(0);
      // the owner stays the actor (attribution); the authority is the kernel's own
      for (const [, use] of mine) {
        expect(use.actor.accountId).toBe(me.accountId);
        expect(use.authority).toBe(WORKER_AUTHORITY);
      }
    } finally {
      uses.mockRestore();
    }
  });
  it("retires a sealed placement as the worker", async () => {
    const { m } = await running();
    const p = await db
      .selectFrom("device_service_placements")
      .select(["extension", "service", "placement_id"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", m.deviceId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("device_service_placements")
      .set({ status: "sealed" })
      .where("org_id", "=", orgId)
      .where("placement_id", "=", p.placement_id)
      .execute();
    const uses = vi.spyOn(k.app.get(HostServiceAccess) as never as StopSpy, "stopExact");
    try {
      const key = {
        orgId,
        deviceId: m.deviceId,
        extension: p.extension,
        service: p.service,
        placementId: p.placement_id,
      };
      expect(await inOrg(() => k.app.get(HostPlacements).retire(key))).toBe(true);
      expect(uses).toHaveBeenCalled();
      for (const [, use] of uses.mock.calls) expect(use.authority).toBe(WORKER_AUTHORITY);
    } finally {
      uses.mockRestore();
    }
  });
  it("a machine that stays connected gets a stop whose delivery job ran out of retries", async () => {
    let failing = true;
    let stopsTried = 0;
    const { m } = await running({
      wrap: (h) => async (body) => {
        if ((body as { op?: string }).op === "service.stopHost") {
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
    expect(vi.mocked(k.app.get(HostServiceAccess).deliverOwedStops)).toHaveBeenCalledWith(
      {
        extension: EXT,
      },
      k.app.get(ProviderEmergencyStop),
    );
  });

  it("deleting a device closes the machine and preserves the original host debt", async () => {
    const { me, m, machine } = await running();
    const expectDebtPreserved = await captureHostDebt(m);
    const res = await me.req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${m.deviceId}`,
    });
    expect(res.statusCode, res.body).toBe(202);
    expect((await machine.closed).reason).toMatch(/deleted/);
    await expectDebtPreserved();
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
    await inOrg(() =>
      k.app.get(HostServiceAccess).deliverOwedStops({ orgId, deviceId: m.deviceId }),
    );
    expect(await placements(m.deviceId)).toEqual([
      expect.objectContaining({ stop_owed_at: expect.any(Date) }),
    ]);
  });

  it("disabling the account revokes the live socket and owes its host service stop", async () => {
    const { me, m, machine } = await running();
    const expectDebtPreserved = await captureHostDebt(m);
    // An unrelated stop job can scan this placement before account disable commits.
    await inOrg(() => k.app.get(HostServiceAccess).deliverOwedStops({ orgId }));
    const res = await (await superAdmin())({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${me.accountId}`,
      payload: { status: "disabled" },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await machine.closed).toEqual({ code: 4003, reason: "the machine was disconnected" });
    await expectDebtPreserved();
  });

  it("disabling the account keeps the stop owed while the machine is away", async () => {
    const { me, m, machine } = await running();
    const expectDebtPreserved = await captureHostDebt(m);
    await machine.close();
    open.pop();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
      15_000,
      "machine released",
    );
    const res = await (await superAdmin())({
      method: "PATCH",
      url: `/api/v1/admin/accounts/${me.accountId}`,
      payload: { status: "disabled" },
    });
    expect(res.statusCode, res.body).toBe(200);
    await expectDebtPreserved();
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
