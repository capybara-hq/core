import { Client } from "pg";
import { z } from "zod";

export const injections = ["initial", "pair", "held", "withdrawal"] as const;
export type Injection = (typeof injections)[number];
type Label = "known" | "pending";
export type Holder = {
  pid: number;
  lock: (kind: "install" | "config") => Promise<void>;
  rollback: () => Promise<void>;
  close: () => Promise<void>;
};
export async function connectHolder(url: string, failed: () => void): Promise<Holder> {
  const db = new Client({
    connectionString: url,
    connectionTimeoutMillis: 1500,
    query_timeout: 400,
    statement_timeout: 350,
    idle_in_transaction_session_timeout: 1000,
  });
  db.on("error", failed);
  db.on("end", failed);
  try {
    await db.connect();
    const pid = Reflect.get(db, "processID");
    if (!Number.isSafeInteger(pid)) throw Error("Missing control session");
    return {
      pid,
      async lock(kind) {
        await db.query("begin");
        await db.query("select pg_advisory_xact_lock(hashtext($1))", [
          kind === "install"
            ? "capybara.plugin-install:object-store-s3"
            : "capybara.plugin-deployment-config:object-store-s3",
        ]);
      },
      async rollback() {
        await db.query("rollback");
      },
      async close() {
        await db.end();
      },
    };
  } catch {
    await db.end().catch(() => {});
    throw Error("Control unavailable");
  }
}

export type Admin = (input: {
  method: "GET" | "POST";
  url: string;
  payload?: unknown;
}) => Promise<{ statusCode: number; json: () => unknown }>;
const inventory = z.object({
  storageCleanup: z.strictObject({
    revision: z.strictObject({ version: z.string(), sha512: z.string() }),
    generation: z.int().positive(),
    cleanup: z.strictObject({
      deployment: z.uuid(),
      profileGeneration: z.string(),
      epoch: z.string().regex(/^[1-9]\d*$/),
      state: z.enum(["enabled", "whole", "disabled"]),
      alias: z.string().nullable(),
    }),
  }),
});
export async function binding(admin: Admin) {
  const res = await admin({ method: "GET", url: "/api/v1/admin/extension-permissions" });
  const value = inventory.safeParse(res.json());
  if (res.statusCode !== 200 || !value.success) throw Error("Control inventory unavailable");
  return value.data.storageCleanup;
}
export async function withdraw(
  admin: Admin,
  original: Awaited<ReturnType<typeof binding>>,
  epoch: string,
  confirmed: () => void,
) {
  const { cleanup, revision, generation } = original;
  if (cleanup.state !== "enabled" || cleanup.epoch !== epoch) throw Error("Wrong binding");
  // Never substitute a newer inventory. The route compares the whole tuple under lock.
  const result = await admin({
    method: "POST",
    url: "/api/v1/admin/extension-permissions/object-store-s3/revoke",
    payload: {
      revision,
      generation,
      cleanup: { ...cleanup, state: "whole" },
      cleanupOnly: true,
      reason: "PS6 independent control",
    },
  });
  const next = String(BigInt(epoch) + 1n);
  const receipt = z.object({
    cleanup: z.object({
      fenced: z.literal(true),
      epoch: z.literal(next),
      drain: z.literal("pending"),
    }),
  });
  if (result.statusCode !== 200 || !receipt.safeParse(result.json()).success)
    throw Error("Withdrawal not confirmed");
  confirmed();
  const current = await binding(admin);
  if (
    current.cleanup.state !== "disabled" ||
    current.cleanup.epoch !== next ||
    current.generation !== generation ||
    current.revision.version !== revision.version ||
    current.revision.sha512 !== revision.sha512 ||
    current.cleanup.deployment !== cleanup.deployment ||
    current.cleanup.profileGeneration !== cleanup.profileGeneration ||
    current.cleanup.alias !== cleanup.alias
  )
    throw Error("Withdrawal not observed");
}

