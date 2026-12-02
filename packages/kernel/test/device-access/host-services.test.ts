import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  DeviceAccessError,
  type DevicePersonScope,
  type DeviceServiceSpec,
  deviceServiceFilesDigest,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import {
  FakeDialInMachine,
  fakeHostServiceHandler,
  fakeHostServiceRunning,
  setFakeHostConsent,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  type DeviceAccessCaller,
  DeviceAccessService,
} from "../../src/device-access/device-access.service.js";
import { HOST_NOT_OWNER_TEXT } from "../../src/device-access/host-services.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { CommandReviewService } from "../../src/sandbox/review/review.service.js";
import { attachCallScope } from "../../src/tools/call-scope.js";
import { echoHostServiceSpec } from "../fixtures/extensions/fake-device-access/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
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
const ALLOW_TEXT = `Allow it on the machine: capybara-device services allow ${KEY}`;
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
        extensions: [MODEL_FAKE, FAKE_DEVICE_ACCESS],
        devices: { dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 } },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  access = k.app.get(DeviceAccessService);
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

/**
 * A `fake-dial-in` device of `member`'s, with its machine connected (unless `connect: false`):
 * the machine's hello says whether its owner allows running outside the sandbox.
 */
async function machineOf(
  member: Member,
  opts: { outsideSandbox?: boolean; connect?: boolean } = {},
): Promise<string> {
  const device = await k.app.get(TransactionHost).run(async () => {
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
    return { deviceId, ...issued };
  });
  if (opts.connect === false) return device.deviceId;
  const machine = await FakeDialInMachine.connect({
    url: wsUrl,
    credential: device.credential,
    hello: { revision: "r1", outsideSandbox: opts.outsideSandbox ?? true },
  });
  open.push(machine);
  machine.onRequest(fakeHostServiceHandler(device.deviceId, EXT));
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(device.deviceId))) !== null,
    10_000,
    "lease held",
  );
  // the provider stored the hello's report: the device's support is known
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("devices")
          .select("report")
          .where("id", "=", device.deviceId)
          .executeTakeFirst()
      )?.report != null,
    10_000,
    "report stored",
  );
  return device.deviceId;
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
  return call;
}

