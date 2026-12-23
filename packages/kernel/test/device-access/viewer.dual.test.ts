import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDualReplicaHarness,
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  type Harness,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DEVICE_STREAM_TICKET_PREFIX } from "../../src/device-access/device-access.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { viewerProtocol } from "../../src/ui/viewer-binding.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { enableExtensions, PW, waitFor } from "../helpers/runs.js";

/**
 * The viewer endpoint across gateway replicas (browser use spec §6.2): a local device's service
 * stream opens only on the gateway replica holding the machine's socket, so a viewer that reaches
 * another gateway replica hops there once (`/internal/device-stream/<ticketId>`, authenticated
 * with an HMAC under the kernel's key); frames never pass through Redis or PG. Replica A (index 0)
 * runs only the gateway role and holds the machine; replica B (index 1) runs api, worker and
 * gateway and takes the viewer.
 */

const PLUGIN = "fake-dial-in";
/** The extension whose approved manifest declares the `echo` service. */
const FAKE_DEVICE_ACCESS = fileURLToPath(
  new URL("../fixtures/extensions/fake-device-access/index.ts", import.meta.url),
);
const HELLO = { revision: "r1", outsideSandbox: false };

let h: Harness;
let raw: ReturnType<typeof createDb>;
let redis: Redis;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let extensionsDir: string;
let cookie = "";
let ownerId: string;
let orgId: string;
const open: FakeDialInMachine[] = [];

type Json = Record<string, unknown>;

function parseObject(text: string, stage: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
  } catch {
    // Parser errors can include part of a credential-bearing response.
  }
  throw new Error(stage);
}

