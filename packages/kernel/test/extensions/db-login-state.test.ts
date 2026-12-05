import type { Job } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import { provisionerUrlProblem } from "../../src/db/database-mode.js";
import type { ExtensionDbConnection } from "../../src/db/extension-db.js";
import {
  CredentialRecoveryBound,
  recoverExtensionCredential,
} from "../../src/db/extension-db-pool.js";
import {
  EXTENSION_DB_RECONCILE_JOB,
  type ExtensionDbReconcileJobData,
  extensionDbReconcileJobId,
} from "../../src/extensions/db-login-jobs.js";
import { ExtensionDbReconcileProcessor } from "../../src/extensions/db-login-reconcile.processor.js";
import {
  dbLoginFailureOf,
  dbLoginGate,
  type ExtensionDbLoginState,
} from "../../src/extensions/db-login-state.js";
import { IsolatedDbCredential } from "../../src/extensions/isolated/gate-credential.js";
import type { KernelLogger } from "../../src/log.js";

/**
 * The pure parts of the extension login reconcile (provisioning spec): the start gate's cause, the
 * isolated refusal surfacing as `failed: isolated_auth`, the never-reused job id, the per-replica
 * bound of the `28P01` path and the worker's provisioner URL requirement.
 */

const state = (over: Partial<ExtensionDbLoginState>): ExtensionDbLoginState => ({
  desired: "active",
  state: "ready",
  error_code: null,
  generation: 1,
  provisioned_at: null,
  ...over,
});

describe("the start gate", () => {
  it("lets only an active, ready login start", () => {
    expect(dbLoginGate(state({}))).toBeUndefined();
    expect(dbLoginGate(undefined)).toEqual({
      state: "pending",
      reason: "db_login",
      detail: "pending",
    });
    expect(dbLoginGate(state({ state: "pending" }))).toMatchObject({
      state: "pending",
      detail: "pending",
    });
    expect(dbLoginGate(state({ state: "failed", error_code: "handoff" }))).toEqual({
      state: "failed",
      reason: "db_login",
      detail: "failed: handoff",
    });
    // desired away from active while the last reconcile still says ready
    expect(dbLoginGate(state({ desired: "disabled" }))).toMatchObject({
      state: "pending",
      detail: "disabled",
    });
    expect(
      dbLoginGate(state({ desired: "purged", state: "disabled", error_code: "purge_settling" })),
    ).toMatchObject({ state: "pending", detail: "disabled: purge_settling" });
  });

  it("surfaces the isolated refusal by its code as failed: isolated_auth", () => {
    const refusal = Object.assign(new Error("isolated_auth: refused"), { code: "isolated_auth" });
    expect(dbLoginFailureOf(refusal)).toEqual({
      state: "failed",
      reason: "db_login",
      detail: "failed: isolated_auth",
    });
    expect(dbLoginFailureOf(new Error("isolated_auth: but no code"))).toBeUndefined();
    expect(dbLoginFailureOf(undefined)).toBeUndefined();
  });
});

describe("the reconcile job id", () => {
  it("names the extension and the generation, never a colon", () => {
    expect(extensionDbReconcileJobId("model-fake", 7)).toBe("extension-db-reconcile-model-fake-7");
    expect(extensionDbReconcileJobId("model-fake", 8)).not.toBe(
      extensionDbReconcileJobId("model-fake", 7),
    );
  });
});

describe("the 28P01 bound", () => {
  it("admits one recovery per extension per window plus jitter", () => {
    let now = 0;
    const bound = new CredentialRecoveryBound(
      30_000,
      () => now,
      () => 0.5,
    );
    expect(bound.admit("a")).toBe(true);
    expect(bound.admit("a")).toBe(false);
    // another extension has its own window
    expect(bound.admit("b")).toBe(true);
    now = 30_000;
    expect(bound.admit("a")).toBe(false);
    now = 30_000 + 3_750;
    expect(bound.admit("a")).toBe(true);
  });

  const connection = (revision: number): ExtensionDbConnection => ({
    login: "cap_ext_x",
    url: `postgres://cap_ext_x:${revision}@db/capybara`,
    separate: true,
    revision,
  });

  it("past the bound tries nothing and reports degraded", async () => {
    const candidates = vi.fn(async () => [connection(1)]);
    const recovery = {
      admit: () => false,
      degraded: vi.fn(),
      exhausted: vi.fn(async () => {}),
    };
    expect(
      await recoverExtensionCredential({ candidates, recovery }, async () => true),
    ).toBeUndefined();
    expect(candidates).not.toHaveBeenCalled();
    expect(recovery.degraded).toHaveBeenCalledOnce();
    expect(recovery.exhausted).not.toHaveBeenCalled();
  });

  it("owes the reconcile only when neither the current nor the pending password works", async () => {
    const recovery = {
      admit: () => true,
      exhausted: vi.fn(async () => {}),
      recovered: vi.fn(),
    };
    const candidates = async () => [connection(1), connection(2)];
    expect(
      await recoverExtensionCredential({ candidates, recovery }, async (c) => c.revision === 2),
    ).toMatchObject({ revision: 2 });
    expect(recovery.recovered).toHaveBeenCalledOnce();
    expect(recovery.exhausted).not.toHaveBeenCalled();
    expect(
      await recoverExtensionCredential({ candidates, recovery }, async () => false),
    ).toBeUndefined();
    expect(recovery.exhausted).toHaveBeenCalledOnce();
  });
});

