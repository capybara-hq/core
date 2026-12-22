import type { EventEmitter } from "node:events";
import type { binding } from "./proof-control.ts";
import { envelope, Witness } from "./proof-destroy.ts";
import type { ProofTrace } from "./proof-trace.ts";

type Label = "known" | "pending";
type Inventory = Awaited<ReturnType<typeof binding>>;
type Row = Record<string, unknown>;
type Stream = Pick<EventEmitter, "once"> & {
  destroy: () => unknown;
  destroyed: boolean;
  closed: boolean;
  errored: unknown;
  writable: boolean;
  writableEnded: boolean;
};
type Socket = Stream & { encrypted: boolean; readable: boolean; readableEnded: boolean };
type Request = Stream & { socket: Socket; reusedSocket: boolean; headersSent: boolean };
type Profile = {
  owners: object;
  current: string;
  incarnation: string;
  deadline: number;
  wallDeadline: number;
  clock: { now(): number; wall(): number };
};
type Guard = {
  signal: AbortSignal;
  owners: { active: Set<unknown>; subscription: object; stopped: boolean; signal: AbortSignal };
  reservation: { closed: boolean; claimed: boolean; revalidate: () => Promise<unknown> };
  sub: object;
  started: boolean;
  expired: boolean;
  finished: boolean;
  settling: boolean;
  claimed: boolean;
  revision: number;
  verified: number;
  checking?: unknown;
  stopRemaining?: unknown;
  proof: () => number;
  left(): number;
};
type Exchange = {
  guard: Guard;
  socket: Socket;
  key: string;
  bucket: string;
  location: string;
  id: string;
  idleUntil: number;
  spent: boolean;
  closed: boolean;
  disconnected: boolean;
};
type Owner = {
  guard: Guard;
  exchange: { guard: Guard; exchange: Exchange; id: string; key: string; spent: boolean };
  dispatched: boolean;
  bound: boolean;
  handedOff: boolean;
  completing: boolean;
  connects: number;
};
type Operation = { phase: string; trace: ProofTrace };
type Slot = {
  w: Witness;
  trace: ProofTrace;
  owner: Owner;
  wrapper: Owner["exchange"];
  x: Exchange;
  g: Guard;
  profile: Profile;
  reservation: Guard["reservation"];
  row: Row;
  key: string;
  bucket: string;
  location?: string;
  id?: string;
  socket?: Socket;
  req?: Request;
  submit?: object;
  sent?: () => boolean;
  before?: boolean;
  op?: Operation;
  promise?: Promise<unknown>;
  inventory?: Inventory;
  selecting?: boolean;
  getter?: boolean;
  first?: boolean;
  got?: boolean;
  chosen?: boolean;
};
const now = () => performance.now();

function exact(
  s: Slot,
  p: Row | undefined,
  { original, lease, generation }: { original: Row; lease: Row; generation: number },
) {
  const b = s.row,
    i = s.inventory;
  if (!i || !p || !original || !lease) return false;
  const c = i.cleanup;
  return (
    c.state === "enabled" &&
    b.state === "enabled" &&
    original.state === "enabled" &&
    c.epoch === b.epoch &&
    c.epoch === original.epoch &&
    p.state === "disabled" &&
    p.cause === "withdrawal" &&
    p.withdrawn_epoch === c.epoch &&
    p.epoch === String(BigInt(c.epoch) + 1n) &&
    b.incarnation === lease.incarnation &&
    b.profile_generation === lease.profile_generation &&
    b.deployment === c.deployment &&
    b.alias === c.alias &&
    b.profile_generation === c.profileGeneration &&
    b.grant_generation === generation &&
    generation === i.generation &&
    b.version === i.revision.version &&
    b.sha512 === i.revision.sha512 &&
    [
      "profile_generation",
      "grant_generation",
      "credential_generation",
      "deployment",
      "alias",
      "version",
      "sha512",
      "sha256",
      "tree_digest",
      "batch",
      "credential_tag",
      "key_id",
      "policy_digest",
    ].every((k) => b[k] !== undefined && p[k] === b[k] && original[k] === b[k])
  );
}
function active(s: Slot) {
  const { owner: o, wrapper, x, g, profile: p, reservation: r, socket, req } = s;
  return (
    o.guard === g &&
    o.exchange === wrapper &&
    wrapper.exchange === x &&
    wrapper.guard === g &&
    x.guard === g &&
    g.reservation === r &&
    r.closed === false &&
    r.claimed === false &&
    g.owners === p.owners &&
    g.owners.active.has(g) &&
    g.owners.subscription === g.sub &&
    g.sub !== undefined &&
    p.current === s.row.profile_generation &&
    p.incarnation === s.row.incarnation &&
    p.clock.now() < p.deadline &&
    p.clock.wall() < p.wallDeadline &&
    !g.signal.aborted &&
    !g.owners.signal.aborted &&
    !g.owners.stopped &&
    g.started &&
    !g.expired &&
    !g.finished &&
    !g.settling &&
    !g.claimed &&
    g.stopRemaining === undefined &&
    g.left() > 0 &&
    g.proof?.() > 0 &&
    x.idleUntil > now() &&
    Number.isFinite(x.idleUntil) &&
    o.connects === 1 &&
    o.bound &&
    o.dispatched &&
    !o.completing &&
    !o.handedOff &&
    x.spent &&
    wrapper.spent &&
    x.location === s.location &&
    x.key === s.key &&
    wrapper.key === s.key &&
    x.bucket === s.bucket &&
    !!s.id &&
    x.id === s.id &&
    wrapper.id === s.id &&
    !!req &&
    !!socket &&
    socket.encrypted === true &&
    socket === x.socket &&
    socket === req.socket &&
    req.reusedSocket === true &&
    socket.readableEnded === false &&
    socket.errored === null &&
    req.errored === null &&
    req.headersSent === false &&
    req.writableEnded === false &&
    s.sent?.() === false
  );
}
function live(s: Slot) {
  const { x, socket, req } = s;
  return (
    active(s) &&
    !x.closed &&
    !x.disconnected &&
    socket?.destroyed === false &&
    socket.closed === false &&
    socket.readable === true &&
    socket.writable === true &&
    socket.writableEnded === false &&
    req?.destroyed === false &&
    req.closed === false &&
    req.writable === true
  );
}
function destroyed(s: Slot) {
  return active(s) && s.socket?.destroyed === true && s.req?.destroyed === true;
}

