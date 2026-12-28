import { randomUUID } from "node:crypto";
import {
  decodeLocalObservationKernelFrame as decode,
  encodeLocalObservationMachineFrame as encode,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import * as bindings from "../../src/conversations/external/local-observation-bindings.js";
import * as authority from "../../src/dial-in/observation-authority.js";
import { ObservationController } from "../../src/dial-in/observation-connection.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { currentScope } from "../../src/infra/database/org-scope.js";

afterEach(() => vi.restoreAllMocks());
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function pause() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}

function fixture() {
  const identity = {
    deviceId: randomUUID(),
    orgId: randomUUID(),
    accountId: randomUUID(),
    machineId: randomUUID(),
  };
  const connection = {
    deviceId: identity.deviceId,
    token: randomUUID(),
    connectionId: randomUUID(),
  };
  const placementId = randomUUID(),
    digest = `sha256:${"ab".repeat(32)}`;
  const service = { ...identity, instanceId: identity.deviceId, epoch: "1", placementId, digest };
  const launch = { generation: 1, incarnation: randomUUID() };
  const next = { generation: 2, incarnation: randomUUID() };
  const chosen = {
    treeId: randomUUID(),
    bindingId: randomUUID(),
    revision: 4,
    conversationId: randomUUID(),
  };
  const read = vi.spyOn(authority, "readObservationService").mockResolvedValue(service);
  const recheck = vi.spyOn(authority, "revalidateObservationService").mockResolvedValue(service);
  const select = vi
    .spyOn(bindings, "selectObservationBindings")
    .mockResolvedValue({ bindings: [chosen] });
  const verify = vi.spyOn(bindings, "revalidateObservationBindings").mockResolvedValue([chosen]);
  const activate = vi.fn(async (ready: () => boolean) => ready());
  const generations = {
    reserve: vi.fn(async () => activate),
    shutdown: vi.fn(async () => true),
    heartbeat: vi.fn(async () => true),
    register: vi.fn(async () => true),
    retire: vi.fn(async () => true),
  };
  const challenge = randomUUID();
  const receipts = {
    issue: vi.fn(async (): Promise<typeof challenge | undefined> => challenge),
    accept: vi.fn(async () => ({ changed: true })),
  };
  const socket = {
    identity,
    connection,
    maxFrameBytes: 1024,
    ready: vi.fn(() => true),
    send: vi.fn((_bytes: Uint8Array) => true),
    invalidate: vi.fn(),
  };
  const db = {} as KernelDb;
  const controller = new ObservationController(socket, { db, generations, receipts });
  const register = (f = launch) =>
    controller.offer(encode({ ...f, type: "register", placementId, digest }, 1024));
  const retire = (f = launch) => controller.offer(encode({ ...f, type: "retire" }, 1024));
  const report = (seq = 1, treeId = chosen.treeId) =>
    controller.offer(
      encode(
        { ...launch, type: "report", challenge, seq, rows: [{ treeId, state: "idle" }] },
        1024,
      ),
    );
  return {
    controller,
    socket,
    generations,
    activate,
    service,
    receipts,
    register,
    retire,
    report,
    read,
    recheck,
    select,
    verify,
    chosen,
    challenge,
    launch,
    next,
    db,
  };
}

it("reserves once and holds the authenticated registration until promotion", async () => {
  const {
    controller: c,
    socket,
    generations: g,
    activate,
    register,
    read,
    chosen,
    select,
    receipts,
    launch,
    service,
    db,
    challenge,
  } = fixture();
  const { waiting, release } = pause();
  let scope: ReturnType<typeof currentScope>;
  read.mockImplementation(async () => {
    scope = currentScope();
    return service;
  });
  g.reserve.mockImplementation(async () => {
    await waiting;
    return activate;
  });
  expect(register()).toBe(false);
  c.start();
  c.start();
  expect(register()).toBe(true);
  await tick();
  expect(read).not.toHaveBeenCalled();
  release();
  await tick();
  expect(g.reserve).toHaveBeenCalledExactlyOnceWith(socket.connection);
  expect(activate).toHaveBeenCalledOnce();
  expect(scope).toEqual({ kind: "org", orgId: socket.identity.orgId });
  expect(read).toHaveBeenCalledWith(db, socket.identity, expect.objectContaining(launch));
  expect(select).toHaveBeenCalledWith(db, service, 456, undefined);
  expect(receipts.issue).toHaveBeenCalledWith(
    socket.connection,
    service,
    expect.objectContaining(launch),
    [chosen],
    "early",
  );
  expect(socket.send).toHaveBeenCalledOnce();
  const bytes = socket.send.mock.calls[0]?.[0];
  if (!bytes) throw new Error("Missing challenge");
  expect(decode(bytes, 1024)).toEqual({
    ...launch,
    challenge,
    type: "challenge",
    index: 0,
    total: 1,
    treeIds: [chosen.treeId],
  });
});

