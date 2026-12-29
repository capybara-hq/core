import {
  CHANNEL_EXTENSION_POINT,
  CONNECTOR_EXTENSION_POINT,
  CONTEXT_EXTENSION_POINT,
  CONVERSATION_TARGET_EXTENSION_POINT,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DIRECTORY_EXTENSION_POINT,
  FILE_PREVIEW_EXTENSION_POINT,
  IDENTITY_SOURCE_EXTENSION_POINT,
  type LocalTargetReadCall,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  OBJECT_STORE_EXTENSION_POINT,
  PUSH_PROVIDER_EXTENSION_POINT,
  TRIGGER_SOURCE_EXTENSION_POINT,
  USAGE_COUNTER_EXTENSION_POINT,
  WEB_FETCH_EXTENSION_POINT,
  WEB_SEARCH_EXTENSION_POINT,
} from "@capybara-hq/plugin-sdk";
import { type LocalReadMethod, localReadOf } from "../../device-access/local-read-person.js";
import { isolatedConnections } from "../../dial-in/isolated-connections.js";
import type { ExtensionAuthority } from "./authority.js";
import type { DispatchMode } from "./types.js";

/**
 * Whether a function is reachable in `v`: itself, or a value of a plain object or array in it
 * (cycles bounded; deeper than the scan goes counts as reachable). Class instances count only
 * when a contract names them. Not cached: an object may gain a function later.
 */
function reachesCallable(v: unknown, depth = 0, seen = new Set<unknown>()): boolean {
  if (typeof v === "function") return true;
  if (typeof v !== "object" || v === null || seen.has(v)) return false;
  // too deep to scan: wrapped rather than let through
  if (depth > 4) return true;
  const proto = Object.getPrototypeOf(v);
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) return false;
  seen.add(v);
  for (const key of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (d?.get !== undefined || d?.set !== undefined) return true;
    if (d && reachesCallable(d.value, depth + 1, seen)) return true;
  }
  return false;
}

/**
 * Members a provider contract defines as objects of methods: wrapped by the dispatch gate even
 * when they are class instances (plain nested objects are wrapped anyway).
 */
const PROVIDER_OBJECT_MEMBERS: Readonly<Record<string, readonly PropertyKey[]>> = {
  [DEVICE_PROVIDER_EXTENSION_POINT]: ["dialIn"],
  [CHANNEL_EXTENSION_POINT]: ["webhook"],
  // an array: each previewer (render gets the file's bytes)
  [FILE_PREVIEW_EXTENSION_POINT]: ["previewers"],
  // the brokered implementation the kernel calls for an in-process revision too
  [PUSH_PROVIDER_EXTENSION_POINT]: ["brokered"],
};

/** SDK provider methods whose callers consume the result synchronously. */
const SYNC_PROVIDER_METHODS: Readonly<Record<string, readonly PropertyKey[]>> = {
  [TRIGGER_SOURCE_EXTENSION_POINT]: ["events"],
  [PUSH_PROVIDER_EXTENSION_POINT]: ["apps"],
  [WEB_FETCH_EXTENSION_POINT]: ["configured"],
};

/** The provider contracts defined by the SDK. Other points have extension-defined contracts. */
const SDK_PROVIDER_POINTS = new Set<string>([
  CHANNEL_EXTENSION_POINT,
  CONNECTOR_EXTENSION_POINT,
  CONTEXT_EXTENSION_POINT,
  CONVERSATION_TARGET_EXTENSION_POINT,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DIRECTORY_EXTENSION_POINT,
  FILE_PREVIEW_EXTENSION_POINT,
  IDENTITY_SOURCE_EXTENSION_POINT,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  OBJECT_STORE_EXTENSION_POINT,
  PUSH_PROVIDER_EXTENSION_POINT,
  TRIGGER_SOURCE_EXTENSION_POINT,
  WEB_FETCH_EXTENSION_POINT,
  WEB_SEARCH_EXTENSION_POINT,
]);