describe("the worker's provisioner URL", () => {
  it("is required in split mode for the worker role only", () => {
    const split = { mode: "split" as const, provisionerUrl: undefined };
    expect(provisionerUrlProblem({ roles: ["worker"], db: split })).toMatch(
      /db\.provisionerUrl is required/,
    );
    expect(provisionerUrlProblem({ roles: ["api", "worker", "gateway"], db: split })).toBeDefined();
    expect(provisionerUrlProblem({ roles: ["api", "gateway"], db: split })).toBeUndefined();
    expect(
      provisionerUrlProblem({
        roles: ["worker"],
        db: { mode: "split", provisionerUrl: "postgres://p@db/c" },
      }),
    ).toBeUndefined();
    expect(
      provisionerUrlProblem({
        roles: ["worker"],
        db: { mode: "single", provisionerUrl: undefined },
      }),
    ).toBeUndefined();
  });
});

describe("the reconcile job", () => {
  const job = (attemptsMade: number) =>
    ({
      id: "extension-db-reconcile-model-fake-3",
      name: EXTENSION_DB_RECONCILE_JOB,
      data: { name: "model-fake" },
      attemptsMade,
      opts: { attempts: 10 },
    }) as unknown as Job<ExtensionDbReconcileJobData>;

  it("tells the reconciler about the last attempt only", async () => {
    const reconcile = vi.fn(async () => ({ outcome: "ready" as const }));
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as KernelLogger;
    const processor = new ExtensionDbReconcileProcessor({ reconcile }, log);
    await processor.process(job(8));
    await processor.process(job(9));
    expect(reconcile.mock.calls).toEqual([
      ["model-fake", { lastAttempt: false }],
      ["model-fake", { lastAttempt: true }],
    ]);
  });
});

describe("a probe that errs is no verdict", () => {
  const connection = (revision: number): ExtensionDbConnection => ({
    login: "cap_ext_x",
    url: `postgres://cap_ext_x:pw-${revision}@db/capybara`,
    separate: true,
    dedicated: true,
    revision,
  });
  const candidates = async () => [connection(1), connection(2)];

  it("owes the reassert only when every candidate was refused", async () => {
    const recovery = { admit: () => true, exhausted: vi.fn(async () => {}) };
    const transient = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    // the pool path: an erring probe ends the recovery and owes nothing
    await expect(
      recoverExtensionCredential({ candidates, recovery }, async () => {
        throw transient;
      }),
    ).rejects.toBe(transient);
    // continuing past it: one refused, one erred, still nothing owed
    let calls = 0;
    expect(
      await recoverExtensionCredential(
        { candidates, recovery },
        async () => {
          calls++;
          if (calls === 1) return false;
          throw transient;
        },
        { continueOnError: true },
      ),
    ).toBeUndefined();
    expect(calls).toBe(2);
    expect(recovery.exhausted).not.toHaveBeenCalled();
    expect(
      await recoverExtensionCredential({ candidates, recovery }, async () => false, {
        continueOnError: true,
      }),
    ).toBeUndefined();
    expect(recovery.exhausted).toHaveBeenCalledOnce();
  });

  it("the isolated gate's recovery owes nothing after transient probe errors", async () => {
    const recovery = { admit: () => true, exhausted: vi.fn(async () => {}) };
    const credential = new IsolatedDbCredential("cap_ext_x", connection(1), {
      candidates,
      recovery,
    });
    expect(
      await credential.recover(credential.current(), async () => {
        throw new Error("connect ETIMEDOUT");
      }),
    ).toBeUndefined();
    expect(recovery.exhausted).not.toHaveBeenCalled();
    credential.close();
  });
});