it("closes synchronously during reservation and never retries activation", async () => {
  const { controller: c, generations: g, register, activate, socket } = fixture();
  const { waiting, release } = pause();
  g.reserve.mockImplementation(async () => {
    await waiting;
    return activate;
  });
  c.start();
  register();
  c.close();
  c.close();
  expect(g.shutdown).toHaveBeenCalledExactlyOnceWith(socket.connection);
  expect(register()).toBe(false);
  release();
  c.start();
  c.heartbeat();
  await tick();
  expect(g.reserve).toHaveBeenCalledOnce();
  expect(activate).not.toHaveBeenCalled();
  expect(g.heartbeat).not.toHaveBeenCalled();
  expect(socket.send).not.toHaveBeenCalled();
});

it("keeps only the latest pending candidate for a scheduled check after installation", async () => {
  const {
    controller: c,
    socket,
    generations: g,
    read,
    register,
    retire,
    launch,
    next,
    receipts,
  } = fixture();
  read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
  c.start();
  register();
  await tick();
  register(next);
  await tick();
  await tick();
  expect(g.register).not.toHaveBeenCalled();
  expect(receipts.issue).not.toHaveBeenCalled();
  retire(launch);
  c.heartbeat();
  await tick();
  await tick();
  expect(g.heartbeat).toHaveBeenCalledOnce();
  expect(g.register).toHaveBeenCalledExactlyOnceWith(
    socket.connection,
    expect.anything(),
    expect.objectContaining(next),
  );
  expect(socket.send).toHaveBeenCalledOnce();
});

it("honors retire while a heartbeat waits for the first committed placement", async () => {
  const { controller: c, read, register, retire, generations: g, socket, service } = fixture();
  const { release, waiting } = pause();
  read.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    await waiting;
    return service;
  });
  c.start();
  register();
  await tick();
  c.heartbeat();
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  retire();
  release();
  await tick();
  await tick();
  expect(g.register).not.toHaveBeenCalled();
  expect(socket.send).not.toHaveBeenCalled();
  c.heartbeat();
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
});

it("checks the exact binding page in order and only hints on material changes", async () => {
  const {
    controller: c,
    register,
    report,
    verify,
    chosen,
    receipts,
    socket,
    db,
    service,
  } = fixture();
  const { waiting, release } = pause();
  c.start();
  register();
  await tick();
  socket.invalidate.mockClear();
  receipts.accept.mockResolvedValueOnce({ changed: false });
  verify
    .mockImplementationOnce(async () => {
      await waiting;
      return [chosen];
    })
    .mockResolvedValueOnce([]);
  report(1);
  report(2);
  await tick();
  expect(verify).toHaveBeenCalledExactlyOnceWith(db, service, [chosen]);
  expect(receipts.accept).not.toHaveBeenCalled();
  release();
  await tick();
  await tick();
  expect(receipts.accept).toHaveBeenNthCalledWith(
    1,
    socket.connection,
    service,
    expect.objectContaining({ seq: 1 }),
    [chosen],
  );
  expect(receipts.accept).toHaveBeenNthCalledWith(
    2,
    socket.connection,
    service,
    expect.objectContaining({ seq: 2 }),
    [],
  );
  expect(socket.invalidate).toHaveBeenCalledTimes(1);
  expect(socket.invalidate).toHaveBeenCalledWith();
  report(3, randomUUID());
  await tick();
  expect(verify).toHaveBeenCalledTimes(2);
});

