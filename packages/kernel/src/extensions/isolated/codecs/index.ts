import { randomBytes } from "node:crypto";
import {
  type CodecCallbackId,
  type CodecHandleId,
  EXTENSION_POINTS,
  type ExtensionPointRef,
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import type { ServingRole } from "../lanes.js";
import { IsolatedRpcError, isMethod } from "../rpc-frame.js";

// Node clamps larger setTimeout delays to 1 ms.
const MAX_TIMER_MS = 2_147_483_647;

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
    const { name, major } = parseExtensionPoint(point);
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
  readonly revision: string;
  readonly orgId?: string;
}

interface InvocationOptions {
  /** Absolute deadline on the same monotonic clock as now. */
  parentDeadline: number;
  maxTimeoutMs: number;
  maxReferences: number;
  signal?: AbortSignal;
  now?: () => number;
}

type Reference<Handle, Callback> = { expiresAt: number } & (
  | { kind: "handle"; value: Handle }
  | { kind: "callback"; value: Callback }
);

/** One live invocation selected by the trusted lane context on the serving replica. */
export class CodecInvocation<Handle, Callback> {
  readonly scope: CodecScope;
  readonly deadline: number;
  private readonly now: () => number;
  private readonly parent: AbortSignal | undefined;
  private readonly maxReferences: number;
  private readonly controller = new AbortController();
  private readonly references = new Map<string, Reference<Handle, Callback>>();
  private readonly timer?: ReturnType<typeof setTimeout>;

  constructor(
    scope: CodecScope,
    { parentDeadline, maxTimeoutMs, maxReferences, signal, now }: InvocationOptions,
  ) {
    if (
      !Number.isFinite(parentDeadline) ||
      !validTimeout(maxTimeoutMs) ||
      !Number.isSafeInteger(maxReferences) ||
      maxReferences < 0
    ) {
      throw new IsolatedRpcError("invalid");
    }
    this.scope = Object.freeze({ ...scope });
    this.now = now ?? (() => performance.now());
    const started = this.now();
    this.deadline = Math.min(parentDeadline, started + maxTimeoutMs);
    this.maxReferences = maxReferences;
    this.parent = signal;
    if (signal?.aborted) {
      this.close();
    } else if (this.deadline <= started) {
      this.end("deadline");
    } else {
      signal?.addEventListener("abort", this.cancel, { once: true });
      this.timer = setTimeout(() => this.end("deadline"), Math.ceil(this.deadline - started));
      this.timer.unref();
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get referenceCount(): number {
    return this.references.size;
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

  resolveHandle(id: string): Handle | undefined {
    const entry = this.lookup(id);
    return entry?.kind === "handle" ? entry.value : undefined;
  }

  resolveCallback(id: string): Callback | undefined {
    const entry = this.lookup(id);
    return entry?.kind === "callback" ? entry.value : undefined;
  }

  releaseHandle(id: string): boolean {
    return this.lookup(id)?.kind === "handle" && this.references.delete(id);
  }

  releaseCallback(id: string): boolean {
    return this.lookup(id)?.kind === "callback" && this.references.delete(id);
  }

  close(): void {
    this.end("cancelled");
  }

  private readonly cancel = () => this.close();

  private end(code: "deadline" | "cancelled"): void {
    if (this.signal.aborted) return;
    clearTimeout(this.timer);
    this.parent?.removeEventListener("abort", this.cancel);
    this.references.clear();
    this.controller.abort(new IsolatedRpcError(code));
  }

  private issue(entry: Reference<Handle, Callback>): string {
    const now = this.now();
    this.checkActive(now);
    this.signal.throwIfAborted();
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
    this.references.set(id, { ...entry, expiresAt: Math.min(entry.expiresAt, this.deadline) });
    return id;
  }

  private checkActive(now: number): void {
    if (now >= this.deadline) this.end("deadline");
  }

  private lookup(id: string): Reference<Handle, Callback> | undefined {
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
