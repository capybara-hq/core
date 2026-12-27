import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { DeviceStream } from "@capybara-hq/plugin-sdk";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createKeyring } from "../../src/ctx/secrets.js";
import type { DeviceStreamTicket } from "../../src/device-access/device-access.service.js";
import { DeviceStreamViewers, VIEWER_CLOSE } from "../../src/device-access/viewer.js";
import type { StreamBinder, StreamHold } from "../../src/sandbox/sandbox.service.js";
import { BOUND_STREAM_PREFIX, type StreamBinding } from "../../src/sandbox/stream-binding.js";

/**
 * The viewer side of a bound isolated stream (wiring design, "Stream binding for isolated
 * revisions"): the binding is minted only after the hold, its NX marker is written before the
 * open and never cleared, a reused ticket is refused, the lifetime and byte caps end the view with
 * 1012, the record is rechecked every 5 s and an unreadable recheck fails closed, and a drain
 * releases everything once. The kernel's collaborators are fakes; the sockets are real.
 */

vi.mock("../../src/identity/audit.js", () => ({ audit: vi.fn(async () => {}) }));

const record: DeviceStreamTicket = {
  sessionId: "s1",
  binding: "b1",
  proofHash: "p1",
  proofExp: Math.floor(Date.now() / 1000) + 3600,
  orgId: "o1",
  accountId: "a1",
  conversationId: "c1",
  rootConversationId: "c1",
  deviceId: "d1",
  providerName: "device-local",
  service: "echo",
  extension: "demo",
};

let server: WebSocketServer;
let url: string;
const accepted: WebSocket[] = [];
let arrived: ((ws: WebSocket) => void) | undefined;

beforeAll(async () => {
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (ws) => {
    accepted.push(ws);
    arrived?.(ws);
  });
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
const clients: WebSocket[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.terminate();
  for (const s of accepted.splice(0)) s.terminate();
});

/** A machine-side stream: what it was sent, and a way to push or end. */
function deviceStream(o: { capOnSend?: boolean } = {}) {
  const sent: Uint8Array[] = [];
  let capped = false;
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let settle!: (v: { reason: string }) => void;
  const closed = new Promise<{ reason: string }>((resolve) => {
    settle = resolve;
  });
  const close = vi.fn((reason = "closed") => {
    if (ended) return;
    ended = true;
    settle({ reason: capped ? "cap" : reason });
    wake?.();
  });
  const stream: DeviceStream = {
    send: vi.fn(async (m: Uint8Array) => {
      if (ended) throw new Error("closed");
      if (o.capOnSend) {
        // a host stream's send past the byte cap: refused, the stream closing as `cap`
        capped = true;
        throw new Error("closed");
      }
      sent.push(m);
    }),
    close,
    closed,
    messages: (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift() as Uint8Array;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })(),
  };
  return {
    stream,
    sent,
    close,
    push: (m: Uint8Array) => {
      queue.push(m);
      wake?.();
    },
  };
}

interface Harness {
  viewers: DeviceStreamViewers;
  markers: Map<string, number>;
  order: string[];
  bindings: StreamBinding[];
  release: ReturnType<typeof vi.fn>;
  device: ReturnType<typeof deviceStream>;
  ticketCheck: ReturnType<typeof vi.fn>;
  openStream: ReturnType<typeof vi.fn>;
  holderAddress: ReturnType<typeof vi.fn>;
}