type Result = "observed" | "missed" | "watchdog" | "failed" | "rollback_failed" | "close_failed";
export class Control {
  readonly mode: Injection;
  private readonly holder: Holder | undefined;
  private readonly withdraw: (committed: () => void) => Promise<void>;
  private readonly confirmed: () => void;
  private readonly proofs = new Set<Label>();
  private readonly captures = new Set<Label>();
  private readonly expiredProofs = new Set<Label>();
  private readonly initial = new Set<Label>();
  private readonly returned = new Set<string>();
  private disposed = false;
  get released() {
    return this.disposed;
  }
  private release!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private timer: NodeJS.Timeout | undefined;
  private deadline = 0;
  private whole = false;
  private started = false;
  private locked = false;
  private seen = false;
  private idBound = false;
  private closing: Promise<void> | undefined;
  private result: Result = "missed";
  constructor(
    mode: Injection,
    holder: Holder | undefined,
    withdraw: (committed: () => void) => Promise<void>,
    confirmed: () => void,
  ) {
    this.mode = mode;
    this.holder = holder;
    this.withdraw = withdraw;
    this.confirmed = confirmed;
  }
  get pid() {
    return this.holder?.pid;
  }
  arm() {
    if (this.deadline) throw Error("Control already armed");
    this.deadline = performance.now() + 500;
    this.timer = setTimeout(() => this.finish("watchdog"), 500);
  }
  revoked() {
    this.whole = true;
    this.advance();
  }
  verified(label: Label) {
    this.proofs.add(label);
    this.advance();
  }
  bound() {
    this.idBound = true;
  }
  sampled() {
    // The two readers can stay blocked in PG after the guard stops waiting.
    // Only a sample delivered before either expiry can establish causality.
    if (this.locked && !this.closing && this.expiredProofs.size === 0) this.seen = true;
  }
  private advance() {
    if (!this.whole || this.started || this.closing || this.mode === "held") return;
    if (
      this.mode === "initial"
        ? this.initial.size !== 2 || !this.captures.has("known")
        : this.proofs.size !== 2 || this.captures.size !== 2
    )
      return;
    this.started = true;
    void this.inject().catch(() => this.fail());
  }
  private async inject() {
    if (this.mode === "withdrawal") {
      let committed = false;
      await this.withdraw(() => {
        if (!this.closing && performance.now() < this.deadline) {
          committed = true;
          this.confirmed();
          this.release();
        }
      });
      if (committed) this.finish("observed");
      return;
    }
    if (!this.holder) throw Error("Missing control session");
    await this.holder.lock(this.mode === "initial" ? "install" : "config");
    if (this.closing) return;
    if (performance.now() >= this.deadline) return this.finish("watchdog");
    this.locked = true;
    this.release();
  }
  run<T>(label: Label, phase: string, call: () => Promise<T>): Promise<T> {
    if (!this.deadline) this.fail();
    if (this.closing) return call();
    if (this.mode === "held") {
      if (label !== "pending" || (phase !== "refresh" && phase !== "revalidate")) return call();
      if (!this.idBound) return call();
      return call().then(async (value) => {
        if (!this.closing) this.returned.add(phase);
        await this.gate;
        return value;
      });
    }
    if (phase === "initial" && this.mode === "initial") this.initial.add(label);
    else if (phase === "revalidate") this.captures.add(label);
    else return call();
    this.advance();
    return this.gate.then(call);
  }
  expired(label: Label) {
    if (this.mode === "held") return;
    if (!this.locked) return this.fail();
    this.expiredProofs.add(label);
    if (this.expiredProofs.size === 2) this.finish(this.seen ? "observed" : "missed");
  }
  settle(label: Label) {
    if (this.holder && !this.expiredProofs.has(label)) this.fail();
    if (this.mode === "held" && label === "pending")
      this.finish(this.whole && this.returned.size === 2 ? "observed" : "missed");
  }
  fail() {
    this.finish("failed");
  }
  private finish(result: Result) {
    if (this.closing) return;
    clearTimeout(this.timer);
    this.result = performance.now() >= this.deadline ? "watchdog" : result;
    this.release();
    this.closing = this.close().finally(() => {
      this.disposed = true;
    });
  }
  private async close() {
    if (!this.holder) return;
    try {
      await bounded(this.holder.rollback());
    } catch {
      this.result = "rollback_failed";
    } finally {
      try {
        await bounded(this.holder.close());
      } catch {
        this.result = "close_failed";
      }
    }
  }
  async stop() {
    this.finish("missed");
    await this.closing;
    return { mode: this.mode, result: this.result };
  }
}

async function bounded(task: Promise<void>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("Holder timeout")), 500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
