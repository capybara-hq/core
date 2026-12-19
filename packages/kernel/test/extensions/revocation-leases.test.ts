import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import type { GrantEpochView } from "../../src/extensions/isolated/authorization.js";
import {
  classifyKey,
  type GrantSurface,
  type LeaseState,
  leaseAllows,
  leaseStateOf,
  NO_GRANT,
  RevisionLeases,
  realmAfterRevocation,
  revisionLeaseKey,
  revocationView,
  unrevocableKeys,
} from "../../src/extensions/revocation-leases.js";

const grant = (over: Partial<GrantSurface> = {}): GrantSurface => ({
  generation: 1,
  keys: ["permissions.secrets", "permissions.kv", "permissions.tools:echo"],
  disabledKeys: [],
  retiredKeys: [],
  realms: {},
  retiredForcing: {},
  state: "approved",
  ...over,
});

it("withdraws host keys with device full access while unrelated permissions keep serving", () => {
  const host = "permissions.deviceaccess.host:agents";
  const device = "execution.full-access:device";
  const state = leaseStateOf(
    grant({
      keys: [host, device, "permissions.kv"],
      realms: { device: [host] },
      state: "partially_revoked",
      disabledKeys: [device],
    }),
  );
  expect(leaseAllows(state, host, true)).toBe(false);
  expect(leaseAllows(state, "permissions.kv", true)).toBe(true);
});

/** Leases over a controllable epoch and grant store. */
function leases(initial: LeaseState = NO_GRANT) {
  const state: { epoch: string | undefined; grant: LeaseState; failRead: boolean } = {
    epoch: "1",
    grant: initial,
    failRead: false,
  };
  const ensureFresh = vi.fn(async () => state.epoch);
  const epochs: GrantEpochView = { start: () => {}, fresh: () => state.epoch, ensureFresh };
  const read = vi.fn(async (sha256s: readonly string[]) => {
    if (state.failRead) throw new Error("database unavailable");
    return new Map(sha256s.map((sha256) => [sha256, state.grant]));
  });
  const onFullAccessRevoked = vi.fn();
  const onRestored = vi.fn();
  const owner = new RevisionLeases({
    epochs,
    read,
    onUnload: onFullAccessRevoked,
    onRestored,
    now: () => 0,
  });
  return { owner, state, read, onFullAccessRevoked, onRestored };
}

it("classifies keys by what revoking them does", () => {
  expect(classifyKey("permissions.tools:echo")).toEqual({ kind: "registration" });
  expect(classifyKey("permissions.http.member:GET /x")).toEqual({ kind: "registration" });
  expect(classifyKey("permissions.hooks.policy:tool.preExecute")).toEqual({
    kind: "registration",
  });
  expect(classifyKey("provides:channel@1")).toEqual({ kind: "registration" });
  expect(classifyKey("permissions.secrets")).toEqual({ kind: "capability" });
  expect(classifyKey("permissions.models:search (embedding)")).toEqual({ kind: "capability" });
  expect(classifyKey("execution.full-access:server")).toEqual({
    kind: "full_access",
    realm: "server",
  });
  // no running surface withdraws these alone: a partial revocation refuses them
  for (const key of [
    "permissions.network:api.example.com",
    "config.deployment.secret:token",
    "table:todos",
    "ui.embed:panel",
    "requires:channel@1",
    "permissions.client",
    "permissions.fullaccess.rawegress",
  ]) {
    expect(classifyKey(key)).toEqual({ kind: "unenforced" });
  }
  const alias = `${PRIVATE_ENDPOINT_KEY_PREFIX}object-store`;
  expect(classifyKey(alias)).toEqual({ kind: "capability" });
  expect(unrevocableKeys(["permissions.kv", alias, "table:todos"])).toEqual(["table:todos"]);
});

it("fences only the withdrawn named device Engine and requires a new lease signal", async () => {
  const key = "permissions.net.deviceengine:docker";
  const alias = "permissions.net.privateendpoints:docker";
  const approved = grant({ keys: [key, alias] });
  const { owner, state } = leases(leaseStateOf(approved));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("No lease");
  expect(classifyKey(key)).toEqual({ kind: "capability" });
  expect(unrevocableKeys([key])).toEqual([]);
  expect(await lease.check(key)).toBe(true);
  const signal = lease.signal(key);
  state.grant = leaseStateOf({ ...approved, state: "partially_revoked", disabledKeys: [key] });
  await owner.fence("p");
  expect(signal.aborted).toBe(true);
  expect(await lease.check(key)).toBe(false);
  expect(await lease.check(alias)).toBe(true);
  state.grant = leaseStateOf(approved);
  await owner.fence("p");
  expect(await lease.check(key)).toBe(true);
  expect(lease.signal(key).aborted).toBe(false);
  expect(signal.aborted).toBe(true);
});

