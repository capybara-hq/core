import {
  type AvailableHook,
  DEVICE_HOST_KEY_PREFIX,
  type ExtensionPointRef,
  type HookHandler,
  type HttpPermission,
  POLICY_HOOK_KEY_PREFIX,
  SETUP_CHECK_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import type { ServiceEventHandler } from "../../device-access/service-events.js";
import type { RegisteredHook } from "../../extensions/hooks.js";
import type { InflightTracker } from "../../extensions/inflight.js";
import type { RegistrationLedger } from "../../extensions/ledger.js";
import type { PluginUiRegistration } from "../../ui/registry.js";
import type { KernelDeps, RegisteredSetupCheck, RegisteredTool, Route } from "./types.js";

const ABORTED_KEY_PREFIXES = [
  "permissions.tools:",
  "permissions.hooks:",
  POLICY_HOOK_KEY_PREFIX,
  "provides:",
  SETUP_CHECK_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  "ui.action:",
  "ui.query:",
  DEVICE_HOST_KEY_PREFIX,
] as const;

function isAbortedKey(key: string): boolean {
  return ABORTED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function handleKindFor(key: string): "bus" | "queue" | "lease" | undefined {
  if (key === "permissions.bus") return "bus";
  if (key === "permissions.queue") return "queue";
  if (key === "permissions.lock") return "lease";
  return undefined;
}

function dropMatching<T>(list: T[], match: (item: T) => boolean): boolean {
  let dropped = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (match(list[i] as T)) {
      list.splice(i, 1);
      dropped = true;
    }
  }
  return dropped;
}

export interface WithdrawTargets {
  deps: KernelDeps;
  name: string;
  declaredRoutes: ReadonlyMap<string, HttpPermission>;
  routes: Route[];
  registeredTools: RegisteredTool[];
  registeredHooks: RegisteredHook[];
  uiReg: PluginUiRegistration;
  setupChecks: Map<string, RegisteredSetupCheck>;
  provided: Map<ExtensionPointRef, unknown>;
  serviceEventHandlers: Map<string, ServiceEventHandler>;
  ledger: RegistrationLedger;
  inflight: InflightTracker;
}

/**
 * Builds the revocation withdrawal callback for one extension instance.
 *
 * Withdraws what revoked keys back (plan task 1.3e; called only once revocation is enforced,
 * plan task 1.5a). Registrations: new dispatch finds them gone, and the registry's change
 * listeners (the HTTP dispatcher, the gateway's channel supervisor and webhook cache) refresh.
 * Their ledger entries stay (their dispose is then a no-op). Only their in-flight work is
 * aborted (plan task 1.5c): tool, hook and provider calls entered under a withdrawn key through
 * the instance's {@link InflightTracker}, and, by the HTTP dispatcher's refresh, the requests of
 * a withdrawn route with their response streams; the instance's other calls keep running. A policy
 * hook on a mount whose policy or observe key is revoked stays registered and denies every call, so
 * a required policy mount fails closed and the hook sees no payload. Handles held under a revoked
 * capability (bus subscriptions, queue workers, `ctx.lock` leases) are disposed from the ledger.
 */
export function createWithdraw(targets: WithdrawTargets): (keys: readonly string[]) => void {
  const {
    deps,
    name,
    declaredRoutes,
    routes,
    registeredTools,
    registeredHooks,
    uiReg,
    setupChecks,
    provided,
    serviceEventHandlers,
    ledger,
    inflight,
  } = targets;

  // The mount stays expected until the admin disables the extension: the hook stays registered
  // and denies every call (a loaded plugin without the hook would be skipped, failing open).
  const denyPolicy = (mount: string): boolean => {
    let updated = false;
    for (const hook of registeredHooks) {
      if (hook.mount !== mount || hook.mode !== "policy") continue;
      hook.handler = (async () => ({
        deny: `The ${name} hook permission on ${mount} was revoked`,
      })) as unknown as HookHandler<AvailableHook>;
      updated = true;
    }
    return updated;
  };

  const withdrawSingleKey = (key: string, disposals: Promise<void>[]): boolean => {
    const http = /^permissions\.http(?:\.[a-z]+)?:(\S+) (.+)$/.exec(key);
    if (http) {
      const [, method, path] = http;
      const access = declaredRoutes.get(`${method} ${path}`)?.access;
      const full =
        access === "member" || access === "admin"
          ? `/plugins/${name}/orgs/:orgId${path}`
          : `/plugins/${name}${path}`;
      return dropMatching(routes, (r) => r.method === method && r.path === full);
    }
    if (key.startsWith("permissions.tools:")) {
      const tool = key.slice("permissions.tools:".length);
      return dropMatching(registeredTools, (t) => t.spec.name === tool);
    }
    if (key.startsWith(POLICY_HOOK_KEY_PREFIX)) {
      return denyPolicy(key.slice(POLICY_HOOK_KEY_PREFIX.length));
    }
    if (key.startsWith("permissions.hooks:")) {
      // a hook on the mount, of either mode, needs this key: observe hooks go, a policy hook
      // denies (the mount stays expected)
      const mount = key.slice("permissions.hooks:".length);
      const dropped = dropMatching(
        registeredHooks,
        (h) => h.mount === mount && h.mode !== "policy",
      );
      const denied = denyPolicy(mount);
      return dropped || denied;
    }
    const handleKind = handleKindFor(key);
    if (handleKind !== undefined) {
      disposals.push(
        ledger.disposeKind(handleKind, (r, err) =>
          deps.log.warn("disposing a revoked extension handle failed", {
            plugin: name,
            kind: r.kind,
            key: r.key,
            err,
          }),
        ),
      );
      return false;
    }
    if (key.startsWith(UI_VIEW_KEY_PREFIX) || key.startsWith(UI_COMPONENT_KEY_PREFIX)) {
      const id = key.slice(key.indexOf(":") + 1);
      const removedView = uiReg.views.delete(id);
      const removedAction = uiReg.actions.delete(id);
      const removedQuery = uiReg.queries.delete(id);
      return removedView || removedAction || removedQuery;
    }
    if (key.startsWith("ui.query:")) {
      return uiReg.queries.delete(key.slice("ui.query:".length));
    }
    if (key.startsWith("ui.action:")) {
      return uiReg.actions.delete(key.slice("ui.action:".length));
    }
    if (key.startsWith(SETUP_CHECK_KEY_PREFIX)) {
      return setupChecks.delete(key.slice(SETUP_CHECK_KEY_PREFIX.length));
    }
    if (key.startsWith("provides:")) {
      return provided.delete(key.slice("provides:".length) as ExtensionPointRef);
    }
    if (key.startsWith(DEVICE_HOST_KEY_PREFIX)) {
      return serviceEventHandlers.delete(key.slice(DEVICE_HOST_KEY_PREFIX.length));
    }
    return false;
  };

  return (keys: readonly string[]): void => {
    let changed = false;
    const disposals: Promise<void>[] = [];
    // registration keys whose in-flight calls run through the tracker (routes: the dispatcher)
    const aborted: string[] = [];
    for (const key of keys) {
      if (isAbortedKey(key)) aborted.push(key);
      if (withdrawSingleKey(key, disposals)) changed = true;
    }
    inflight.withdraw(aborted);
    if (changed) {
      deps.log.warn("extension registrations withdrawn: their permission was revoked", {
        plugin: name,
        keys: [...keys],
      });
      deps.registrationsChanged?.(name);
    }
    void Promise.all(disposals);
  };
}
