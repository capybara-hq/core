import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalSessionGrant } from "../../src/extensions/approved-host-service.js";
import { GrantEpoch, REVOCATION_BOUND_MS } from "../../src/extensions/grant-epoch.js";
import { ExtensionInstance, type ExtensionInstanceInit } from "../../src/extensions/instance.js";
import {
  GRANT_FULL_REVALIDATION_MS,
  type GrantEpochView,
} from "../../src/extensions/isolated/authorization.js";
import {
  classifyKey,
  type GrantSurface,
  type LeaseState,
  leaseAllows,
  leaseStateOf,
  NO_GRANT,
  type PermissionLease,
  RevisionLeases,
  realmAfterRevocation,
  revisionLeaseKey,
  revocationView,
  SYNC_CONFIRMATION_MS,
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

it("requires a live approved epoch to distinguish a missing model route from refusal", async () => {
  const key = "permissions.net.credential-exchange:model-route-v1:example";
  const { owner, state } = leases(leaseStateOf(grant({})));
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  if (!lease) throw new Error("Expected a packaged lease");
  expect(lease.confirmedMissing(key)).toBe(false);
  expect(await lease.confirm(key)).toBe(false);
  expect(lease.confirmedMissing(key)).toBe(true);
  expect(lease.confirmedMissing("permissions.kv")).toBe(false);
  state.epoch = "2";
  expect(lease.confirmedMissing(key)).toBe(false);
  state.failRead = true;
  expect(await lease.confirm(key)).toBe(false);
  expect(lease.confirmedMissing(key)).toBe(false);
  state.failRead = false;
  state.epoch = "3";
  state.grant = leaseStateOf(
    grant({ keys: [key], disabledKeys: [key], state: "partially_revoked" }),
  );
  expect(await lease.confirm(key)).toBe(false);
  expect(lease.confirmedMissing(key)).toBe(false);
});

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

describe("unchanged grant-epoch polls and synchronous dispatch confirmation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Same synchronous check `create-ctx.ts` runs for `SYNC_PROVIDER_METHODS`. */
  const syncAllows = (lease: PermissionLease, key: string): boolean => {
    const answer = lease.check(key);
    return typeof answer === "boolean"
      ? answer
      : lease.recentlyConfirmed() && lease.wouldAllow(key);
  };

  /** Wires `GrantEpoch` and `RevisionLeases` on a shared fake clock, as `ExtensionHost` does. */
  function polledHarness() {
    vi.useFakeTimers();
    const key = "provides:trigger-source@1";
    const approved = grant({ keys: [key] });
    const world: {
      epoch: string;
      failEpoch: boolean;
      hangEpoch: boolean;
      grant: LeaseState;
      holdRead: boolean;
      releaseRead?: () => void;
    } = {
      epoch: "1",
      failEpoch: false,
      hangEpoch: false,
      grant: leaseStateOf(approved),
      holdRead: false,
    };
    let owner!: RevisionLeases;
    const epoch = new GrantEpoch({
      read: () => {
        if (world.hangEpoch) return new Promise<string>(() => {});
        if (world.failEpoch) return Promise.reject(new Error("PostgreSQL unavailable"));
        return Promise.resolve(world.epoch);
      },
      maxAgeMs: 3_000,
      onChange: () => {
        void owner.epochChanged();
      },
      onUnchanged: (e, readAt) => {
        owner.epochUnchanged(e, readAt);
      },
      onSettleDeadline: () => {
        owner.fenceStale();
      },
      onExpired: () => {
        owner.fenceAll();
      },
      now: () => Date.now(),
    });
    const read = vi.fn(async (sha256s: readonly string[]) => {
      if (world.holdRead) {
        await new Promise<void>((resolve) => {
          world.releaseRead = resolve;
        });
      }
      return new Map(sha256s.map((sha256) => [sha256, world.grant]));
    });
    owner = new RevisionLeases({
      epochs: epoch,
      read,
      onUnload: () => {},
      onRestored: () => {},
      now: () => Date.now(),
    });
    const lease = owner.open({ plugin: "source", sha256: "a".repeat(64), inProcess: true });
    if (!lease) throw new Error("A packaged instance opens a lease");
    return { key, approved, world, epoch, owner, lease, read };
  }

  it("keeps a synchronous call allowed during an unrelated epoch bump after a quiet period > 5 s", async () => {
    const { key, world, epoch, lease } = polledHarness();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(syncAllows(lease, key)).toBe(true);
      // Quiet for 8 s (> SYNC_CONFIRMATION_MS) while unchanged epoch polls succeed every 1 s.
      await vi.advanceTimersByTimeAsync(8_000);
      // An unrelated write advances the epoch and the revalidation DB read is still in flight.
      world.epoch = "2";
      world.holdRead = true;
      await vi.advanceTimersByTimeAsync(1_000);
      // Lease was invalidated by epochChanged() and readStates is pending, yet the unchanged
      // poll 1 s ago proved the state current, so the sync dispatch stays allowed.
      expect(lease.confirmedAllows(key)).toBe(false);
      expect(syncAllows(lease, key)).toBe(true);
      world.holdRead = false;
      world.releaseRead?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(lease.confirmedAllows(key)).toBe(true);
    } finally {
      epoch.stop();
    }
  });

  it("refuses a synchronous call after epoch reads fail or hang for more than 5 s", async () => {
    for (const mode of ["fail", "hang"] as const) {
      const { key, world, epoch, lease } = polledHarness();
      try {
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(6_000);
        if (mode === "fail") world.failEpoch = true;
        else world.hangEpoch = true;
        // At +5 s past the last successful unchanged poll (t = 6 s), no confirmation is recent.
        await vi.advanceTimersByTimeAsync(SYNC_CONFIRMATION_MS);
        expect(syncAllows(lease, key)).toBe(false);
      } finally {
        epoch.stop();
      }
    }
  });

  it("refuses a real revocation within 5 s even when revalidation hangs", async () => {
    const { key, approved, world, epoch, lease } = polledHarness();
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Quiet for 8 s; the last unchanged poll starts at t = 8 s.
      await vi.advanceTimersByTimeAsync(8_000);
      // Revocation commits just after t = 8 s; DB revalidation hangs.
      world.epoch = "2";
      world.grant = leaseStateOf({
        ...approved,
        state: "partially_revoked",
        disabledKeys: [key],
      });
      world.holdRead = true;
      // Poll at t = 9 s observes the changed epoch "2" (must NOT advance confirmation).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(syncAllows(lease, key)).toBe(true);
      // At t = 8 s + 5 s = 13 s (REVOCATION_BOUND_MS after the last old-epoch read), refused.
      await vi.advanceTimersByTimeAsync(REVOCATION_BOUND_MS - 1_000);
      expect(syncAllows(lease, key)).toBe(false);
    } finally {
      epoch.stop();
    }
  });

  it("does not refresh confirmation for closed, readFailed, stale-epoch, pending, held or full-revalidation-expired leases", async () => {
    vi.useFakeTimers();
    const key = "provides:trigger-source@1";
    const approved = grant({ keys: [key] });
    const state = { epoch: "1" as string | undefined, failRead: false, holdRead: false };
    let releaseRead: (() => void) | undefined;
    const owner = new RevisionLeases({
      epochs: {
        start: () => {},
        fresh: () => state.epoch,
        ensureFresh: async () => state.epoch,
      },
      read: async (sha256s) => {
        if (state.holdRead) {
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        if (state.failRead) throw new Error("db down");
        return new Map(sha256s.map((s) => [s, leaseStateOf(approved)]));
      },
      onUnload: () => {},
      onRestored: () => {},
      now: () => Date.now(),
    });

    // 1. Valid lease at epoch "1": unchanged poll at t = 4 s refreshes confirmation,
    //    but a poll for a different epoch "99" or a closed lease does not.
    const valid = owner.open({ plugin: "valid", sha256: "1".repeat(64), inProcess: true });
    if (!valid) throw new Error("No lease");
    await valid.revalidate();
    const t0 = Date.now();
    vi.advanceTimersByTime(4_000);
    // Stale/wrong epoch does not advance confirmation.
    owner.epochUnchanged("99", t0 + 4_000);
    vi.advanceTimersByTime(1_000); // t = 5 s
    expect(valid.recentlyConfirmed()).toBe(false);
    // Valid epoch advances confirmation to the poll's read time (t = 4 s -> still < 5 s at t = 8 s).
    owner.epochUnchanged("1", t0 + 4_000);
    expect(valid.recentlyConfirmed()).toBe(true);
    vi.advanceTimersByTime(4_000); // t = 9 s (>= 4 s + 5 s)
    expect(valid.recentlyConfirmed()).toBe(false);

    // 2. Closed lease never refreshes.
    valid.close();
    owner.epochUnchanged("1", Date.now());
    expect(valid.recentlyConfirmed()).toBe(false);

    // 3. readFailed lease never refreshes.
    const failed = owner.open({ plugin: "failed", sha256: "2".repeat(64), inProcess: true });
    if (!failed) throw new Error("No lease");
    await failed.revalidate();
    state.failRead = true;
    await owner.fence("failed");
    owner.epochUnchanged("1", Date.now());
    expect(failed.recentlyConfirmed()).toBe(false);
    state.failRead = false;

    // 4. Held (staged) lease never refreshes.
    const held = owner.open({
      plugin: "held",
      sha256: "3".repeat(64),
      inProcess: true,
      defer: () => {},
    });
    if (!held) throw new Error("No lease");
    owner.epochUnchanged("1", Date.now());
    expect(held.recentlyConfirmed()).toBe(false);

    // 5. Pending (revalidating) lease never refreshes.
    const pending = owner.open({ plugin: "pending", sha256: "4".repeat(64), inProcess: true });
    if (!pending) throw new Error("No lease");
    await pending.revalidate();
    vi.advanceTimersByTime(SYNC_CONFIRMATION_MS);
    state.holdRead = true;
    const inflight = owner.fence("pending");
    owner.epochUnchanged("1", Date.now());
    expect(pending.recentlyConfirmed()).toBe(false);
    state.holdRead = false;
    releaseRead?.();
    await inflight;

    // 6. Full-revalidation backstop (GRANT_FULL_REVALIDATION_MS) still expires checkedAt
    //    even after unchanged polls kept confirmedAt fresh.
    const aged = owner.open({ plugin: "aged", sha256: "5".repeat(64), inProcess: true });
    if (!aged) throw new Error("No lease");
    await aged.revalidate();
    vi.advanceTimersByTime(GRANT_FULL_REVALIDATION_MS - 1_000);
    owner.epochUnchanged("1", Date.now());
    expect(aged.confirmedAllows(key)).toBe(true);
    vi.advanceTimersByTime(1_000);
    // Past GRANT_FULL_REVALIDATION_MS since the last full grant read: no longer valid, so
    // unchanged polls stop extending confirmation until a real revalidation runs.
    expect(aged.confirmedAllows(key)).toBe(false);
    const expiredAt = Date.now();
    owner.epochUnchanged("1", expiredAt);
    vi.advanceTimersByTime(SYNC_CONFIRMATION_MS - 1_000);
    expect(aged.recentlyConfirmed()).toBe(false);
  });
});