it("revokes and restores silent invocation without withdrawing the tool or reloading", async () => {
  const registration = "permissions.tools:echo";
  const silence = "permissions.tools.silent:echo";
  const approved = grant({ keys: [registration, silence] });
  const { owner, state, onFullAccessRevoked, onRestored } = leases(leaseStateOf(approved));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A packaged instance gets a lease");
  expect(classifyKey(silence)).toEqual({ kind: "capability" });
  expect(unrevocableKeys([silence])).toEqual([]);
  expect(lease.confirmedAllows(silence)).toBe(false);
  expect(await lease.check(silence)).toBe(true);
  expect(lease.confirmedAllows(silence)).toBe(true);

  const previousEpoch = state.epoch;
  state.epoch = undefined;
  expect(lease.confirmedAllows(silence)).toBe(false);
  state.epoch = previousEpoch;

  const revoked: GrantSurface = {
    ...approved,
    state: "partially_revoked",
    disabledKeys: [silence],
  };
  state.grant = leaseStateOf(revoked);
  await owner.fence("p");
  expect(revocationView(revoked)).toMatchObject({
    registrations: [],
    capabilities: [silence],
    serving: [registration],
  });
  expect(lease.confirmedAllows(silence)).toBe(false);
  expect(await lease.check(registration)).toBe(true);
  expect(onFullAccessRevoked).not.toHaveBeenCalled();

  state.grant = leaseStateOf(approved);
  await owner.fence("p");
  expect(await lease.check(silence)).toBe(true);
  expect(onRestored).not.toHaveBeenCalled();
});

it("shows a partially revoked grant with its withdrawn keys and serving surface", () => {
  const view = revocationView(
    grant({ state: "partially_revoked", disabledKeys: ["permissions.secrets"] }),
  );
  expect(view).toMatchObject({
    state: "partially_revoked",
    withdrawn: ["permissions.secrets"],
    serving: ["permissions.kv", "permissions.tools:echo"],
    capabilities: ["permissions.secrets"],
    registrations: [],
    fullAccess: [],
  });
  expect(revocationView(grant({ state: "revoked" })).serving).toEqual([]);
});

it("starts an isolated generation only when no forcing key of the realm still applies", () => {
  const fullAccess = (over: Partial<GrantSurface>) =>
    grant({
      keys: ["execution.full-access:server", "permissions.fullaccess.rawegress", "permissions.kv"],
      realms: { server: ["permissions.fullaccess.rawegress"] },
      state: "partially_revoked",
      ...over,
    });
  // the forcing key still serves: the extension still needs full access
  expect(
    realmAfterRevocation(fullAccess({ disabledKeys: ["execution.full-access:server"] }), "server"),
  ).toBe("pending_approval");
  // the forcing key was revoked too: what remains fits the sandbox
  expect(
    realmAfterRevocation(
      fullAccess({
        disabledKeys: ["execution.full-access:server", "permissions.fullaccess.rawegress"],
      }),
      "server",
    ),
  ).toBe("isolated");
  // a host reason is never a grant key: it keeps the realm pending until retired
  const host = fullAccess({
    realms: { server: ["host.no-isolation"] },
    disabledKeys: ["execution.full-access:server"],
  });
  expect(realmAfterRevocation(host, "server")).toBe("pending_approval");
  expect(
    realmAfterRevocation({ ...host, retiredForcing: { server: ["host.no-isolation"] } }, "server"),
  ).toBe("isolated");
  expect(leaseStateOf(host).realmsRevoked).toEqual(["server"]);
  expect(realmAfterRevocation({ ...host, state: "revoked" }, "server")).toBe("pending_approval");
});