it("rejects delayed validation after close without waiting to retire", async () => {
  const { controller: c, register, report, verify, chosen, receipts, generations: g } = fixture();
  const { waiting, release } = pause();
  c.start();
  register();
  await tick();
  verify.mockImplementationOnce(async () => {
    await waiting;
    return [chosen];
  });
  report();
  await tick();
  c.close();
  expect(g.shutdown).toHaveBeenCalledOnce();
  release();
  await tick();
  expect(receipts.accept).not.toHaveBeenCalled();
});

it("drops delayed issuance on lease loss and never resumes the lost connection", async () => {
  const { controller: c, socket, generations: g, receipts, challenge, register } = fixture();
  const { waiting, release } = pause();
  receipts.issue.mockImplementationOnce(async () => {
    await waiting;
    return challenge;
  });
  c.start();
  register();
  await tick();
  expect(receipts.issue).toHaveBeenCalledOnce();
  socket.ready.mockReturnValue(false);
  release();
  await tick();
  expect(socket.send).not.toHaveBeenCalled();
  expect(g.shutdown).toHaveBeenCalledOnce();
  socket.ready.mockReturnValue(true);
  c.start();
  c.heartbeat();
  await tick();
  expect(g.reserve).toHaveBeenCalledOnce();
  expect(g.heartbeat).not.toHaveBeenCalled();
});

it("rejects a mismatched authenticated device before reservation", async () => {
  const { controller: c, socket, generations: g, register } = fixture();
  socket.identity.deviceId = randomUUID();
  c.start();
  expect(register()).toBe(false);
  expect(g.reserve).not.toHaveBeenCalled();
});

it("uses the same lane for heartbeat and validation and walks past empty slices", async () => {
  const {
    controller: c,
    socket,
    register,
    report,
    verify,
    chosen,
    select,
    receipts,
    generations: g,
  } = fixture();
  const { waiting, release } = pause();
  const cursor = randomUUID();
  select.mockResolvedValueOnce({ bindings: [], next: cursor });
  c.start();
  register();
  await tick();
  expect(receipts.issue).not.toHaveBeenCalled();
  c.heartbeat();
  await tick();
  expect(select.mock.calls[1]?.[3]).toBe(cursor);
  expect(socket.send).toHaveBeenCalledOnce();
  verify.mockImplementationOnce(async () => {
    await waiting;
    return [chosen];
  });
  report();
  c.heartbeat();
  c.heartbeat();
  await tick();
  expect(verify).toHaveBeenCalledOnce();
  expect(g.heartbeat).toHaveBeenCalledOnce();
  release();
  await tick();
  await tick();
  expect(receipts.accept).toHaveBeenCalledOnce();
  expect(g.heartbeat).toHaveBeenCalledTimes(2);
  expect(select.mock.calls[2]?.[3]).toBeUndefined();
});

it("retires the precise active launch before its replacement and ignores stale control frames", async () => {
  const {
    controller: c,
    socket,
    register,
    retire,
    next,
    generations: g,
    launch,
    receipts,
  } = fixture();
  c.start();
  register();
  await tick();
  receipts.issue.mockResolvedValueOnce(undefined);
  register(next);
  await tick();
  expect(g.retire).toHaveBeenCalledExactlyOnceWith(socket.connection, {
    type: "retire",
    ...launch,
  });
  expect(g.retire.mock.invocationCallOrder[0]).toBeLessThan(
    g.register.mock.invocationCallOrder[1] ?? 0,
  );
  expect(socket.send).toHaveBeenCalledOnce();
  retire(launch);
  c.heartbeat();
  await tick();
  await tick();
  expect(g.retire).toHaveBeenCalledOnce();
  expect(g.shutdown).not.toHaveBeenCalled();
  expect(receipts.issue).toHaveBeenLastCalledWith(
    socket.connection,
    expect.anything(),
    expect.objectContaining(next),
    expect.anything(),
    "scheduled",
  );
});

it("retires on lost authority before any further receipt write", async () => {
  const {
    controller: c,
    socket,
    register,
    report,
    receipts,
    generations: g,
    recheck,
    verify,
    launch,
  } = fixture();
  c.start();
  register();
  await tick();
  recheck.mockResolvedValueOnce(undefined);
  report();
  await tick();
  expect(g.retire).toHaveBeenCalledExactlyOnceWith(socket.connection, {
    type: "retire",
    ...launch,
  });
  expect(verify).not.toHaveBeenCalled();
  expect(receipts.accept).not.toHaveBeenCalled();
  expect(report()).toBe(false);
  c.heartbeat();
  await tick();
  expect(receipts.issue).toHaveBeenCalledOnce();
});

