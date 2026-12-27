import {
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
  DIAL_IN_KEY_PREFIX,
  ExtensionPermissionError,
  PEOPLE_FIELD_KEY_PREFIX,
  POLICY_HOOK_KEY_PREFIX,
  TRIGGERS_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import { kernelDb } from "../../db/kernel-schema.js";
import type { LeaseRefusal, PermissionLease } from "../../extensions/revocation-leases.js";
import { audit } from "../../identity/audit.js";
import { type LinkedSignal, linkSignals } from "../../linked-signal.js";
import type { DispatchMode, ExtensionIdentity, KernelDeps } from "./types.js";

/** Deduplication TTL for permission denial audits: one record per (plugin, item) in this window. */
const DENIAL_DEDUPE_TTL_SECONDS = 30 * 24 * 3600;

/** How the manifest declares a permission key, for an error the author can act on. */
function declarationOf(key: string): string {
  if (key.startsWith(PEOPLE_FIELD_KEY_PREFIX)) {
    return `people.fields "${key.slice(PEOPLE_FIELD_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(DEVICE_HOST_KEY_PREFIX)) {
    return `deviceAccess.hostServices "${key.slice(DEVICE_HOST_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(DEVICE_ACCESS_KEY_PREFIX)) {
    return `deviceAccess.services "${key.slice(DEVICE_ACCESS_KEY_PREFIX.length)}"`;
  }
  if (key === DEVICE_LOOPBACK_PORTS_KEY) return "deviceAccess.loopbackPorts";
  if (key === DEVICE_SITE_ACCESS_KEY) return "deviceAccess.siteAccess";
  if (key.startsWith(TRIGGERS_KEY_PREFIX)) {
    return `triggers.emit "${key.slice(TRIGGERS_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(POLICY_HOOK_KEY_PREFIX)) {
    return `policyHooks "${key.slice(POLICY_HOOK_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(DIAL_IN_KEY_PREFIX)) {
    return `dialIn.protocol "${key.slice(DIAL_IN_KEY_PREFIX.length)}"`;
  }
  // permissions.models:<purpose> (<kind>)
  const model = /^permissions\.models:(.+) \(([a-z_]+)\)$/.exec(key);
  if (model) return `models { purpose: "${model[1]}", kind: "${model[2]}" }`;
  // permissions.http[.<access>]:<METHOD> <path>
  const http = /^permissions\.http(?:\.([a-z]+))?:(\S+) (.+)$/.exec(key);
  if (http) {
    const [, access, method, path] = http;
    return `http { method: "${method}", path: "${path}"${access ? `, access: "${access}"` : ""} }`;
  }
  const bare = key.startsWith("permissions.") ? key.slice("permissions.".length) : key;
  const colon = bare.indexOf(":");
  return colon < 0 ? `"${bare}"` : `${bare.slice(0, colon)} "${bare.slice(colon + 1)}"`;
}

/**
 * Records one `extension.permission_denied` audit, deduplicated per (extension, item) through a
 * Redis marker set unless present (`LockService.lease`; once across replicas). When the audit write
 * fails, the dedup key is removed (the next violation tries again) and a warning is logged; nothing
 * is thrown to the extension (it already got an ExtensionPermissionError).
 */
async function recordDenial(deps: KernelDeps, plugin: string, item: string): Promise<void> {
  const key = `capk:plugin-permission-denied:${plugin}:${item}`;
  try {
    if (!(await deps.locks.lease(key, "1", DENIAL_DEDUPE_TTL_SECONDS * 1000))) return;
    try {
      await audit(kernelDb(deps.db), {
        action: "extension.permission_denied",
        target: plugin,
        detail: { plugin, item },
      });
    } catch (e) {
      await deps.redis.del(key).catch(() => {});
      throw e;
    }
  } catch (e) {
    deps.log.warn("plugin permission denial audit failed", { plugin, item, err: e });
  }
}

function refusalMessage(name: string, what: string, why: LeaseRefusal): string {
  if (why === "undeclared") {
    return `extension ${name}: not allowed; declare ${declarationOf(what)} in the permissions of the extension manifest, then republish and review it`;
  }
  if (why === "revoked") {
    return `extension ${name}: the platform revoked ${what} for this revision; ask the super admin to restore it`;
  }
  return `extension ${name}: ${what} cannot be confirmed right now (the revision's grant could not be read); retry later`;
}

function inferDispatchMode(fn: (...args: never[]) => unknown): Exclude<DispatchMode, "infer"> {
  const kind = fn.constructor?.name;
  if (kind === "AsyncFunction") return "promise";
  if (kind === "AsyncGeneratorFunction") return "stream";
  return "sync";
}

function wrapSyncGate<F extends (...args: never[]) => unknown>(
  lease: PermissionLease,
  fn: F,
  key: string,
  infer: boolean,
  refused: (key: string) => ReturnType<F>,
): F {
  let returnsPromise = false;
  return function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
    const answer = lease.check(key);
    const allowed =
      typeof answer === "boolean" ? answer : lease.recentlyConfirmed() && lease.wouldAllow(key);
    if (!allowed) {
      if (!returnsPromise) return refused(key);
      return Promise.resolve().then(() => refused(key)) as ReturnType<F>;
    }
    const result = fn.apply(this, args);
    if (infer && typeof (result as { then?: unknown } | null)?.then === "function") {
      returnsPromise = true;
    }
    return result as ReturnType<F>;
  } as F;
}