it("refuses a revoked key after a fence while unaffected keys keep serving", async () => {
  const { owner, state } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A packaged instance gets a lease");
  await expect(lease.check("permissions.secrets")).resolves.toBe(true);
  const held = lease.signal("permissions.secrets");
  const other = lease.signal("permissions.kv");
  const refused = vi.fn();
  lease.onRefused(refused);

  state.grant = leaseStateOf(
    grant({ state: "partially_revoked", disabledKeys: ["permissions.secrets"] }),
  );
  await owner.fence("p");
  expect(await lease.check("permissions.secrets")).toBe(false);
  expect(await lease.check("permissions.kv")).toBe(true);
  expect(held.aborted).toBe(true);
  expect(other.aborted).toBe(false);
  expect(refused).toHaveBeenCalledWith(["permissions.secrets"], expect.anything());
  // a key the grant never had is refused too; an unenforced key (network) is not the lease's
  expect(await lease.check("permissions.storage")).toBe(false);
  expect(await lease.check("permissions.network:api.example.com")).toBe(true);
});

it("revalidates every lease once the epoch moves, without a hint", async () => {
  const { owner, state } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  state.grant = leaseStateOf(grant({ state: "revoked" }));
  // an answer confirmed at epoch 1 is not trusted at epoch 2
  state.epoch = "2";
  expect(await lease?.check("permissions.kv")).toBe(false);
  await owner.epochChanged();
  expect(lease?.refusedKeys().sort()).toEqual([
    "permissions.kv",
    "permissions.secrets",
    "permissions.tools:echo",
  ]);
});