function harness(
  o: {
    cloud?: string;
    isolated?: boolean;
    openFails?: boolean;
    openError?: unknown;
    capOnSend?: boolean;
    servingConnection?: string | undefined;
  } = {},
): Harness {
  const markers = new Map<string, number>();
  const order: string[] = [];
  const bindings: StreamBinding[] = [];
  const release = vi.fn(async () => {});
  const device = deviceStream({ capOnSend: o.capOnSend === true });
  const ticketCheck = vi.fn(async () => "stands" as const);
  const openStream = vi.fn(async () => {
    order.push("open");
    if (o.openFails) throw new Error("the machine refused the stream");
    if (o.openError) throw o.openError;
    return device.stream;
  });
  const holdForStream = vi.fn(
    async (_d: string, _o: string, signal: AbortSignal, bind?: StreamBinder) => {
      order.push("hold");
      if (o.isolated !== false) {
        if (!bind) throw new Error("expected a binder");
        // as SandboxService.holdForStream: a refused mint releases the hold it was given
        try {
          bindings.push(await bind({ token: "hold-1", live: async () => true }));
        } catch (err) {
          await release();
          throw err;
        }
      }
      const hold: StreamHold = {
        h: { id: "d1" } as never,
        p: { openStream, declarations: {} as never },
        signal,
        release,
      };
      return hold;
    },
  );
  // a holder elsewhere: a hop would try to reach it
  const holderAddress = vi.fn(async () => "http://127.0.0.1:9");
  const viewers = new DeviceStreamViewers(
    {
      takeTicket: vi.fn(async () =>
        o.cloud ? { ...record, providerName: o.cloud } : record,
      ) as never,
      ticketCheck: ticketCheck as never,
    },
    { holdForStream: holdForStream as never },
    {
      withConfirmedReach: (async (...a: unknown[]) =>
        (a.at(-1) as () => Promise<unknown>)()) as never,
    },
    {
      holdsLocally: () => true,
      holderAddress,
      servingConnectionId: () => ("servingConnection" in o ? o.servingConnection : "connection-1"),
    },
    { forDevice: (async () => (o.cloud ? {} : { plugin: "device-local" })) as never },
    { db: {} } as never,
    {
      lease: vi.fn(async (key: string, _v: string, ttl: number) => {
        order.push("marker");
        if (markers.has(key)) return false;
        markers.set(key, ttl);
        return true;
      }) as never,
    },
    createKeyring(randomBytes(32), []),
    { get: () => ({ devices: { dialIn: { maxFrameBytes: 1 << 20 } } }) as never },
    { debug: vi.fn(), warn: vi.fn() },
  );
  return {
    viewers,
    markers,
    order,
    bindings,
    release,
    device,
    ticketCheck,
    openStream,
    holderAddress,
  };
}

/** Connects a browser socket and serves it with `ticketId`; resolves with its close code. */
async function view(x: Harness, ticketId: string) {
  const socket = new Promise<WebSocket>((resolve) => {
    arrived = resolve;
  });
  const client = new WebSocket(url);
  clients.push(client);
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    client.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  const messages: Buffer[] = [];
  client.on("message", (m) => messages.push(m as Buffer));
  const served = x.viewers.serve(await socket, ticketId, "proof");
  await new Promise<void>((resolve) => client.once("open", () => resolve()));
  return { client, closed, served, messages };
}

const ticket = () => randomBytes(24).toString("base64url");

it("writes the bound marker after the hold and before the open, and keeps it when the open fails", async () => {
  const x = harness({ openFails: true });
  const v = await view(x, ticket());
  expect((await v.closed).code).toBe(VIEWER_CLOSE.gone);
  await v.served;
  expect(x.order).toEqual(["hold", "marker", "open"]);
  // never cleared: the only retry is a new ticket
  expect([...x.markers.keys()]).toHaveLength(1);
  expect([...x.markers.keys()][0]?.startsWith(BOUND_STREAM_PREFIX)).toBe(true);
  expect(x.release).toHaveBeenCalledOnce();
});

it("binds the stream to its ticket's viewer, device, service, hold and connection", async () => {
  const x = harness();
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  const [b] = x.bindings;
  expect(b).toMatchObject({
    orgId: "o1",
    accountId: "a1",
    conversationId: "c1",
    deviceId: "d1",
    provider: "device-local",
    service: "demo.echo",
    holdToken: "hold-1",
    connectionId: "connection-1",
  });
  // the ticket id itself is never kept, only its hash
  expect(JSON.stringify(b)).not.toContain("proof");
  v.client.close();
  await v.served;
});

it("refuses a second open of one ticket with 4401, before any open", async () => {
  const x = harness();
  const id = ticket();
  const first = await view(x, id);
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  // the same ticket reaching a replica again (a replayed hop, a second direct open)
  const second = await view(x, id);
  expect((await second.closed).code).toBe(VIEWER_CLOSE.badTicket);
  await second.served;
  expect(x.openStream).toHaveBeenCalledOnce();
  expect(x.release).toHaveBeenCalledOnce();
  first.client.close();
  await first.served;
});

it("closes with 4409 and writes no marker when this replica no longer serves the machine", async () => {
  const x = harness({ servingConnection: undefined });
  const v = await view(x, ticket());
  expect((await v.closed).code).toBe(VIEWER_CLOSE.offline);
  await v.served;
  expect(x.markers.size).toBe(0);
  expect(x.openStream).not.toHaveBeenCalled();
  expect(x.release).toHaveBeenCalledOnce();
});

