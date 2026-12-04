import { expect, it, vi } from "vitest";
import type { GrantEpochView } from "../../src/extensions/isolated/authorization.js";
import {
  classifyKey,
  type GrantSurface,
  type LeaseState,
  leaseStateOf,
  NO_GRANT,
  RevisionLeases,
  realmAfterRevocation,
  revocationView,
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

/** Leases over a controllable epoch and grant store. */
function leases(initial: LeaseState = NO_GRANT) {
  const state: { epoch: string | undefined; grant: LeaseState; failRead: boolean } = {
    epoch: "1",
    grant: initial,
    failRead: false,
  };
  const ensureFresh = vi.fn(async () => state.epoch);
  const epochs: GrantEpochView = { start: () => {}, fresh: () => state.epoch, ensureFresh };
  const read = vi.fn(async () => {
    if (state.failRead) throw new Error("database unavailable");
    return state.grant;
  });
  const onFullAccessRevoked = vi.fn();
  const owner = new RevisionLeases({ epochs, read, onFullAccessRevoked, now: () => 0 });
  return { owner, state, read, onFullAccessRevoked };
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
  read.mockImplementationOnce(async () => {
    await gate;
    return leaseStateOf(grant());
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
