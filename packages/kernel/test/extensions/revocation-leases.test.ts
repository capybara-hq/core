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
  REVOCATION_ENFORCED,
  RevisionLeases,
  realmAfterRevocation,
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

/**
 * Leases over a controllable epoch and grant store. `enforce` defaults to true: these tests cover
 * the enforcing branch plan task 1.5a turns on; the shadow tests pass false.
 */
function leases(initial: LeaseState = NO_GRANT, enforce = true) {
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
  const onShadow = vi.fn();
  const owner = new RevisionLeases({
    epochs,
    read,
    onUnload: onFullAccessRevoked,
    onRestored,
    onShadow,
    enforce,
    now: () => 0,
  });
  return { owner, state, read, onFullAccessRevoked, onRestored, onShadow };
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
  // keys the grant never reviewed are not the lease's to refuse
  expect(await lease.check("permissions.storage")).toBe(true);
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

it("fails closed for a granted revision whose state cannot be confirmed, never for one without a grant", async () => {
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

  // the legacy path governs a revision without a grant: no refusal, no blocking read
  const legacy = leases();
  const open = legacy.owner.open({ plugin: "q", sha256: "b".repeat(64), inProcess: true });
  await open?.revalidate();
  legacy.state.epoch = undefined;
  legacy.owner.fenceAll();
  expect(open?.check("permissions.secrets")).toBe(true);
  expect(legacy.owner.open({ plugin: "c", sha256: null, inProcess: true })).toBeUndefined();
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
  // a key the grant never reviewed is not revocation's to refuse
  expect(leaseAllows(partial, "permissions.storage", false)).toBe(true);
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

it("computes and reports in shadow mode without refusing, aborting, withdrawing or waiting", async () => {
  expect(REVOCATION_ENFORCED).toBe(false);
  const fullAccess = grant({
    keys: ["execution.full-access:server", "permissions.kv", "permissions.secrets"],
    realms: { server: ["host.no-isolation"] },
  });
  const { owner, state, onShadow, onFullAccessRevoked, read } = leases(
    leaseStateOf(fullAccess),
    false,
  );
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  if (!lease) throw new Error("A packaged instance gets a lease");
  await lease.revalidate();
  const held = lease.signal("permissions.secrets");
  const refused = vi.fn();
  lease.onRefused(refused);

  state.grant = leaseStateOf({
    ...fullAccess,
    state: "partially_revoked",
    disabledKeys: ["permissions.secrets", "execution.full-access:server"],
  });
  await owner.fence("p");
  // the decision is computed and readable
  expect(owner.statesOf("p")[0]?.refused).toEqual(
    new Set(["permissions.secrets", "execution.full-access:server"]),
  );
  expect(onShadow).toHaveBeenCalledWith("p", {
    refused: ["execution.full-access:server", "permissions.secrets"],
    lostServerFullAccess: true,
    revoked: false,
    state: expect.anything(),
  });
  // and nothing is enforced
  expect(lease.check("permissions.secrets")).toBe(true);
  expect(lease.check("permissions.secrets")).toBe(true);
  expect(onShadow).toHaveBeenCalledWith("p", { refusedCall: "permissions.secrets" });
  expect(onShadow.mock.calls.filter(([, d]) => "refusedCall" in d)).toHaveLength(1);
  expect(held.aborted).toBe(false);
  expect(refused).not.toHaveBeenCalled();
  expect(onFullAccessRevoked).not.toHaveBeenCalled();

  // an epoch outage neither fences nor blocks: a stale lease answers at once and reads later
  state.epoch = undefined;
  owner.fenceAll();
  expect(held.aborted).toBe(false);
  read.mockClear();
  state.epoch = "2";
  expect(lease.check("permissions.kv")).toBe(true);
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
});

it("fails closed when a lease's first read fails, and reports it in shadow mode", async () => {
  const enforcing = leases(leaseStateOf(grant()));
  enforcing.state.failRead = true;
  const lease = enforcing.owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: false });
  await lease?.revalidate();
  // never confirmed: the revision may have a grant, so nothing serves
  expect(await lease?.check("permissions.kv")).toBe(false);
  enforcing.state.failRead = false;
  expect(await lease?.check("permissions.kv")).toBe(true);

  const shadow = leases(leaseStateOf(grant()), false);
  shadow.state.failRead = true;
  const observed = shadow.owner.open({ plugin: "q", sha256: "b".repeat(64), inProcess: false });
  await observed?.revalidate();
  expect(observed?.wouldAllow("permissions.kv")).toBe(false);
  expect(observed?.check("permissions.kv")).toBe(true);
  expect(shadow.onShadow).toHaveBeenCalledWith("q", { refusedCall: "permissions.kv" });
});

it("restores a re-granted key with a fresh signal and reloads the instance", async () => {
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
    enforce: true,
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

it("allows every key in shadow mode and only reports the computed refusal", async () => {
  const browser = "execution.full-access:browser";
  const { owner, onShadow } = leases(
    leaseStateOf(grant({ keys: [browser], state: "partially_revoked", disabledKeys: [browser] })),
    false,
  );
  const lease = owner.open({ plugin: "p", sha256: "a".repeat(64), inProcess: true });
  await lease?.revalidate();
  expect(await owner.check("p", browser)).toBe(true);
  expect(onShadow).toHaveBeenCalledWith("p", { refusedCall: browser });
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
    enforce: true,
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