it("coalesces revalidations and lets a hint supersede a read in flight", async () => {
  const { owner, state, read } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  read.mockClear();
  state.epoch = "2";
  await Promise.all([lease?.check("permissions.kv"), lease?.check("permissions.secrets")]);
  expect(read).toHaveBeenCalledTimes(1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  read.mockImplementationOnce(async (sha256s) => {
    await gate;
    // the old state: a read that started before the revocation
    return new Map(sha256s.map((sha256) => [sha256, leaseStateOf(grant())]));
  });
  state.epoch = "3";
  const stale = lease?.check("permissions.secrets");
  state.grant = leaseStateOf(
    grant({ state: "partially_revoked", disabledKeys: ["permissions.secrets"] }),
  );
  const fenced = owner.fence("p");
  release();
  await fenced;
  // the superseded read shares the newer answer instead of trusting its own
  expect(await stale).toBe(false);
});

it("fails closed while a granted revision's state cannot be confirmed, and serves again once read", async () => {
  const granted = leases(leaseStateOf(grant()));
  const lease = granted.owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  const held = lease?.signal("permissions.kv");
  granted.state.epoch = undefined;
  granted.owner.fenceAll();
  expect(held?.aborted).toBe(true);
  expect(await lease?.check("permissions.kv")).toBe(false);
  granted.state.epoch = "2";
  granted.state.failRead = true;
  expect(await lease?.check("permissions.kv")).toBe(false);
  granted.state.failRead = false;
  expect(await lease?.check("permissions.kv")).toBe(true);

  // without a grant (never admitted): a key a revocation can withdraw is refused, no blocking read
  const none = leases();
  const open = none.owner.open({ plugin: "q", sha256: "b".repeat(64), inProcess: true });
  await open?.revalidate();
  expect(open?.check("permissions.secrets")).toBe(false);
  expect(open?.check("permissions.network:api.example.com")).toBe(true);
  expect(none.owner.open({ plugin: "c", sha256: null, inProcess: true })).toBeUndefined();
});

it("closes an in-process generation that lost server full access, and converges", async () => {
  const fullAccess = grant({
    keys: ["execution.full-access:server", "permissions.kv"],
    realms: { server: ["host.no-isolation"] },
  });
  const { owner, state, onFullAccessRevoked } = leases(leaseStateOf(fullAccess));
  const inProcess = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  const isolated = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await Promise.all([inProcess?.revalidate(), isolated?.revalidate()]);
  const held = inProcess?.signal("permissions.kv");
  state.grant = leaseStateOf({
    ...fullAccess,
    state: "partially_revoked",
    disabledKeys: ["execution.full-access:server"],
  });
  await owner.fence("p");
  expect(held?.aborted).toBe(true);
  expect(await inProcess?.check("permissions.kv")).toBe(false);
  expect(await isolated?.check("permissions.kv")).toBe(true);
  expect(onFullAccessRevoked).toHaveBeenCalledTimes(1);
  expect(onFullAccessRevoked).toHaveBeenCalledWith("p");
});

it("decides each key from the confirmed state (the enforcing decision)", () => {
  const partial = leaseStateOf(
    grant({ state: "partially_revoked", disabledKeys: ["permissions.secrets"] }),
  );
  expect(leaseAllows(partial, "permissions.secrets", false)).toBe(false);
  expect(leaseAllows(partial, "permissions.kv", false)).toBe(true);
  // a key the grant never had is refused; an unenforced key is not the lease's to refuse
  expect(leaseAllows(partial, "permissions.storage", false)).toBe(false);
  expect(leaseAllows(partial, "permissions.network:api.example.com", false)).toBe(true);
  const revoked = leaseStateOf(grant({ state: "revoked" }));
  expect(leaseAllows(revoked, "permissions.kv", true)).toBe(false);
  expect(leaseAllows(leaseStateOf(grant({ state: "retired" })), "permissions.kv", true)).toBe(true);
  const lostServer = leaseStateOf(
    grant({
      keys: ["execution.full-access:server", "permissions.kv"],
      realms: { server: ["host.no-isolation"] },
      state: "partially_revoked",
      disabledKeys: ["execution.full-access:server"],
    }),
  );
  // the in-process generation lost its authority as a whole; an isolated one keeps its keys
  expect(leaseAllows(lostServer, "permissions.kv", true)).toBe(false);
  expect(leaseAllows(lostServer, "permissions.kv", false)).toBe(true);
});

it("fails closed when a lease's first read fails, and serves again once it can be read", async () => {
  const enforcing = leases(leaseStateOf(grant()));
  enforcing.state.failRead = true;
  const lease = enforcing.owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  // never confirmed: the revision may have a grant, so nothing serves
  expect(await lease?.check("permissions.kv")).toBe(false);
  enforcing.state.failRead = false;
  expect(await lease?.check("permissions.kv")).toBe(true);
});

it("restores a re-granted capability in place, and reloads only for a registration", async () => {
  const { owner, state, onRestored } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  state.grant = leaseStateOf(
    grant({ state: "partially_revoked", disabledKeys: ["permissions.secrets"] }),
  );
  await owner.fence("p");
  const aborted = lease?.signal("permissions.secrets");
  expect(aborted?.aborted).toBe(true);
  // a new review: the next generation serves the key again
  state.grant = leaseStateOf(grant({ generation: 2 }));
  await owner.fence("p");
  expect(await lease?.check("permissions.secrets")).toBe(true);
  expect(lease?.signal("permissions.secrets").aborted).toBe(false);
  // a capability serves again in the running instance: no reload
  expect(onRestored).not.toHaveBeenCalled();
  // a registration comes back only with a new setup: the instance reloads
  state.grant = leaseStateOf(
    grant({ generation: 2, state: "partially_revoked", disabledKeys: ["permissions.tools:echo"] }),
  );
  await owner.fence("p");
  state.grant = leaseStateOf(grant({ generation: 3 }));
  await owner.fence("p");
  expect(onRestored).toHaveBeenCalledWith("p");
});

it("reads every lease of an epoch change with one query", async () => {
  const { owner, read } = leases(leaseStateOf(grant()));
  const all = ["a", "b", "c"].map((seed) =>
    owner.open({ plugin: seed, sha256: seed.repeat(64), inProcess: false }),
  );
  await Promise.all(all.map((lease) => lease?.revalidate()));
  read.mockClear();
  await owner.epochChanged();
  expect(read).toHaveBeenCalledTimes(1);
  expect([...(read.mock.calls[0]?.[0] ?? [])].sort()).toEqual(
    ["a", "b", "c"].map((x) => x.repeat(64)),
  );
});

it("unloads the generation when the whole grant is revoked", async () => {
  const { owner, state, onFullAccessRevoked } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  state.grant = leaseStateOf(grant({ state: "revoked" }));
  await owner.fence("p");
  expect(onFullAccessRevoked).toHaveBeenCalledWith("p");
  expect(await lease?.check("permissions.kv")).toBe(false);
});

it("checks a key across every lease of a plugin: all must allow, none allows, any failure refuses", async () => {
  const browser = "execution.full-access:browser";
  const full = grant({ keys: ["permissions.client", browser], realms: { browser: ["c"] } });
  const killed = grant({ ...full, state: "partially_revoked", disabledKeys: [browser] });
  const states = new Map<string, LeaseState>([
    ["a".repeat(64), leaseStateOf(full)],
    ["b".repeat(64), leaseStateOf(full)],
  ]);
  let epoch: string | undefined = "1";
  const failing = new Set<string>();
  const owner = new RevisionLeases({
    epochs: { start: () => {}, fresh: () => epoch, ensureFresh: async () => epoch },
    read: async (sha256s) => {
      if (sha256s.some((s) => failing.has(s))) throw new Error("database unavailable");
      return new Map(sha256s.map((s) => [s, states.get(s) ?? NO_GRANT]));
    },
    onUnload: () => {},
    onRestored: () => {},
    now: () => 0,
  });
  // no lease: no instance of the plugin runs here, nothing of it can be dispatched
  expect(owner.check("p", browser)).toBe(true);
  const one = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  const two = owner.open({ plugin: "p", sha256: "b".repeat(64), inProcess: true });
  await Promise.all([one?.revalidate(), two?.revalidate()]);
  expect(await owner.check("p", browser)).toBe(true);
  // another plugin's leases never answer for this one
  expect(owner.check("other", browser)).toBe(true);

  // one lease refuses: the check refuses whatever the other answers
  states.set("b".repeat(64), leaseStateOf(killed));
  await owner.fence("p");
  expect(await owner.check("p", browser)).toBe(false);

  // one lease cannot be confirmed (its revalidation read fails at a new epoch): refused, not
  // outvoted by the lease that still allows
  states.set("b".repeat(64), leaseStateOf(full));
  await owner.fence("p");
  expect(await owner.check("p", browser)).toBe(true);
  epoch = "2";
  failing.add("b".repeat(64));
  expect(await owner.check("p", browser)).toBe(false);
  failing.clear();
  expect(await owner.check("p", browser)).toBe(true);

  // the epoch cannot be read at all: refused
  epoch = undefined;
  owner.fenceAll();
  expect(await owner.check("p", browser)).toBe(false);
});

it("checks only the leases of one package when given, and leaves no rejection unhandled", async () => {
  const browser = "execution.full-access:browser";
  const full = grant({ keys: [browser], realms: { browser: ["c"] } });
  const killed = grant({ ...full, state: "revoked" });
  const states = new Map<string, LeaseState>([
    ["a".repeat(64), leaseStateOf(killed)],
    ["b".repeat(64), leaseStateOf(full)],
  ]);
  const owner = new RevisionLeases({
    epochs: { start: () => {}, fresh: () => "1", ensureFresh: async () => "1" },
    read: async (sha256s) => new Map(sha256s.map((s) => [s, states.get(s) ?? NO_GRANT])),
    onUnload: () => {},
    onRestored: () => {},
    now: () => 0,
  });
  const draining = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  const serving = owner.open({ plugin: "p", sha256: "b".repeat(64), inProcess: true });
  await Promise.all([draining?.revalidate(), serving?.revalidate()]);
  // the serving package alone decides; a draining killed revision does not refuse it
  expect(await owner.check("p", browser, "b".repeat(64))).toBe(true);
  expect(await owner.check("p", browser, "a".repeat(64))).toBe(false);
  // without a package, every lease of the plugin
  expect(await owner.check("p", browser)).toBe(false);
  // no lease of that package here: nothing of it can be dispatched
  expect(owner.check("p", browser, "c".repeat(64))).toBe(true);

  // an early refusal while another lease's check is pending: a handler is attached to the
  // pending answer before returning, so its later rejection is never unhandled
  if (!draining || !serving) throw new Error("Both instances get a lease");
  vi.spyOn(draining, "check").mockReturnValue(false);
  const pending = new Promise<boolean>(() => {});
  const handled = vi.spyOn(pending, "catch");
  vi.spyOn(serving, "check").mockReturnValue(pending);
  expect(owner.check("p", browser)).toBe(false);
  expect(handled).toHaveBeenCalledTimes(1);
});

it("keys a config-declared archive's lease by its revision, never its archive digest", async () => {
  const revision = { version: "1.0.0", sha512: "c".repeat(128) };
  const key = revisionLeaseKey("cfg", revision);
  const granted = leaseStateOf(grant({ keys: ["permissions.kv", "permissions.secrets"] }));
  const states = new Map<string, LeaseState>([[key, granted]]);
  const read = vi.fn(async (keys: readonly string[]) => {
    return new Map(keys.map((k) => [k, states.get(k) ?? NO_GRANT]));
  });
  const owner = new RevisionLeases({
    epochs: { start: () => {}, fresh: () => "1", ensureFresh: async () => "1" },
    read,
    onUnload: () => {},
    onRestored: () => {},
    now: () => 0,
  });
  // the configured archive has a digest (sha256), but no stored package resolves it
  const lease = owner.open({ plugin: "cfg", sha256: "d".repeat(64), revision, inProcess: false });
  await lease?.revalidate();
  expect(read).toHaveBeenCalledWith([key]);
  expect(await lease?.check("permissions.kv")).toBe(true);
  // a revocation reaches it: the revoked key is refused, the others keep serving
  states.set(
    key,
    leaseStateOf(
      grant({
        keys: ["permissions.kv", "permissions.secrets"],
        state: "partially_revoked",
        disabledKeys: ["permissions.kv"],
      }),
    ),
  );
  await owner.fence("cfg");
  expect(await lease?.check("permissions.kv")).toBe(false);
  expect(await lease?.check("permissions.secrets")).toBe(true);
});

it("a retired grant serves only what it still served: never a key it had revoked or retired", () => {
  const retired = leaseStateOf(
    grant({
      state: "retired",
      disabledKeys: ["permissions.kv"],
      retiredKeys: ["permissions.secrets"],
    }),
  );
  expect([...retired.serving]).toEqual(["permissions.tools:echo"]);
  expect(leaseAllows(retired, "permissions.kv", true)).toBe(false);
  expect(leaseAllows(retired, "permissions.secrets", true)).toBe(false);
});

it("a closed lease refuses every key a revocation can withdraw", async () => {
  const { owner } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A package opens a lease");
  await lease.revalidate();
  expect(await lease.check("permissions.kv")).toBe(true);
  lease.close();
  expect(await lease.check("permissions.kv")).toBe(false);
  expect(await lease.check("permissions.tools:echo")).toBe(false);
  expect(lease.refusalOf("permissions.kv")).toBe("unconfirmed");
  // a key no revocation can withdraw is not the lease's to refuse
  expect(await lease.check("permissions.network:api.example.com")).toBe(true);
});

it("confirms again when the grant epoch moved during the read, and fails closed if it keeps moving", async () => {
  const { owner, state, read } = leases(leaseStateOf(grant()));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A package opens a lease");
  const bump = () => {
    state.epoch = String(Number(state.epoch) + 1);
  };
  // one unrelated grant change commits while the lease reads: one more read, then confirmed
  read.mockImplementationOnce(async (sha256s) => {
    bump();
    return new Map(sha256s.map((sha256) => [sha256, state.grant]));
  });
  expect(await lease.confirm("permissions.kv")).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  // the epoch moves during every read: refused after a bounded number of reads
  read.mockClear();
  bump();
  read.mockImplementation(async (sha256s) => {
    bump();
    return new Map(sha256s.map((sha256) => [sha256, state.grant]));
  });
  expect(await lease.confirm("permissions.kv")).toBe(false);
  expect(read).toHaveBeenCalledTimes(3);
});

it("confirm refuses a revoked key after one read", async () => {
  const { owner, read } = leases(
    leaseStateOf(grant({ state: "partially_revoked", disabledKeys: ["permissions.kv"] })),
  );
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A package opens a lease");
  expect(await lease.confirm("permissions.kv")).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
});

it("a closed lease still names a revocation its last confirmed state recorded", async () => {
  const { owner } = leases(
    leaseStateOf(grant({ state: "partially_revoked", disabledKeys: ["permissions.kv"] })),
  );
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A package opens a lease");
  await lease.revalidate();
  lease.close();
  // the instance unloaded after the revocation: a late call is told why, not "retry later"
  expect(await lease.check("permissions.kv")).toBe(false);
  expect(lease.refusalOf("permissions.kv")).toBe("revoked");
  expect(lease.refusalOf("permissions.secrets")).toBe("unconfirmed");
});

it("reloads on restoring a key whose refusal disposed setup state, never on a call-only one", async () => {
  const keys = [
    "permissions.kv",
    "permissions.bus",
    "permissions.queue",
    "permissions.deviceaccess.host:printer",
  ];
  const restore = async (key: string) => {
    const { owner, state, onRestored } = leases(leaseStateOf(grant({ keys })));
    const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
    await lease?.revalidate();
    state.grant = leaseStateOf(grant({ keys, state: "partially_revoked", disabledKeys: [key] }));
    await owner.fence("p");
    state.grant = leaseStateOf(grant({ keys, generation: 2 }));
    await owner.fence("p");
    expect(await lease?.check(key)).toBe(true);
    return onRestored.mock.calls.length > 0;
  };
  // the bus subscriptions, queue workers and host-service handlers setup made come back only
  // with a new setup
  expect(await restore("permissions.bus")).toBe(true);
  expect(await restore("permissions.queue")).toBe(true);
  expect(await restore("permissions.deviceaccess.host:printer")).toBe(true);
  // a refusal that only refused calls serves again in place
  expect(await restore("permissions.kv")).toBe(false);
});

it("keeps a staging context unconfirmed until publication", async () => {
  const { owner, read } = leases(leaseStateOf(grant()));
  let publish!: () => Promise<void>;
  const lease = owner.open({
    plugin: "p",
    sha256: "a".repeat(64),
    inProcess: false,
    defer: (start) => {
      publish = start;
    },
  });
  expect(await lease?.check("permissions.kv")).toBe(false);
  expect(lease?.wouldAllow("permissions.kv")).toBe(false);
  expect(read).not.toHaveBeenCalled();
  await publish();
  expect(lease?.confirmedAllows("permissions.kv")).toBe(true);
  lease?.close();
});

it("decides a kernel-owned send only from a serving lease, failing closed without one", async () => {
  // The E2B endpoint (spec N7) sends under device-e2b's private-endpoint decision: no revision
  // serving here (uninstalled, not loaded) means no decision that still stands.
  const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}e2b`;
  const approved = grant({ keys: [key] });
  const { owner, state } = leases(leaseStateOf(approved));
  expect(await owner.standing("device-e2b", key)).toEqual({
    allowed: false,
    reason: "unavailable",
  });
  const lease = owner.open({ plugin: "device-e2b", sha256: "e".repeat(64), inProcess: false });
  if (!lease) throw new Error("No lease");
  const decision = await owner.standing("device-e2b", key);
  expect(decision.allowed).toBe(true);
  expect(await owner.standing("other", key)).toEqual({ allowed: false, reason: "unavailable" });
  state.grant = leaseStateOf({ ...approved, state: "partially_revoked", disabledKeys: [key] });
  await owner.fence("device-e2b");
  expect(await owner.standing("device-e2b", key)).toEqual({ allowed: false, reason: "revoked" });
  if (decision.allowed) expect(decision.signal?.aborted).toBe(true);
});

it("aborts a standing decision when any serving lease loses the key, not only the first", async () => {
  const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}e2b`;
  const approved = grant({ keys: [key] });
  const grants = new Map<string, LeaseState>([
    ["1".repeat(64), leaseStateOf(approved)],
    ["2".repeat(64), leaseStateOf(approved)],
  ]);
  const owner = new RevisionLeases({
    epochs: { start: () => {}, fresh: () => "1", ensureFresh: async () => "1" },
    read: async (sha256s) =>
      new Map(sha256s.map((sha256) => [sha256, grants.get(sha256) ?? NO_GRANT])),
    onUnload: () => {},
    onRestored: () => {},
    now: () => 0,
  });
  owner.open({ plugin: "device-e2b", sha256: "1".repeat(64), inProcess: false });
  owner.open({ plugin: "device-e2b", sha256: "2".repeat(64), inProcess: false });
  const decision = await owner.standing("device-e2b", key);
  if (!decision.allowed) throw new Error("Not allowed");
  expect(decision.signal.aborted).toBe(false);
  grants.set(
    "2".repeat(64),
    leaseStateOf({ ...approved, state: "partially_revoked", disabledKeys: [key] }),
  );
  await owner.fence("device-e2b");
  expect(decision.signal.aborted).toBe(true);
  expect(await owner.standing("device-e2b", key)).toEqual({ allowed: false, reason: "revoked" });
});
