import { randomBytes } from "node:crypto";
import {
  type CodecCallbackId,
  type CodecHandleId,
  EXTENSION_POINTS,
  type ExtensionPointRef,
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import type { ZodType } from "zod";
import { IsolatedLaneColdStart } from "../cold-start.js";
import type { ServingRole } from "../lanes.js";
import { IsolatedRpcError, isMethod } from "../rpc-frame.js";

// Node clamps larger setTimeout delays to 1 ms.
const MAX_TIMER_MS = 2_147_483_647;
export const CODEC_RPC_CEILING_MS = 60_000;

export function codecValue<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new IsolatedRpcError("invalid");
  return result.data;
}

function validTimeout(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS;
}

export interface CodecMethod {
  readonly maxTimeoutMs: number;
}

export interface ExtensionCodec {
  readonly point: ExtensionPointRef;
  readonly methods: Readonly<Record<string, CodecMethod>>;
}

/** A kernel-owned registry for adapters to explicitly supply versioned codecs. */
export class CodecRegistry {
  private readonly codecs = new Map<ExtensionPointRef, ExtensionCodec>();

  register({ point, methods }: ExtensionCodec): void {
    let parsed: ReturnType<typeof parseExtensionPoint>;
    try {
      parsed = parseExtensionPoint(point);
    } catch {
      throw new IsolatedRpcError("invalid");
    }
    const { name, major } = parsed;
    if (
      point !== `${name}@${major}` ||
      !Object.hasOwn(EXTENSION_POINTS, name) ||
      !EXTENSION_POINTS[name]?.majors.includes(major) ||
      this.codecs.has(point)
    ) {
      throw new IsolatedRpcError("invalid");
    }
    const registered: Record<string, CodecMethod> = Object.create(null);
    for (const [method, { maxTimeoutMs }] of Object.entries(methods)) {
      if (!isMethod(method) || !validTimeout(maxTimeoutMs)) throw new IsolatedRpcError("invalid");
      registered[method] = Object.freeze({ maxTimeoutMs });
    }
    this.codecs.set(point, Object.freeze({ point, methods: Object.freeze(registered) }));
  }

  get(point: ExtensionPointRef): ExtensionCodec | undefined {
    return this.codecs.get(point);
  }
}

export interface CodecScope {
  readonly invocation: string;
  readonly lane: string;
  readonly role: ServingRole;
  readonly mode: "org" | "deployment";
  readonly revision: string;
  readonly orgId?: string | undefined;
}

export type CodecAdmissionScope = Omit<CodecScope, "lane"> & { readonly lane?: string };

interface InvocationOptions {
  /** Absolute deadline on the same monotonic clock as now. */
  parentDeadline: number;
  maxTimeoutMs: number;
  maxReferences: number;
  signal?: AbortSignal;
  now?: () => number;
  /**
   * The isolated adapter's calls (revision.ts): the method limit starts when the call's lane is
   * ready ({@link CodecInvocation.laneReady}), not at construction. Until then (preflight, config
   * and grant checks, admission, the lane start) the invocation may take at most this long from
   * construction, capped by the parent deadline; running out of it ends the invocation with
   * {@link IsolatedLaneColdStart}. Without it the method limit starts at construction.
   */
  laneStartBudgetMs?: number;
}

type Reference<Handle, Callback> = { expiresAt: number } & (
  | { kind: "handle"; value: Handle }
  | { kind: "callback"; value: Callback }
);

/**
 * One live invocation selected by the trusted lane context on the serving replica.
 * The adapter constructs it before admission and queueing. Without `laneStartBudgetMs` the method
 * limit starts at construction; with it (every isolated adapter call), the time before the lane is
 * ready has that budget and the method limit starts at the ready lane (#1519). Either way the
 * extension's own work never gets more than the method limit, and the parent deadline and the
 * caller's abort end the invocation at any point. For reference lookup and release, use the
 * requester's trusted lane scope.
 */