async function callTo(
  replica: 0 | 1,
  method: string,
  path: string,
  body?: unknown,
  session = cookie,
) {
  const res = await h.requestTo(replica, path, {
    method,
    headers: {
      "x-capybara-csrf": "1",
      ...(session !== "" && { cookie: session }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text === "" ? {} : parseObject(text, "Invalid fixture response"),
  };
}

async function loginOwner() {
  const login = await callTo(1, "POST", "/api/v1/auth/login", { login: "owner", password: PW }, "");
  expect(login.status).toBe(200);
  expect((login.json.account as Json)?.id === ownerId).toBe(true);
  const session = login.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  if (!session) throw new Error("Missing owner session");
  return session;
}

async function expectSession(sessionId: string, revoked: boolean) {
  // Use the pool even while the other connection holds the devices barrier.
  const { rows } = await sql<{ live: boolean; revoked: boolean }>`
    SELECT revoked_at IS NULL AND expires_at > now() AS live, revoked_at IS NOT NULL AS revoked
    FROM capybara.sessions WHERE id = ${sessionId} AND account_id = ${ownerId}
  `.execute(raw);
  expect(rows).toEqual([{ live: !revoked, revoked }]);
}

async function logout(session: string, sessionId: string) {
  await expectSession(sessionId, false);
  expect((await callTo(1, "POST", "/api/v1/auth/logout", undefined, session)).status).toBe(204);
  await expectSession(sessionId, true);
}

/** Follow the panel's two HTTP requests. The plugin only sees the signed embed. */
async function mintViewer(conversationId: string, session: string) {
  const issued = await callTo(
    1,
    "POST",
    `/api/v1/orgs/${orgId}/ui/embeds/fake-device-access/viewer/token`,
    { conversationId },
    session,
  );
  expect(issued.status).toBe(200);
  const { token, viewerProof } = issued.json;
  if (
    typeof token !== "string" ||
    !/^cap_emb_[\w-]+\.[\w-]+$/.test(token) ||
    typeof viewerProof !== "string" ||
    !/^[\w-]{43}$/.test(viewerProof)
  )
    throw new Error("Missing viewer pair");
  const minted = await h.requestTo(1, "/plugins/fake-device-access/ui/ticket", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(minted.status).toBe(200);
  const { url } = parseObject(await minted.text(), "Invalid ticket response");
  const id =
    typeof url === "string"
      ? /^https:\/\/cap\.example\/device\/stream\?ticket=([\w-]{32})$/.exec(url)?.[1]
      : undefined;
  if (!id) throw new Error("Invalid viewer ticket");
  const { accountId, sessionId } = parseObject(
    (await redis.get(DEVICE_STREAM_TICKET_PREFIX + id)) ?? "",
    "Invalid issued ticket record",
  );
  expect(accountId === ownerId).toBe(true);
  if (typeof sessionId !== "string" || !/^[\da-f-]{36}$/i.test(sessionId))
    throw new Error("Invalid issuing session");
  await expectSession(sessionId, false);
  return { id, proof: viewerProof, sessionId };
}

beforeAll(async () => {
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  extensionsDir = await mkdtemp(join(tmpdir(), "cap-viewer-dual-"));
  h = await createDualReplicaHarness({
    extensions: [MODEL_FAKE, FAKE_DEVICE_ACCESS],
    bootstrap: { dir: bootstrap.dir, manifest: bootstrap.manifest },
    roles: [["gateway"], ["api", "worker", "gateway"]],
    config: {
      auth: { cookieSecure: false },
      extensionHost: { dir: extensionsDir },
      http: { publicUrl: "https://cap.example" },
      devices: { maxPersonal: 50 },
    },
  });
  raw = createDb(h.dbUrl, 2);
  redis = new Redis(h.redisUrl);
  ownerId = (
    await accountsFor(kernelDb(raw)).createLocal({ login: "owner", password: PW, displayName: "O" })
  ).id;
  cookie = await loginOwner();
  const org = await callTo(1, "POST", "/api/v1/orgs", { name: "Acme" });
  expect(org.status).toBe(201);
  orgId = (org.json.org as { id: string }).id;
  await enableExtensions(raw, orgId, PLUGIN, "fake-device-access");
});

afterAll(async () => {
  for (const m of open.splice(0)) await m.close();
  await raw?.destroy();
  redis?.disconnect();
  await h?.stop();
  await bootstrap?.cleanup();
  if (extensionsDir) await rm(extensionsDir, { recursive: true, force: true });
});

/** Signs a fake machine in into a new device of the fixture provider (owned by the owner). */
async function signIn() {
  const keys = await redis.keys("throttler:*");
  if (keys.length > 0) await redis.del(...keys);
  const a = await callTo(1, "POST", "/api/v1/device/authorize", {
    name: "box",
    os: "linux",
    arch: "x64",
    programVersion: "0.0.0-fake",
    protocol: FAKE_DIAL_IN_PROTOCOL,
  });
  expect(a.status).toBe(200);
  const c = await callTo(1, "POST", "/api/v1/device/confirm", {
    userCode: a.json.userCode,
    orgId,
    provider: PLUGIN,
    name: `Box ${randomUUID().slice(0, 8)}`,
  });
  expect(c.status).toBe(200);
  const t = await callTo(1, "POST", "/api/v1/device/token", { deviceCode: a.json.deviceCode });
  expect(t.status).toBe(200);
  return t.json as { credential: string; deviceId: string };
}

const wsBase = (replica: 0 | 1) => `ws://127.0.0.1:${h.replicas[replica].port}`;

/**
 * A device held by a machine on replica A that echoes every stream, a running instance row and
 * a conversation of the owner bound to it. Each ticket comes from the child's embed route.
 */
async function heldDevice(opts: { maxFrameBytes?: number } = {}) {
  const { credential, deviceId } = await signIn();
  const machine = await FakeDialInMachine.connect({
    url: `${wsBase(0)}/device/connect`,
    credential,
    hello: HELLO,
    ...(opts.maxFrameBytes !== undefined && { maxFrameBytes: opts.maxFrameBytes }),
  });
  open.push(machine);
  // The first stream publishes the instance network policy through a rules-bearing stat.
  machine.onRequest((body) => {
    if ((body as { op?: string }).op === "stat") return { size: 0, isDir: true };
    throw new Error("Unexpected viewer operation");
  });
  const opens: unknown[] = [];
  /** Every stream message the machine got, per stream, as text. */
  const streams: string[][] = [];
  machine.onStream((o, s) => {
    opens.push(o);
    const got: string[] = [];
    streams.push(got);
    s.onMessage((m) => {
      got.push(Buffer.from(m).toString("utf8"));
      void s.send(m);
    });
  });
  await waitFor(() => redis.get(deviceLeaseKey(deviceId)), 10_000, "lease held");
  await sql`INSERT INTO capybara.device_instances
      (device_id, org_id, provider, status, fs_status, handle, fs_handle, had_instance)
    VALUES (${deviceId}, ${orgId}, ${PLUGIN}, 'running', 'ready',
      ${JSON.stringify({ id: deviceId })}::jsonb, ${JSON.stringify({ id: deviceId })}::jsonb, true)
  `.execute(raw);
  const agentId = randomUUID();
  const conversationId = randomUUID();
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${agentId}, ${orgId}, ${ownerId}, 'org', 1)`.execute(raw);
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, device_id)
    VALUES (${conversationId}, ${orgId}, ${agentId}, ${ownerId}, ${deviceId})`.execute(raw);
  // a sub-agent conversation of it: the tickets name the child, the root is the conversation
  const childId = randomUUID();
  await sql`INSERT INTO capybara.conversations
      (id, org_id, agent_id, account_id, kind, parent_conversation_id)
    VALUES (${childId}, ${orgId}, ${agentId}, ${ownerId}, 'subagent', ${conversationId})`.execute(
    raw,
  );
  const ticket = (session = cookie) => mintViewer(childId, session);
  return { deviceId, machine, opens, streams, ticket, conversationId, childId };
}

/**
 * A browser's viewer socket. The first message received (the echo of the viewer context the kernel
 * writes first on the stream) resolves `context` and is not a round trip's answer.
 */
function viewer(replica: 0 | 1, { id, proof }: { id: string; proof: string }) {
  const ws = new WebSocket(`${wsBase(replica)}/device/stream?ticket=${id}`, [
    viewerProtocol,
    proof,
  ]);
  let received = 0;
  const waiting: ((m: string) => void)[] = [];
  let first: ((m: string) => void) | null = null;
  const context = new Promise<string>((resolve) => {
    first = resolve;
  });
  ws.on("message", (data: Buffer) => {
    received++;
    const m = data.toString("utf8");
    if (first !== null) {
      first(m);
      first = null;
      return;
    }
    for (const w of waiting.splice(0)) w(m);
  });
  const opened = new Promise<void>((resolve) => ws.once("open", () => resolve()));
  type CloseResult = { code: number; invalidTicket: boolean; revoked: boolean };
  const closed = new Promise<CloseResult>((resolve) => {
    ws.on("close", (code, reason) =>
      resolve({
        code,
        invalidTicket: reason.toString() === "invalid ticket",
        revoked: reason.toString() === "access revoked",
      }),
    );
    ws.on("error", () => {});
  });
  const beforeClose = <T>(pending: Promise<T>) =>
    Promise.race([
      pending,
      closed.then(({ code }) => {
        throw new Error(`Viewer closed early (${code})`);
      }),
    ]);
  const roundTrip = async (text: string): Promise<string> => {
    const answer = new Promise<string>((resolve) => waiting.push(resolve));
    await beforeClose(opened);
    ws.send(Buffer.from(text, "utf8"));
    return beforeClose(answer);
  };
  return {
    ws,
    context,
    closed,
    roundTrip,
    opened: () => beforeClose(opened),
    readContext: () => beforeClose(context),
    received: () => received,
  };
}

async function expectRefused(v: ReturnType<typeof viewer>) {
  try {
    const result = await Promise.race([v.closed, v.context.then(() => null)]);
    expect(result?.code).toBe(4401);
    expect(result?.invalidTicket).toBe(true);
    expect(v.received()).toBe(0);
  } finally {
    v.ws.close();
    await v.closed;
  }
}

async function waitReleased(deviceId: string) {
  await waitFor(async () => (await redis.zcard(`capk:sandbox-streams:${deviceId}`)) === 0);
}

describe("device stream viewer across replicas (dual replica)", () => {
  it("rejects another login of the same owner without consuming the issuing pair", async () => {
    const d = await heldDevice();
    const otherSession = await loginOwner();
    const issued = await d.ticket();
    const other = await d.ticket(otherSession);
    try {
      expect(issued.sessionId !== other.sessionId).toBe(true);
      await expectRefused(viewer(1, { id: issued.id, proof: other.proof }));
      expect(d.machine.streamOpens).toHaveLength(0);
      expect(await redis.exists(DEVICE_STREAM_TICKET_PREFIX + issued.id)).toBe(1);

      for (const pair of [issued, other]) {
        const accepted = viewer(1, pair);
        try {
          expect(await accepted.roundTrip("matched")).toBe("matched");
          expect(accepted.ws.protocol === viewerProtocol).toBe(true);
        } finally {
          accepted.ws.close();
          await accepted.closed;
          await waitReleased(d.deviceId);
        }
      }
      await expectRefused(viewer(1, issued));
      expect(d.machine.streamOpens).toHaveLength(2);
    } finally {
      await logout(otherSession, other.sessionId);
    }
  });

  it("rechecks the issuing session on the holder after entry", async () => {
    const d = await heldDevice();
    const issuer = await loginOwner();
    const issued = await d.ticket(issuer);
    const key = DEVICE_STREAM_TICKET_PREFIX + issued.id;
    expect(await redis.exists(key)).toBe(1);
    const hop = `capk:device-stream-hop:${issued.id}`;
    // Between takeTicket and the hop, forDevice reads devices. Hold just this fixture database's
    // table until logout commits. The machine's streamOpenGate would be after the holder's check.
    let pending: ReturnType<typeof viewer> | undefined;
    try {
      const socket = await raw.transaction().execute(async (trx) => {
        await sql`LOCK TABLE capybara.devices IN ACCESS EXCLUSIVE MODE`.execute(trx);
        pending = viewer(1, issued);
        await waitFor(async () => (await redis.exists(key)) === 0, 10_000, "entry took ticket");
        await logout(issuer, issued.sessionId);
        expect(await redis.exists(hop)).toBe(0);
        return pending;
      });
      await expectRefused(socket);
    } finally {
      pending?.ws.close();
      await pending?.closed;
    }
    expect(await redis.exists(hop)).toBe(1);
    expect(d.machine.streamOpens).toHaveLength(0);
    expect(await redis.zcard(`capk:sandbox-streams:${d.deviceId}`)).toBe(0);
  });

  it("closes a bridged viewer on logout and leaves the owner's other login usable", async () => {
    const d = await heldDevice();
    const issuer = await loginOwner();
    const issued = await d.ticket(issuer);
    const active = viewer(1, issued);
    try {
      expect(await active.roundTrip("before logout")).toBe("before logout");
      expect(await redis.exists(`capk:device-stream-hop:${issued.id}`)).toBe(1);
      expect(d.machine.streamOpens).toHaveLength(1);
      await logout(issuer, issued.sessionId);
      // Wait for the holder's normal periodic check without changing its interval.
      const result = await active.closed;
      expect(result.code).toBe(4401);
      expect(result.revoked).toBe(true);
      await waitFor(
        async () => {
          const { rows } = await sql`SELECT 1 FROM capybara.audit_events
            WHERE action = 'browser.view_closed' AND target = ${d.deviceId}
            AND detail->>'code' = '4401'`.execute(raw);
          return rows.length === 1;
        },
        10_000,
        "holder audited revoked viewer",
      );
      expect(await redis.zcard(`capk:sandbox-streams:${d.deviceId}`)).toBe(0);
    } finally {
      active.ws.close();
      await active.closed;
    }
    const other = await d.ticket();
    expect(other.sessionId !== issued.sessionId).toBe(true);
    const independent = viewer(1, other);
    try {
      expect(await independent.roundTrip("still signed in")).toBe("still signed in");
    } finally {
      independent.ws.close();
      await independent.closed;
      await waitReleased(d.deviceId);
    }
  });

  it("viewer on the non-holding gateway hops to the holder", async () => {
    const d = await heldDevice();
    // B does not hold the machine: it hops to A, which opens the stream over the socket
    const v = viewer(1, await d.ticket());
    expect(await v.roundTrip("one")).toBe("one");
    expect(await v.roundTrip("two")).toBe("two");
    // the machine is asked for the service by its id (`<extension>.<name>`)
    expect(d.opens).toEqual([{ service: "fake-device-access.echo" }]);
    v.ws.close(1000);
    expect((await v.closed).code).toBe(1000);
    // the holder audits the open and the close, once each
    const rows = async (action: string) =>
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM capybara.audit_events
          WHERE action = ${action} AND target = ${d.deviceId}`.execute(raw)
      ).rows[0]?.n;
    await waitFor(async () => (await rows("browser.view_closed")) === 1);
    expect(await rows("browser.view")).toBe(1);

    // on the holder itself the viewer opens locally
    const local = viewer(0, await d.ticket());
    expect(await local.roundTrip("here")).toBe("here");
    local.ws.close(1000);
    await local.closed;

    // the machine drops: an open viewer closes with 4409 (device-offline)
    const late = viewer(1, await d.ticket());
    expect(await late.roundTrip("x")).toBe("x");
    await d.machine.close();
    expect((await late.closed).code).toBe(4409);
  });

  it("after a hop the machine's first stream message is the kernel's viewer context", async () => {
    const d = await heldDevice();
    const context = {
      kind: "viewer",
      conversationId: d.childId,
      rootConversationId: d.conversationId,
    };
    /**
     * Opens a viewer on `replica` whose `early` messages are written to its socket while the
     * machine holds the holder's stream open, then lets the stream open.
     */
    const earlyViewer = async (replica: 0 | 1, early: string[]) => {
      let release!: () => void;
      d.machine.streamOpenGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const opensBefore = d.machine.streamOpens.length;
      const v = viewer(replica, await d.ticket());
      await v.opened();
      await Promise.all(
        early.map(
          (m) =>
            new Promise<void>((resolve, reject) =>
              v.ws.send(Buffer.from(m, "utf8"), (err) => (err ? reject(err) : resolve())),
            ),
        ),
      );
      await waitFor(
        async () => d.machine.streamOpens.length > opensBefore,
        10_000,
        "the holder opening the stream",
      );
      d.machine.streamOpenGate = undefined;
      release();
      return v;
    };

    // B does not hold the machine: the messages go through the hop and wait on the holder
    const v = await earlyViewer(1, ["a", "b", "c"]);
    expect(parseObject(await v.readContext(), "Invalid context")).toEqual(context);
    v.ws.send(Buffer.from("d", "utf8"));
    await waitFor(async () => (d.streams[0]?.length ?? 0) >= 5, 10_000, "every message");
    expect(d.streams).toHaveLength(1);
    const [got] = d.streams;
    expect(parseObject(got?.[0] ?? "", "Invalid context")).toEqual(context);
    expect(got?.slice(1)).toEqual(["a", "b", "c", "d"]);
    v.ws.close(1000);
    await v.closed;

    // likewise on the holder itself (the direct path)
    const local = await earlyViewer(0, ["e", "f"]);
    expect(parseObject(await local.readContext(), "Invalid context")).toEqual(context);
    local.ws.send(Buffer.from("g", "utf8"));
    await waitFor(async () => (d.streams[1]?.length ?? 0) >= 4, 10_000, "every local message");
    expect(d.streams).toHaveLength(2);
    expect(parseObject(d.streams[1]?.[0] ?? "", "Invalid context")).toEqual(context);
    expect(d.streams[1]?.slice(1)).toEqual(["e", "f", "g"]);
    local.ws.close(1000);
    await local.closed;
  });

  it("a message the machine's frames cannot carry ends the hopped viewer with 1009", async () => {
    // 100 KiB is under the viewer limit, but base64-encoded over the machine's 64 KiB frames
    const d = await heldDevice({ maxFrameBytes: 64 * 1024 });
    const v = viewer(1, await d.ticket());
    expect(await v.roundTrip("fits")).toBe("fits");
    v.ws.send(Buffer.alloc(100 * 1024, 3));
    expect((await v.closed).code).toBe(1009);
    // the holder released the hold and audited the close
    await waitFor(
      async () =>
        (
          await sql<{ n: number }>`SELECT count(*)::int AS n FROM capybara.audit_events
            WHERE action = 'browser.view_closed' AND target = ${d.deviceId}`.execute(raw)
        ).rows[0]?.n === 1,
    );
    await waitFor(async () => (await redis.zcard(`capk:sandbox-streams:${d.deviceId}`)) === 0);
  });

  it("hop with a bad HMAC is refused", async () => {
    const d = await heldDevice();
    const { id: ticket } = await d.ticket();
    const status = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsBase(0)}/internal/device-stream/${ticket}`, { headers });
        ws.on("unexpected-response", (_req, res) => {
          resolve(res.statusCode ?? 0);
          ws.terminate();
        });
        ws.on("open", () => {
          resolve(101);
          ws.terminate();
        });
        ws.on("error", () => {});
      });
    expect(await status({})).toBe(401);
    expect(
      await status({ "x-capybara-hop": "ab".repeat(32), "x-capybara-hop-at": String(Date.now()) }),
    ).toBe(401);
    expect(await status({ "x-capybara-hop": "zz", "x-capybara-hop-at": "soon" })).toBe(401);
    expect(d.opens).toEqual([]);
    // the ticket is still there for the real viewer
    expect(await redis.exists(`${DEVICE_STREAM_TICKET_PREFIX}${ticket}`)).toBe(1);
  });
});
