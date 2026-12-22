import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { LocalProbe } from "./proof-destroy-runtime.ts";
import { ProofTrace } from "./proof-trace.ts";

function exercise(fault = "") {
  const probe = new LocalProbe();
  const trace = new ProofTrace();
  const lease = { profile_generation: "2", incarnation: "local" };
  const original = {
    ...lease,
    grant_generation: 1,
    version: "v",
    deployment: "test",
    alias: null,
    sha512: "hash",
    epoch: "3",
    state: "enabled" as const,
    credential_generation: "1",
    key_id: "key",
    credential_tag: "tag",
    policy_digest: "policy",
    batch: "batch",
    tree_digest: "tree",
    sha256: "sha",
  };
  const primary = {
    ...original,
    state: "disabled",
    cause: "withdrawal",
    epoch: "4",
    withdrawn_epoch: "3",
  };
  const inventory = {
    cleanup: {
      epoch: "3",
      deployment: "test",
      alias: null,
      state: "enabled" as const,
      profileGeneration: "2",
    },
    revision: { version: "v", sha512: "hash" },
    generation: 1,
  };
  const controller = new AbortController();
  const sub = {};
  const profile = {
    ...lease,
    current: "2",
    clock: { now: () => 1, wall: () => 1 },
    deadline: 2,
    wallDeadline: 2,
  };
  const owners = {
    active: new Set(),
    subscription: sub,
    stopped: false,
    signal: new AbortController().signal,
  };
  const reservation = { closed: false, claimed: false, revalidate: () => Promise.resolve() };
  const guard = {
    owners,
    sub,
    reservation,
    signal: controller.signal,
    proof: () => 50,
    left: () => 1000,
    verified: 0,
    revision: 1,
    checking: {},
    started: true,
    settling: false,
    expired: false,
    finished: false,
    claimed: false,
  };
  owners.active.add(guard);
  const socket = Object.assign(new EventEmitter(), {
    encrypted: true,
    readable: true,
    writable: true,
    readableEnded: false,
    writableEnded: false,
    destroyed: false,
    closed: false,
    errored: null,
    destroy() {
      this.destroyed = true;
      return this;
    },
  });
  const x = {
    guard,
    socket,
    location: "test",
    key: "key",
    bucket: "bucket",
    id: "id",
    idleUntil: performance.now() + 5000,
    spent: true,
    closed: false,
    disconnected: false,
  };
  const owner = {
    guard,
    exchange: { guard, exchange: x, id: x.id, key: x.key, spent: true },
    dispatched: true,
    bound: true,
    handedOff: false,
    completing: false,
    connects: 1,
  };
  const req = Object.assign(new EventEmitter(), {
    socket,
    reusedSocket: true,
    destroyed: false,
    writable: true,
    writableEnded: false,
    headersSent: false,
    closed: false,
    errored: null,
    destroy() {
      this.destroyed = true;
      if (fault !== "unrelated" && fault !== "outside") socket.destroy();
      return this;
    },
  });
  const op = { phase: "revalidate", trace };
  const at = performance.now();
  trace.cancel(at);
  probe.profile(Object.assign(profile, { owners }));
  probe.reserve(reservation, original);
  probe.bind(owner, { label: "known", trace });
  probe.dial(x, socket);
  probe.bound(owner);
  probe.cancel(guard, at);
  probe.request(x, req);
  const submit = () => {};
  probe.assign(x, req, socket, submit, () => fault === "submitted");
  probe.before(x, submit);
  if (fault !== "rolledBack") probe.confirm(guard, inventory, performance.now());
  probe.invoke(guard, op, () => {
    if (fault === "stale") primary.withdrawn_epoch = "1";
    return reservation.revalidate();
  });
  const error = Error("never export");
  if (fault === "wrongBinding") primary.key_id = "other";
  probe.deny(op, primary, { original, lease, generation: 1 }, error, performance.now());
  probe.propagate(fault === "wrongRound" ? { ...op } : op, error);
  if (fault === "otherOwner") owner.exchange = { ...owner.exchange };
  if (fault === "headers") req.headersSent = true;
  if (fault === "claim") reservation.claimed = true;
  if (fault === "remote") socket.emit("end");
  if (fault === "error") socket.emit("error", error);
  if (fault === "abort") controller.abort();
  if (fault === "lease") profile.deadline = 0;
  if (fault === "expired") guard.proof = () => 0;
  if (fault === "swapped") req.socket = { ...socket } as typeof socket;
  if (fault === "destroyed") req.destroyed = true;
  if (fault === "idle") x.idleUntil = 0;
  if (fault === "early") probe.disconnect(x);
  probe.consume(guard, op, error, performance.now());
  probe.destroy(x, req, fault === "closure" ? {} : submit, error, () => {
    req.destroy();
    if (fault === "outside") socket.destroy();
  });
  if (fault === "unrelated") socket.destroy();
  probe.select(owner);
  probe.getter(x);
  probe.disconnect(x);
  x.disconnected = true;
  probe.got(x, true);
  probe.outcome(owner, "connection_lost");
  trace.withdrawal("disconnect", performance.now());
  x.closed = true;
  probe.settle(guard, performance.now());
  controller.abort();
  socket.emit("close");
  return probe.slot("known");
}
it("observes the exact Writable request and synchronous socket destroy", () => {
  expect(exercise()).toMatchObject({
    result: "credential_destroy",
    guardAborted: true,
    socketClosed: true,
  });
});
it.each([
  "stale",
  "remote",
  "error",
  "abort",
  "lease",
  "expired",
  "swapped",
  "destroyed",
  "idle",
  "early",
  "submitted",
  "unrelated",
  "outside",
  "closure",
  "rolledBack",
  "headers",
  "wrongRound",
  "otherOwner",
  "claim",
  "wrongBinding",
])("fails closed on %s", (fault) => expect(exercise(fault)?.result).not.toBe("credential_destroy"));