/**
 * Builds the permission lease, denial auditing, signal linking and callback gating helpers for one
 * extension instance.
 */
export function createExtensionAuthority(
  deps: KernelDeps,
  name: string,
  identity: ExtensionIdentity,
  lifecycleSignal: AbortSignal,
) {
  /** Denial audits being written (close waits for them, so none outlives the ctx). */
  const audits = new Set<Promise<void>>();
  const auditDenial = (item: string): void => {
    const p = recordDenial(deps, name, item).finally(() => audits.delete(p));
    audits.add(p);
  };
  const deny = (item: string): never => {
    auditDenial(item);
    throw new ExtensionPermissionError(name, item);
  };
  // Revocation (plan task 1.3e, enforced from 1.5a): the lease of this instance's revision grant.
  // A capability key the grant no longer serves is refused (ExtensionPermissionError, audited like
  // any denial) and the handles opened under it are aborted; unaffected keys keep serving.
  const lease = deps.leases?.open({
    plugin: name,
    sha256: identity.sha256,
    revision: identity.revision,
    admission: identity.admission,
    inProcess: identity.inProcess ?? true,
  });
  /**
   * Refuses `key` with what the extension's author can act on: declare it in the manifest (the
   * grant never had it), ask the super admin (the platform revoked it), or retry (the grant could
   * not be confirmed now). Audited like any denial.
   */
  const refuse = (
    key: string,
    what = key,
    why: LeaseRefusal = lease?.refusalOf(key) ?? "unconfirmed",
  ): never => {
    const message = refusalMessage(name, what, why);
    const item = why === "undeclared" ? what : `${why} ${what}`;
    auditDenial(item);
    throw new ExtensionPermissionError(name, what, message);
  };
  const revoked = async (key: string): Promise<void> => {
    if (lease && !(await lease.check(key))) refuse(key);
  };
  /** Refused only when every one of `keys` is refused (a call that may use any of them). */
  const revokedAll = async (keys: readonly string[], item: string): Promise<void> => {
    if (!lease || keys.length === 0) return;
    for (const key of keys) if (await lease.check(key)) return;
    refuse(keys[0] as string, item);
  };
  /**
   * Whether a registration may be dispatched now: every one of its keys is confirmed served. The
   * withdrawal on a revocation is the fast path; this check fails closed while the grant cannot
   * be confirmed (a read failure or an epoch outage), which never withdraws anything.
   */
  const dispatchable = async (keys: readonly string[]): Promise<boolean> => {
    if (!lease) return true;
    for (const key of keys) if (!(await lease.check(key))) return false;
    return true;
  };
  /**
   * A dispatch refused by the lease: the kernel's call into the extension, not an extension's
   * misuse, so nothing is audited.
   */
  const refuseDispatch = (key: string): never => {
    const why = lease?.refusalOf(key) ?? "unconfirmed";
    throw new ExtensionPermissionError(
      name,
      key,
      why === "unconfirmed"
        ? `extension ${name}: ${key} cannot be confirmed right now (the revision's grant could not be read); retry later`
        : `extension ${name}: ${key} is not served by this revision's grant`,
    );
  };
  /**
   * Dispatch according to the contract, independently of how a plugin implements its method.
   * Promise and stream calls await confirmation. Synchronous calls use a recent confirmation
   * while the grant read is pending.
   */
  // biome-ignore lint/suspicious/noExplicitAny: wraps any extension callback, keeping its type
  const gate = <F extends (...args: any[]) => any>(
    fn: F,
    key: string,
    mode: DispatchMode = "promise",
    refused: (key: string) => ReturnType<F> = refuseDispatch,
  ): F => {
    const l = lease;
    if (!l) return fn;
    const infer = mode === "infer";
    const resolvedMode = infer ? inferDispatchMode(fn) : mode;
    if (resolvedMode === "stream") {
      return async function* (this: unknown, ...args: Parameters<F>) {
        if (!(await l.check(key)) || l.closed) return refused(key);
        yield* fn.apply(this, args);
      } as F;
    }
    if (resolvedMode === "sync") {
      return wrapSyncGate(l, fn, key, infer, refused);
    }
    return async function (this: unknown, ...args: Parameters<F>) {
      const answer = l.check(key);
      if (!(typeof answer === "boolean" ? answer : await answer) || l.closed) return refused(key);
      return fn.apply(this, args);
    } as F;
  };
  /**
   * A call's signal: the instance's, also aborted when `key` is revoked or the lease is fenced,
   * and by `extra`. Linked (linked-signal.ts): the caller disposes it when the call ends. Without
   * a lease or `extra` the call uses `ctx.signal` itself (undefined here).
   */
  const leaseLink = (key: string | undefined, extra?: AbortSignal): LinkedSignal | undefined => {
    if (!((key !== undefined && lease) || extra)) return undefined;
    const authoritySignal = key === undefined ? undefined : lease?.signal(key);
    return linkSignals([lifecycleSignal, authoritySignal, extra]);
  };
  // The instance and lease fences are stable until authority changes.
  const networkSignals = new WeakMap<AbortSignal, AbortSignal>();
  /**
   * The instance's signal, also aborted when `key` is revoked or the lease is fenced: one per
   * authority signal, reused by every call under it (a call that needs its own uses leaseLink).
   */
  const leaseSignal = (key: string): AbortSignal => {
    if (!lease) return lifecycleSignal;
    const authority = lease.signal(key);
    let signal = networkSignals.get(authority);
    if (!signal) {
      // abort-any(cached): built once per authority signal and kept in networkSignals (a WeakMap)
      signal = AbortSignal.any([lifecycleSignal, authority]);
      networkSignals.set(authority, signal);
    }
    return signal;
  };
  /** Every async method of `api` checks its key first. */
  const leased = <T extends object>(api: T, key: string): T =>
    lease
      ? new Proxy(api, {
          get(target, prop, receiver) {
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value !== "function") return value;
            return async (...args: unknown[]) => {
              await revoked(key);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        })
      : api;
  const served = async (key: string, declared: boolean): Promise<void> => {
    if (!declared) refuse(key, key, "undeclared");
    if (!lease) refuse(key, key, "unconfirmed");
    await revoked(key);
  };
  return {
    lease,
    lifecycleSignal,
    auditDenial,
    deny,
    refuse,
    revoked,
    revokedAll,
    dispatchable,
    refuseDispatch,
    gate,
    leaseLink,
    leaseSignal,
    leased,
    served,
    async awaitAudits(): Promise<void> {
      await Promise.allSettled([...audits]);
    },
  };
}

/** Shared permission lease, auditing and callback gating helpers for one ctx instance. */
export type ExtensionAuthority = ReturnType<typeof createExtensionAuthority>;