it("does not publish a challenge retired during Redis issuance", async () => {
  const {
    controller: c,
    socket,
    register,
    retire,
    receipts,
    generations: g,
    challenge,
  } = fixture();
  const { waiting, release } = pause();
  receipts.issue.mockImplementationOnce(async () => {
    await waiting;
    return challenge;
  });
  c.start();
  register();
  await tick();
  expect(receipts.issue).toHaveBeenCalledOnce();
  retire();
  release();
  await tick();
  await tick();
  expect(g.retire).toHaveBeenCalledOnce();
  expect(socket.send).not.toHaveBeenCalled();
});

it("abandons only observations on uncertain retirement", async () => {
  const { controller: c, socket, register, retire, generations: g } = fixture();
  c.start();
  register();
  await tick();
  g.retire.mockResolvedValueOnce(false);
  retire();
  await tick();
  expect(g.shutdown).toHaveBeenCalledOnce();
  expect(socket.ready()).toBe(true);
  expect(register()).toBe(false);
});

it("stops issuing at shared generation loss", async () => {
  const { controller: c, register, generations: g, receipts } = fixture();
  c.start();
  register();
  await tick();
  g.heartbeat.mockResolvedValueOnce(false);
  c.heartbeat();
  await tick();
  expect(g.shutdown).toHaveBeenCalledOnce();
  expect(receipts.issue).toHaveBeenCalledOnce();
  expect(register()).toBe(false);
});

it("handles control overflow during activation without draining the queued frames", async () => {
  const { controller: c, register, generations: g } = fixture();
  c.start();
  for (let i = 0; i < 8; i++) expect(register()).toBe(true);
  expect(register()).toBe(false);
  expect(g.shutdown).toHaveBeenCalledOnce();
  await tick();
  expect(g.register).not.toHaveBeenCalled();
});

it("drops remaining fragments on backpressure and recovers on a scheduled window", async () => {
  const { controller: c, register, socket, select, receipts } = fixture();
  const page = Array.from({ length: 456 }, () => ({
    treeId: randomUUID(),
    bindingId: randomUUID(),
    revision: 1,
    conversationId: randomUUID(),
  }));
  select.mockResolvedValue({ bindings: page });
  socket.send.mockReturnValueOnce(false);
  c.start();
  register();
  await tick();
  expect(socket.send).toHaveBeenCalledOnce();
  receipts.issue.mockResolvedValueOnce(randomUUID());
  c.heartbeat();
  await tick();
  expect(socket.send).toHaveBeenCalledTimes(9);
  const frames = socket.send.mock.calls.slice(1).map(([bytes]) => decode(bytes, 1024));
  expect(frames.flatMap((f) => f.treeIds)).toEqual(page.map((b) => b.treeId));
});

it("waits for exact cleanup before registering a replacement and ignores delayed predecessor frames", async () => {
  const {
    controller: c,
    register,
    retire,
    generations: g,
    launch,
    next,
    socket,
    receipts,
  } = fixture();
  const { waiting, release } = pause();
  g.retire.mockImplementationOnce(async () => {
    await waiting;
    return true;
  });
  c.start();
  register();
  await tick();
  receipts.issue.mockResolvedValueOnce(randomUUID());
  register(next);
  await tick();
  expect(g.retire).toHaveBeenCalledExactlyOnceWith(socket.connection, {
    type: "retire",
    ...launch,
  });
  expect(g.register).toHaveBeenCalledOnce();
  register(launch);
  retire(launch);
  release();
  await tick();
  await tick();
  await tick();
  expect(g.register).toHaveBeenCalledTimes(2);
  expect(socket.send).toHaveBeenCalledTimes(2);
  register(launch);
  retire(launch);
  retire({ ...next, incarnation: randomUUID() });
  await tick();
  await tick();
  await tick();
  expect(g.retire).toHaveBeenCalledOnce();
  expect(g.shutdown).not.toHaveBeenCalled();
});
