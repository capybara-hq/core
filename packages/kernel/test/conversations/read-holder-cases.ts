import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { openLocalReadHolder } from "../../src/conversations/external/service/local-read-holder.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { acceptReadHop, prepareReadHop, serveReadHop } from "../../src/dial-in/session-read-hop.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { pair } from "../dial-in/read-hop-pair.js";
import { permit } from "../dial-in/session-read-request.js";
import { readSocket } from "./gateway-read-fixture.js";

type Host = Parameters<typeof openLocalReadHolder>[1];
type Slot = Parameters<typeof openLocalReadHolder>[2];

function deferredCheck() {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function holderCases(
  setup: () => Promise<{
    slot: Slot;
    host: Host;
    route: Parameters<typeof readSocket>[0];
    issue: () => Promise<string | null>;
    supersede: () => Promise<Slot>;
  }>,
) {
  async function fixture() {
    const f = await setup();
    const s = readSocket(f.route, f.slot);
    const policy = permit();
    const lookup = vi.fn(() => s.conn);
    const scoped = <T>(fn: () => T) => withOrgScope(f.slot.orgId, fn);
    const open = (ms = 5000, slot = f.slot) =>
      scoped(() => openLocalReadHolder(lookup, f.host, slot, ms, policy));
    return { ...f, ...s, policy, lookup, open, scoped };
  }
  it.each(["original", "supersede", "other session"])(
    "uses the sealed hop to the other replica with %s",
    async (mode) => {
      const f = await fixture();
      const { actor } = f.host;
      if (actor.kind !== "user" || actor.via !== "session") throw Error("missing session");
      const address = "http://holder";
      const ring = createKeyring(randomBytes(32), []);
      const offer = prepareReadHop(
        ring,
        address,
        f.slot,
        mode === "other session" ? randomUUID() : actor.sessionId,
        f.policy,
      );
      const admission = acceptReadHop(ring, address, offer?.header);
      if (!offer || !admission) throw Error("missing admission");
      await pair({ guard: f.policy }, async (client, server) => {
        const done = serveReadHop(server, admission, (slot, sessionId, permit) =>
          openLocalReadHolder(
            f.lookup,
            { ...f.host, actor: { ...actor, sessionId } },
            slot,
            permit.remaining(),
            permit,
          ),
        );
        const handle = await offer.connect(client);
        if (mode === "other session") {
          expect(handle).toBeUndefined();
          expect(f.lookup).not.toHaveBeenCalled();
          await done;
          return;
        }
        expect(handle?.route).toEqual(f.route);
        const key = await f.issue();
        if (!handle || !key) throw Error("missing permit");
        const reply = await handle.dispatch(key);
        expect(reply?.result.observation).toEqual({ state: "absent" });
        if (mode === "supersede") await f.supersede();
        expect(await reply?.check()).toBe(mode === "original");
        expect(f.frames.map((x) => x.kind)).toEqual(
          mode === "original" ? ["read", "check"] : ["read"],
        );
        await done;
      });
    },
  );
  it("offers only a route and one handoff for the original owner across replicas", async () => {
    const f = await fixture();
    const holder = await f.open();
    expect(holder?.route).toEqual(f.route);
    if (!holder) throw Error("missing holder");
    expect(Object.keys(holder).sort()).toEqual(["close", "dispatch", "route"]);
    expect(f.frames).toHaveLength(0);
    const key = await f.issue();
    if (!key) throw Error("missing handoff");
    const reply = await f.scoped(() => holder.dispatch(key));
    expect(reply?.result.observation).toEqual({ state: "absent" });
    expect(await f.scoped(() => holder.dispatch(key))).toBeUndefined();
    expect(await f.scoped(() => reply?.check())).toBe(true);
    expect(f.frames.map((x) => x.kind)).toEqual(["read", "check"]);
    expect(f.nested).toEqual([false, false]);
  });
  it("does not look up a device before validating the exact unspent owner slot", async () => {
    const f = await fixture();
    for (const n of [0, NaN, 50, 5001]) expect(await f.open(n)).toBeUndefined();
    expect(await f.open(5000, { ...f.slot, ownerStamp: "other" })).toBeUndefined();
    expect(await f.open(5000, { ...f.slot, requestId: randomUUID() })).toBeUndefined();
    expect(await openLocalReadHolder(f.lookup, f.host, f.slot, 5000, f.policy)).toBeUndefined();
    expect(await f.issue()).toBeTruthy();
    expect(await f.open()).toBeUndefined();
    expect(f.lookup).not.toHaveBeenCalled();
  });
  it("fails closed if the serving connection changes during the lease check", async () => {
    const f = await fixture();
    f.socket.ownsLease = async () => {
      f.lookup.mockReturnValue({ ...f.conn });
      return true;
    };
    expect(await f.open()).toBeUndefined();
    expect(f.frames).toHaveLength(0);
  });
  it("withholds a route superseded during the remote lease check", async () => {
    const f = await fixture();
    f.socket.ownsLease = async () => {
      await f.supersede();
      return true;
    };
    expect(await f.open()).toBeUndefined();
    expect(f.frames).toHaveLength(0);
  });
  it("does not reveal a registration for another device owner", async () => {
    const f = await fixture();
    const lease = vi.spyOn(f.socket, "ownsLease");
    f.lookup.mockReturnValue({
      ...f.conn,
      identity: { ...f.conn.identity, accountId: randomUUID() },
    });
    expect(await f.open()).toBeUndefined();
    expect(lease).not.toHaveBeenCalled();
  });
  it("does not send a check after the original socket leaves the registry", async () => {
    const f = await fixture();
    const holder = await f.open();
    const key = await f.issue();
    if (!holder || !key) throw Error("missing route");
    const answer = await f.scoped(() => holder.dispatch(key));
    expect(answer?.result.observation).toEqual({ state: "absent" });
    f.lookup.mockReturnValue({ ...f.conn });
    expect(await f.scoped(() => answer?.check())).toBe(false);
    expect(f.frames.map((x) => x.kind)).toEqual(["read"]);
  });
  it("allows only the first concurrent check to finish", async () => {
    const f = await fixture();
    const holder = await f.open();
    const key = await f.issue();
    if (!holder || !key) throw Error("missing route");
    const answer = await f.scoped(() => holder.dispatch(key));
    if (!answer) throw Error("missing result");
    expect(await f.scoped(() => Promise.all([answer.check(), answer.check()]))).toEqual([
      true,
      false,
    ]);
    expect(f.frames.map((x) => x.kind)).toEqual(["read", "check"]);
  });
  it("clamps both wire frames to the remaining caller budget after admission waits", async () => {
    const f = await fixture();
    let limit = 5000;
    f.policy.remaining = () => limit;
    const holder = await f.open();
    const key = await f.issue();
    if (!holder || !key) throw Error("missing route");
    f.socket.ownsLease = async () => {
      limit = f.frames.length === 0 ? 2100 : 1400;
      return true;
    };
    const answer = await f.scoped(() => holder.dispatch(key));
    expect(await f.scoped(() => answer?.check())).toBe(true);
    expect(f.frames[0]?.remainingMs).toBeLessThanOrEqual(2050);
    expect(f.frames[1]?.remainingMs).toBeLessThanOrEqual(1350);
  });
  it("interrupts a stalled confirmation at the shorter caller deadline", async () => {
    const f = await fixture();
    const waiting = deferredCheck();
    const confirm = vi.fn(() => waiting.promise);
    f.policy.confirm = confirm;
    f.policy.remaining = () => 200;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = f.open();
      expect(confirm).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(200);
      expect(await Promise.race([pending, Promise.resolve("still waiting")])).toBeUndefined();
      expect(f.policy.signal.aborted).toBe(false);
      expect(f.lookup).not.toHaveBeenCalled();
    } finally {
      f.policy.control.abort();
      waiting.resolve(false);
      vi.useRealTimers();
    }
  });
  it("interrupts a stalled lease check on cancellation", async () => {
    const f = await fixture();
    const waiting = deferredCheck();
    f.socket.ownsLease = () => {
      f.policy.control.abort();
      return waiting.promise;
    };
    try {
      expect(await f.open()).toBeUndefined();
    } finally {
      waiting.resolve(true);
    }
    expect(f.frames).toHaveLength(0);
  });
  it.each(["close", "replace", "reject", "bad key"])(
    "never retries a handoff after %s",
    async (kind) => {
      const f = await fixture();
      const h = await f.open();
      const key = await f.issue();
      if (!h || !key) throw Error("missing route");
      if (kind === "close") h.close();
      if (kind === "replace") f.lookup.mockReturnValue({ ...f.conn });
      if (kind === "reject") f.policy.control.abort();
      expect(
        await f.scoped(() => h.dispatch(kind === "bad key" ? randomUUID() : key)),
      ).toBeUndefined();
      f.lookup.mockReturnValue(f.conn);
      expect(await f.scoped(() => h.dispatch(key))).toBeUndefined();
      expect(f.frames).toHaveLength(0);
    },
  );
}