const person = (member: Member, deviceId: string): DevicePersonScope => ({
  orgId,
  accountId: member.accountId,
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

const echo = (at: ToolCallContext | DevicePersonScope, text: string) =>
  access
    .hostRequest(CALLER, at, {
      service: "echo-host",
      body: new TextEncoder().encode(text),
      timeoutMs: 10_000,
    })
    .then((b) => new TextDecoder().decode(b));

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

/** The same echo service on other files (an upgraded extension). */
const v2 = (): DeviceServiceSpec => {
  const v1 = echoHostServiceSpec();
  const script = new TextDecoder().decode(v1.files["echo.mjs"]);
  return { ...v1, files: { "echo.mjs": new TextEncoder().encode(`${script}\n// v2\n`) } };
};

describe("host device services", () => {
  it("starts a host service from a tool call of the owner, without a command review record", async () => {
    const review = vi.spyOn(k.app.get(CommandReviewService), "review");
    const me = await newMember();
    const deviceId = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    await postMessage(
      me.req,
      orgId,
      conv.conversationId,
      `tool:${HOST_ECHO_TOOL}:${JSON.stringify({ text: "hello host" })}`,
    );
    await waitForTerminal(db, conv.conversationId, 1, 30_000);
    const [r] = ofType(await eventsOf(db, conv.conversationId), "tool_result").map(
      (e) => e.payload,
    );
    expect(r?.isError).not.toBe(true);
    expect(r?.content).toBe("hello host");
    // no command review ran, and none is recorded on the call
    expect(review).not.toHaveBeenCalled();
    expect(r?.review).toBeUndefined();
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    const audits = await startAudits(deviceId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_account_id: me.accountId, org_id: orgId });
    expect(audits[0]?.detail).toMatchObject({
      deviceId,
      extension: EXT,
      service: "echo-host",
      digest: deviceServiceFilesDigest(echoHostServiceSpec().files),
    });
    expect(
      await db
        .selectFrom("audit_events")
        .select("id")
        .where("action", "=", "device.service_started")
        .where("target", "=", deviceId)
        .execute(),
    ).toEqual([]);
  });

  it("starts a host service from a page action with a person scope", async () => {
    const me = await newMember();
    const deviceId = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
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

  it("runs for an unattended automation", async () => {
    const me = await newMember();
    const deviceId = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    const call = callIn(conv, me.accountId, {}, { unattended: true });
    const st = await access.ensureHostService(CALLER, call, echoHostServiceSpec());
    expect(st).toMatchObject({ name: "echo-host", state: "running" });
    expect(await echo(call, "nobody watching")).toBe("nobody watching");
  });

  it("refuses a group-thread member who is not the owner", async () => {
    const me = await newMember();
    const other = await newMember();
    const deviceId = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const conv = await conversationOn(me, deviceId);
    // a run another member triggered in the owner's conversation
    const call = callIn(conv, me.accountId, { accountId: other.accountId });
    expect(await refusal(access.ensureHostService(CALLER, call, echoHostServiceSpec()))).toEqual({
      code: "not_owner",
      message: HOST_NOT_OWNER_TEXT,
    });
    expect(await refusal(echo(call, "x"))).toMatchObject({ code: "not_owner" });
    // the call's word is not enough: the conversation must be the trigger account's own
    const forged = callIn(conv, me.accountId, {
      accountId: other.accountId,
      ownerAccountId: other.accountId,
    });
    expect(await refusal(access.ensureHostService(CALLER, forged, echoHostServiceSpec()))).toEqual({
      code: "not_owner",
      message: HOST_NOT_OWNER_TEXT,
    });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    expect(await startAudits(deviceId)).toEqual([]);
  });

  it("refuses a shared or another person's device", async () => {
    const me = await newMember();
    const other = await newMember();
    const theirs = await machineOf(other);
    setFakeHostConsent(theirs, KEY, true);
    // a person scope naming another person's device
    expect(
      (await refusal(access.ensureHostService(CALLER, person(me, theirs), echoHostServiceSpec())))
        .code,
    ).toBe("not_personal_device");
    // the owner's conversation bound to a device that is not theirs
    const conv = await conversationOn(me, theirs);
    expect(
      (
        await refusal(
          access.ensureHostService(CALLER, callIn(conv, me.accountId), echoHostServiceSpec()),
        )
      ).code,
    ).toBe("not_personal_device");
    // a person scope of someone outside the org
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
            { orgId, accountId: outsider, deviceId: theirs },
            echoHostServiceSpec(),
          ),
        )
      ).code,
    ).toBe("not_personal_device");
    expect(fakeHostServiceRunning(theirs, KEY)).toBe(false);
  });

  it("refuses when outside-sandbox work is off", async () => {
    const me = await newMember();
    // the machine's owner keeps running outside the sandbox off
    const deviceId = await machineOf(me, { outsideSandbox: false });
    setFakeHostConsent(deviceId, KEY, true);
    const r = await refusal(
      access.ensureHostService(CALLER, person(me, deviceId), echoHostServiceSpec()),
    );
    expect(r.code).toBe("host_gate_closed");
    expect(r.message).toMatch(/outside the sandbox/);
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
  });

  it("refuses an undeclared service or a spec that is not a host spec", async () => {
    const me = await newMember();
    const deviceId = await machineOf(me);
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

  it("reports host_consent_missing with the allow command, and starts after consent", async () => {
    const me = await newMember();
    const deviceId = await machineOf(me);
    const at = person(me, deviceId);
    expect(await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()))).toEqual({
      code: "host_consent_missing",
      message: ALLOW_TEXT,
    });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    // the owner runs the command on the machine: it allows the files the start asked for
    setFakeHostConsent(deviceId, KEY, true);
    expect(await access.ensureHostService(CALLER, at, echoHostServiceSpec())).toMatchObject({
      name: "echo-host",
      state: "running",
    });
    expect(await echo(at, "allowed")).toBe("allowed");
  });

  it("asks again after an upgrade changes the files", async () => {
    const me = await newMember();
    const deviceId = await machineOf(me);
    const at = person(me, deviceId);
    await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()));
    setFakeHostConsent(deviceId, KEY, true);
    const first = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    expect(first.state).toBe("running");
    // the consent was for the old files: the new ones need it again, the old process keeps running
    expect(await refusal(access.ensureHostService(CALLER, at, v2()))).toEqual({
      code: "host_consent_missing",
      message: ALLOW_TEXT,
    });
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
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
    const deviceId = await machineOf(me);
    setFakeHostConsent(deviceId, KEY, true);
    const at = person(me, deviceId);
    await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(true);
    const configs = k.app.get(OrgExtensionConfigs);
    await configs.put(orgId, EXT, { enabled: false }, ownerId);
    try {
      await waitFor(
        async () => !fakeHostServiceRunning(deviceId, KEY),
        30_000,
        "host service stopped",
      );
      // further calls are refused
      expect((await refusal(echo(at, "x"))).code).toBe("capability_missing");
      expect(
        (await refusal(access.ensureHostService(CALLER, at, echoHostServiceSpec()))).code,
      ).toBe("capability_missing");
    } finally {
      await configs.put(orgId, EXT, { enabled: true }, ownerId);
    }
  });

  it("writes device.host_service.started once per process", async () => {
    const me = await newMember();
    const deviceId = await machineOf(me);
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
    // stopped and started again: a new process, a new row
    await access.stopHostService(CALLER, at, "echo-host");
    expect(fakeHostServiceRunning(deviceId, KEY)).toBe(false);
    // the fake's start times are milliseconds: the next start must not share one
    await new Promise((r) => setImmediate(r));
    const d = await access.ensureHostService(CALLER, at, echoHostServiceSpec());
    const audits = await startAudits(deviceId);
    expect(audits).toHaveLength(2);
    expect(audits.map((x) => (x.detail as { startedAt: string }).startedAt)).toEqual([
      a.startedAt,
      d.startedAt,
    ]);
  });

  it("personalDevices lists only the person's personal devices with readiness", async () => {
    const me = await newMember();
    const other = await newMember();
    const ready = await machineOf(me);
    const closed = await machineOf(me, { outsideSandbox: false });
    const offline = await machineOf(me, { connect: false });
    await machineOf(other);
    // a machine's own outside-sandbox setting is known once its device has run
    setFakeHostConsent(ready, KEY, true);
    await access.ensureHostService(CALLER, person(me, ready), echoHostServiceSpec());
    expect(
      (await refusal(access.ensureHostService(CALLER, person(me, closed), echoHostServiceSpec())))
        .code,
    ).toBe("host_gate_closed");
    const list = await access.personalDevices(CALLER, { orgId, accountId: me.accountId });
    const byId = new Map(list.map((d) => [d.deviceId, d]));
    expect([...byId.keys()].sort()).toEqual([ready, closed, offline].sort());
    expect(byId.get(ready)).toMatchObject({
      online: true,
      hostServices: true,
      outsideSandbox: true,
    });
    expect(byId.get(closed)).toMatchObject({
      online: true,
      hostServices: true,
      outsideSandbox: false,
    });
    expect(byId.get(offline)).toMatchObject({ online: false });
    for (const d of list) expect(typeof d.name).toBe("string");
    // someone outside the org has none
    expect(await access.personalDevices(CALLER, { orgId, accountId: randomUUID() })).toEqual([]);
  });
});