describe("existing local session read grant", () => {
  const plugin = "local-agents";
  const target = "provides:conversation-target@1";
  const host = "permissions.deviceaccess.host:agents";
  const device = "execution.full-access:device";
  const server = "execution.full-access:server";
  const keys = [target, "permissions.deviceaccess:agents", host, device, server];

  async function setup(isolated = false, config = false) {
    const reviewed: LocalSessionGrant = {
      version: "1.0.0",
      sha256: config ? null : "a".repeat(64),
      sha512: "b".repeat(128),
      generation: 3,
      realm: isolated ? "isolated" : "in-process",
    };
    const surface = grant({
      generation: reviewed.generation,
      keys: isolated ? keys.slice(0, -1) : keys,
      realms: isolated ? { device: [host] } : { device: [host], server: [target] },
    });
    const fixture = leases(leaseStateOf(surface));
    const lease = fixture.owner.open({
      plugin,
      sha256: reviewed.sha256,
      revision: config ? reviewed : undefined,
      inProcess: !isolated,
    });
    if (!lease) throw new Error("Expected a revision lease");
    await lease.revalidate();
    const lifetime = new AbortController();
    const init = {
      manifest: { name: plugin, version: reviewed.version },
      permissionLease: lease,
      permissions: { permissions: {} },
      ctx: { uiResolution: {}, signal: lifetime.signal },
      generation: 7,
      source: config ? "config" : "install",
      sha256: "a".repeat(64), // A config archive can have its own digest.
      isolated,
    } as unknown as ExtensionInstanceInit;
    const instance = new ExtensionInstance(init);
    const pin = instance.pinLocalReadGrant(reviewed);
    if (!pin) throw new Error("Expected a matching pin");
    return { ...fixture, lease, instance, init, lifetime, reviewed, surface, pin };
  }

  it.each([
    [true, true],
    [false, false],
    [true, false],
    [false, true],
  ])(
    "matches the reviewed revision and refreshes the lease (isolated %s, config %s)",
    async (isolated, config) => {
      const { pin, reviewed, instance, state, read } = await setup(isolated, config);
      expect(pin.check()).toBe(false);
      state.epoch = "2";
      const request = new AbortController();
      expect(await pin.confirm(request.signal)).toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
      expect(pin.check()).toBe(true);
      for (const mismatch of [
        { version: "2.0.0" },
        { generation: instance.generation },
        { realm: isolated ? ("in-process" as const) : ("isolated" as const) },
        { sha256: config ? instance.sha256 : null },
        config ? { sha512: "c".repeat(128) } : { sha256: "c".repeat(64) },
      ])
        expect(instance.pinLocalReadGrant({ ...reviewed, ...mismatch })).toBeUndefined();
      expect(await pin.confirm(new AbortController().signal)).toBe(true);
      request.abort();
      expect(pin.check()).toBe(false);
      expect(await pin.confirm(new AbortController().signal)).toBe(false);
    },
  );

  it("requires a matching source, owner and lease on the loaded instance", async () => {
    const { init, reviewed } = await setup();
    for (const override of [
      { source: "config" as const },
      { permissionLease: undefined },
      { isolated: true },
      { manifest: { ...init.manifest, name: "other-plugin" } },
      { sha256: "c".repeat(64) },
    ]) {
      const instance = new ExtensionInstance({ ...init, ...override });
      expect(instance.pinLocalReadGrant(reviewed)).toBeUndefined();
    }
  });

  it("permits unrelated revocation but refuses a changed generation during refresh", async () => {
    const { pin, surface, state } = await setup();
    const signal = new AbortController().signal;
    state.epoch = "2";
    state.grant = leaseStateOf({
      ...surface,
      keys: [...surface.keys, "permissions.kv"],
      state: "partially_revoked",
      disabledKeys: ["permissions.kv"],
    });
    expect(await pin.confirm(signal)).toBe(true);
    state.epoch = "3";
    state.grant = leaseStateOf({ ...surface, generation: 4 });
    expect(await pin.confirm(signal)).toBe(false);
    expect(pin.check()).toBe(false);
  });

  it.each(keys)("withdraws an existing pin on loss of %s even after restoration", async (key) => {
    const { pin, surface, state, owner } = await setup();
    const signal = new AbortController().signal;
    expect(await pin.confirm(signal)).toBe(true);
    state.grant = leaseStateOf({ ...surface, state: "partially_revoked", disabledKeys: [key] });
    await owner.fence(plugin);
    state.grant = leaseStateOf(surface);
    await owner.fence(plugin);
    expect(pin.check()).toBe(false);
    expect(await pin.confirm(signal)).toBe(false);
  });

  it.each(["retired", "revoked", "expired", "closed", "disposed", "replaced"])(
    "fails closed when %s",
    async (reason) => {
      const { pin, surface, state, owner, lifetime, lease } = await setup(true, true);
      const signal = new AbortController().signal;
      expect(await pin.confirm(signal)).toBe(true);
      if (reason === "expired") state.epoch = undefined;
      else if (reason === "closed") lease.close();
      else if (reason === "disposed") lifetime.abort();
      else {
        state.grant = leaseStateOf(
          reason === "replaced"
            ? { ...surface, generation: 4 }
            : { ...surface, state: reason as "retired" | "revoked" },
        );
        await owner.fence(plugin);
      }
      expect(pin.check()).toBe(false);
      expect(await pin.confirm(signal)).toBe(false);
    },
  );

  it("refuses cancellation during a refresh", async () => {
    const { pin, state } = await setup();
    const request = new AbortController();
    state.epoch = "2";
    const pending = pin.confirm(request.signal);
    request.abort();
    expect(await pending).toBe(false);
    expect(pin.check()).toBe(false);
  });
});