it("ends a bound view at its lifetime cap with 1012 and releases everything once", async () => {
  const x = harness();
  x.viewers.boundLifetimeMs = 200;
  const v = await view(x, ticket());
  const closed = await v.closed;
  expect(closed).toEqual({ code: VIEWER_CLOSE.restart, reason: "stream cap" });
  await v.served;
  expect(x.device.close).toHaveBeenCalled();
  expect(x.release).toHaveBeenCalledOnce();
});

it("ends a bound view with 1012 when its stream closes at the byte cap", async () => {
  const x = harness();
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  x.device.stream.close("cap");
  expect(await v.closed).toEqual({ code: VIEWER_CLOSE.restart, reason: "stream cap" });
  await v.served;
  expect(x.release).toHaveBeenCalledOnce();
});

it("rechecks a bound view's record on the 5 s cadence and closes on a lapse", async () => {
  const x = harness();
  x.viewers.boundRecheckMs = 50;
  x.viewers.recheckMs = 60_000;
  x.ticketCheck.mockResolvedValue("stands");
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  x.ticketCheck.mockResolvedValue("revoked");
  expect((await v.closed).code).toBe(VIEWER_CLOSE.badTicket);
  await v.served;
  expect(x.release).toHaveBeenCalledOnce();
});

it("fails closed when a bound view's recheck cannot be read", async () => {
  const x = harness();
  x.viewers.boundRecheckMs = 50;
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  x.ticketCheck.mockRejectedValue(new Error("database down"));
  expect((await v.closed).code).toBe(VIEWER_CLOSE.internal);
  await v.served;
  expect(x.device.close).toHaveBeenCalled();
  expect(x.release).toHaveBeenCalledOnce();
});

it("a replica drain closes bound views for a reconnect and releases everything once", async () => {
  const x = harness();
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  await x.viewers.stop();
  expect((await v.closed).code).toBe(VIEWER_CLOSE.shutdown);
  await v.served;
  expect(x.device.close).toHaveBeenCalled();
  expect(x.release).toHaveBeenCalledOnce();
  expect(x.viewers.count()).toBe(0);
});

it("an in-process provider's view mints nothing and writes no marker", async () => {
  const x = harness({ isolated: false });
  x.viewers.boundLifetimeMs = 50;
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  expect(x.markers.size).toBe(0);
  expect(x.bindings).toHaveLength(0);
  v.client.close();
  // closed by the viewer, never by a cap
  expect((await v.closed).code).not.toBe(VIEWER_CLOSE.restart);
  await v.served;
});

it("closes with 4409 and never hops when the machine moved after the mint", async () => {
  // the marker is written: the same ticket would fail NX on the new holder, so a new ticket
  const x = harness({ openError: { code: "device.stream_elsewhere" } });
  const v = await view(x, ticket());
  expect((await v.closed).code).toBe(VIEWER_CLOSE.offline);
  await v.served;
  expect(x.markers.size).toBe(1);
  expect(x.holderAddress).not.toHaveBeenCalled();
  expect(x.release).toHaveBeenCalledOnce();
});

it("an in-process view whose machine moved still hops with its ticket", async () => {
  const x = harness({ isolated: false, openError: { code: "device.stream_elsewhere" } });
  const v = await view(x, ticket());
  await v.closed;
  await v.served;
  expect(x.holderAddress).toHaveBeenCalledOnce();
});

it("ends a bound view with 1012 when a send reaches the byte cap", async () => {
  const x = harness({ capOnSend: true });
  const v = await view(x, ticket());
  await vi.waitFor(() => expect(x.openStream).toHaveBeenCalledOnce());
  v.client.send(Buffer.from("past the cap"));
  expect(await v.closed).toEqual({ code: VIEWER_CLOSE.restart, reason: "stream cap" });
  await v.served;
  expect(x.release).toHaveBeenCalledOnce();
});

it.each(["device-docker", "device-e2b"])(
  "binds a %s viewer to its hold without a machine connection",
  async (cloud) => {
    const x = harness({ cloud, servingConnection: undefined, openFails: true });
    const v = await view(x, ticket());
    await v.served;
    expect(x.order).toEqual(["hold", "marker", "open"]);
    expect(x.bindings[0]).toMatchObject({
      provider: cloud,
      holdToken: "hold-1",
      service: "demo.echo",
    });
    expect(x.holderAddress).not.toHaveBeenCalled();
    expect(x.release).toHaveBeenCalledOnce();
  },
);
