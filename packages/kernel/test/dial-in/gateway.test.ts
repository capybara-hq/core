import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { connect as tcpConnect } from "node:net";
import {
  type DebtChallenge,
  type DebtEvidence,
  DeviceOfflineError,
  debtProofBytes,
  decodeDialInStreamData,
  decodeLocalObservationKernelFrame,
  encodeDialInStreamData,
  encodeLocalObservationMachineFrame,
  parseDialInKernelFrame,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  FAKE_DIAL_IN_PROTOCOL,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as bindings from "../../src/conversations/external/local-observation-bindings.js";
import { EXTENSION_RLS_PREDICATE } from "../../src/db/extension-rls-predicate.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DialInAccess } from "../../src/dial-in/access.js";
import { DeviceConnection } from "../../src/dial-in/gateway/connection.js";
import { DialInGateway } from "../../src/dial-in/gateway.js";
import {
  deviceLeaseKey,
  deviceReqTopic,
  deviceResKey,
  deviceResTopic,
  deviceRevokedTopic,
  deviceTakenKey,
  deviceTakeoverTopic,
} from "../../src/dial-in/keys.js";
import { MachineConsents } from "../../src/dial-in/machine-consent.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import * as authority from "../../src/dial-in/observation-authority.js";
import { observationKeys } from "../../src/dial-in/observation-generation.js";
import { ObservationReceipts } from "../../src/dial-in/observation-receipts.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { deviceJson } from "../../src/extensions/isolated/codecs/device-controls.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { currentScope, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { credentialRedisKey } from "../../src/infra/throttler/credential-throttler.js";
import { NAMED_THROTTLERS } from "../../src/infra/throttler/named-throttlers.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { DeviceProgramRestartedError } from "../../src/sandbox/request-not-sent.js";
import { legacyDbFor } from "../helpers/conversations.js";
import {
  EnvelopeMachine,
  helloEnvelope,
  type KernelReq,
  refusal,
} from "../helpers/dial-in-machine.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableExtensions,
  gate,
  PW,
  runConfig,
  session,
  sleep,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { permit, sessionEcho, sessionRequest } from "./session-read-request.js";

/**
 * The gateway holds the WebSocket connections of dial-in machines (device provider spec §5): the
 * credential and protocol are checked before the upgrade, the connection claims the device's
 * lease after `hello`, and relayed requests reach the socket and come back. Driven with the
 * `fake-dial-in` fixture provider: request and response bodies are opaque to the kernel.
 */

const MAX_FRAME_BYTES = 64 * 1024;
const EXEC_RESULT = { exitCode: 0, stdout: "hi\n", stderr: "", truncated: false, timedOut: false };
const LIMITS = {
  cpu: 1,
  memoryMb: 512,
  diskMb: 1024,
  network: { kind: "allowlist" as const, hosts: [] },
};
/** An exec request body: the command under an admitted scope on `deviceId`. */
const execBody = (deviceId: string) => ({ op: "exec", args: execArgs(deviceId) });
const execArgs = (deviceId: string) => ({
  scope: {
    operationId: "op-1",
    admitBeforeMs: Date.now() + 60_000,
    deviceId,
    rootConversationId: "c",
    profileRevision: 1,
    ceilingRevision: "r",
    profile: "approve-for-me",
    actor: { accountId: "a", conversationId: "c" },
    tag: "t1",
    filesystem: { kind: "scoped", projectRoot: "/work", writeRoots: ["/work"] },
    network: { kind: "none" },
  },
  command: "echo hi",
  timeoutMs: 1000,
  maxOutputBytes: 1000,
  limits: LIMITS,
});

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let machines: DialInMachines;
let devices: DevicesService;
let relay: DialInRelay;
let txHost: TransactionHost;
let ownerId: string;
let orgId: string;
let url: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;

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
        devices: {
          dialIn: { reconnectGraceSeconds: 5, leaseTtlMs: 6000, maxFrameBytes: MAX_FRAME_BYTES },
        },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  machines = k.app.get(DialInMachines);
  devices = k.app.get(DevicesService);
  relay = k.app.get(DialInRelay);
  txHost = k.app.get(TransactionHost);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrg(await session(k, "owner"));
  await enableExtensions(raw, orgId, "fake-dial-in");
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
  url = `ws://127.0.0.1:${k.port}/device/connect`;
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** A member's `fake-dial-in` device with a signed-in machine: the ids and the credential. */
async function connected() {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (await accountsFor(db).createLocal({ login, password: PW, displayName: login }))
    .id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  const m = await withOrgScope(orgId, () =>
    txHost.run(async () => {
      const { id: deviceId } = await devices.createDialIn(orgId, accountId, "fake-dial-in", "Box");
      const issued = await machines.issue({
        orgId,
        deviceId,
        accountId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...issued };
    }),
  );
  return { accountId, ...m };
}

/**
 * Sends `GET path` with `Connection: connection` and `Upgrade: protocol` over raw TCP; resolves
 * what came back and whether the server closed the socket (within 3 s).
 */
function rawUpgrade(
  path: string,
  protocol: string,
  connection = "Upgrade",
): Promise<{ data: string; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = tcpConnect(k.port as number, "127.0.0.1");
    let data = "";
    const timer = setTimeout(() => {
      sock.destroy();
      resolve({ data, closed: false });
    }, 3000);
    sock.on("data", (c) => {
      data += c.toString("utf8");
    });
    sock.on("close", () => {
      clearTimeout(timer);
      resolve({ data, closed: true });
    });
    sock.on("error", reject);
    sock.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: ${connection}\r\n` +
        `Upgrade: ${protocol}\r\n` +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
  });
}

/** The lease token once the device's connection is ready (its capacity published after `ready`). */
const held = async (deviceId: string) => {
  const token = await waitFor(() => redis.get(deviceLeaseKey(deviceId)), 10_000, "lease held");
  await waitFor(() => relay.connection(deviceId).catch(() => null), 10_000, "connection ready");
  return token;
};
const codeOf = (body: string) => (JSON.parse(body) as { error: { code: string } }).error.code;

describe("protocol 10 admission", () => {
  const prior = randomUUID();
  const consent = { epoch: "original", revision: 1, hostServices: true, outsideSandbox: true };
  const body = {
    roots: { workspace: "/w", skills: "/s", tmp: "/t" },
    sessionIsolation: false,
    consent,
  };
  async function fixture(plugin = "fake-dial-in", binaryStreamData = false) {
    const m = await connected();
    const gw = k.app.get(DialInGateway);
    const onHello = vi.fn(async () => ({ ok: true as const }));
    const onFrame = vi.fn(async () => {});
    const handler = vi.spyOn(gw.handlers, "forDevice").mockResolvedValue({
      plugin,
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      handler: { onHello, onFrame },
    });
    const sockets: WebSocket[] = [];
    async function dial(
      hello: unknown = body,
      autoPong = true,
      bootId: string | null = prior,
      containment?: "cgroup" | "process-group",
      debt?: { debtCommitment?: string; debtOrigins?: string[]; os?: "darwin" },
      credential = m.credential,
    ) {
      const ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${credential}`,
          "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
        },
        autoPong,
      });
      sockets.push(ws);
      const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      const frame = () =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const ended = (code: number) => reject(new Error(`Closed before frame: ${code}`));
          ws.once("close", ended);
          ws.once("message", (data) => {
            ws.off("close", ended);
            resolve(JSON.parse(data.toString()));
          });
        });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const envelope = helloEnvelope({ bootId: bootId ?? undefined });
      if (binaryStreamData)
        envelope.transport = { ...(envelope.transport as object), binaryStreamData: true };
      ws.send(
        JSON.stringify({
          ...envelope,
          program: { ...(envelope.program as object), containment, ...debt },
          protocol: DEVICE_DIAL_IN_PROTOCOL,
          body: hello,
        }),
      );
      return { ws, closed, frame };
    }
    const fence = randomUUID();
    const hostId = randomUUID();
    async function quarantine(operationId = hostId) {
      await sql`insert into capybara.sandbox_operation_intents
        (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,epochs,provider,provider_version,
         deadline,retain_until,state,execution_id,revoke_acknowledged,outcome_unknown,legacy,legacy_method,tag,rules)
        values (${operationId},${orgId},${m.accountId},${m.deviceId},0,'exec','input','{}','fake-dial-in','1',
          now(),now()+interval '1 day','revoked','execution',false,true,true,'exec',${operationId},'{}')`.execute(
        raw,
      );
      await db
        .updateTable("device_machines")
        .set({ legacy_settlement_fence: fence, legacy_settlement_boot_id: prior })
        .where("id", "=", m.machineId)
        .execute();
    }
    async function addHosts(privateOnly = false) {
      if (!privateOnly)
        await db
          .insertInto("device_host_services")
          .values({
            org_id: orgId,
            device_id: m.deviceId,
            extension: "agents",
            service: "test",
            stop_owed_at: new Date(),
          })
          .execute();
      await db
        .insertInto("device_private_hosts")
        .values({
          id: hostId,
          org_id: orgId,
          device_id: m.deviceId,
          granted_by: m.accountId,
          host: "internal.test",
          kill_tags: ["old-tag"],
          revoked_at: new Date(),
        })
        .execute();
    }
    async function debt(acknowledged?: boolean) {
      const row = await db
        .selectFrom("device_machines")
        .select(["legacy_settlement_fence", "legacy_settlement_boot_id"])
        .where("id", "=", m.machineId)
        .executeTakeFirstOrThrow();
      const host = await db
        .selectFrom("device_private_hosts")
        .select("kill_acked_at")
        .where("id", "=", hostId)
        .executeTakeFirst();
      const services = await db
        .selectFrom("device_host_services")
        .select("service")
        .where("device_id", "=", m.deviceId)
        .execute();
      const operation = await db
        .selectFrom("sandbox_operation_intents")
        .select(["state", "outcome_unknown", "revoke_acknowledged"])
        .where("operation_id", "=", hostId)
        .executeTakeFirstOrThrow();
      expect(operation).toEqual({
        state: "revoked",
        outcome_unknown: true,
        revoke_acknowledged: acknowledged ?? row.legacy_settlement_fence === null,
      });
      return [
        row.legacy_settlement_fence,
        row.legacy_settlement_boot_id,
        host?.kill_acked_at ?? null,
        services.length,
      ];
    }
    return {
      ...m,
      gw,
      onHello,
      onFrame,
      dial,
      quarantine,
      addHosts,
      hostId,
      debt,
      fence,
      cleanup: () => {
        handler.mockRestore();
        for (const ws of sockets) ws.terminate();
      },
    };
  }
  it("never negotiates restart on the connection that establishes the original pin", async () => {
    const f = await fixture("device-local");
    const resume = vi.spyOn(f.gw, "resumeRestart");
    try {
      const c = await f.dial(
        { ...body, features: ["hostServices", "localRestartV1Placement"] },
        true,
        prior,
        undefined,
        { os: "darwin", debtCommitment: "a".repeat(64) },
      );
      const ready = await c.frame();
      expect(ready.type).toBe("ready");
      expect(ready).not.toHaveProperty("localRestartV1");
      expect(resume).not.toHaveBeenCalled();
    } finally {
      resume.mockRestore();
      f.cleanup();
    }
  });
  it("negotiates only a returning Mac with an available matching original pin", async () => {
    const f = await fixture("device-local");
    const resume = vi.spyOn(f.gw, "resumeRestart");
    const offered = {
      ...body,
      features: ["hostServices", "localObservationV1", "localRestartV1Placement"],
    };
    const pin = settlementKeys().debtCommitment;
    const lookup = vi.spyOn(f.gw, "hasRestartPin");
    async function dial(hello: unknown, debtCommitment = pin, boot = prior) {
      const c = await f.dial(hello, true, boot, undefined, { os: "darwin", debtCommitment });
      const ready = await c.frame();
      expect(ready.type).toBe("ready");
      return { ...c, ready };
    }
    try {
      for (const hello of [
        body,
        { ...body, features: ["hostServices", "localRestartV1"] },
        { ...body, features: ["hostServices", "localObservationV1"] },
      ]) {
        const legacy = await dial(hello);
        expect(legacy.ready).not.toHaveProperty("localRestartV1");
        legacy.ws.close();
        await legacy.closed;
      }
      expect(resume).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockRejectedValueOnce(Error("lookup unavailable"));
      const degraded = await dial(offered);
      expect(degraded.ready.localObservationV1).toBe(true);
      expect(degraded.ready).not.toHaveProperty("localRestartV1");
      degraded.ws.close();
      await degraded.closed;
      const current = await dial(offered);
      expect(current.ready).toMatchObject({
        localObservationV1: true,
        localRestartV1: true,
        machineId: f.machineId,
      });
      expect(resume).toHaveBeenCalledOnce();
      const channel = resume.mock.calls[0]?.[0];
      expect(channel?.link.connectionId).toBe(current.ready.connectionId);
      expect(await channel?.link.current()).toBe(true);
      current.ws.close();
      await current.closed;
      const boot = randomUUID();
      const rebooted = await dial(offered, pin, boot);
      expect(rebooted.ready.localRestartV1).toBe(true);
      expect(resume.mock.calls[1]?.[0].link).toMatchObject({
        bootId: boot,
        connectionId: rebooted.ready.connectionId,
        machineId: f.machineId,
      });
      expect(channel?.live()).toBe(false);
      rebooted.ws.close();
      await rebooted.closed;
      for (const key of [settlementKeys().debtCommitment, pin]) {
        const next = await dial(offered, key, boot);
        expect(next.ready.localObservationV1).toBe(true);
        expect(next.ready).not.toHaveProperty("localRestartV1");
        expect(channel?.live()).toBe(false);
        next.ws.close();
        await next.closed;
      }
      expect(resume).toHaveBeenCalledTimes(2);
    } finally {
      lookup.mockRestore();
      resume.mockRestore();
      f.cleanup();
    }
  });
  it("accepts private registration but refuses unsolicited results on the negotiated lane", async () => {
    const f = await fixture("device-local");
    const welcome = vi.spyOn(DeviceConnection.prototype, "welcome");
    const store = vi.spyOn(DeviceConnection.prototype, "store");
    try {
      const c = await f.dial({ ...body, features: ["hostServices", "localSessionReadV1"] });
      const ready = await c.frame();
      expect(ready).toMatchObject({ type: "ready", localSessionReadV1: true });
      expect(ready).not.toHaveProperty("localObservationV1");
      const ids = {
        placementId: randomUUID(),
        launchId: randomUUID(),
        readConnectionId: randomUUID(),
      };
      c.ws.send(
        JSON.stringify({
          type: "local-session-read",
          body: { ...ids, kind: "ready", digest: `sha256:${"a".repeat(64)}` },
        }),
      );
      const pong = new Promise<void>((resolve) => c.ws.once("pong", () => resolve()));
      c.ws.ping();
      expect(await Promise.race([pong.then(() => true), c.closed.then(() => false)])).toBe(true);
      const conn = welcome.mock.contexts.find(
        (c): c is DeviceConnection =>
          c instanceof DeviceConnection && c.connectionId === ready.connectionId,
      );
      const hint = conn?.sessionReads?.snapshot();
      expect(hint?.ready).toMatchObject(ids);
      expect(await hint?.current()).toBe(true);
      if (!hint || !conn) throw Error("Missing registration");
      const request = sessionRequest(hint.ready, conn.identity);
      const readFrame = c.frame();
      const read = hint.read(request, permit());
      const outbound = parseDialInKernelFrame(JSON.stringify(await readFrame), MAX_FRAME_BYTES);
      expect(outbound).toEqual({
        type: "local-session-read",
        body: { ...request, remainingMs: expect.any(Number) },
      });
      const echo = sessionEcho(request);
      const result = {
        ...echo,
        kind: "result",
        observation: { state: "reported", source: "codex", controls: ["goal.read"] },
      };
      c.ws.send(JSON.stringify({ type: "local-session-read", body: result }));
      const answer = await read;
      expect(answer?.result).toEqual(result);
      if (!answer) throw Error("Expected private reply");
      const checkFrame = c.frame();
      const check = answer.check();
      expect(await checkFrame).toEqual({
        type: "local-session-read",
        body: {
          ...request,
          kind: "check",
          revision: echo.revision,
          remainingMs: expect.any(Number),
        },
      });
      c.ws.send(
        JSON.stringify({
          type: "local-session-read",
          body: { ...echo, kind: "checked", current: true },
        }),
      );
      expect(await check).toBe(true);
      const text = JSON.stringify({
        type: "local-session-read",
        body: {
          ...ids,
          kind: "checked",
          requestId: randomUUID(),
          treeId: randomUUID(),
          turnId: null,
          method: "readLocalGoal",
          revision: randomUUID(),
          current: true,
        },
      });
      expect(parseDialInMachineFrame(text, MAX_FRAME_BYTES).type).toBe("local-session-read");
      c.ws.send(text);
      expect(await c.closed).toBe(4400);
      expect(store).not.toHaveBeenCalled();
      expect(f.onFrame).not.toHaveBeenCalled();
    } finally {
      welcome.mockRestore();
      store.mockRestore();
      f.cleanup();
    }
  });

  it("rejects session read registrations without a local read offer", async () => {
    const f = await fixture("device-local");
    const store = vi.spyOn(DeviceConnection.prototype, "store");
    try {
      const c = await f.dial({
        ...body,
        features: ["hostServices", "localObservationV1"],
      });
      const ready = await c.frame();
      expect(ready).toMatchObject({ type: "ready", localObservationV1: true });
      expect(ready).not.toHaveProperty("localSessionReadV1");
      const text = JSON.stringify({
        type: "local-session-read",
        body: {
          kind: "ready",
          placementId: randomUUID(),
          launchId: randomUUID(),
          readConnectionId: randomUUID(),
          digest: `sha256:${"a".repeat(64)}`,
        },
      });
      expect(parseDialInMachineFrame(text, MAX_FRAME_BYTES).type).toBe("local-session-read");
      c.ws.send(text);
      expect(await c.closed).toBe(4400);
      expect(store).not.toHaveBeenCalled();
      expect(f.onFrame).not.toHaveBeenCalled();
    } finally {
      store.mockRestore();
      f.cleanup();
    }
  });

  it("rejects invalid UTF-8 text before gateway dispatch", async () => {
    const f = await fixture("device-local");
    try {
      const c = await f.dial();
      expect((await c.frame()).type).toBe("ready");
      c.ws.send(Buffer.from([0xff]), { binary: false });
      expect(await c.closed).toBe(1007);
      expect(f.onFrame).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  describe("activity observations", () => {
    const offered = { ...body, features: ["hostServices", "localObservationV1"] };
    const launch = { generation: 1, incarnation: randomUUID() };
    const placement = { placementId: randomUUID(), digest: `sha256:${"a".repeat(64)}` };
    const registration = encodeLocalObservationMachineFrame(
      { type: "register", ...launch, ...placement },
      1024,
    );

    it.each([
      ["fake-dial-in", offered],
      ["device-local", body],
      ["device-local", { ...offered, features: ["localObservationV1"] }],
      ["device-local", { ...offered, consent: { ...consent, hostServices: false } }],
    ] as const)("refuses tag 2 without agreement on %s with %o", async (plugin, hello) => {
      const f = await fixture(plugin);
      try {
        const c = await f.dial(hello);
        const ready = await c.frame();
        expect(ready.type).toBe("ready");
        expect(ready).not.toHaveProperty("localObservationV1");
        c.ws.send(registration);
        expect(await c.closed).toBe(4400);
      } finally {
        f.cleanup();
      }
    });

    it("does not admit tag 2 while provider acceptance is pending", async () => {
      const f = await fixture("device-local");
      const entered = gate();
      const release = gate();
      const open = vi.spyOn(f.gw.observations, "open");
      f.onHello.mockImplementationOnce(async () => {
        entered.open();
        await release.promise;
        return { ok: true };
      });
      try {
        const c = await f.dial(offered);
        await entered.promise;
        c.ws.send(registration);
        expect(await c.closed).toBe(4400);
        expect(open).not.toHaveBeenCalled();
      } finally {
        release.open();
        open.mockRestore();
        f.cleanup();
      }
    });

    it("drops a backed-up challenge and renews only on the normal heartbeat", async () => {
      const f = await fixture("device-local");
      const { deviceId, machineId, accountId } = f;
      const service = {
        deviceId,
        machineId,
        accountId,
        orgId,
        ...placement,
        instanceId: deviceId,
        epoch: consent.epoch,
      };
      const binding = {
        treeId: randomUUID(),
        bindingId: randomUUID(),
        conversationId: randomUUID(),
        revision: 1,
      };
      const lookup = vi.spyOn(authority, "readObservationService").mockResolvedValue(service);
      const recheck = vi
        .spyOn(authority, "revalidateObservationService")
        .mockResolvedValue(service);
      const select = vi
        .spyOn(bindings, "selectObservationBindings")
        .mockResolvedValue({ bindings: [binding] });
      const open = vi.spyOn(f.gw.observations, "open");
      const interval = f.gw.pingIntervalMs;
      f.gw.pingIntervalMs = 200;
      try {
        const c = await f.dial(offered);
        expect((await c.frame()).localObservationV1).toBe(true);
        const messages: Buffer[] = [];
        c.ws.on("message", (data, binary) => {
          if (binary && Buffer.isBuffer(data)) messages.push(data);
        });
        const socket = open.mock.calls[0]?.[0];
        if (!socket) throw new Error("Expected observation socket");
        const backlog = vi.spyOn(socket, "bufferedAmount", "get").mockReturnValue(512);
        c.ws.send(registration);
        await waitFor(async () => backlog.mock.calls.length > 0);
        expect(messages).toHaveLength(0);
        backlog.mockRestore();
        const bytes = await waitFor(async () => messages[0]);
        expect(decodeLocalObservationKernelFrame(bytes, 8192).treeIds).toEqual([binding.treeId]);
        expect(recheck).toHaveBeenCalled();
      } finally {
        f.gw.pingIntervalMs = interval;
        f.cleanup();
        for (const spy of [open, select, recheck, lookup]) spy.mockRestore();
      }
    });

    it("negotiates only for the accepted local hello and isolates activity from stops and events", async () => {
      const f = await fixture("device-local");
      const { deviceId, machineId, accountId } = f;
      const identity = { deviceId, machineId, accountId, orgId };
      const service = { ...identity, ...placement, instanceId: deviceId, epoch: consent.epoch };
      const binding = {
        treeId: randomUUID(),
        bindingId: randomUUID(),
        conversationId: randomUUID(),
        revision: 1,
      };
      // Keep a real credential, socket, generation and receipt store. The fake provider has
      // no host placement. Its eligibility and binding queries are covered in the dual suites.
      const lookup = vi.spyOn(authority, "readObservationService").mockResolvedValue(service);
      const recheck = vi
        .spyOn(authority, "revalidateObservationService")
        .mockResolvedValue(service);
      const select = vi
        .spyOn(bindings, "selectObservationBindings")
        .mockResolvedValue({ bindings: [binding] });
      const validate = vi
        .spyOn(bindings, "revalidateObservationBindings")
        .mockResolvedValue([binding]);
      const hints = vi.spyOn(k.app.get(InvalidationHints), "publish");
      const ownerHint = [[acctTopic(accountId)], { kind: "conversation-state" }];
      const ownerHints = () =>
        hints.mock.calls.filter(([, hint]) => hint.kind === "conversation-state");
      // recordConnect awaits its commit hooks before provider admission. By the
      // time the client reads ready, observation activation may already have run.
      let connectionHints: ReturnType<typeof ownerHints> = [];
      f.onHello.mockImplementationOnce(async () => {
        connectionHints = ownerHints();
        hints.mockClear();
        return { ok: true };
      });
      const accepted = vi.spyOn(ObservationReceipts.prototype, "accept");
      const reader = new ObservationReceipts(redis);
      const reading = async () =>
        (await (await reader.read(service, [binding]))([binding])).get(binding.treeId);
      const release = gate();
      const validating = gate();
      try {
        const c = await f.dial(offered);
        const ready = await c.frame();
        expect(ready).toMatchObject({ type: "ready", localObservationV1: true });
        expect(ready).not.toHaveProperty("binaryStreamData");
        expect(connectionHints).toEqual([ownerHint]);
        const messages: Buffer[] = [];
        c.ws.on("message", (data, binary) => {
          if (binary && Buffer.isBuffer(data)) messages.push(data);
        });
        c.ws.send(registration);
        const bytes = await waitFor(async () => messages[0]);
        const { challenge, treeIds } = decodeLocalObservationKernelFrame(bytes, 8192);
        expect(treeIds).toEqual([binding.treeId]);
        expect(lookup).toHaveBeenCalledWith(expect.anything(), identity, {
          type: "register",
          ...launch,
          ...placement,
        });
        function report(seq: number) {
          c.ws.send(
            encodeLocalObservationMachineFrame(
              {
                type: "report",
                ...launch,
                challenge,
                seq,
                rows: [{ treeId: binding.treeId, state: "running" }],
              },
              1024,
            ),
          );
        }
        report(1);
        expect((await waitFor(reading)).state).toBe("running");
        // Observation activation and the first changed receipt each invalidate once.
        await waitFor(async () => ownerHints()[1]);
        expect(ownerHints()).toEqual([ownerHint, ownerHint]);
        validate.mockImplementationOnce(async () => {
          validating.open();
          await release.promise;
          return [binding];
        });
        report(2);
        await validating.promise;
        for (let i = 0; i < 512; i++) c.ws.send(Buffer.from([2, 1, 3]));
        c.ws.send(JSON.stringify({ type: "event", body: { op: "ordinary" } }));
        await waitFor(async () => f.onFrame.mock.calls.length === 1);
        const target = { machineId, service: "ext.agent", placementId: "original" };
        const stop = { op: "service.stopHost", ...target };
        const request = c.frame();
        const result = relay.request(deviceId, stop, {
          timeoutMs: 9000,
          expectedConnectionId: String(ready.connectionId),
        });
        const sent = await request;
        expect(sent.body).toEqual(stop);
        const receipt = { ok: true, result: target };
        c.ws.send(JSON.stringify({ type: "res", id: sent.id, body: receipt }));
        await expect(result).resolves.toEqual(receipt);
        c.ws.close();
        await c.closed;
        await waitFor(async () => ownerHints()[2]);
        expect(await reading()).toBeUndefined();
        release.open();
        // Give the interrupted validation its continuation after the socket is gone.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(accepted).toHaveBeenCalledTimes(1);
        expect(ownerHints()).toEqual([ownerHint, ownerHint, ownerHint]);
        expect(f.onFrame).toHaveBeenCalledTimes(1);
      } finally {
        release.open();
        f.cleanup();
        reader.close();
        for (const spy of [accepted, hints, validate, select, recheck, lookup]) spy.mockRestore();
      }
    });

    it("keeps binary stream bytes, credits, replies and stops independent of a busy observation lane", async () => {
      const f = await fixture("device-local", true);
      const entered = gate();
      const release = gate();
      const lookup = vi.spyOn(authority, "readObservationService").mockImplementation(async () => {
        entered.open();
        await release.promise;
        return undefined;
      });
      try {
        const c = await f.dial(offered);
        const ready = await c.frame();
        expect(ready).toMatchObject({
          type: "ready",
          binaryStreamData: true,
          localObservationV1: true,
        });
        const opening = c.frame();
        const pending = f.gw.openStream(f.deviceId, {}, new AbortController().signal);
        const request = await opening;
        expect(request.type).toBe("stream-open");
        const streamId = String(request.streamId);
        c.ws.send(JSON.stringify({ type: "stream-opened", streamId, ok: true }));
        const stream = await pending;
        const messages = stream.messages[Symbol.asyncIterator]();
        const target = { machineId: f.machineId, service: "ext.agent", placementId: "original" };
        const opts = { timeoutMs: 9000, expectedConnectionId: String(ready.connectionId) };
        const malformed = Buffer.from([2, 1, 3]);
        function burst(count: number) {
          for (let i = 0; i < count; i++) c.ws.send(malformed);
        }
        async function roundTrip(stop: boolean, count: number) {
          const body = stop ? { op: "service.stopHost", ...target } : execBody(f.deviceId);
          const receipt = { ok: true, result: stop ? target : EXEC_RESULT };
          const next = c.frame();
          burst(count);
          const result = relay.request(f.deviceId, body, opts);
          const sent = await next;
          expect(sent.body).toEqual(body);
          burst(count);
          c.ws.send(JSON.stringify({ type: "res", id: sent.id, body: receipt }));
          await expect(result).resolves.toEqual(receipt);
        }
        // Exercise both paths on the same connection before and throughout bounded pressure.
        for (const count of [0, 32]) {
          if (count) {
            c.ws.send(registration);
            await entered.promise;
          }
          for (let i = 0; i < 4; i++) {
            await roundTrip(false, count);
            // Even a complete activity registration inside a stream is opaque payload.
            const payload = Uint8Array.from([...registration, i, 0, 255]);
            const credit = c.frame();
            const incoming = messages.next();
            burst(count);
            c.ws.send(encodeDialInStreamData(streamId, payload));
            expect(await incoming).toEqual({ value: payload, done: false });
            expect(await credit).toMatchObject({ type: "stream-credit", streamId, messages: 1 });
            const outgoing = new Promise<Uint8Array>((resolve, reject) => {
              c.ws.once("message", (data, binary) => {
                if (binary && Buffer.isBuffer(data)) resolve(new Uint8Array(data));
                else reject(new Error("Expected binary stream data"));
              });
            });
            await stream.send(payload);
            expect(decodeDialInStreamData(await outgoing)).toEqual({ streamId, data: payload });
            c.ws.send(JSON.stringify({ type: "stream-credit", streamId, messages: 1 }));
            await roundTrip(true, count);
          }
          expect(lookup).toHaveBeenCalledTimes(count ? 1 : 0);
        }
        stream.close("done");
      } finally {
        release.open();
        lookup.mockRestore();
        f.cleanup();
      }
    });

    it("retires the observation generation before a stalled consent releases the socket lease", async () => {
      const f = await fixture("device-local");
      const held = gate();
      const entered = gate();
      const record = vi.spyOn(f.gw.consents, "record");
      try {
        const c = await f.dial(offered);
        const ready = await c.frame();
        expect(ready.localObservationV1).toBe(true);
        const token = await redis.get(deviceLeaseKey(f.deviceId));
        if (!token) throw new Error("Expected a live lease");
        const [, key] = observationKeys({
          deviceId: f.deviceId,
          token,
          connectionId: String(ready.connectionId),
        });
        await waitFor(async () => (await redis.hget(key, "phase")) === "active");
        record.mockImplementationOnce(async () => {
          entered.open();
          await held.promise;
          return true;
        });
        c.ws.send(
          JSON.stringify({
            type: "event",
            body: { type: "consent", consent: { ...consent, revision: 2 } },
          }),
        );
        await entered.promise;
        c.ws.close();
        await c.closed;
        await waitFor(async () => (await redis.hget(key, "phase")) === "closed");
        expect(await redis.get(deviceLeaseKey(f.deviceId))).toBe(token);
      } finally {
        held.open();
        record.mockRestore();
        f.cleanup();
      }
    });
  });

  function settlementKeys() {
    const keys = generateKeyPairSync("ed25519");
    const x = keys.publicKey.export({ format: "jwk" }).x;
    if (!x) throw new Error("Missing test key");
    return {
      debtCommitment: Buffer.from(x, "base64url").toString("hex"),
      receipt(challenge: DebtChallenge, work = challenge.work) {
        const evidence: DebtEvidence = {
          type: "debt.settled",
          attempt: challenge.attempt,
          machineId: challenge.machineId,
          ok: true,
          bootId: challenge.currentBootId,
          mode: challenge.work.length ? "exact" : "reboot",
          work,
        };
        return {
          ...evidence,
          proof: sign(null, debtProofBytes(challenge, evidence), keys.privateKey).toString("hex"),
        };
      },
    };
  }
  async function replacement(f: Awaited<ReturnType<typeof fixture>>) {
    const old = settlementKeys(),
      next = settlementKeys();
    const original = await f.dial(body, true, prior, undefined, {
      debtCommitment: old.debtCommitment,
    });
    expect(await original.frame()).toMatchObject({ type: "ready", machineId: f.machineId });
    original.ws.close();
    await original.closed;
    const issued = await withOrgScope(orgId, () =>
      machines.issue({
        orgId,
        accountId: f.accountId,
        deviceId: f.deviceId,
        name: "box",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      }),
    );
    const service = "ext.agent",
      placementId = randomUUID();
    await db
      .insertInto("device_enrollment_debts")
      .values(
        ["a", "b"].map((id) => ({
          org_id: orgId,
          device_id: f.deviceId,
          account_id: f.accountId,
          machine_id: f.machineId,
          id,
          epoch: consent.epoch,
          boot_id: prior,
          service,
          placement_id: placementId,
          tree_id: id,
        })),
      )
      .execute();
    const rows = () =>
      db
        .selectFrom("device_enrollment_debts")
        .select("id")
        .where("machine_id", "=", f.machineId)
        .orderBy("id")
        .execute();
    const dial = (boot = prior, origins = [f.machineId]) =>
      f.dial(
        body,
        true,
        boot,
        undefined,
        { debtCommitment: next.debtCommitment, debtOrigins: origins },
        issued.credential,
      );
    const open = async (boot = prior) => {
      const c = await dial(boot);
      const frame = parseDialInKernelFrame(JSON.stringify(await c.frame()), MAX_FRAME_BYTES);
      expect(frame).toMatchObject({
        type: "debt.settle",
        machineId: f.machineId,
        newMachineId: issued.machineId,
        bootId: prior,
        currentBootId: boot,
      });
      if (frame.type !== "debt.settle") throw new Error("Expected challenge");
      return { ...c, challenge: frame };
    };
    return { old, next, issued, rows, dial, open };
  }

  it("keeps a keyless enrollment ineligible for retroactive proof of earlier work", async () => {
    const f = await fixture();
    try {
      const keyless = await f.dial();
      expect((await keyless.frame()).type).toBe("ready");
      const id = randomUUID();
      await db
        .insertInto("device_work_bindings")
        .values({
          id,
          org_id: orgId,
          device_id: f.deviceId,
          account_id: f.accountId,
          machine_id: f.machineId,
          epoch: consent.epoch,
          instance_id: randomUUID(),
          service: "ext.agent",
          placement_id: randomUUID(),
          tree_id: randomUUID(),
          required_scope: "{}",
          status: "running",
          created_at: new Date(),
          updated_at: new Date(),
        })
        .execute();
      keyless.ws.close();
      await keyless.closed;
      const late = settlementKeys();
      const retry = await f.dial(body, true, prior, undefined, {
        debtCommitment: late.debtCommitment,
      });
      expect((await retry.frame()).type).toBe("ready");
      expect(
        (
          await db
            .selectFrom("device_machines")
            .select("debt_commitment")
            .where("id", "=", f.machineId)
            .executeTakeFirstOrThrow()
        ).debt_commitment,
      ).toBeNull();
      retry.ws.close();
      await retry.closed;
      const issued = await withOrgScope(orgId, () =>
        machines.issue({
          orgId,
          accountId: f.accountId,
          deviceId: f.deviceId,
          name: "box",
          os: "linux",
          arch: "x64",
          programVersion: "0.1.0",
        }),
      );
      const clean = await f.dial(
        body,
        true,
        randomUUID(),
        undefined,
        { debtCommitment: settlementKeys().debtCommitment, debtOrigins: [f.machineId] },
        issued.credential,
      );
      expect(await clean.frame()).toMatchObject({ type: "ready", machineId: issued.machineId });
      expect(
        await db
          .selectFrom("device_enrollment_debts")
          .select("machine_id")
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ machine_id: f.machineId });
    } finally {
      f.cleanup();
    }
  });
  it("replays a lost final confirmation only from the committed marker without another settlement", async () => {
    const f = await fixture();
    const accept = machines.acceptDebt.bind(machines);
    const spy = vi.spyOn(machines, "acceptDebt");
    try {
      const r = await replacement(f);
      const c = await r.open();
      spy.mockImplementationOnce(async (...args) => {
        const final = await accept(...args);
        c.ws.terminate();
        await c.closed;
        return final;
      });
      const receipt = r.old.receipt(c.challenge);
      c.ws.send(JSON.stringify(receipt));
      await c.closed;
      expect(await r.rows()).toHaveLength(0);
      const retry = await r.dial();
      expect(await retry.frame()).toEqual({
        type: "debt.complete",
        attempt: c.challenge.attempt,
        machineId: f.machineId,
        newMachineId: r.issued.machineId,
      });
      expect(spy).toHaveBeenCalledOnce();
      expect(
        await db
          .selectFrom("audit_events")
          .select("action")
          .where("target", "=", f.deviceId)
          .where("action", "=", "device.enrollment_debt_settled")
          .execute(),
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
      f.cleanup();
    }
  });
  it("never treats an empty debt set without a final marker as proof", async () => {
    const f = await fixture();
    try {
      const r = await replacement(f);
      await db
        .deleteFrom("device_enrollment_debts")
        .where("machine_id", "=", f.machineId)
        .execute();
      const c = await r.dial();
      expect(await c.frame()).toMatchObject({ type: "ready", machineId: r.issued.machineId });
    } finally {
      f.cleanup();
    }
  });
  it.each(["missing", "different"])(
    "keeps the original pin and serves work without settlement on a %s key",
    async (kind) => {
      const f = await fixture();
      try {
        const r = await replacement(f);
        const c = await r.dial(prior, []);
        expect(await c.frame()).toMatchObject({ type: "ready", machineId: r.issued.machineId });
        c.ws.close();
        await c.closed;
        const boot = randomUUID();
        const other = await f.dial(
          body,
          true,
          boot,
          undefined,
          {
            ...(kind === "different" && { debtCommitment: settlementKeys().debtCommitment }),
            debtOrigins: [f.machineId],
          },
          r.issued.credential,
        );
        // No challenge despite an eligible origin, and the connection is ready for new work.
        expect(await other.frame()).toMatchObject({ type: "ready", machineId: r.issued.machineId });
        expect(await r.rows()).toHaveLength(2);
        expect(
          await db
            .selectFrom("device_machines")
            .select(["debt_commitment", "debt_key_unavailable", "boot_id"])
            .where("id", "=", r.issued.machineId)
            .executeTakeFirstOrThrow(),
        ).toEqual({
          debt_commitment: r.next.debtCommitment,
          debt_key_unavailable: true,
          boot_id: boot,
        });
      } finally {
        f.cleanup();
      }
    },
  );

  it("settles only signed ordered exits and confirms deletion only after the last committed proof", async () => {
    const f = await fixture();
    try {
      const r = await replacement(f);
      const clean = await r.dial(prior, [randomUUID()]);
      expect(await clean.frame()).toMatchObject({ type: "ready", machineId: r.issued.machineId });
      clean.ws.close();
      await clean.closed;
      const forged = await r.open();
      forged.ws.send(JSON.stringify(r.next.receipt(forged.challenge)));
      expect((await forged.frame()).type).toBe("ready");
      expect(await r.rows()).toHaveLength(2);
      forged.ws.close();
      await forged.closed;
      const first = await r.open();
      const partial = r.old.receipt(first.challenge, first.challenge.work.slice(0, 1));
      first.ws.send(JSON.stringify(partial));
      expect((await first.frame()).type).toBe("ready");
      expect(await r.rows()).toEqual([{ id: "b" }]);
      first.ws.close();
      await first.closed;
      const last = await r.open();
      expect(last.challenge.attempt).not.toBe(first.challenge.attempt);
      expect(last.challenge.work).toHaveLength(1);
      last.ws.send(JSON.stringify(partial));
      last.ws.send(JSON.stringify(r.old.receipt(last.challenge)));
      expect(await last.frame()).toEqual({
        type: "debt.complete",
        attempt: last.challenge.attempt,
        machineId: f.machineId,
        newMachineId: r.issued.machineId,
      });
      expect(await r.rows()).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });
  it("requires original key continuity even on reboot and ignores late proof after the deadline", async () => {
    const f = await fixture();
    const timeout = f.gw.settlementTimeoutMs;
    try {
      const r = await replacement(f);
      const boot = randomUUID();
      const denied = await r.open(boot);
      expect(denied.challenge.work).toEqual([]);
      denied.ws.send(
        JSON.stringify({
          type: "debt.settled",
          machineId: f.machineId,
          attempt: denied.challenge.attempt,
          ok: false,
        }),
      );
      expect((await denied.frame()).type).toBe("ready");
      denied.ws.close();
      await denied.closed;
      f.gw.settlementTimeoutMs = 2000;
      const stale = await r.open(boot);
      expect((await stale.frame()).type).toBe("ready");
      stale.ws.send(JSON.stringify(r.old.receipt(stale.challenge)));
      stale.ws.close();
      await stale.closed;
      expect(await r.rows()).toHaveLength(2);
      f.gw.settlementTimeoutMs = timeout;
      const fresh = await r.open(boot);
      fresh.ws.send(JSON.stringify(r.old.receipt(fresh.challenge)));
      expect((await fresh.frame()).type).toBe("debt.complete");
      expect(await r.rows()).toHaveLength(0);
    } finally {
      f.gw.settlementTimeoutMs = timeout;
      f.cleanup();
    }
  });
  it.each(["revocation", "lease takeover"])(
    "keeps detached debt if %s races a valid signed exit",
    async (race) => {
      const f = await fixture();
      const accept = machines.acceptDebt.bind(machines);
      const spy = vi
        .spyOn(machines, "acceptDebt")
        .mockImplementationOnce(async (who, key, snapshot, receipt, live) => {
          if (race === "revocation") {
            await db
              .updateTable("device_machines")
              .set({ revoked_at: new Date() })
              .where("org_id", "=", orgId)
              .where("id", "=", who.machineId)
              .execute();
          }
          let reads = 0;
          return accept(who, key, snapshot, receipt, async () => {
            // Lose the lease at the final check after the tentative deletes and audit.
            if (race === "lease takeover" && ++reads === 2)
              await redis.set(deviceLeaseKey(f.deviceId), randomUUID(), "PX", 6000);
            return live();
          });
        });
      try {
        const r = await replacement(f);
        const c = await r.open();
        const frames: unknown[] = [];
        c.ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
        c.ws.send(JSON.stringify(r.old.receipt(c.challenge)));
        expect(await c.closed).toBe(1011);
        expect(spy).toHaveBeenCalledOnce();
        expect(frames).toEqual([]);
        expect(await r.rows()).toHaveLength(2);
        expect(
          await db
            .selectFrom("audit_events")
            .select("action")
            .where("target", "=", f.deviceId)
            .where("action", "=", "device.enrollment_debt_settled")
            .execute(),
        ).toEqual([]);
      } finally {
        spy.mockRestore();
        f.cleanup();
      }
    },
  );
  function refused(frame: Record<string, unknown>) {
    return { type: "settled", challenge: frame.challenge, fence: frame.fence, ok: false };
  }
  function reboot(frame: Record<string, unknown>, bootId: string) {
    return { ...refused(frame), ok: true, proof: "reboot", bootId };
  }
  it("refuses a same-boot receipt and settles every operation only after a reboot", async () => {
    const f = await fixture();
    try {
      const other = randomUUID();
      await f.quarantine();
      await f.quarantine(other);
      const c = await f.dial();
      const first = await c.frame();
      // v8 recorded no containment: a same-boot exit proof is not a receipt the protocol knows
      const ids = (first.evidence as { operationIds: string[] }).operationIds;
      expect([...ids].sort()).toEqual([f.hostId, other].sort());
      c.ws.send(
        JSON.stringify({ ...refused(first), ok: true, proof: "sameBoot", operationIds: ids }),
      );
      expect(await c.closed).toBe(4400);
      expect(f.onHello).not.toHaveBeenCalled();
      expect(await f.debt()).toEqual([f.fence, prior, null, 0]);
      const pending = await f.dial();
      pending.ws.send(JSON.stringify(refused(await pending.frame())));
      expect(await pending.closed).toBe(1011);
      expect(await f.debt()).toEqual([f.fence, prior, null, 0]);
      expect(
        await db
          .selectFrom("audit_events")
          .select("action")
          .where("target", "=", f.deviceId)
          .where("action", "=", "device.legacy_work_stopped")
          .execute(),
      ).toEqual([]);
      const boot = randomUUID();
      const last = await f.dial(body, true, boot);
      const remaining = await last.frame();
      // a reboot covers the whole locked snapshot: no operation list
      expect(remaining.evidence).toEqual({ bootId: prior, operationIds: [] });
      last.ws.send(JSON.stringify(reboot(remaining, boot)));
      expect((await last.frame()).type).toBe("ready");
      expect(await f.debt()).toEqual([null, null, null, 0]);
    } finally {
      f.cleanup();
    }
  });
  it("requires a reboot matching the hello and original enrollment to settle legacy hosts", async () => {
    const f = await fixture();
    try {
      await f.quarantine();
      await f.addHosts();
      const same = await f.dial(body, true, prior.toUpperCase());
      same.ws.send(JSON.stringify(reboot(await same.frame(), prior)));
      expect(await same.closed).toBe(1011);
      const boot = randomUUID();
      const wrong = await f.dial(body, true, boot);
      wrong.ws.send(JSON.stringify(reboot(await wrong.frame(), randomUUID())));
      expect(await wrong.closed).toBe(1011);
      expect(await f.debt()).toEqual([f.fence, prior, null, 1]);
      const next = await f.dial(body, true, boot);
      const challenge = await next.frame();
      expect(challenge.evidence).toEqual({ bootId: prior, operationIds: [] });
      next.ws.send(JSON.stringify(reboot(challenge, boot.toUpperCase())));
      expect((await next.frame()).type).toBe("ready");
      expect(await f.debt()).toEqual([null, null, expect.any(Date), 0]);
    } finally {
      f.cleanup();
    }
  });
  it("challenges host debt alone on the original boot and settles it only after a reboot", async () => {
    const f = await fixture();
    try {
      await f.addHosts();
      await db
        .updateTable("device_machines")
        .set({ legacy_settlement_fence: f.fence, legacy_settlement_boot_id: prior })
        .where("id", "=", f.machineId)
        .execute();
      const same = await f.dial();
      const challenge = await same.frame();
      // the machine is asked to stop what it can and tell its user to restart
      expect(challenge).toMatchObject({
        type: "settle",
        evidence: { bootId: prior, operationIds: [] },
      });
      same.ws.send(JSON.stringify(refused(challenge)));
      expect(await same.closed).toBe(1011);
      const boot = randomUUID();
      const restarted = await f.dial(body, true, boot);
      restarted.ws.send(JSON.stringify(reboot(await restarted.frame(), boot)));
      expect((await restarted.frame()).type).toBe("ready");
    } finally {
      f.cleanup();
    }
  });
  it("refuses missing or malformed boot evidence before admission", async () => {
    const f = await fixture();
    try {
      await f.quarantine();
      expect(await (await f.dial(body, true, null)).closed).toBe(1011);
      expect(await (await f.dial(body, true, "invalid")).closed).toBe(1011);
      for (const baseline of [null, "not-an-os-uuid"]) {
        await db
          .updateTable("device_machines")
          .set({ legacy_settlement_boot_id: baseline })
          .where("id", "=", f.machineId)
          .execute();
        expect(await (await f.dial(body, true, randomUUID())).closed).toBe(1011);
        expect(await f.debt()).toEqual([f.fence, baseline, null, 0]);
      }
    } finally {
      f.cleanup();
    }
  });
  it("keeps private host tags owed on the same boot and settles them only after a reboot", async () => {
    const f = await fixture();
    try {
      await f.quarantine();
      const c = await f.dial();
      const challenge = await c.frame();
      await f.addHosts(true);
      c.ws.send(JSON.stringify(refused(challenge)));
      expect(await c.closed).toBe(1011);
      expect(await f.debt()).toEqual([f.fence, prior, null, 0]);
      expect(
        await db
          .selectFrom("device_private_hosts")
          .select(["kill_tags", "kill_acked_at"])
          .where("id", "=", f.hostId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ kill_tags: ["old-tag"], kill_acked_at: null });
      const boot = randomUUID();
      const restarted = await f.dial(body, true, boot);
      restarted.ws.send(JSON.stringify(reboot(await restarted.frame(), boot)));
      expect((await restarted.frame()).type).toBe("ready");
      expect(await f.debt()).toEqual([null, null, expect.any(Date), 0]);
    } finally {
      f.cleanup();
    }
  });
  it("keeps older enrollment work quarantined even with a plausible replacement boot", async () => {
    const f = await fixture();
    try {
      await f.quarantine();
      await sql`insert into capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch,revoked_at)
      values (${orgId},${f.deviceId},${f.accountId},${randomUUID()},'prior','linux','arm64',now())`.execute(
        raw,
      );
      expect(await (await f.dial(body, true, randomUUID())).closed).toBe(1011);
      expect(await f.debt()).toEqual([f.fence, prior, null, 0]);
    } finally {
      f.cleanup();
    }
  });
  it("rolls back exact settlement when a silent lease takeover races confirmation", async () => {
    const f = await fixture();
    const confirm = machines.confirmSettlement.bind(machines);
    const spy = vi
      .spyOn(machines, "confirmSettlement")
      .mockImplementationOnce(async (who, key, snapshot, live, boot, proof) => {
        let reads = 0;
        return confirm(
          who,
          key,
          snapshot,
          async () => {
            if (++reads === 2)
              await redis.set(deviceLeaseKey(f.deviceId), randomUUID(), "PX", 6000);
            return live();
          },
          boot,
          proof,
        );
      });
    try {
      await f.quarantine();
      const boot = randomUUID();
      const c = await f.dial(body, true, boot);
      c.ws.send(JSON.stringify(reboot(await c.frame(), boot)));
      expect(await c.closed).toBe(1011);
      expect(spy).toHaveBeenCalledOnce();
      expect(await f.debt()).toEqual([f.fence, prior, null, 0]);
      expect(
        await db
          .selectFrom("audit_events")
          .select("action")
          .where("target", "=", f.deviceId)
          .where("action", "=", "device.legacy_work_stopped")
          .execute(),
      ).toEqual([]);
    } finally {
      spy.mockRestore();
      f.cleanup();
    }
  });
  it("rejects duplicate receipt keys on the raw socket and requires a new challenge before admitting", async () => {
    const f = await fixture();
    try {
      await f.quarantine();
      const boot = randomUUID();
      const first = await f.dial(body, true, boot);
      const challenge = await first.frame();
      expect(challenge).toMatchObject({
        type: "settle",
        fence: f.fence,
        evidence: { bootId: prior, operationIds: [] },
      });
      expect(await relay.online(f.deviceId)).toBe(false);
      expect(await f.gw.holderAddress(f.deviceId)).toBeNull();
      const reply = reboot(challenge, boot);
      first.ws.send(JSON.stringify(reply).replace('"ok":true', '"ok":false,"ok":true'));
      expect(await first.closed).toBe(4400);
      const stale = await f.dial(body, true, boot);
      expect((await stale.frame()).challenge).not.toBe(challenge.challenge);
      stale.ws.send(JSON.stringify(reply));
      expect(await stale.closed).toBe(1011);
      expect(await f.debt()).toEqual([f.fence, prior, null, 0]);
      expect(f.onHello).not.toHaveBeenCalled();
      const next = await f.dial(body, true, boot);
      const request = await next.frame();
      next.ws.send(JSON.stringify(reboot(request, boot)));
      expect((await next.frame()).type).toBe("ready");
      expect(await f.debt()).toEqual([null, null, null, 0]);
      expect(f.onHello).toHaveBeenCalledOnce();
      next.ws.send(JSON.stringify(reply));
      expect(await next.closed).toBe(4400);
    } finally {
      f.cleanup();
    }
  });
  it("keeps debt across a negative reply, timeout, changed debt and attempted enrollment replacement", async () => {
    const f = await fixture();
    const timeout = f.gw.settlementTimeoutMs;
    try {
      await f.quarantine();
      const negative = await f.dial();
      negative.ws.send(JSON.stringify(refused(await negative.frame())));
      expect(await negative.closed).toBe(1011);
      f.gw.settlementTimeoutMs = 25;
      const missing = await f.dial();
      await missing.frame();
      expect(await missing.closed).toBe(1011);
      f.gw.settlementTimeoutMs = timeout;
      const boot = randomUUID();
      const changed = await f.dial(body, true, boot);
      const receipt = await changed.frame();
      await f.addHosts();
      changed.ws.send(JSON.stringify(reboot(receipt, boot)));
      expect(await changed.closed).toBe(1011);
      await withOrgScope(orgId, () =>
        machines.logOut({
          orgId,
          deviceId: f.deviceId,
          machineId: f.machineId,
          accountId: f.accountId,
        }),
      );
      await expect(
        withOrgScope(orgId, () =>
          machines.issue({
            orgId,
            deviceId: f.deviceId,
            accountId: f.accountId,
            name: "replacement",
            os: "linux",
            arch: "x64",
            programVersion: "9",
          }),
        ),
      ).rejects.toMatchObject({ code: "sandbox.busy" });
      expect(await f.debt()).toEqual([f.fence, prior, null, 1]);
      expect(f.onHello).not.toHaveBeenCalled();
    } finally {
      f.gw.settlementTimeoutMs = timeout;
      f.cleanup();
    }
  });
  it("cannot use a valid receipt after the enrollment fence changes", async () => {
    const f = await fixture();
    try {
      await f.quarantine();
      const boot = randomUUID();
      const c = await f.dial(body, true, boot);
      const challenge = await c.frame();
      const replacement = randomUUID();
      await db
        .updateTable("device_machines")
        .set({ legacy_settlement_fence: replacement })
        .where("id", "=", f.machineId)
        .execute();
      c.ws.send(JSON.stringify(reboot(challenge, boot)));
      expect(await c.closed).toBe(1011);
      expect(await f.debt()).toEqual([replacement, prior, null, 0]);
      expect(f.onHello).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });
  it("rejects an old hello and removed events", async () => {
    const f = await fixture();
    try {
      expect(
        await (await f.dial({ ...body, keys: [], keysRevision: { epoch: "old", revision: 1 } }))
          .closed,
      ).toBe(4400);
      const c = await f.dial();
      await c.frame();
      c.ws.send(JSON.stringify({ type: "event", body: { type: "signature.refused" } }));
      expect(await c.closed).toBe(4400);
    } finally {
      f.cleanup();
    }
  });
  function observation() {
    return {
      type: "service.network.access" as const,
      service: "browser.browser",
      epoch: consent.epoch,
      revision: 2,
      scopeId: randomUUID(),
      hostIndex: 0,
      operationId: randomUUID(),
    };
  }
  it("shows the host containment downgrade only on its current enrollment and program", async () => {
    const f = await fixture();
    try {
      const c = await f.dial(body, true, prior, "cgroup");
      expect((await c.frame()).type).toBe("ready");
      const read = () =>
        db
          .selectFrom("device_machines")
          .select(["host_containment", "consent"])
          .where("id", "=", f.machineId)
          .executeTakeFirstOrThrow();
      const initial = await read();
      expect(initial.host_containment).toBe("cgroup");
      await withOrgScope(orgId, () =>
        f.gw.machines.reportProcessGroup(
          { orgId, deviceId: f.deviceId, machineId: f.machineId, accountId: f.accountId },
          randomUUID(),
        ),
      );
      expect(await read()).toEqual(initial);
      c.ws.send(
        JSON.stringify({
          type: "event",
          body: { type: "containment", containment: "process-group" },
        }),
      );
      await waitFor(
        async () => (await read()).host_containment === "process-group",
        10000,
        "reported process group",
      );
      expect((await read()).consent).toEqual(initial.consent);
      expect(f.onFrame).not.toHaveBeenCalled();
      c.ws.send(
        JSON.stringify({ type: "event", body: { type: "containment", containment: "cgroup" } }),
      );
      expect(await c.closed).toBe(4400);
      expect((await read()).host_containment).toBe("process-group");
    } finally {
      f.cleanup();
    }
  });

  it("keeps consent and the socket live across two audit batches blocked on the device lock", async () => {
    const f = await fixture();
    const access = vi.spyOn(f.gw.networks, "access");
    const record = vi.spyOn(f.gw.consents, "record");
    try {
      // The real ledger accepts only local devices and previously issued scope indices.
      await db
        .updateTable("devices")
        .set({ provider: "device-local" })
        .where("id", "=", f.deviceId)
        .execute();
      const c = await f.dial();
      expect((await c.frame()).type).toBe("ready");
      record.mockClear();
      const template = observation();
      const reports = Array.from({ length: 64 }, () => ({
        ...template,
        operationId: randomUUID(),
      }));
      const scopes = JSON.stringify([
        { scopeId: template.scopeId, conversationId: randomUUID(), hosts: ["internal.test:443"] },
      ]);
      await db
        .insertInto("device_service_network_history")
        .values({
          org_id: orgId,
          device_id: f.deviceId,
          account_id: f.accountId,
          machine_id: f.machineId,
          epoch: template.epoch,
          first_revision: "2",
          last_revision: "2",
          issued_ms: JSON.stringify([Date.now()]),
          scopes,
          bytes: Buffer.byteLength(scopes),
          last_issued_at: new Date(),
        })
        .execute();
      const receipts: unknown[] = [];
      c.ws.on("message", (data) => receipts.push(JSON.parse(data.toString())));
      const send = (body: unknown) => c.ws.send(JSON.stringify({ type: "event", body }));
      const updated = { ...consent, revision: 2 };
      await raw.transaction().execute(async (tx) => {
        await sql`SELECT id FROM capybara.devices WHERE id=${f.deviceId} FOR NO KEY UPDATE`.execute(
          tx,
        );
        reports.slice(0, 32).forEach(send);
        await waitFor(
          async () => access.mock.calls.length === 1,
          10000,
          "ledger transaction started",
        );
        reports.slice(32).forEach(send);
        send({ type: "consent", consent: updated });
        await waitFor(
          async () => record.mock.calls.length > 0 || c.ws.readyState !== WebSocket.OPEN,
          10000,
          "consent dispatched",
        );
        expect(c.ws.readyState).toBe(WebSocket.OPEN);
        expect(record).toHaveBeenCalledWith(f.machineId, updated);
        expect(access).toHaveBeenCalledTimes(1);
        expect(receipts).toHaveLength(0);
      });
      await waitFor(async () => receipts.length >= 32, 10000, "first audit batch committed");
      expect(access).toHaveBeenCalledTimes(32);
      reports.slice(32).forEach(send);
      await waitFor(async () => receipts.length >= 64, 10000, "replayed second batch committed");
      send(reports[0]);
      await waitFor(async () => receipts.length >= 65, 10000, "exact duplicate acknowledged");
      expect(receipts).toEqual(
        [...reports, reports[0]].map((event) => ({ ...event, type: "service.network.access.ack" })),
      );
      const minutes = await db
        .selectFrom("device_service_access_minutes")
        .select("count")
        .where("device_id", "=", f.deviceId)
        .execute();
      expect(minutes.reduce((sum, row) => sum + row.count, 0)).toBe(64);
      expect(
        await db
          .selectFrom("device_service_access_events")
          .select("operation_id")
          .where("device_id", "=", f.deviceId)
          .execute(),
      ).toHaveLength(64);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      record.mockRestore();
      access.mockRestore();
      f.cleanup();
    }
  });

  it("acknowledges only committed private socket observations and exact retries on the authenticated socket", async () => {
    const f = await fixture();
    const access = vi
      .spyOn(f.gw.networks, "access")
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    try {
      const c = await f.dial();
      await c.frame();
      const report = observation();
      const send = (body: unknown) => c.ws.send(JSON.stringify({ type: "event", body }));
      const first = c.frame();
      send({ ...report, operationId: randomUUID() });
      send(report);
      const ack = { ...report, type: "service.network.access.ack" };
      expect(await first).toEqual(ack);
      expect(access).toHaveBeenLastCalledWith(
        { orgId, deviceId: f.deviceId, accountId: f.accountId, machineId: f.machineId },
        report,
      );
      const retry = c.frame();
      send(report);
      expect(await retry).toEqual(ack);
      expect(access).toHaveBeenCalledTimes(3);
      expect(f.onFrame).not.toHaveBeenCalled();
      access.mockRejectedValueOnce(new Error("rollback"));
      const received = vi.fn();
      c.ws.on("message", received);
      send(observation());
      expect(await c.closed).toBe(1011);
      expect(received).not.toHaveBeenCalled();
    } finally {
      access.mockRestore();
      f.cleanup();
    }
  });
  it("rejects extra network fields and rate limits before writing to the ledger", async () => {
    const f = await fixture();
    const access = vi.spyOn(f.gw.networks, "access");
    try {
      const invalid = await f.dial();
      await invalid.frame();
      invalid.ws.send(
        JSON.stringify({ type: "event", body: { ...observation(), url: "forbidden" } }),
      );
      expect(await invalid.closed).toBe(4400);
      const c = await f.dial();
      await c.frame();
      const bucket = `capk:device-rate:network-access:${f.deviceId}`;
      await redis.set(bucket, "4096", "PX", 60000);
      const received = vi.fn();
      c.ws.on("message", received);
      c.ws.send(JSON.stringify({ type: "event", body: observation() }));
      await waitFor(async () => (await redis.get(bucket)) === "4097", 10000, "rate limited");
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      expect(received).not.toHaveBeenCalled();
      expect(access).not.toHaveBeenCalled();
      expect(f.onFrame).not.toHaveBeenCalled();
    } finally {
      access.mockRestore();
      f.cleanup();
    }
  });
  it("maps a malformed network stream target to offline without sending a frame", async () => {
    const f = await fixture();
    try {
      const c = await f.dial();
      await c.frame();
      const received = vi.fn();
      c.ws.on("message", received);
      await expect(
        f.gw.openStream(
          f.deviceId,
          { op: "service.network", scopes: "invalid" },
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(DeviceOfflineError);
      expect(received).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  it("rejects a delayed stream-opened response even if the reduction notification is missed", async () => {
    const f = await fixture();
    try {
      const c = await f.dial();
      await c.frame();
      const request = c.frame();
      const opening = expect(
        f.gw.openStream(f.deviceId, {}, new AbortController().signal),
      ).rejects.toThrow();
      const { streamId } = await request;
      // The ready socket may still be queuing recovery jobs. Give that reader
      // a valid reduction even when it races this unannounced update.
      const lower = { epoch: consent.epoch, revision: 2, outsideSandbox: false };
      const pending = [{ lower, expected: { ...consent, ...lower } }];
      await db
        .updateTable("device_machines")
        .set({ pending_ceiling_reductions: JSON.stringify(pending) })
        .where("id", "=", f.machineId)
        .execute();
      const close = c.frame();
      c.ws.send(JSON.stringify({ type: "stream-opened", streamId, ok: true }));
      await opening;
      expect((await close).type).toBe("stream-close");
    } finally {
      f.cleanup();
    }
  });
  it("keeps pending reductions closed through stale reports while admitting exact cleanup controls", async () => {
    const f = await fixture();
    const queue = k.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
    const sleeping = await queue.add(
      "device-lower-ceiling",
      { orgId, deviceId: f.deviceId, machineId: f.machineId, epoch: consent.epoch, revision: 2 },
      { jobId: `device-lower-ceiling-${f.machineId}-2`, delay: 3600000 },
    );
    try {
      const lower = { epoch: consent.epoch, revision: 2, outsideSandbox: false as const };
      const expected = { ...consent, ...lower };
      const pending = [{ lower, expected }];
      await withOrgScope(orgId, () =>
        txHost.run(async () => {
          const consents = k.app.get(MachineConsents);
          await consents.record(f.machineId, consent);
          expect(await consents.lower(f.machineId, lower)).toEqual(expected);
          await k.app
            .get(KernelDb)
            .updateTable("device_machines")
            .set({ pending_ceiling_reductions: JSON.stringify(pending) })
            .where("org_id", "=", orgId)
            .where("id", "=", f.machineId)
            .execute();
        }),
      );
      const c = await f.dial();
      const ready = await c.frame();
      expect(ready.type).toBe("ready");
      // The original retry is still an hour away. A new delivery must reach this socket.
      const frames: Record<string, unknown>[] = [];
      c.ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
      const req = await waitFor(async () => frames.shift(), 10000, "reconnect reduction");
      expect(req.body).toEqual({ op: "lowerCeiling", args: lower });
      expect(await sleeping.getState()).toBe("delayed");
      const opts = { timeoutMs: 9000, expectedConnectionId: String(ready.connectionId) };
      const target = { machineId: f.machineId, service: "ext.agent", placementId: "original" };
      const hostStop = { op: "service.stopHost", ...target };
      await expect(
        relay.request(f.deviceId, { ...hostStop, machineId: randomUUID() }, opts),
      ).rejects.toMatchObject({ notSent: true });
      const stopping = relay.request(f.deviceId, hostStop, opts);
      const sent = await Promise.race([
        c.frame(),
        stopping.then(() => {
          throw new Error("Unexpected stop response");
        }),
      ]);
      expect(sent.body).toEqual(hostStop);
      const receipt = { ok: true, result: target };
      c.ws.send(JSON.stringify({ type: "res", id: sent.id, body: receipt }));
      await expect(stopping).resolves.toEqual(receipt);
      c.ws.send(
        JSON.stringify({
          type: "event",
          body: { type: "consent", consent: { ...consent, revision: 5 } },
        }),
      );
      await expect(
        relay.request(f.deviceId, { op: "exec", args: {} }, { timeoutMs: 9000 }),
      ).rejects.toMatchObject({ notSent: true });
      await expect(f.gw.openStream(f.deviceId, {}, new AbortController().signal)).rejects.toThrow();
      expect(
        await db
          .selectFrom("device_machines")
          .select(["consent", "pending_ceiling_reductions"])
          .where("id", "=", f.machineId)
          .executeTakeFirst(),
      ).toEqual({ consent: expected, pending_ceiling_reductions: pending });
      c.ws.send(JSON.stringify({ type: "res", id: req.id, body: expected }));
      await waitFor(
        async () =>
          (
            await db
              .selectFrom("device_machines")
              .select("pending_ceiling_reductions")
              .where("id", "=", f.machineId)
              .executeTakeFirstOrThrow()
          ).pending_ceiling_reductions.length === 0,
        10000,
        "exact reduction receipt committed",
      );
      expect(await sleeping.getState()).toBe("delayed");
      expect(
        await withOrgScope(orgId, () =>
          machines.dispatchGeneration({ ...f, orgId }, f.credential, false),
        ),
      ).toBeDefined();
    } finally {
      await sleeping.remove();
      f.cleanup();
    }
  });
  it("keeps another service lease live during reconnect drain but refuses the stopped scope", async () => {
    const f = await fixture();
    try {
      const { deviceId, machineId, accountId } = f;
      const service = "browser.browser",
        conversationId = randomUUID(),
        scopeId = randomUUID();
      const expiresAt = Date.now() + 45000;
      const scopes = [
        { conversationId, scopeId, idleExpiresAt: expiresAt + 10000, hosts: ["private.test:443"] },
      ];
      const network = {
        op: "service.network",
        service,
        epoch: consent.epoch,
        revision: 1,
        expiresAt,
        scopes,
      };
      const id = randomUUID();
      await db
        .insertInto("device_work_bindings")
        .values({
          id,
          org_id: orgId,
          device_id: deviceId,
          account_id: accountId,
          instance_id: "instance",
          machine_id: machineId,
          epoch: consent.epoch,
          service: "local-agents.agents",
          placement_id: randomUUID(),
          tree_id: randomUUID(),
          conversation_id: randomUUID(),
          required_scope: "{}",
          status: "stopping",
        })
        .execute();
      const c = await f.dial();
      const ready = await c.frame();
      const opts = { timeoutMs: 9000, expectedConnectionId: String(ready.connectionId) };
      await db
        .insertInto("device_service_networks")
        .values({
          org_id: orgId,
          device_id: deviceId,
          account_id: accountId,
          machine_id: machineId,
          epoch: consent.epoch,
          service,
          revision: 1,
          generation: randomUUID(),
          pending: true,
          expires_at: new Date(expiresAt),
          provenance: "test",
          scopes: JSON.stringify(scopes),
        })
        .execute();
      await expect(relay.request(deviceId, { op: "exec" }, opts)).rejects.toMatchObject({
        notSent: true,
      });
      const frame = c.frame();
      const lease = relay.request(deviceId, network, opts);
      const req = await Promise.race([
        frame,
        lease.then(() => {
          throw Error("Unexpected network response");
        }),
      ]);
      expect(req.body).toEqual(network);
      expect(req.transportBoundMs).toBe(5000);
      c.ws.send(JSON.stringify({ type: "res", id: req.id, body: { ok: true } }));
      await lease;
      await db
        .updateTable("device_work_bindings")
        .set({ service, conversation_id: conversationId })
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
      await expect(relay.request(deviceId, network, opts)).rejects.toMatchObject({ notSent: true });
    } finally {
      f.cleanup();
    }
  });

  it("refuses a pong after the authenticated machine has been revoked", async () => {
    const f = await fixture();
    try {
      const c = await f.dial(body, false);
      const ready = await c.frame();
      await expect(
        f.gw.openStream(f.deviceId, {}, new AbortController().signal, randomUUID()),
      ).rejects.toThrow();
      const ping = new Promise<Buffer>((resolve) => c.ws.once("ping", resolve));
      const call = relay.request(
        f.deviceId,
        { op: "service.network", expiresAt: Date.now() + 30000 },
        { timeoutMs: 9000, expectedConnectionId: String(ready.connectionId) },
      );
      const token = await ping;
      await db
        .updateTable("device_machines")
        .set({ revoked_at: new Date() })
        .where("id", "=", f.machineId)
        .execute();
      c.ws.pong(token);
      await expect(call).rejects.toMatchObject({ notSent: true });
    } finally {
      f.cleanup();
    }
  });
  it("binds network lease timing to a matching pong while forwarding stops independently", async () => {
    const f = await fixture();
    try {
      const c = await f.dial(body, false);
      const ready = await c.frame();
      expect(ready.type).toBe("ready");
      await expect(
        relay.request(
          f.deviceId,
          { op: "exec" },
          { timeoutMs: 9000, expectedConnectionId: randomUUID() },
        ),
      ).rejects.toThrow(/connection changed/);
      const ping = new Promise<Buffer>((resolve) => c.ws.once("ping", resolve));
      const expiresAt = Date.now() + 25000;
      const reply = relay.request(
        f.deviceId,
        {
          op: "service.network",
          service: "browser.browser",
          epoch: consent.epoch,
          revision: 1,
          scopes: [],
          expiresAt,
        },
        { timeoutMs: 9000, expectedConnectionId: String(ready.connectionId) },
      );
      const token = await ping;
      c.ws.pong("wrong");
      const stop = relay.request(
        f.deviceId,
        { op: "kill", args: { tags: [] } },
        { timeoutMs: 9000 },
      );
      const kill = await Promise.race([
        c.frame(),
        stop.then(() => {
          throw new Error("Unexpected stop response");
        }),
        reply.then(() => {
          throw new Error("Unexpected network response");
        }),
      ]);
      expect(kill.body).toMatchObject({ op: "kill" });
      c.ws.send(JSON.stringify({ type: "res", id: kill.id, body: {} }));
      await stop;
      c.ws.pong(token);
      const req = await Promise.race([
        c.frame(),
        reply.then(() => {
          throw new Error("Unexpected response");
        }),
      ]);
      expect(token.toString()).toBe(
        `cp10:${createHash("sha256").update(String(req.id)).digest("hex")}`,
      );
      expect(req.transportBoundMs).toBe(5000);
      expect(req.body).toEqual({
        op: "service.network",
        service: "browser.browser",
        epoch: consent.epoch,
        revision: 1,
        scopes: [],
        expiresAt,
      });
      c.ws.send(JSON.stringify({ type: "res", id: req.id, body: { ok: true } }));
      await expect(reply).resolves.toEqual({ ok: true });
    } finally {
      f.cleanup();
    }
  });
});
describe("GET /device/connect", () => {
  it("ignores spoofed XFF from an untrusted peer before credential lookup", async () => {
    const limit = NAMED_THROTTLERS.find((t) => t.name === "device-connect-ip");
    if (!limit) throw new Error("Missing device connect limit");
    const key = credentialRedisKey(limit, "127.0.0.1");
    await redis.set(key, String(limit.limit), "PX", limit.ttl);
    const admit = vi.spyOn(k.app.get(DialInGateway), "admit");
    try {
      const r = await refusal(url, {
        Authorization: "Bearer invalid",
        "X-Forwarded-For": "203.0.113.9",
      });
      expect(await redis.exists(credentialRedisKey(limit, "203.0.113.9"))).toBe(0);
      expect(r?.status).toBe(429);
      expect(admit).not.toHaveBeenCalled();
    } finally {
      admit.mockRestore();
      await redis.del(key);
    }
  });

  it("unknown credential is 401 before upgrade", async () => {
    const r = await refusal(url, {
      Authorization: `Bearer cap_dev_${"A".repeat(43)}`,
      "X-Capybara-Device-Protocol": FAKE_DIAL_IN_PROTOCOL,
    });
    expect(r?.status).toBe(401);
    expect(codeOf(r?.body ?? "")).toBe("device.credential_invalid");
    const none = await refusal(url, { "X-Capybara-Device-Protocol": FAKE_DIAL_IN_PROTOCOL });
    expect(none?.status).toBe(401);
  });

  it("refuses excessive reconnects before taking over the live connection", async () => {
    const m = await connected();
    const key = `capk:device-rate:connect:${m.deviceId}`;
    await redis.set(key, "30", "PX", 60000);
    const r = await refusal(url, {
      Authorization: `Bearer ${m.credential}`,
      "X-Capybara-Device-Protocol": FAKE_DIAL_IN_PROTOCOL,
    });
    expect(r?.status).toBe(429);
    expect(codeOf(r?.body ?? "")).toBe("rate_limited");
  });

  it("closes an over-budget security report before dispatch", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    await held(m.deviceId);
    await redis.set(`capk:device-rate:report:${m.deviceId}`, "10", "PX", 60000);
    machine.event({
      type: "consent",
      consent: {
        epoch: "epoch-1",
        revision: 1,
        outsideSandbox: false,
        hostServices: false,
      },
    });
    const closed = await machine.closed;
    expect(closed.code).toBe(4400);
    expect(closed.reason).toBe("too many device reports");
  });

  it("protocol 1 is 426 program_outdated", async () => {
    const m = await connected();
    for (const protocol of ["1", ""]) {
      const r = await refusal(url, {
        Authorization: `Bearer ${m.credential}`,
        ...(protocol !== "" && { "X-Capybara-Device-Protocol": protocol }),
      });
      expect(r?.status).toBe(426);
      expect(codeOf(r?.body ?? "")).toBe("device.program_outdated");
    }
  });

  it("hello then a relayed exec round-trip", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential, (req) =>
      req.op === "exec" ? EXEC_RESULT : undefined,
    );
    await machine.opened;
    expect(await held(m.deviceId)).toBeTruthy();
    // the machine announced 69632 bytes: ready carries the kernel's smaller limit
    expect((await machine.ready).maxFrameBytes).toBe(MAX_FRAME_BYTES);
    const r = await relay.request(m.deviceId, execBody(m.deviceId), {
      timeoutMs: 6000,
      signal: AbortSignal.timeout(20_000),
    });
    expect(r).toEqual(EXEC_RESULT);
    expect(machine.frames.find((f) => f.type === "req" && f.op === "exec")).toMatchObject({
      type: "req",
      args: { command: "echo hi", scope: { deviceId: m.deviceId, tag: "t1" } },
    });
    // the hello's program facts were recorded with the connection
    const row = await db
      .selectFrom("device_machines")
      .select(["program_version", "last_seen_at"])
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow();
    expect(row.program_version).toBe("0.1.0");
    expect(row.last_seen_at).not.toBeNull();
    machine.close();
    await machine.closed;
    // the lease is handed back when the machine leaves
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
      10_000,
      "lease released",
    );
  });

  it("ctx.dialIn.capacity answers the kernel's lowered limit the connection negotiated", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    // the machine announced 69632 bytes, the deployment allows 64 KiB: ready carries the smaller
    const { maxFrameBytes } = await machine.ready;
    expect(maxFrameBytes).toBe(MAX_FRAME_BYTES);
    const res = await fetch(
      `http://127.0.0.1:${k.port}/plugins/fake-dial-in/capacity?deviceId=${m.deviceId}`,
    );
    expect(await res.json()).toEqual({ ok: true, capacity: { maxFrameBytes } });
    expect(await relay.capacity(m.deviceId)).toEqual({ maxFrameBytes });
    machine.close();
    await machine.closed;
  });

  it("resolves the device owner for its provider and refuses a different provider or org", async () => {
    const { deviceId } = await connected();
    const sibling = await createOrg(await session(k, "owner"), "Sibling");
    await enableExtensions(raw, sibling, "fake-dial-in");
    const access = k.app.get(DialInAccess);

    expect(await access.servedOrg("fake-dial-in", deviceId)).toBe(orgId);
    expect(await access.servedOrg("different-provider", deviceId)).toBeUndefined();
    expect(
      await withOrgScope(sibling, () => access.servedOrg("fake-dial-in", deviceId)),
    ).toBeUndefined();
  });

  it("a result is stored with the grace + deadline TTL and a cancel is forwarded", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    await held(m.deviceId);
    const ac = new AbortController();
    const call = relay
      .request(m.deviceId, execBody(m.deviceId), {
        timeoutMs: 8000,
        signal: ac.signal,
      })
      .catch((e: unknown) => e);
    const req = (await machine.next((f) => f.type === "req")) as KernelReq;
    ac.abort(new Error("stop"));
    await call;
    // taken by the machine: the give-up is a cancel, forwarded to the socket
    expect(await machine.next((f) => f.type === "cancel" && f.id === req.id)).toBeTruthy();
    // a late result is still stored (TTL grace 5 s + deadline 8 s + margin), nobody reads it
    machine.respond(req.id, EXEC_RESULT);
    const ttl = await waitFor(async () => {
      const t = await redis.pttl(deviceResKey(req.id));
      return t > 0 ? t : null;
    });
    expect(ttl).toBeGreaterThan(8000 + 5000);
    machine.close();
  });

  it("a frame before hello closes 4400; a frame over maxFrameBytes closes 1009", async () => {
    const m = await connected();
    const early = new EnvelopeMachine(url, m.credential, undefined, { hello: false });
    await early.opened;
    early.respond(randomUUID(), null);
    expect((await early.closed).code).toBe(4400);

    const big = new EnvelopeMachine(url, m.credential);
    await big.opened;
    await held(m.deviceId);
    big.respond(randomUUID(), "x".repeat(MAX_FRAME_BYTES + 1));
    expect((await big.closed).code).toBe(1009);
  });

  it("revoking closes the socket with 4003 and refuses reconnects", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    await held(m.deviceId);
    // another machine's revocation (a replacement sign-in) leaves this connection alone (R16)
    await redis.publish(
      `cap:kernel:${deviceRevokedTopic(m.deviceId)}`,
      JSON.stringify({ machineId: randomUUID() }),
    );
    await sleep(300);
    expect(machine.ws.readyState).toBe(machine.ws.OPEN);
    await withOrgScope(orgId, () => machines.revokeActive(m.deviceId, "revoked"));
    // the stop frame goes out before the close
    expect(await machine.next((f) => f.type === "stop")).toEqual({ type: "stop", reason: "stop" });
    const closed = await machine.closed;
    expect(closed.code).toBe(4003);
    expect(closed.reason).toBe("the machine was disconnected");
    const again = await refusal(url, {
      Authorization: `Bearer ${m.credential}`,
      "X-Capybara-Device-Protocol": FAKE_DIAL_IN_PROTOCOL,
    });
    expect(again?.status).toBe(401);
  });

  it("a held connection whose device was deleted meanwhile closes as deleted at its re-check", async () => {
    const gw = k.app.get(DialInGateway);
    // a connection reads the ping interval when it schedules its next ping
    gw.pingIntervalMs = 100;
    gw.reauthEveryMs = 0;
    try {
      const m = await connected();
      const machine = new EnvelopeMachine(url, m.credential);
      await machine.opened;
      await held(m.deviceId);
      await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${m.deviceId}`.execute(
        raw,
      );
      const closed = await machine.closed;
      expect(closed.code).toBe(4003);
      expect(closed.reason).toBe("the device was deleted");
    } finally {
      gw.pingIntervalMs = 20_000;
      gw.reauthEveryMs = 60_000;
    }
  });

  it("a held connection whose machine was revoked meanwhile closes as disconnected at its re-check", async () => {
    const gw = k.app.get(DialInGateway);
    // a connection reads the ping interval when it schedules its next ping
    gw.pingIntervalMs = 100;
    gw.reauthEveryMs = 0;
    try {
      const m = await connected();
      const machine = new EnvelopeMachine(url, m.credential);
      await machine.opened;
      await held(m.deviceId);
      await sql`UPDATE capybara.device_machines SET revoked_at = now() WHERE id = ${m.machineId}`.execute(
        raw,
      );
      // No disconnect hint was published. Reconnect must still consult durable revocation.
      const again = await refusal(url, {
        Authorization: `Bearer ${m.credential}`,
        "X-Capybara-Device-Protocol": FAKE_DIAL_IN_PROTOCOL,
      });
      expect(again?.status).toBe(401);
      const closed = await machine.closed;
      expect(closed.code).toBe(4003);
      expect(closed.reason).toBe("the machine was disconnected");
    } finally {
      gw.pingIntervalMs = 20_000;
      gw.reauthEveryMs = 60_000;
    }
  });

  it("a newer connection of the same device replaces the older one (4002)", async () => {
    const m = await connected();
    const first = new EnvelopeMachine(url, m.credential);
    await first.opened;
    const firstToken = await held(m.deviceId);
    const second = new EnvelopeMachine(url, m.credential, (req) =>
      req.op === "exec" ? EXEC_RESULT : undefined,
    );
    await second.opened;
    expect((await first.closed).code).toBe(4002);
    await waitFor(async () => {
      const t = await redis.get(deviceLeaseKey(m.deviceId));
      return t !== null && t !== firstToken;
    });
    await waitFor(() => relay.connection(m.deviceId).catch(() => null));
    expect(
      await relay.request(m.deviceId, execBody(m.deviceId), {
        timeoutMs: 6000,
        signal: AbortSignal.timeout(20_000),
      }),
    ).toEqual(EXEC_RESULT);
    second.close();
  });

  it("a result for an unknown request writes no key and publishes nothing", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    await held(m.deviceId);
    const id = randomUUID();
    const sub = new Redis(rd.url);
    const heard: string[] = [];
    sub.on("message", (_ch, msg: string) => heard.push(msg));
    await sub.subscribe(`cap:kernel:${deviceResTopic(id)}`);
    machine.respond(id, EXEC_RESULT);
    await sleep(500);
    expect(await redis.exists(deviceResKey(id))).toBe(0);
    expect(heard).toEqual([]);
    expect(machine.ws.readyState).toBe(machine.ws.OPEN);
    sub.disconnect();
    machine.close();
  });

  it("a result for a request taken for another device is dropped", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    await held(m.deviceId);
    const id = randomUUID();
    const other = randomUUID();
    await redis.set(deviceTakenKey(id), other, "PX", 60_000);
    machine.respond(id, EXEC_RESULT);
    await sleep(500);
    expect(await redis.exists(deviceResKey(id))).toBe(0);
    expect(await redis.get(deviceTakenKey(id))).toBe(other);
    machine.close();
  });

  it("a result flushed after a reconnect on a new socket is accepted", async () => {
    const m = await connected();
    const first = new EnvelopeMachine(url, m.credential);
    await first.opened;
    await held(m.deviceId);
    const call = relay.request(m.deviceId, execBody(m.deviceId), {
      timeoutMs: 20_000,
      signal: AbortSignal.timeout(30_000),
    });
    const req = (await first.next((f) => f.type === "req")) as KernelReq;
    expect(await redis.get(deviceTakenKey(req.id))).toBe(m.deviceId);
    first.close();
    await first.closed;
    await waitFor(async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null);
    // the program flushes what finished while it was away once the kernel is ready (protocol 3:
    // a result before `ready` is a protocol error)
    const second = new EnvelopeMachine(url, m.credential);
    await second.ready;
    second.respond(req.id, EXEC_RESULT);
    expect(await call).toEqual(EXEC_RESULT);
    second.close();
  });

  it("a result flushed by the same program run after a reconnect is still accepted", async () => {
    const m = await connected();
    const first = new EnvelopeMachine(url, m.credential, undefined, { hello: false });
    await first.opened;
    first.hello({ programRunId: "run-1" });
    await first.ready;
    const call = relay.request(m.deviceId, execBody(m.deviceId), {
      timeoutMs: 20_000,
      signal: AbortSignal.timeout(30_000),
    });
    const req = (await first.next((f) => f.type === "req")) as KernelReq;
    first.close();
    await first.closed;
    // a socket blip: the same process connects again and flushes the result it kept
    const second = new EnvelopeMachine(url, m.credential, undefined, { hello: false });
    await second.opened;
    second.hello({ programRunId: "run-1" });
    await second.ready;
    second.respond(req.id, EXEC_RESULT);
    expect(await call).toEqual(EXEC_RESULT);
    second.close();
  });

  it("a request sent to an earlier program run ends once the machine reconnects as a new run", async () => {
    const m = await connected();
    const first = new EnvelopeMachine(url, m.credential, undefined, { hello: false });
    await first.opened;
    first.hello({ programRunId: "run-1" });
    await first.ready;
    const started = Date.now();
    // a long command: without the evidence the call would wait for its whole deadline
    const call = relay
      .request(m.deviceId, execBody(m.deviceId), {
        timeoutMs: 600_000,
        signal: AbortSignal.timeout(900_000),
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    const req = (await first.next((f) => f.type === "req")) as KernelReq;
    // the program crashes and its service manager starts a new process
    first.close();
    await first.closed;
    const second = new EnvelopeMachine(url, m.credential, undefined, { hello: false });
    await second.opened;
    second.hello({ programRunId: "run-2" });
    await second.ready;
    const e = await call;
    expect(e).toBeInstanceOf(DeviceProgramRestartedError);
    // ended on the evidence (a poll or two), never at the deadline
    expect(Date.now() - started).toBeLessThan(30_000);
    // the old request is given up: the new run is told to cancel it (it never ran there)
    expect(await second.next((f) => f.type === "cancel" && f.id === req.id)).toBeTruthy();
    second.close();
  });

  it("a non-WebSocket Upgrade header (h2c) on an ordinary API call is answered by its route", async () => {
    // with Connection: upgrade (Node's upgrade path): answered, then the socket is closed
    const declined = await rawUpgrade("/healthz", "h2c");
    expect(declined.data.startsWith("HTTP/1.1 200"), declined.data).toBe(true);
    expect(declined.closed).toBe(true);
    // without it: an ordinary keep-alive request
    const plain = await rawUpgrade("/healthz", "h2c", "keep-alive");
    expect(plain.data.startsWith("HTTP/1.1 200"), plain.data).toBe(true);
  });

  it("an upgrade request to another path is answered 404 and its socket closed", async () => {
    for (const path of ["/healthz", "/api/v1/setup"]) {
      const answer = await rawUpgrade(path, "WebSocket");
      expect(answer.data.startsWith("HTTP/1.1 404"), `${path}: ${answer.data}`).toBe(true);
      expect(answer.closed, path).toBe(true);
    }
  });

  it("two near-simultaneous newcomers end with exactly one holder", async () => {
    const m = await connected();
    const holder = new EnvelopeMachine(url, m.credential);
    await holder.opened;
    await held(m.deviceId);
    const a = new EnvelopeMachine(url, m.credential);
    const b = new EnvelopeMachine(url, m.credential);
    expect((await holder.closed).code).toBe(4002);
    const loser = await Promise.race([
      a.closed.then((c) => ({ c, other: b })),
      b.closed.then((c) => ({ c, other: a })),
    ]);
    expect([4002, 4409]).toContain(loser.c.code);
    await sleep(1000);
    expect(loser.other.ws.readyState).toBe(loser.other.ws.OPEN);
    expect(await redis.get(deviceLeaseKey(m.deviceId))).not.toBeNull();
    a.close();
    b.close();
  });

  it("a lease held elsewhere that is never handed back closes the claim with 4409", async () => {
    const m = await connected();
    await redis.set(deviceLeaseKey(m.deviceId), "stuck", "PX", 60_000);
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    expect((await machine.closed).code).toBe(4409);
    await redis.del(deviceLeaseKey(m.deviceId));
  });

  it("a lost lease closes the socket with 4001", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.opened;
    await held(m.deviceId);
    // the key taken by someone else: the next renewal (every TTL/3) fails
    await redis.set(deviceLeaseKey(m.deviceId), "someone-else", "PX", 60_000);
    expect((await machine.closed).code).toBe(4001);
    expect(await redis.get(deviceLeaseKey(m.deviceId))).toBe("someone-else");
    await redis.del(deviceLeaseKey(m.deviceId));
  });

  it("a machine that misses two pongs is terminated", async () => {
    const gw = k.app.get(DialInGateway);
    gw.pingIntervalMs = 200;
    try {
      const m = await connected();
      const machine = new EnvelopeMachine(url, m.credential, undefined, { autoPong: false });
      await machine.opened;
      // terminated without a close frame
      expect((await machine.closed).code).toBe(1006);
      await waitFor(async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null);
    } finally {
      gw.pingIntervalMs = 20_000;
    }
  });

  it("binds a hello row to the credential's org under RLS and keeps detached work scoped", async () => {
    const signed = await connected();
    const handler = k.app.get(DeviceProviders).forDevice("fake-dial-in")?.impl.dialIn;
    if (!handler) throw new Error("The fixture has no dial-in handler");

    const login = `hello_scope_${randomUUID().replaceAll("-", "")}`;
    const address = new URL(pgc.url);
    address.username = login;
    address.password = randomUUID();
    await sql`CREATE ROLE ${sql.id(login)} LOGIN PASSWORD ${sql.lit(address.password)}`.execute(
      raw,
    );
    // A database prepared for split roles gives PUBLIC no CONNECT.
    const database = sql.id(decodeURIComponent(address.pathname.slice(1)));
    await sql`GRANT CONNECT ON DATABASE ${database} TO ${sql.id(login)}`.execute(raw);
    const pool = createDb(address.toString(), 1, undefined, { rls: "enforce" });
    try {
      await raw.transaction().execute(async (tx) => {
        await sql`CREATE SCHEMA hello_scope; SET LOCAL search_path TO hello_scope`.execute(tx);
        await sql.raw(EXTENSION_RLS_PREDICATE).execute(tx);
        await sql`CREATE TABLE connections (id text PRIMARY KEY, org_id text NOT NULL);
          ALTER TABLE connections ENABLE ROW LEVEL SECURITY;
          ALTER TABLE connections FORCE ROW LEVEL SECURITY;
          CREATE POLICY org_scope ON connections USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
          GRANT USAGE ON SCHEMA hello_scope TO ${sql.id(login)};
          GRANT SELECT, INSERT ON connections TO ${sql.id(login)}`.execute(tx);
      });

      const onHello = handler.onHello.bind(handler);
      const resume = gate();
      const detached = gate();
      let detachedScope: ReturnType<typeof currentScope>;
      const spy = vi.spyOn(handler, "onHello").mockImplementation(async (...args) => {
        void resume.promise.then(() => {
          detachedScope = currentScope();
          detached.open();
        });
        const [deviceId, , , connection] = args;
        await sql`INSERT INTO hello_scope.connections (id, org_id)
          VALUES (${deviceId}, ${connection.orgId})`.execute(pool);
        return onHello(...args);
      });
      const machine = new EnvelopeMachine(url, signed.credential);
      try {
        await Promise.race([
          machine.ready,
          machine.closed.then(({ code, reason }) => {
            throw new Error(`Hello was refused (${code}): ${reason}`);
          }),
        ]);
        expect(spy.mock.calls[0]?.[3].orgId).toBe(orgId);
        resume.open();
        await detached.promise;
        expect(detachedScope).toEqual({ kind: "org", orgId });

        const read = () =>
          sql<{ org_id: string }>`SELECT org_id FROM hello_scope.connections`.execute(pool);
        expect((await withOrgScope(orgId, read)).rows).toEqual([{ org_id: orgId }]);
        expect((await withOrgScope("sibling-org", read)).rows).toEqual([]);
      } finally {
        resume.open();
        spy.mockRestore();
        machine.close();
      }
    } finally {
      await pool.destroy();
      await sql`DROP SCHEMA IF EXISTS hello_scope CASCADE;
        REVOKE CONNECT ON DATABASE ${database} FROM ${sql.id(login)};
        DROP ROLE ${sql.id(login)}`.execute(raw);
    }
  });

  it("a hello whose handling rejects closes the socket with 1011 and no rejection escapes", async () => {
    const m = await connected();
    const gw = k.app.get(DialInGateway);
    const handler = k.app.get(DeviceProviders).forDevice("fake-dial-in")?.impl.dialIn;
    if (!handler) throw new Error("The fixture has no dial-in handler");
    const escaped: unknown[] = [];
    const leaked = gate();
    const onUnhandled = (reason: unknown) => {
      escaped.push(reason);
      leaked.open();
    };
    process.on("unhandledRejection", onUnhandled);
    // the provider fails the hello, and a step of the welcome outside its try blocks fails too
    const hello = vi.spyOn(handler, "onHello").mockRejectedValue(new Error("provider failed"));
    const info = gw.log.info.bind(gw.log);
    const log = vi.spyOn(gw.log, "info").mockImplementation((message, ...rest) => {
      if (message === "device provider refused a hello") throw new Error("welcome failed");
      info(message, ...rest);
    });
    try {
      const machine = new EnvelopeMachine(url, m.credential);
      const closed = await Promise.race([machine.closed, leaked.promise.then(() => null)]);
      expect(escaped).toEqual([]);
      expect(closed?.code).toBe(1011);
      await waitFor(
        async () => (await redis.get(deviceLeaseKey(m.deviceId))) === null,
        10_000,
        "lease released",
      );
      // a rejection is reported after the microtask queue drains
      await new Promise((r) => setImmediate(r));
      expect(escaped).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      log.mockRestore();
      hello.mockRestore();
    }
  });

  it.each(["failed", "timeout", "codec"] as const)(
    "logs only a bounded close failure code (%s)",
    async (code) => {
      const m = await connected();
      const machine = new EnvelopeMachine(url, m.credential);
      await machine.ready;
      const gw = k.app.get(DialInGateway);
      const handler = k.app.get(DeviceProviders).forDevice("fake-dial-in")?.impl.dialIn;
      if (!handler?.onClose) throw new Error("the fixture has no close handler");
      const hash = createHash("sha256").update(m.credential).digest("hex");
      const logged = gate();
      const warning = vi.spyOn(gw.log, "warn").mockImplementation((message, fields) => {
        if (message === "device provider failed onClose" && fields?.deviceId === m.deviceId)
          logged.open();
      });
      const fail = vi.spyOn(handler, "onClose").mockImplementation(async (id) => {
        if (id !== m.deviceId) return;
        if (code === "timeout") return new Promise<void>(() => {});
        const detail = { authorization: `Bearer ${m.credential}`, hash, rawIdentity: m.accountId };
        if (code === "codec") {
          deviceJson(detail, 4096);
          return;
        }
        throw new Error(JSON.stringify(detail));
      });
      try {
        machine.close();
        await logged.promise;
        const output = JSON.stringify(warning.mock.calls);
        expect(output).toContain(m.deviceId);
        expect(output).not.toContain("Bearer ");
        expect(output).not.toContain(m.credential);
        expect(output).not.toContain(hash);
        expect(output).not.toContain(m.accountId);
        expect(warning).toHaveBeenCalledWith("device provider failed onClose", {
          deviceId: m.deviceId,
          code: code === "timeout" ? "timeout" : "failed",
        });
      } finally {
        fail.mockRestore();
        warning.mockRestore();
      }
    },
  );

  it("stopping the kernel closes the socket with 1001 and releases the lease", async () => {
    const m = await connected();
    const machine = new EnvelopeMachine(url, m.credential);
    await machine.ready;
    const handler = k.app.get(DeviceProviders).forDevice("fake-dial-in")?.impl.dialIn;
    if (!handler?.onClose) throw new Error("the fixture has no close handler");
    const topics = [deviceTakeoverTopic, deviceReqTopic, deviceRevokedTopic].map(
      (topic) => `cap:kernel:${topic(m.deviceId)}`,
    );
    const counts = async () =>
      (await redis.pubsub("NUMSUB", ...topics)).filter((_, i) => i % 2 === 1).map(Number);
    expect(await counts()).toEqual([1, 1, 1]);
    const onClose = handler.onClose.bind(handler);
    const scopes: unknown[] = [];
    const entered = gate();
    const finish = gate();
    const spy = vi.spyOn(handler, "onClose").mockImplementation(async (...args) => {
      entered.open();
      await finish.promise;
      scopes.push(currentScope());
      return onClose(...args);
    });
    try {
      const gw = k.app.get(DialInGateway);
      const shutdown = k.close();
      await entered.promise;
      // A second drain must include the notification even after the socket is forgotten.
      let stopped = false;
      const stopping = gw.stop().then(() => {
        stopped = true;
      });
      expect(await redis.get(deviceLeaseKey(m.deviceId))).toBeNull();
      expect(await counts()).toEqual([0, 0, 0]);
      expect(stopped).toBe(false);
      finish.open();
      await Promise.all([stopping, shutdown]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(scopes).toEqual([{ kind: "org", orgId }]);
    } finally {
      finish.open();
      spy.mockRestore();
    }
    expect((await machine.closed).code).toBe(1001);
    expect(await redis.get(deviceLeaseKey(m.deviceId))).toBeNull();
  });
});