export class CodecInvocation<Handle, Callback> {
  readonly scope: CodecAdmissionScope;
  private boundScope: CodecScope | undefined;
  private current: number;
  private readonly parentDeadline: number;
  private readonly maxTimeoutMs: number;
  /** Before the lane is ready: the method limit has not started (a cold wait or `preLane`). */
  private coldStarting = false;
  /** Constructed with a lane start budget: the method limit waits for {@link laneReady}. */
  private readonly preLane: boolean;
  private readonly now: () => number;
  private readonly parent: AbortSignal | undefined;
  private readonly maxReferences: number;
  private readonly controller = new AbortController();
  private readonly references = new Map<string, Reference<Handle, Callback>>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    scope: CodecAdmissionScope,
    {
      parentDeadline,
      maxTimeoutMs,
      maxReferences,
      signal,
      now,
      laneStartBudgetMs,
    }: InvocationOptions,
  ) {
    if (
      !Number.isFinite(parentDeadline) ||
      !validTimeout(maxTimeoutMs) ||
      (laneStartBudgetMs !== undefined && !validTimeout(laneStartBudgetMs)) ||
      !Number.isSafeInteger(maxReferences) ||
      maxReferences < 0
    ) {
      throw new IsolatedRpcError("invalid");
    }
    this.scope = Object.freeze({ ...scope });
    if (scope.lane !== undefined) this.boundScope = Object.freeze({ ...scope, lane: scope.lane });
    this.now = now ?? (() => performance.now());
    const started = this.now();
    this.parentDeadline = parentDeadline;
    this.maxTimeoutMs = maxTimeoutMs;
    this.preLane = laneStartBudgetMs !== undefined;
    this.coldStarting = this.preLane;
    this.current = Math.min(parentDeadline, started + (laneStartBudgetMs ?? maxTimeoutMs));
    this.maxReferences = maxReferences;
    this.parent = signal;
    if (signal?.aborted) {
      this.close();
    } else {
      signal?.addEventListener("abort", this.cancel, { once: true });
      this.arm(this.current, started);
    }
  }

  /**
   * The absolute deadline on the clock of `now`, always capped by the parent deadline: before the
   * lane is ready, the lane start budget from construction (`laneStartBudgetMs`) or, during a cold
   * wait of a codec without it, only the parent deadline; otherwise the method limit, from
   * construction or from the moment the lane was ready ({@link laneReady}).
   */
  get deadline(): number {
    return this.current;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * The call must first wait for its lane to start (lanes.ts): that wait does not count against the
   * method limit. Until {@link laneReady}, only the parent deadline ends the invocation; the lane
   * wait enforces its own cold start budget and ends it with {@link failColdStart}.
   */
  suspendForColdStart(): void {
    this.remainingMs();
    if (this.boundScope !== undefined) throw new IsolatedRpcError("refused");
    // Already before its lane, within the lane start budget it was built with.
    if (this.preLane && this.coldStarting) return;
    if (this.coldStarting) throw new IsolatedRpcError("refused");
    this.coldStarting = true;
    this.arm(this.parentDeadline, this.now());
  }

  /**
   * The lane is ready: the method limit starts (again) from `readyAt`, capped by the parent. Time
   * spent before it is never banked: the extension's work gets at most the method limit from here.
   */
  laneReady(readyAt = this.now()): void {
    if (!this.coldStarting) return;
    this.coldStarting = false;
    this.arm(Math.min(this.parentDeadline, readyAt + this.maxTimeoutMs), this.now());
    this.remainingMs();
  }

  /** Ends the invocation with the lane wait's failure (a host-only error, never a child's). */
  failColdStart(error: IsolatedRpcError): void {
    this.end(error);
  }

  get referenceCount(): number {
    return this.references.size;
  }

  /** Bind the reserved lane after admission. A codec cannot migrate to another lane. */
  bindLane(requester: CodecScope): void {
    this.remainingMs();
    if (this.boundScope !== undefined || !this.matchesInvocation(requester)) {
      throw new IsolatedRpcError("refused");
    }
    this.boundScope = Object.freeze({ ...requester });
  }

  /** Trusted broker metadata is available only after the invocation has reserved its lane. */
  laneScope(): CodecScope {
    this.remainingMs();
    if (!this.boundScope) throw new IsolatedRpcError("refused");
    return this.boundScope;
  }

  /** Pass this budget to the transport at dispatch, after any admission wait. */
  remainingMs(): number {
    const now = this.now();
    this.checkActive(now);
    this.signal.throwIfAborted();
    return Math.ceil(this.deadline - now);
  }

  /** Refuse late results even when the handler ignores cancellation or the timer has not fired. */
  async run<T>(dispatch: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.remainingMs();
    const { signal } = this;
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([
        aborted,
        Promise.resolve().then(() => {
          this.remainingMs();
          return dispatch(signal);
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.remainingMs();
    }
  }

  issueHandle(value: Handle, expiresAt = this.deadline): CodecHandleId {
    return this.issue({ kind: "handle", value, expiresAt }) as CodecHandleId;
  }

  issueCallback(value: Callback, expiresAt = this.deadline): CodecCallbackId {
    return this.issue({ kind: "callback", value, expiresAt }) as CodecCallbackId;
  }

  resolveHandle(id: string, requester: CodecScope): Handle | undefined {
    const entry = this.lookup(id, requester);
    return entry?.kind === "handle" ? entry.value : undefined;
  }

  resolveCallback(id: string, requester: CodecScope): Callback | undefined {
    const entry = this.lookup(id, requester);
    return entry?.kind === "callback" ? entry.value : undefined;
  }

  releaseHandle(id: string, requester: CodecScope): boolean {
    return this.lookup(id, requester)?.kind === "handle" && this.references.delete(id);
  }

  releaseCallback(id: string, requester: CodecScope): boolean {
    return this.lookup(id, requester)?.kind === "callback" && this.references.delete(id);
  }

  /** Release invocation resources after the adapter's final run settles successfully. */
  complete(): void {
    this.checkActive(this.now());
    this.end("closed");
  }

  close(): void {
    this.end("cancelled");
  }

  private readonly cancel = () => this.close();

  /** The current deadline passed: before the lane, a lane start budget that ran out says so. */
  private expire(): void {
    this.end(
      this.coldStarting && this.current < this.parentDeadline
        ? new IsolatedLaneColdStart()
        : "deadline",
    );
  }

  private end(reason: "deadline" | "cancelled" | "closed" | IsolatedRpcError): void {
    if (this.signal.aborted) return;
    clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.cancel);
    this.references.clear();
    this.controller.abort(typeof reason === "string" ? new IsolatedRpcError(reason) : reason);
  }

  /** Moves the deadline and its timer; a deadline already reached ends the invocation. */
  private arm(deadline: number, now: number): void {
    if (this.signal.aborted) return;
    clearTimeout(this.timer);
    this.current = deadline;
    if (deadline <= now) {
      this.expire();
      return;
    }
    this.timer = setTimeout(() => this.expire(), Math.ceil(deadline - now));
    this.timer.unref();
  }

  private issue(entry: Reference<Handle, Callback>): string {
    const now = this.now();
    this.checkActive(now);
    this.signal.throwIfAborted();
    if (this.boundScope === undefined) throw new IsolatedRpcError("refused");
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
      throw new IsolatedRpcError("invalid");
    }
    if (this.references.size >= this.maxReferences) {
      for (const [id, reference] of this.references) {
        if (reference.expiresAt <= now) this.references.delete(id);
      }
      if (this.references.size >= this.maxReferences) throw new IsolatedRpcError("overloaded");
    }
    const id = randomBytes(16).toString("hex");
    if (this.references.has(id)) throw new IsolatedRpcError("failed");
    this.references.set(id, { ...entry, expiresAt: Math.min(entry.expiresAt, this.current) });
    return id;
  }

  private checkActive(now: number): void {
    if (now >= this.current) this.expire();
  }

  private matchesInvocation(requester: CodecScope): boolean {
    const { invocation, mode, role, revision, orgId } = this.scope;
    return (
      requester.invocation === invocation &&
      requester.mode === mode &&
      requester.role === role &&
      requester.revision === revision &&
      requester.orgId === orgId
    );
  }

  private lookup(id: string, requester: CodecScope): Reference<Handle, Callback> | undefined {
    if (requester.lane !== this.boundScope?.lane || !this.matchesInvocation(requester)) return;
    const now = this.now();
    this.checkActive(now);
    if (this.signal.aborted) return;
    const entry = this.references.get(id);
    if (entry && entry.expiresAt <= now) {
      this.references.delete(id);
      return;
    }
    return entry;
  }
}