// Interpose only on the two original instances within the synchronous call.
// Restore even when the original implementation throws.
function observe(
  stream: Stream,
  intercept: (same: boolean, original: () => unknown) => unknown,
  call: () => unknown,
) {
  const own = Object.getOwnPropertyDescriptor(stream, "destroy"),
    original = stream.destroy;
  Object.defineProperty(stream, "destroy", {
    configurable: true,
    value: function (this: Stream, ...args: unknown[]) {
      return intercept(this === stream, () => Reflect.apply(original, this, args));
    },
  });
  try {
    return call();
  } finally {
    if (own) Object.defineProperty(stream, "destroy", own);
    else Reflect.deleteProperty(stream, "destroy");
  }
}
export class LocalProbe {
  private profiles = new WeakMap<object, Profile>();
  private rows = new WeakMap<object, Row>();
  private guards = new WeakMap<object, Slot>();
  private slots = new Map<Label, Slot>();
  private operations = new WeakMap<object, Slot>();
  profile(p: Profile) {
    this.profiles.set(p.owners, p);
  }
  reserve(r: object, b: Row) {
    this.rows.set(r, b);
    return r;
  }
  bind(owner: Owner, entry?: { label: Label; trace: ProofTrace }) {
    if (!entry) return;
    const { guard: g, exchange: wrapper } = owner,
      x = wrapper.exchange;
    const profile = this.profiles.get(g.owners),
      row = this.rows.get(g.reservation);
    if (!profile || !row) return;
    const w = new Witness(entry.label);
    const s = {
      w,
      trace: entry.trace,
      owner,
      wrapper,
      x,
      g,
      profile,
      reservation: g.reservation,
      row,
      key: x.key,
      bucket: x.bucket,
    };
    if (this.slots.has(entry.label) || this.guards.has(g)) w.reject();
    this.slots.set(entry.label, s);
    this.guards.set(g, s);
    g.signal.addEventListener("abort", () => w.loss("abort"), { once: true });
  }
  private find(x: Exchange) {
    const s = this.guards.get(x.guard);
    if (s && s.x !== x) s.w.reject();
    return s;
  }
  dial(x: Exchange, socket: Socket) {
    const s = this.find(x);
    if (!s) return;
    if (s.socket || !x.location || socket !== x.socket) s.w.reject();
    s.socket = socket;
    s.location = x.location;
    socket.once("close", () => s.w.loss("close"));
    for (const event of ["end", "error"]) socket.once(event, () => s.w.loss());
  }
  bound(o: Owner) {
    const s = this.guards.get(o.guard);
    if (!s) return;
    if (s.owner !== o || s.id || !o.exchange.id || s.x.id !== o.exchange.id) s.w.reject();
    s.id = o.exchange.id;
  }
  cancel(g: Guard, at: number) {
    this.guards.get(g)?.w.cancel(at);
  }
  request(x: Exchange, req: Request) {
    const s = this.find(x);
    if (!s) return;
    if (s.req) s.w.reject();
    s.req = req;
    for (const event of ["error", "close", "finish"]) req.once(event, () => s.w.loss());
  }
  assign(x: Exchange, req: Request, assigned: Socket, submit: object, sent: () => boolean) {
    const s = this.find(x);
    if (!s) return;
    s.sent = sent;
    if (s.submit || s.req !== req || assigned !== s.socket || !live(s)) s.w.reject();
    s.submit = submit;
  }
  before(x: Exchange, submit: object) {
    const s = this.find(x);
    if (!s) return;
    if (s.before || s.submit !== submit || !live(s)) s.w.reject();
    s.before = true;
  }
  confirm(g: Guard, i: Inventory, at: number) {
    const s = this.guards.get(g);
    if (!s) return;
    if (!s.before || !live(s)) s.w.reject();
    s.inventory = i;
    s.w.confirm(at);
  }
  invoke(g: Guard, op: Operation, fn: () => Promise<unknown>) {
    const s = this.guards.get(g);
    if (!s) return fn();
    if (
      op?.phase !== "revalidate" ||
      op.trace !== s.trace ||
      s.op ||
      this.operations.has(op) ||
      !s.before ||
      !live(s)
    ) {
      s.w.reject();
      return fn();
    }
    this.operations.set(op, s);
    s.op = op;
    const promise = fn();
    s.promise = promise;
    s.w.start(op, promise);
    return promise;
  }
  deny(
    op: Operation | undefined,
    p: Row | undefined,
    expected: Parameters<typeof exact>[2],
    error: object,
    at: number,
  ) {
    if (!op) return;
    const s = this.operations.get(op);
    if (s) s.w.deny(op, error, exact(s, p, expected) && live(s), at);
  }
  propagate(op: Operation | undefined, error: object) {
    if (op) this.operations.get(op)?.w.propagate(op, error);
  }
  consume(g: Guard, op: Operation, error: object, at: number) {
    const s = this.guards.get(g);
    if (!s) return;
    if (!s.promise) return s.w.reject();
    s.w.consume(op, s.promise, error, live(s), at);
  }
  destroy(x: Exchange, req: Request, submit: object, error: object, call: () => unknown) {
    const s = this.find(x);
    if (!s?.socket) return call();
    const socket = s.socket;
    s.w.caught(error, s.submit === submit && req === s.req && live(s), now());
    const value = observe(
      req,
      (same, invoke) => {
        s.w.enter(same && live(s), now());
        return observe(
          socket,
          (assigned, close) => {
            s.w.socket(assigned && active(s) && req.destroyed === true && !socket.destroyed, now());
            const result = close();
            if (!socket.destroyed) s.w.reject();
            return result;
          },
          invoke,
        );
      },
      call,
    );
    s.w.returned(destroyed(s) && !x.closed && !x.disconnected, now());
    return value;
  }
  select(o: Owner) {
    const s = this.guards.get(o.guard);
    if (!s) return;
    if (s.owner !== o || s.selecting || s.x.closed || s.x.disconnected) s.w.reject();
    s.selecting = true;
  }
  getter(x: Exchange) {
    const s = this.find(x);
    if (!s) return;
    if (!s.selecting || s.getter || s.got) s.w.loss();
    s.getter = true;
  }
  disconnect(x: Exchange) {
    const s = this.find(x);
    if (!s || s.chosen) return;
    if (!s.getter || s.first || x.closed || x.disconnected) {
      s.w.loss();
      return;
    }
    s.first = true;
    s.w.disconnect(destroyed(s), now(), s.g.revision !== s.g.verified, !!s.g.checking);
  }
  got(x: Exchange, value: boolean) {
    const s = this.find(x);
    if (!s?.selecting) return;
    if (!s.getter || !s.first || !value || s.got) s.w.reject();
    s.got = true;
  }
  outcome(o: Owner, outcome: string) {
    const s = this.guards.get(o.guard);
    if (!s) return;
    s.w.outcome(
      s.owner === o &&
        !!s.got &&
        outcome === "connection_lost" &&
        s.x.disconnected &&
        !s.x.closed &&
        destroyed(s),
      now(),
    );
    s.chosen = true;
  }
  close(x: Exchange) {
    const s = this.find(x);
    if (s && !s.chosen) s.w.loss();
  }
  settle(g: Guard, at: number) {
    const s = this.guards.get(g);
    if (!s) return;
    if (!s.chosen || !s.x.closed || !destroyed(s)) s.w.reject();
    s.w.settle(at);
  }
  slot(label: Label) {
    const s = this.slots.get(label);
    return s?.w.report(s.trace.notificationMissingOnly);
  }
  frame(original: string) {
    return envelope(original, { known: this.slot("known"), pending: this.slot("pending") });
  }
}
export const local = new LocalProbe();
