import { AsyncLocalStorage } from "node:async_hooks";
import { PassThrough } from "node:stream";
import { expect, vi } from "vitest";
import type { buildKernelApp } from "../../src/app.js";
import type { ExtensionHost } from "../../src/extensions/host.js";
import * as authorization from "../../src/extensions/isolated/authorization.js";
import type { LaneBackend } from "../../src/extensions/isolated/backend.js";
import { IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { StorageGrantEpochMoved } from "../../src/extensions/isolated/storage-readiness.js";
import { ReplicaStatusStore } from "../../src/extensions/sources.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { gate } from "./runs.js";

export type WarmChange =
  | "stable"
  | "publication"
  | "revoke"
  | "replace"
  | "second crossing"
  | "expiry"
  | "shutdown"
  | "timeout";
type Revision = Parameters<typeof isolatedRevision>[0];
type Read = typeof authorization.readIsolatedGrant;
type App = Awaited<ReturnType<typeof buildKernelApp>>;

// Only the sandbox is synthetic. Echo the registration shape on the deployment lane.
function transport(options: Revision, opens: string[], closes: string[]): LaneBackend {
  return {
    capacity: () => undefined,
    async start({ sandboxId }, { mode }) {
      opens.push(mode);
      const input = new PassThrough();
      const output = new PassThrough();
      const stderr = new PassThrough();
      const exit = gate();
      const peer = new IsolatedRpcPeer(input, output, {
        onClose: exit.open,
        handle(method) {
          if (method !== "initialize") throw new Error("Unexpected sandbox request");
          return { nonce: sandboxId, manifest: options.section.manifest, callbacks: [] };
        },
      });
      return {
        input,
        output,
        stderr,
        exited: exit.promise,
        async close() {
          closes.push(mode);
          peer.close();
          stderr.end();
        },
      };
    },
  };
}

/** The sibling contributes a real status transaction, without a second startup's other writes. */
async function changeAuthority(
  sibling: App,
  change: WarmChange,
  name: string,
  revision: { version: string; sha512: string },
) {
  const db = sibling.get(KernelDb).db;
  const status = sibling.get(ReplicaStatusStore);
  if (change !== "stable" && change !== "revoke" && change !== "replace") {
    const reports = () =>
      db
        .selectFrom("extension_replica_status")
        .select(["replica_id", "state", "serving_sha512"])
        .where("plugin", "=", name)
        .execute();
    expect((await reports()).some((row) => row.state === "loaded")).toBe(false);
    await status.write({
      plugin: name,
      version: revision.version,
      sha256: null,
      source: "config",
      state: "loaded",
      servingSha512: revision.sha512,
      reason: null,
      detail: null,
    });
    const loaded = (await reports()).filter((row) => row.state === "loaded");
    expect(loaded.length).toBe(1);
    expect(loaded[0]?.replica_id === status.replicaId).toBe(true);
    expect(loaded[0]?.serving_sha512 === revision.sha512).toBe(true);
  } else if (change === "revoke" || change === "replace") {
    const original = await db
      .selectFrom("extension_revision_grants")
      .select(["generation", "approval_scope"])
      .where("plugin", "=", name)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .where("state", "=", "approved")
      .executeTakeFirstOrThrow();
    const replacement = original.approval_scope === "optional" ? "all" : "optional";
    const updated = await db
      .updateTable("extension_revision_grants")
      .set(change === "revoke" ? { state: "revoked" } : { approval_scope: replacement })
      .where("generation", "=", original.generation)
      .where("approval_scope", "=", original.approval_scope)
      .where("plugin", "=", name)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .where("state", "=", "approved")
      .returning(["state", "approval_scope"])
      .execute();
    expect(updated.length).toBe(1);
    expect(updated[0]?.state).toBe(change === "revoke" ? "revoked" : "approved");
    expect(updated[0]?.approval_scope).toBe(
      change === "revoke" ? original.approval_scope : replacement,
    );
  }
}

export async function exerciseWarmWindow(input: {
  name: string;
  change: WarmChange;
  host: ExtensionHost;
  sibling: App;
  unusedStore: () => unknown;
  start: () => Promise<void>;
}) {
  const { host, sibling, change, name } = input;
  // biome-ignore lint/complexity/useLiteralKeys: observe the actual candidate's epoch cache.
  const epochs = host["grantEpoch"];
  // biome-ignore lint/complexity/useLiteralKeys: bind the exact instance before registry publication.
  const laneMap = host["isolatedLanes"];
  // biome-ignore lint/complexity/useLiteralKeys: require the candidate's own readiness gate.
  const gates = host["storageGates"];
  const bindings = vi.spyOn(laneMap, "set");
  const context = new AsyncLocalStorage<"initial" | "warm" | "final">();
  const entered = gate();
  const resume = gate();
  const rechecked = gate();
  const deliver = gate();
  const returned = gate();
  let readReturned = false;
  let checkedAfterReturn = false;
  let acceptedAfterCheck = false;
  const settled = gate();
  const deadlines: AbortSignal[] = [];
  let decision: "allowed" | "denied" | "epoch" | "deadline" | "aborted" | "unexpected" | undefined;
  let compareInitial: Parameters<Read>[1]["sameGrant"];
  let finalConfirmed = false;
  let pinnedWarm = false;
  let secondDecision: boolean | undefined;
  let expire = false;
  let sawExpiry = false;
  let missingRecheck = false;
  const opens: string[] = [];
  const closes: string[] = [];
  const read = authorization.readIsolatedGrant;
  const budgets = vi.fn(() => true);
  const cleanupFault = vi.fn();
  const events: string[] = [];
  let identity: string | undefined;
  let initialChecks = 0;
  let publishedWarms = 0;
  let warmReads = 0;
  let epoch: string | undefined;
  let after: string | undefined;
  let signal: AbortSignal | undefined;
  let held: Parameters<Read> | undefined;
  let lanes: IsolatedLanes | undefined;
  let revision: Revision | undefined;

  function published() {
    const instance = bindings.mock.calls[0]?.[0];
    return (
      !!instance &&
      bindings.mock.calls.length === 1 &&
      host.current(name) === instance &&
      laneMap.get(instance) === lanes &&
      gates.get(instance) === revision?.storageGate &&
      !instance.signal.aborted &&
      revision?.signal.aborted === false
    );
  }

  function live() {
    const instance = bindings.mock.calls[0]?.[0];
    return (
      !!instance &&
      instance.name === name &&
      instance.source === "config" &&
      !instance.personalStorage &&
      revision?.deploymentOnly === false &&
      // biome-ignore lint/complexity/useLiteralKeys: the startup worker gate must still be closed.
      !host["workersOpen"] &&
      bindings.mock.calls.length === 1 &&
      laneMap.get(instance) === lanes &&
      gates.get(instance) === revision?.storageGate &&
      !instance.signal.aborted &&
      revision?.signal.aborted === false &&
      signal?.aborted === false &&
      // biome-ignore lint/complexity/useLiteralKeys: distinguish shutdown from a warm denial.
      !host["closed"] &&
      // biome-ignore lint/complexity/useLiteralKeys: distinguish shutdown from a warm denial.
      !host["stopping"] &&
      !host.current(name)
    );
  }

  if (change === "expiry" || change === "publication") {
    const fresh = epochs.fresh.bind(epochs);
    vi.spyOn(epochs, "fresh").mockImplementation(() => {
      if (expire && context.getStore() === "warm") {
        sawExpiry = true;
        return undefined;
      }
      const value = fresh();
      if (readReturned && context.getStore() === "warm" && !decision && live() && value === after)
        checkedAfterReturn = true;
      return value;
    });
  }
  if (change === "timeout") {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const actual = timeout(ms);
      if (context.getStore() === "warm" && ms === 3000) deadlines.push(actual);
      return actual;
    });
  }

  const observeRead: Read = async (db, scope) => {
    const phase = context.getStore();
    if (!phase || scope.plugin !== name) return read(db, scope);
    if (phase === "initial") {
      const compare = scope.sameGrant;
      if (!compare) throw new Error("Missing initial identity predicate");
      compareInitial = compare;
      return read(db, {
        ...scope,
        sameGrant(value) {
          identity ??= value;
          return compare(value);
        },
      });
    }
    if (phase === "final") {
      const ok = await read(db, scope);
      finalConfirmed =
        ok && live() && scope.sameGrant === compareInitial && events.at(-1) === "probe";
      return ok;
    }
    warmReads++;
    if (warmReads === 2) {
      if (
        !held ||
        db !== held[0] ||
        scope.orgId !== undefined ||
        scope.revision !== held[1].revision ||
        scope.installedSha !== undefined ||
        scope.sameGrant !== compareInitial ||
        !live() ||
        !after ||
        epochs.fresh() !== after
      )
        throw new Error("Wrong warm recheck");
      const ok = await read(db, scope);
      if (!live() || epochs.fresh() !== after) throw new Error("Unstable recheck snapshot");
      secondDecision = ok;
      rechecked.open();
      await deliver.promise;
      return ok;
    }
    if (warmReads !== 1) throw new Error("Repeated warm recheck");
    pinnedWarm = scope.sameGrant === compareInitial;
    const ok = await read(db, scope);
    if (!ok) return false;
    if (!live() || epoch === undefined || epochs.fresh() !== epoch)
      throw new Error("The held read was not a live warm check");
    held = [db, scope];
    entered.open();
    await resume.promise;
    events.push(live() && epochs.fresh() === after ? "return-live" : "invalid");
    return ok;
  };
  vi.spyOn(authorization, "readIsolatedGrant").mockImplementation((db, scope) => {
    const before = warmReads;
    const result = observeRead(db, scope);
    if (before === 1 && warmReads === 2) {
      // Register before returning this exact promise to the demand authorizer.
      void result.then(() => {
        readReturned = true;
        returned.open();
      }, returned.open);
    }
    return result;
  });

  vi.mocked(isolatedRevision).mockImplementation(async (options) => ({
    ...options.manifest,
    async setup(ctx) {
      const { demand, storageGate } = options;
      if (revision || options.manifest.name !== name || !demand || !storageGate)
        throw new Error("Unexpected warm candidate");
      revision = options;
      ctx.provide("object-store@1", input.unusedStore() as never);
      const verify = storageGate.verify.bind(storageGate);
      vi.spyOn(storageGate, "verify").mockImplementation((owner, check, timeout, stop) => {
        // Each warmBeforeServing pass verifies the published candidate with a new linked signal.
        let pass: AbortSignal | undefined;
        return verify(
          owner,
          async (current) => {
            if (owner !== lanes) throw new Error("Mismatched warm owner");
            if (!pass) {
              if (signal && (!signal.aborted || !published()))
                throw new Error("Unexpected verification rollover");
              pass = current;
              signal = current;
            }
            if (current !== pass || current.aborted) throw new Error("Invalid verification signal");
            initialChecks++;
            if (initialChecks === 2) return context.run("final", () => check(current));
            if (initialChecks > 2) return check(current);
            const allowed = await context.run("initial", () => check(current));
            if (allowed) events.push("initial");
            return allowed;
          },
          timeout,
          stop,
        );
      });
      const instance = new IsolatedLanes({
        backend: transport(options, opens, closes),
        manifest: options.section.manifest,
        session: options.session,
        socketDir: options.socketDir,
        package: options.package,
        entry: options.section.entry,
        revision: options.revision,
        quota: options.quota,
        staged: options.staged,
        signal: options.signal,
        rls: options.rls,
        databaseTimeouts: options.databaseTimeouts,
        credential: {
          login: "unused",
          database: "unused",
          schema: "unused",
          url: "postgresql:///unused",
          source: {
            current() {
              throw new Error("Unexpected database lane");
            },
            recover: async () => undefined,
          },
        },
        cleanupFault,
        broker: async () => {
          throw new Error("Unexpected broker call");
        },
        nodeBudget: { admits: budgets, refresh: async () => {} },
        demand: {
          ...demand,
          async authorize(group, staging) {
            if (!staging || group.mode !== "deployment" || group.orgId !== undefined)
              throw new Error("Unexpected warm authorization");
            epoch = epochs.fresh();
            events.push("warm");
            try {
              const ok = await context.run("warm", () => demand.authorize(group, staging));
              acceptedAfterCheck = ok && readReturned && checkedAfterReturn;
              decision = ok ? "allowed" : "denied";
              events.push(live() && epochs.fresh() === after ? decision : "invalid");
              return ok;
            } catch (error) {
              decision = "unexpected";
              if (error instanceof StorageGrantEpochMoved) decision = "epoch";
              else if (deadlines[0]?.aborted && error === deadlines[0].reason)
                decision = "deadline";
              else if (signal?.aborted && error === signal.reason) decision = "aborted";
              throw error;
            } finally {
              settled.open();
            }
          },
        },
      });
      lanes = instance;
      const warm = instance.prewarm.bind(instance);
      vi.spyOn(instance, "prewarm").mockImplementation(async (targets, current, reason) => {
        if (current !== signal || reason !== "cutover") throw new Error("Wrong warm request");
        const repeated = published();
        const ok = await warm(targets, current, reason);
        if (repeated) {
          if (!published() || current.aborted || current !== signal)
            throw new Error("Published warm owner changed");
          if (ok) publishedWarms++;
          return ok;
        }
        events.push(live() ? (ok ? "ready" : "refused") : "invalid");
        return ok;
      });
      const activate = instance.activate.bind(instance);
      vi.spyOn(instance, "activate").mockImplementation(() => {
        events.push("activate");
        activate();
      });
      await instance.register();
      options.onLanes?.(instance);
      storageGate.bind(
        async (current) => {
          if (current !== signal || current.aborted) throw new Error("Wrong probe signal");
          events.push("probe");
          const call = await options.authorize(undefined, { signal: current });
          if (!call) throw new Error("Probe admission refused");
          call.release();
        },
        () => ctx.config,
      );
    },
  }));

  const started = input.start().then(
    () => "started",
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("capacity or lane startup") &&
      !error.message.includes("timeout or shutdown")
        ? "warm-failure"
        : "other-failure",
  );
  try {
    const early = await Promise.race([entered.promise, started]);
    expect(early).toBeUndefined();
    if (!held || !identity || !epoch || !lanes) throw new Error("Incomplete warm read evidence");
    const [db, scope] = held;
    if (!scope.revision || scope.installedSha !== undefined || scope.orgId !== undefined)
      throw new Error("Unexpected grant scope");
    const databaseEpoch = async () =>
      (
        await db
          .selectFrom("extension_grant_epoch")
          .select("epoch")
          .where("id", "=", 1)
          .executeTakeFirstOrThrow()
      ).epoch;
    const snapshot = async () => {
      let observed: string | undefined;
      const eligible = await read(db, {
        ...scope,
        sameGrant(value) {
          observed = value;
          return true;
        },
      });
      return { eligible, same: observed === identity, present: observed !== undefined };
    };
    expect(events).toEqual(["initial", "warm"]);
    expect(live()).toBe(true);
    expect((await databaseEpoch()) === epoch && epochs.fresh() === epoch).toBe(true);
    expect(lanes.warmTargets()).toEqual([]);
    expect(await snapshot()).toEqual({ eligible: true, same: true, present: true });
    expect(opens).toEqual(["registration"]);
    expect(budgets).not.toHaveBeenCalled();
    await changeAuthority(sibling, change, name, scope.revision);
    after = await epochs.refreshAfterCommit();
    if (!after) throw new Error("No fresh post-commit epoch");
    expect(BigInt(after) - BigInt(epoch)).toBe(change === "stable" ? 0n : 1n);
    expect(await snapshot()).toEqual({
      eligible: change !== "revoke",
      same: change !== "revoke" && change !== "replace",
      present: change !== "revoke",
    });
    expect((await databaseEpoch()) === after && epochs.fresh() === after && live()).toBe(true);
    expect(lanes.warmTargets()).toEqual([]);
    expect(opens).toEqual(["registration"]);
    expect(budgets).not.toHaveBeenCalled();
    resume.open();
    const crossed = change !== "stable";
    const reached = crossed && (await Promise.race([rechecked.promise, started])) === undefined;
    if (reached) {
      expect(warmReads).toBe(2);
      expect(pinnedWarm).toBe(true);
      expect(secondDecision).toBe(change !== "revoke" && change !== "replace");
      expect(events).toEqual(["initial", "warm", "return-live"]);
      expect(live() && epochs.fresh() === after).toBe(true);
      expect(opens).toEqual(["registration"]);
      expect(budgets).not.toHaveBeenCalled();
      if (change === "second crossing") {
        await sibling.get(ReplicaStatusStore).write({
          plugin: name,
          version: scope.revision.version,
          sha256: null,
          source: "config",
          state: "unloaded",
          reason: null,
          detail: null,
        });
        const next = await epochs.refreshAfterCommit();
        expect(next !== undefined && BigInt(next) === BigInt(after) + 1n).toBe(true);
        expect(next === (await databaseEpoch()) && epochs.fresh() === next && live()).toBe(true);
        expect(await snapshot()).toEqual({ eligible: true, same: true, present: true });
      } else if (change === "expiry") {
        expire = true;
      } else if (change === "shutdown") {
        await host.drainReplica(0);
        expect(signal?.aborted).toBe(true);
      } else if (change === "timeout") {
        const deadline = deadlines[0];
        if (!deadline || deadline.aborted) throw new Error("Missing live warm deadline");
        const verifier = signal;
        if (!verifier || verifier.aborted) throw new Error("Missing live verifier");
        const cancelled = gate();
        verifier.addEventListener("abort", cancelled.open, { once: true });
        try {
          // Keep the SQL result behind the barrier until the outer demand itself rejects.
          const first = await Promise.race([
            settled.promise.then(() => "demand"),
            cancelled.promise.then(() => "cancelled"),
            started,
          ]);
          expect(first).toBe("demand");
          expect(deadline.aborted && deadline.reason?.name === "TimeoutError").toBe(true);
          expect(decision).toBe("deadline");
          expect(readReturned).toBe(false);
          expect(live()).toBe(true);
          expect(opens).toEqual(["registration"]);
          expect(budgets).not.toHaveBeenCalled();
          expect(events).toEqual(["initial", "warm", "return-live"]);
        } finally {
          verifier.removeEventListener("abort", cancelled.open);
        }
      }
      deliver.open();
      await returned.promise;
      await settled.promise;
      if (change === "timeout") {
        // Observe queued reactions separately from the return of the read itself.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(readReturned).toBe(true);
        expect(decision).toBe("deadline");
        expect(opens).toEqual(["registration"]);
        expect(budgets).not.toHaveBeenCalled();
      }
    }
    const outcome = await started;
    const prefix = ["initial", "warm", "return-live"];
    missingRecheck = crossed && warmReads === 1;
    if (!missingRecheck) {
      expect(pinnedWarm).toBe(true);
      if (crossed) {
        expect(reached).toBe(true);
        expect(readReturned).toBe(true);
        expect(secondDecision).toBe(change !== "revoke" && change !== "replace");
        if (change === "publication") expect(acceptedAfterCheck).toBe(true);
      }
    }
    if (missingRecheck) {
      // Only the characterized, live refusal qualifies as the missing-recheck baseline.
      expect(events).toEqual([...prefix, "denied", "refused"]);
      expect(outcome).toBe("warm-failure");
    } else if (change === "stable" || change === "publication") {
      expect(warmReads).toBe(crossed ? 2 : 1);
      expect(finalConfirmed).toBe(true);
      expect(outcome).toBe("started");
      expect(events.slice(0, 7)).toEqual([...prefix, "allowed", "ready", "activate", "probe"]);
      expect(initialChecks).toBeGreaterThanOrEqual(2);
      expect(publishedWarms).toBeGreaterThanOrEqual(2);
      expect(opens).toEqual(["registration", "deployment"]);
      expect(budgets).toHaveReturnedWith(true);
      expect(host.current(name) === bindings.mock.calls[0]?.[0]).toBe(true);
      expect(host.current(name)?.storageReady?.()).toBe(true);
    } else {
      expect(warmReads).toBe(2);
      expect(secondDecision).toBeDefined();
      if (change === "revoke" || change === "replace")
        expect(events).toEqual([...prefix, "denied", "refused"]);
      if (change === "expiry") expect(sawExpiry).toBe(true);
      if (change === "second crossing" || change === "expiry")
        expect(["denied", "epoch"]).toContain(decision);
      if (change === "timeout") {
        expect(deadlines.length).toBe(1);
        expect(decision).toBe("deadline");
      }
      if (change === "shutdown") {
        expect(["denied", "aborted"]).toContain(decision);
        expect(outcome).not.toBe("started");
      } else expect(outcome).toBe("warm-failure");
    }
    if (missingRecheck || (change !== "stable" && change !== "publication")) {
      expect(events).not.toContain("allowed");
      expect(events).not.toContain("activate");
      expect(events).not.toContain("probe");
      expect(initialChecks).toBe(1);
      expect(opens).toEqual(["registration"]);
      expect(budgets).not.toHaveBeenCalled();
      expect(host.current(name)).toBeUndefined();
    }
  } finally {
    resume.open();
    deliver.open();
    await started;
    context.disable();
    await lanes?.close();
  }
  expect(closes).toEqual(opens);
  expect(cleanupFault).not.toHaveBeenCalled();
  expect(missingRecheck, "Live cold warm refusal without a second grant read").toBe(false);
}
