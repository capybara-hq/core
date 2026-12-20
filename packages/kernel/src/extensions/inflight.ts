import { POLICY_HOOK_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { type LinkedSignal, linkSignals } from "../linked-signal.js";
import { inheritIsolatedPoint } from "./isolated/cold-start.js";
import { SupersededBeforeAdmission } from "./isolated/rpc-frame.js";

/**
 * 模型看到的工具结果：调用进行中提供它的插件实例被撤销（停用 / 卸载 / 升级），排空时限到了仍未结束而被中止。
 * 模型可见文案，一律英文。
 */
export const PLUGIN_UNLOADED_TOOL_ERROR =
  "The plugin that provides this tool was disabled or upgraded while the call was running, so the call was aborted. Retry if the tool is still available.";

/**
 * The tool result the model sees when the permission behind the tool's registration was revoked
 * while the call was running (plan task 1.5c): the call was aborted and the tool is gone.
 * Model-visible text, always English.
 */
export const PLUGIN_WITHDRAWN_TOOL_ERROR =
  "The permission behind this tool was revoked while the call was running, so the call was aborted; it may have partly completed, so verify its effect. The tool is no longer available.";

/** 调用落在已撤销（或正在撤销）的插件实例上。 */
export class ExtensionUnloadedError extends Error {
  constructor(readonly plugin: string) {
    super(`plugin ${plugin} was unloaded`);
    this.name = "ExtensionUnloadedError";
  }
}

/** A planned handoff stopped accepting new calls or exhausted its grace period. */
export class ExtensionDrainingError extends ExtensionUnloadedError {
  readonly code = "draining";
  constructor(plugin: string) {
    super(plugin);
    this.name = "ExtensionDrainingError";
    this.message = `Plugin ${plugin} is draining`;
  }
}

/**
 * A call of a registration whose permission key was revoked (plan task 1.5c): the registration was
 * withdrawn and its in-flight calls aborted, while the instance's other calls keep running. A
 * subclass of {@link ExtensionUnloadedError}, so every consumer that ends a call of an unloaded
 * instance ends this one the same way.
 */
export class RegistrationWithdrawnError extends ExtensionUnloadedError {
  constructor(
    plugin: string,
    readonly key: string,
  ) {
    super(plugin);
    this.message = `the ${key} registration of plugin ${plugin} was withdrawn`;
    this.name = "RegistrationWithdrawnError";
  }
}

/**
 * The grant keys a registration's calls run under (plan task 1.5c), as `withdraw` in
 * `ctx/create-ctx.ts` receives them: a tool, a hook (a policy hook needs both its mount's observe
 * and policy keys), a provided extension point.
 */
export const registrationKeys = {
  tool: (name: string): string[] => [`permissions.tools:${name}`],
  hook: (mount: string, mode: "observe" | "policy"): string[] =>
    mode === "policy"
      ? [`permissions.hooks:${mount}`, `${POLICY_HOOK_KEY_PREFIX}${mount}`]
      : [`permissions.hooks:${mount}`],
  provider: (point: string): string[] => [`provides:${point}`],
};

/** What {@link InflightTracker.enter} returns: the call's signal and an idempotent leave. */
export interface InflightEntry {
  /**
   * Aborts when the caller's signal, the instance or one of the keys aborts, while the call runs.
   * It follows them only until {@link leave} (plan 2.7a-4): read first after `leave`, it reports
   * their state at that moment (aborted if one already aborted) and never changes afterwards.
   */
  signal: AbortSignal;
  leave(): void;
}

/**
 * An instance's in-flight tracker bound to one registration's keys ({@link InflightTracker.keyed}):
 * calls entered through it abort when the instance aborts or the registration is withdrawn.
 */
export interface KeyedInflight {
  /** Aborted when the instance aborts or one of the registration's keys is withdrawn. */
  readonly signal: AbortSignal;
  enter(signal: AbortSignal): InflightEntry;
  run<T>(signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

/**
 * 一个插件实例的在途调用计数（本进程内、只跟踪本进程发起的调用）。撤销时：
 * `close()` 停止接新的 → `drain(ms)` 等在途的结束（或到时限）→ `abort()` 中止余下的。
 *
 * A call may name the registration keys it runs under (`permissions.tools:<name>`,
 * `permissions.hooks:<mount>`, `provides:<point>`, ...): {@link withdraw} aborts only the calls of
 * those keys (plan task 1.5c) and refuses their later calls, while the instance and its other
 * calls keep running.
 */
export class InflightTracker {
  /** Only an exact local A -> B publication can redirect an unadmitted request. */
  installGate?: {
    source: object;
    wait: (signal?: AbortSignal, deadline?: number) => Promise<void>;
    target?: WeakRef<InflightTracker>;
    config: (orgId?: string) => Promise<unknown>;
  };

  // Without an absolute caller deadline the successor uses its own timeout.
  // The caller signal still cancels either generation.
  canRebind(error: unknown, next: InflightTracker | undefined, signal?: AbortSignal): boolean {
    const gate = this.installGate;
    return (
      !!gate &&
      !!next &&
      next !== this &&
      error instanceof SupersededBeforeAdmission &&
      error.source === gate.source &&
      gate.target?.deref() === next &&
      !signal?.aborted &&
      (error.deadline === undefined || performance.now() < error.deadline)
    );
  }

  private n = 0;
  private closed = false;
  private draining: ExtensionDrainingError | undefined;
  private readonly ac = new AbortController();
  private idle: (() => void)[] = [];
  /** Registration key -> the controller its calls abort with (created on first use). */
  private readonly scopes = new Map<string, AbortController>();
  /** Keys joined -> their combined signal ({@link signalFor}; bounded by the registrations). */
  private readonly combined = new Map<string, AbortSignal>();

  constructor(private readonly plugin: string) {}

  /** The number of calls in progress. */
  get size(): number {
    return this.n;
  }

  /** Aborted when the instance is aborted (reason is an {@link ExtensionUnloadedError}). */
  get signal(): AbortSignal {
    return this.ac.signal;
  }

  /**
   * Aborted when the instance aborts or one of `keys` is withdrawn (the reason is an
   * {@link ExtensionUnloadedError}, a {@link RegistrationWithdrawnError} for a withdrawn key).
   */
  signalFor(keys: readonly string[] = []): AbortSignal {
    if (keys.length === 0) return this.ac.signal;
    const id = keys.join("\n");
    let combined = this.combined.get(id);
    if (combined === undefined) {
      // abort-any(cached): built once per registration key set and kept in this tracker's map
      combined = AbortSignal.any([this.ac.signal, ...keys.map((k) => this.scope(k).signal)]);
      this.combined.set(id, combined);
    }
    return combined;
  }

  /**
   * This tracker bound to a registration's keys: what a consumer of an extension point entry gets
   * (`ExtensionPointEntry.inflight`), so every call it makes is withdrawn with the registration.
   */
  keyed(keys: readonly string[]): KeyedInflight {
    return {
      signal: this.signalFor(keys),
      enter: (signal) => this.enter(signal, keys),
      run: (signal, fn) => this.run(signal, fn, keys),
    };
  }

  /**
   * Records the start of a call under the registration `keys`; throws {@link ExtensionUnloadedError}
   * when closed, {@link RegistrationWithdrawnError} when a key was withdrawn. The returned signal
   * aborts when the caller's signal or {@link signalFor} `keys` aborts.
   */
  enter(signal: AbortSignal, keys: readonly string[] = []): InflightEntry {
    if (this.closed) throw this.draining ?? new ExtensionUnloadedError(this.plugin);
    for (const k of keys) {
      const reason: unknown = this.scopes.get(k)?.signal.reason;
      if (reason !== undefined) throw reason;
    }
    this.n += 1;
    let left = false;
    // The instance and its keys outlive the call: a linked signal, made only when the caller reads
    // it (the method proxy does not) and detached when the call leaves (linked-signal.ts).
    let link: LinkedSignal | undefined;
    const scope = this.signalFor(keys);
    return {
      get signal() {
        link ??= linkSignals([signal, scope]);
        if (left) link.dispose();
        return link.signal;
      },
      leave: () => {
        if (left) return;
        left = true;
        link?.dispose();
        this.n -= 1;
        if (this.n === 0) {
          const waiters = this.idle;
          this.idle = [];
          for (const w of waiters) w();
        }
      },
    };
  }

  /**
   * Tracks running `fn` under the registration `keys`, racing the instance abort and the withdrawal
   * of a key: it then ends right away with {@link ExtensionUnloadedError} (a
   * {@link RegistrationWithdrawnError} for a withdrawn key; an `fn` that ignores the signal stays in
   * the background, its result dropped).
   */
  async run<T>(
    signal: AbortSignal,
    fn: (signal: AbortSignal) => Promise<T>,
    keys: readonly string[] = [],
  ): Promise<T> {
    const e = this.enter(signal, keys);
    try {
      const p = (async () => fn(e.signal))();
      return await raceAbort(this.signalFor(keys), p);
    } finally {
      e.leave();
    }
  }

  /**
   * Withdraws registration keys (plan task 1.5c, idempotent): the in-flight calls entered under one
   * of them abort with {@link RegistrationWithdrawnError} and later calls under them are refused;
   * calls under other keys and the instance itself are untouched. A restored key reloads the
   * instance, with a new tracker.
   */
  withdraw(keys: Iterable<string>): void {
    for (const key of keys) {
      const scope = this.scope(key);
      if (!scope.signal.aborted) scope.abort(new RegistrationWithdrawnError(this.plugin, key));
    }
  }

  private scope(key: string): AbortController {
    let ac = this.scopes.get(key);
    if (ac === undefined) {
      ac = new AbortController();
      this.scopes.set(key, ac);
    }
    return ac;
  }

  /** Keep the planned drain reason across the outer tracker race. */
  beginDrain(): void {
    this.draining ??= new ExtensionDrainingError(this.plugin);
    this.close();
  }

  close(): void {
    this.closed = true;
  }

  /** 停止接新的，等在途调用全部结束，最多 `ms` 毫秒。 */
  async drain(ms: number): Promise<"drained" | "timeout"> {
    this.close();
    if (this.n === 0) return "drained";
    let timer: NodeJS.Timeout | undefined;
    let resolveIdle: () => void = () => {};
    const idle = new Promise<"drained">((resolve) => {
      resolveIdle = () => resolve("drained");
      this.idle.push(resolveIdle);
    });
    try {
      return await Promise.race([
        idle,
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.idle = this.idle.filter((w) => w !== resolveIdle);
    }
  }

  /** 中止余下的在途调用（幂等）；此后 `enter` 抛错。 */
  abort(): void {
    this.close();
    if (!this.ac.signal.aborted)
      this.ac.abort(this.draining ?? new ExtensionUnloadedError(this.plugin));
  }

  /** The {@link trackCalls} proxy cache (one proxy per implementation and keys), collected with the instance. */
  readonly tracked = new WeakMap<object, Map<string, unknown>>();
}

/** {@link trackCalls} 的选项。 */
export interface TrackOptions {
  /**
   * 返回「会话」的方法名（如 connector 的 `open`）：resolve 出的对象在 `close()` 之前一直计入在途，
   * 会话上的其余方法与实例中止竞速。
   */
  sessions?: readonly string[];
  /**
   * The registration keys the calls run under (`provides:<point>`): withdrawing one aborts the
   * proxy's in-flight calls, sessions and streams and refuses later calls (plan task 1.5c).
   */
  keys?: readonly string[];
}

const isPromiseLike = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === "function";
const isAsyncIterable = (v: unknown): v is AsyncIterable<unknown> =>
  typeof (v as { [Symbol.asyncIterator]?: unknown } | null)?.[Symbol.asyncIterator] === "function";
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Wraps a provider's extension point implementation (connector / sandbox / model-provider, resolved
 * live by the kernel each time) in a proxy counted in the instance's in-flight tracker:
 * - each method call `enter`s, and leaves when the Promise settles, the AsyncIterable finishes (or
 *   return / throw), or a session `close()`s;
 * - an `AbortSignal` in the arguments (or the `signal` field of a plain object argument) becomes
 *   "caller signal ∪ instance abort", so the provider sees the abort when the instance aborts;
 * - it races the instance abort: a call still running when the drain limit is reached ends with
 *   {@link ExtensionUnloadedError};
 * - when the instance is already being revoked (tracker closed) a new call throws
 *   {@link ExtensionUnloadedError} synchronously.
 * Non-function properties pass through. The same (tracker, impl) returns the same proxy.
 *
 * Contract for the wrapped methods: the argument signals follow the instance only until the call
 * leaves (plan 2.7a-4). A method whose Promise resolves to something that keeps using the call's
 * signal afterwards (a `{ body }` read later, a handle) loses the instance's abort when it settles.
 * Such a long-lived result must be a session (listed in {@link TrackOptions.sessions}, it leaves on
 * `close()`) or an AsyncIterable (it leaves when the iteration ends).
 */
export function trackCalls<T extends object>(
  impl: T,
  tracker: InflightTracker,
  opts: TrackOptions = {},
): T {
  const keys = opts.keys ?? [];
  const cacheKey = keys.join("\n");
  let byKeys = tracker.tracked.get(impl);
  const hit = byKeys?.get(cacheKey);
  if (hit) return hit as T;
  const sessions = new Set(opts.sessions ?? []);
  const abort = tracker.signalFor(keys);
  const proxy = wrapMethods(impl, tracker, keys, abort, (prop, entry, result) => {
    if (sessions.has(prop) && isPromiseLike(result)) {
      return raceAbort(abort, result).then(
        (v) => {
          if (typeof v === "object" && v !== null) return wrapSession(v, abort, entry);
          entry.leave();
          return v;
        },
        (e: unknown) => {
          entry.leave();
          throw e;
        },
      );
    }
    return settle(abort, entry, result);
  });
  // the Proxy is what callers get from the registry: it keeps the isolated mark of `impl`
  inheritIsolatedPoint(impl, proxy);
  if (byKeys === undefined) {
    byKeys = new Map();
    tracker.tracked.set(impl, byKeys);
  }
  byKeys.set(cacheKey, proxy);
  return proxy;
}

/**
 * A Proxy must return a fixed own data property's exact value. For providers like the
 * Ark listing shell, use a separate target with accessors for those methods. Preserve
 * own keys (the registry checks them), including symbols and non-enumerable methods.
 * Reads and calls still use the original implementation.
 */
function methodProxy<T extends object>(
  impl: T,
  handler: Required<Pick<ProxyHandler<T>, "get">>,
): T {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(impl);
  let needsShell = false;
  for (const key of Reflect.ownKeys(descriptors)) {
    const d = descriptors[key];
    if (d && !d.configurable && !d.writable && typeof d.value === "function") {
      descriptors[key] = { get: () => d.value, enumerable: !!d.enumerable };
      needsShell = true;
    }
  }
  if (!needsShell) return new Proxy(impl, handler);
  const shell = Object.create(Object.getPrototypeOf(impl), descriptors) as T;
  if (!Object.isExtensible(impl)) Object.preventExtensions(shell);
  return new Proxy(shell, {
    get: (_, prop, receiver) => handler.get(impl, prop, receiver),
    set: (_, prop, value) => Reflect.set(impl, prop, value),
  });
}

/** Enter, link signals, invoke the original method and let after decide when to leave. */
function wrapMethods<T extends object>(
  impl: T,
  tracker: InflightTracker,
  keys: readonly string[],
  abort: AbortSignal,
  after: (prop: string, entry: InflightEntry, result: unknown) => unknown,
): T {
  const fns = new Map<PropertyKey, unknown>();
  return methodProxy(impl, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      let w = fns.get(prop);
      if (!w) {
        w = (...args: unknown[]) => {
          const entered = tracker.enter(NEVER, keys);
          // The instance's abort outlives the call: each argument signal becomes a linked signal,
          // detached when the call leaves (its promise settles, its stream ends, its session closes).
          const links: LinkedSignal[] = [];
          const linked = (s: AbortSignal) => {
            const link = linkSignals([s, abort]);
            links.push(link);
            return link.signal;
          };
          const entry: InflightEntry = {
            get signal() {
              return entered.signal;
            },
            leave: () => {
              for (const link of links) link.dispose();
              entered.leave();
            },
          };
          const call = args.map((a) => {
            if (a instanceof AbortSignal) return linked(a);
            if (isPlainObject(a) && a.signal instanceof AbortSignal) {
              return { ...a, signal: linked(a.signal) };
            }
            return a;
          });
          let r: unknown;
          try {
            r = (v as (...a: unknown[]) => unknown).apply(target, call);
          } catch (e) {
            entry.leave();
            throw e;
          }
          return after(String(prop), entry, r);
        };
        fns.set(prop, w);
      }
      return w;
    },
  });
}

/** A signal that never aborts ({@link InflightTracker.enter} needs a caller signal; the abort here comes from the argument signals). */
const NEVER = new AbortController().signal;

/** A plain result: a Promise leaves when it settles (racing the abort), an AsyncIterable when it finishes, anything else at once. */
function settle(abort: AbortSignal, entry: InflightEntry, r: unknown): unknown {
  if (isPromiseLike(r)) {
    return raceAbort(abort, r).finally(() => entry.leave());
  }
  if (isAsyncIterable(r)) return wrapIterable(r, abort, entry);
  entry.leave();
  return r;
}

/** Races `signal` (the instance abort, a withdrawn key): rejects with its reason on abort (the original Promise stays in the background, its result is dropped). */
function raceAbort<V>(signal: AbortSignal, p: PromiseLike<V>): Promise<V> {
  const own = Promise.resolve(p);
  own.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  return Promise.race([own, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * A stream: each `next` races the abort; the call leaves on done / return / throw / an error. The
 * consumer stops waiting at once on an abort, and the source iterator is asked to close
 * (`return()`, best effort: an async generator suspended in a pending `next` only runs it once that
 * settles, so a provider that ignores the signal may keep working in the background).
 */
function wrapIterable(
  src: AsyncIterable<unknown>,
  abort: AbortSignal,
  entry: InflightEntry,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]() {
      const it = src[Symbol.asyncIterator]();
      return {
        async next() {
          try {
            const r = await raceAbort(abort, it.next());
            if (r.done) entry.leave();
            return r;
          } catch (e) {
            entry.leave();
            if (abort.aborted) void Promise.resolve(it.return?.()).catch(() => {});
            throw e;
          }
        },
        async return(value?: unknown) {
          entry.leave();
          return it.return ? it.return(value) : { done: true as const, value };
        },
        async throw(err?: unknown) {
          entry.leave();
          if (it.throw) return it.throw(err);
          throw err;
        },
      };
    },
  };
}

/** A session: leaves on `close()` (idempotent); its other methods race the abort (the whole session counts once). */
function wrapSession<S extends object>(session: S, abort: AbortSignal, entry: InflightEntry): S {
  return methodProxy(session, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (prop === "close") {
        return async (...args: unknown[]) => {
          try {
            return await (v as (...a: unknown[]) => unknown).apply(target, args);
          } finally {
            entry.leave();
          }
        };
      }
      return (...args: unknown[]) => {
        const r = (v as (...a: unknown[]) => unknown).apply(target, args);
        return isPromiseLike(r) ? raceAbort(abort, r) : r;
      };
    },
  });
}