function isPlainObject(v: unknown): v is object {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function resolveMethodDispatchMode(
  ref: string,
  memberPath: string | undefined,
  prop: PropertyKey | undefined,
  sdkPoint: boolean,
  syncMethods: readonly PropertyKey[] | undefined,
): DispatchMode {
  // Only the reporting method has a standard async contract on a counter provider.
  const counterRead =
    memberPath === undefined &&
    ref === USAGE_COUNTER_EXTENSION_POINT &&
    prop === "readUsageCounters";
  if (memberPath === undefined && prop === "stream" && ref === MODEL_PROVIDER_EXTENSION_POINT_V2) {
    return "stream";
  }
  if (prop !== undefined && syncMethods?.includes(prop)) {
    return "sync";
  }
  return sdkPoint || counterRead ? "promise" : "infer";
}

function wrapArrayMember(
  v: unknown[],
  prop: PropertyKey | undefined,
  member: boolean,
  made: WeakMap<object, unknown>,
  wrap: (value: unknown, self: object, key?: PropertyKey) => unknown,
): unknown {
  const element = (e: unknown): unknown => {
    const isObject = typeof e === "object" && e !== null;
    const shouldWrap =
      typeof e === "function" || isPlainObject(e) || Array.isArray(e) || (member && isObject);
    if (!shouldWrap) return e;
    const elemProp = member && typeof e === "object" ? prop : undefined;
    return wrap(e, v, elemProp);
  };
  // a frozen array cannot change: a wrapped copy; any other one is read through a proxy
  // over the original, so a change the kernel makes to it reaches the provider
  if (Object.isFrozen(v)) return v.map(element);
  const known = made.get(v);
  if (known !== undefined) return known;
  const proxy = new Proxy(v, {
    get(array, p, receiver) {
      const value = Reflect.get(array, p, receiver);
      if (typeof p === "symbol" || !/^\d+$/.test(p)) return value;
      const d = Object.getOwnPropertyDescriptor(array, p);
      // an element the proxy must report as is (a non-configurable, read-only one)
      if (d && d.configurable === false && d.writable === false) return value;
      return element(value);
    },
  });
  made.set(v, proxy);
  return proxy;
}

function defineShellMembers(
  target: Record<PropertyKey, unknown>,
  shell: Record<PropertyKey, unknown>,
  wrap: (v: unknown, self: object, prop?: PropertyKey) => unknown,
): void {
  const seen = new Set<PropertyKey>();
  for (let o: object | null = target; o !== null && o !== Object.prototype; ) {
    for (const prop of Reflect.ownKeys(o)) {
      if (prop === "constructor" || seen.has(prop)) continue;
      seen.add(prop);
      const d = Object.getOwnPropertyDescriptor(o, prop);
      if (!d) continue;
      const enumerable = d.enumerable === true;
      if (typeof d.value === "function") {
        // like an ordinary method: a proxy over the provider (the kernel wraps some) may
        // return its own value for it
        Object.defineProperty(shell, prop, {
          value: wrap(d.value, target, prop),
          enumerable,
          writable: true,
          configurable: true,
        });
        continue;
      }
      const { get, set } = d;
      const hasAccessor = get !== undefined || set !== undefined;
      Object.defineProperty(shell, prop, {
        get: hasAccessor
          ? () => wrap(get?.call(target), target, prop)
          : () => wrap(target[prop], target, prop),
        set: hasAccessor
          ? (v: unknown) => set?.call(target, v)
          : (v: unknown) => {
              target[prop] = v;
            },
        enumerable,
        configurable: true,
      });
    }
    o = Object.getPrototypeOf(o);
  }
}

// Only this gate may vouch for a shell accessor. The serving registry can proxy the shell,
// so identify the pair of generated functions through their own descriptors.
const readGates = new WeakMap<object, (getter: unknown, method: LocalReadMethod) => boolean>();

export function validLocalReadGate(callback: object, getter: unknown, method: LocalReadMethod) {
  return readGates.get(callback)?.(getter, method);
}

function gateLocalReads(authority: ExtensionAuthority, target: object, shell: object, key: string) {
  const getter = Object.getOwnPropertyDescriptor(shell, "localReadInputV1")?.get;
  const flags: unknown = Object.getOwnPropertyDescriptor(target, "localReadInputV1")?.value;
  if (!getter || typeof flags !== "object" || flags === null) return;
  for (const method of ["readLocalCommands", "readLocalGoal"] as const) {
    const read: unknown = Object.getOwnPropertyDescriptor(target, method)?.value;
    if (typeof read !== "function") continue;
    const current = () =>
      Object.getOwnPropertyDescriptor(target, "localReadInputV1")?.value === flags &&
      Object.getOwnPropertyDescriptor(flags, method)?.value === true &&
      Object.getOwnPropertyDescriptor(target, method)?.value === read;
    if (!current()) continue;

    // The permission gate can await a lease refresh after the caller's last check.
    const gated = authority.gate(
      async (args: LocalTargetReadCall) => {
        const scope = localReadOf(args.person);
        if (
          !scope ||
          scope.method !== method ||
          scope.signal !== args.signal ||
          args.method !== method
        )
          return authority.refuseDispatch(key);
        if (
          (await scope.confirm(args.signal)) !== true ||
          localReadOf(args.person) !== scope ||
          !current() ||
          !authority.lease?.confirmedAllows(key)
        )
          return authority.refuseDispatch(key);
        return Reflect.apply(read, target, [args]);
      },
      key,
      "promise",
    );
    readGates.set(
      gated,
      (candidate, requested) => candidate === getter && requested === method && current(),
    );
    Object.defineProperty(shell, method, { value: gated });
  }
}

/**
 * Builds the `gateProvider` wrapper for an extension instance.
 *
 * A provided implementation whose every way in passes the gate of `provides:<ref>`: a new object
 * over the original with
 * - its methods (own and inherited) wrapped and called on the original;
 * - its accessors (own and inherited) bound to the original, so `#private` fields and setters
 *   work, a function a getter returns wrapped too;
 * - its data members read live from the original (a plain nested object, such as a device
 *   provider's `dialIn` or `background`, wrapped the same way) and written to it.
 * A frozen or class implementation keeps working; a member that is neither a function nor a
 * plain object is returned as is (it is data, not a way into the extension).
 */
export function createProviderGate(authority: ExtensionAuthority) {
  const gateProvider = <T>(
    impl: T,
    ref: string,
    made = new WeakMap<object, unknown>(),
    memberPath?: string,
  ): T => {
    if (!authority.lease || typeof impl !== "object" || impl === null) return impl;
    const target = impl as Record<PropertyKey, unknown>;
    const done = made.get(target);
    if (done !== undefined) return done as T;
    const key = `provides:${ref}`;
    const shell = Object.create(target) as Record<PropertyKey, unknown>;
    made.set(target, shell);
    if (memberPath === `${DEVICE_PROVIDER_EXTENSION_POINT}.dialIn`) {
      const bind = isolatedConnections.get(impl);
      if (bind) {
        isolatedConnections.set(shell, async (socket) => {
          const connection = await bind(socket);
          return {
            ...connection,
            handler: gateProvider(connection.handler, ref, new WeakMap(), memberPath),
          };
        });
      }
    }
    // the members a contract defines as objects of methods, wrapped whatever their class
    const members = memberPath === undefined ? (PROVIDER_OBJECT_MEMBERS[ref] ?? []) : [];
    const syncMethods = SYNC_PROVIDER_METHODS[memberPath ?? ref];
    const sdkPoint = SDK_PROVIDER_POINTS.has(ref);
    const bound = new Map<
      DispatchMode,
      WeakMap<object, WeakMap<object, (...args: unknown[]) => unknown>>
    >();
    const wrapCallable = (
      fn: (...args: unknown[]) => unknown,
      self: object,
      prop?: PropertyKey,
    ): unknown => {
      const mode = resolveMethodDispatchMode(ref, memberPath, prop, sdkPoint, syncMethods);
      let receivers = bound.get(mode);
      if (!receivers) {
        receivers = new WeakMap();
        bound.set(mode, receivers);
      }
      let byFn = receivers.get(self);
      if (!byFn) {
        byFn = new WeakMap();
        receivers.set(self, byFn);
      }
      const known = byFn.get(fn);
      if (known) return known;
      const gated = authority.gate(fn, key, mode);
      const wrapped = (...args: unknown[]) => gated.apply(self, args);
      byFn.set(fn, wrapped);
      return wrapped;
    };
    const wrap = (v: unknown, self: object, prop?: PropertyKey): unknown => {
      if (typeof v === "function") {
        return wrapCallable(v as (...args: unknown[]) => unknown, self, prop);
      }
      const member = prop !== undefined && members.includes(prop);
      // pure data (no function reachable in it) is no way into the extension: returned as is, so
      // the kernel reads and changes the original
      if (!member && !reachesCallable(v)) return v;
      // an array: each element wrapped when read (a contract member's elements whatever their
      // class)
      if (Array.isArray(v)) {
        return wrapArrayMember(v, prop, member, made, wrap);
      }
      const isObject = typeof v === "object" && v !== null;
      return isPlainObject(v) || (isObject && member)
        ? gateProvider(v, ref, made, `${memberPath ?? ref}.${String(prop)}`)
        : v;
    };
    defineShellMembers(target, shell, wrap);
    if (ref === CONVERSATION_TARGET_EXTENSION_POINT && memberPath === undefined)
      gateLocalReads(authority, target, shell, key);
    return shell as T;
  };
  return gateProvider;
}
