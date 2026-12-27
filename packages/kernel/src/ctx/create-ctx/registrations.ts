import {
  type ArkDiscovery,
  type AvailableHook,
  type ExtensionContext,
  type ExtensionManifest,
  type HookHandler,
  type HttpPermission,
  type ModelCallOptions,
  POLICY_HOOK_KEY_PREFIX,
  SETUP_CHECK_ID_RE,
  SETUP_CHECK_KEY_PREFIX,
  SETUP_GUIDE_PLACES,
  type SetupCheckArgs,
  type SetupCheckDefinition,
  type SetupGuidePlace,
  SILENT_TOOL_KEY_PREFIX,
  ToolError,
  validateToolSpec,
} from "@capybara-hq/plugin-sdk";
import { brokeredChannelCheck } from "../../channels/broker.js";
import { checkHookRegistration, type RegisteredHook } from "../../extensions/hooks.js";
import { assertIsolatedToolSchema } from "../../extensions/isolated/admission.js";
import type { RegistrationLedger } from "../../extensions/ledger.js";
import type { ExtensionAuthority } from "./authority.js";
import type {
  ExtensionIdentity,
  RegisteredSetupCheck,
  RegisteredTool,
  Route,
  VerifiedEmbedClaims,
} from "./types.js";

/**
 * Populates the extension's declared route table (validating each route's JSON Schema subset)
 * and builds `ctx.http`.
 */
export function createHttpRoutes(
  name: string,
  declaredRoutes: ReadonlyMap<string, HttpPermission>,
  identity: ExtensionIdentity,
  authority: ExtensionAuthority,
  routes: Route[],
  ledger: RegistrationLedger,
  verifyEmbedToken: (
    token: string,
    opts?: { surfaces?: readonly string[] },
  ) => Promise<VerifiedEmbedClaims | null>,
): ExtensionContext["http"] {
  // One row per declared route (plan task 3.2a): the kernel table is built from the reviewed
  // declarations; `ctx.http.registerRouter` binds handlers to them. An unbound row answers 501.
  // A route schema must stay within the isolated schema subset (the kernel validates requests
  // with it): one outside refuses the extension's load.
  const routeRows = new Map<string, Route>();
  for (const [key, declaration] of declaredRoutes) {
    for (const part of ["params", "query", "body"] as const) {
      const schema = declaration.schema?.[part];
      if (schema === undefined) continue;
      try {
        assertIsolatedToolSchema(schema);
      } catch {
        throw new Error(
          `plugin ${name}: permissions.http route "${key}" schema.${part} is outside the supported JSON Schema subset`,
        );
      }
    }
    const { access } = declaration;
    const route: Route = {
      plugin: name,
      method: declaration.method,
      path:
        access === "member" || access === "admin"
          ? `/plugins/${name}/orgs/:orgId${declaration.path}`
          : `/plugins/${name}${declaration.path}`,
      access,
      declaration,
      ...(identity.inProcess === false && { isolated: true }),
      handler: undefined,
      verifyEmbed: verifyEmbedToken,
    };
    routeRows.set(key, route);
    routes.push(route);
    ledger.add({
      kind: "route",
      key,
      dispose: async () => {
        const i = routes.indexOf(route);
        if (i >= 0) routes.splice(i, 1);
      },
    });
  }

  const bindWebsocketRoute = (
    route: Route,
    key: string,
    permission: string,
    handler: unknown,
  ): void => {
    const socketHandler =
      typeof handler === "object" && handler !== null && "websocket" in handler
        ? (handler as { websocket: unknown }).websocket
        : undefined;
    if (typeof socketHandler !== "function") {
      throw new Error(`plugin ${name}: websocket route "${key}" binds { websocket: handler }`);
    }
    const typedSocket = socketHandler as NonNullable<Route["socket"]>;
    route.socket = !authority.lease
      ? typedSocket
      : async (socket, req, caller, input) => {
          if (!(await authority.dispatchable([permission]))) {
            throw new Error(`The ${name} route's permission is not confirmed`);
          }
          return typedSocket(socket, req, caller, input);
        };
  };

  const bindHttpRoute = (route: Route, key: string, permission: string, handler: unknown): void => {
    if (typeof handler !== "function") {
      throw new Error(`plugin ${name}: route "${key}" handler must be a function`);
    }
    const typedHandler = handler as NonNullable<Route["handler"]>;
    route.handler = !authority.lease
      ? typedHandler
      : async (req, caller, input) => {
          if (!(await authority.dispatchable([permission]))) {
            return Response.json(
              {
                error: {
                  code: "extension.unavailable",
                  message: `The ${name} route cannot be served right now: its permission is not confirmed`,
                },
              },
              { status: 503 },
            );
          }
          return typedHandler(req, caller, input);
        };
  };

  return {
    registerRouter(handlers) {
      if (typeof handlers !== "object" || handlers === null) {
        throw new Error(`plugin ${name}: http.registerRouter takes an object of handlers`);
      }
      for (const [key, handler] of Object.entries(handlers)) {
        const route = routeRows.get(key);
        if (route === undefined) {
          authority.deny(`permissions.http ${key}`);
          continue;
        }
        if (route.handler !== undefined || route.socket !== undefined) {
          throw new Error(`plugin ${name}: duplicate route ${key}`);
        }
        const permission = `permissions.http.${route.access}:${key}`;
        if (route.declaration.response === "websocket") {
          bindWebsocketRoute(route, key, permission, handler);
          continue;
        }
        bindHttpRoute(route, key, permission, handler);
      }
    },
  };
}

/** Builds `ctx.tools`. */
export function createToolsApi(
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
  registeredTools: RegisteredTool[],
  ledger: RegistrationLedger,
  isToolsSealed: () => boolean,
): ExtensionContext["tools"] {
  const declaredTools = new Set(perms.tools ?? []);
  return {
    register(spec, handler, opts) {
      if (isToolsSealed()) {
        throw new Error(
          `plugin ${name}: tools.register is only allowed during setup; setup has completed`,
        );
      }
      const problems = validateToolSpec(spec);
      if (problems.length > 0) {
        throw new Error(`plugin ${name}: invalid tool spec: ${problems.join("; ")}`);
      }
      if (!declaredTools.has(spec.name)) authority.deny(`permissions.tools ${spec.name}`);
      if (typeof handler !== "function") {
        throw new Error(`plugin ${name}: tool "${spec.name}" handler must be a function`);
      }
      const watch = opts?.watch;
      if (watch !== undefined && typeof watch !== "function") {
        throw new Error(`plugin ${name}: tool "${spec.name}" watch must be a function`);
      }
      if (registeredTools.some((t) => t.spec.name === spec.name)) {
        throw new Error(`plugin ${name}: duplicate tool "${spec.name}"`);
      }
      const toolKey = `permissions.tools:${spec.name}`;
      const silentKey = `${SILENT_TOOL_KEY_PREFIX}${spec.name}`;
      const gated: RegisteredTool["handler"] = async (input, call, silent) => {
        if (!(await authority.dispatchable([toolKey]))) authority.refuseDispatch(toolKey);
        if (
          silent !== undefined &&
          (silent.key !== silentKey ||
            !silent.isCurrent(silent.generation) ||
            !authority.lease?.confirmedAllows(silent.key))
        ) {
          throw new ToolError(
            `Silent invocation for ${spec.name} is no longer authorized. Retry the tool call to apply the current policy.`,
            { kind: "unavailable" },
          );
        }
        return handler(input, call);
      };
      const tool: RegisteredTool = {
        spec,
        handler: authority.lease ? gated : handler,
        ...(watch !== undefined && { watch: authority.gate(watch, toolKey) }),
      };
      registeredTools.push(tool);
      ledger.add({
        kind: "tool",
        key: spec.name,
        dispose: async () => {
          const i = registeredTools.indexOf(tool);
          if (i >= 0) registeredTools.splice(i, 1);
        },
      });
    },
  };
}

export interface SetupCheckHostAdapters {
  channelHost: () => Parameters<typeof brokeredChannelCheck>[0];
  withDiscovery: <T>(args: ModelCallOptions, run: (op: ArkDiscovery) => Promise<T>) => Promise<T>;
}

function wrapSetupCheckRun(
  place: SetupGuidePlace,
  id: string,
  run: RegisteredSetupCheck["run"],
  perms: NonNullable<ExtensionManifest["permissions"]>,
  adapters: SetupCheckHostAdapters,
): RegisteredSetupCheck["run"] {
  if (place === "channel-connection" && perms.channelCredentials?.length) {
    return (args: SetupCheckArgs) => brokeredChannelCheck(adapters.channelHost(), id, args, run);
  }
  if (place === "extension-deployment" && perms.arkDiscovery) {
    return (args: SetupCheckArgs) =>
      adapters.withDiscovery({ config: args.config, signal: args.signal }, (arkDiscovery) =>
        run({ ...args, arkDiscovery }),
      );
  }
  return run;
}

/**
 * Builds `ctx.setup` (setup guides v2 §10.2): only during setup, only ids declared in
 * `permissions.setupChecks` (an undeclared or malformed id is a denial, audited).
 */
export function createSetupApi(
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
  setupChecks: Map<string, RegisteredSetupCheck>,
  ledger: RegistrationLedger,
  isToolsSealed: () => boolean,
  adapters: SetupCheckHostAdapters,
): ExtensionContext["setup"] {
  const declaredSetupChecks = new Set(perms.setupChecks ?? []);
  return {
    check(id: string, def: SetupCheckDefinition) {
      if (isToolsSealed()) {
        throw new Error(
          `plugin ${name}: setup.check is only allowed during setup; setup has completed`,
        );
      }
      if (typeof id !== "string" || !SETUP_CHECK_ID_RE.test(id) || !declaredSetupChecks.has(id)) {
        // the item names the id only when it has the id shape (an audit row never carries
        // arbitrary extension text)
        const label = typeof id === "string" && SETUP_CHECK_ID_RE.test(id) ? id : "(invalid id)";
        authority.deny(`permissions.setupChecks ${label}`);
      }
      if (setupChecks.has(id)) {
        throw new Error(`plugin ${name}: duplicate setup check "${id}"`);
      }
      if (typeof def !== "object" || def === null) {
        throw new Error(`plugin ${name}: setup check "${id}" needs a definition object`);
      }
      // read once: what runs later is exactly what was checked here
      const place: unknown = def.place;
      const run: unknown = def.run;
      if (!(SETUP_GUIDE_PLACES as readonly unknown[]).includes(place)) {
        throw new Error(
          `plugin ${name}: setup check "${id}" place must be one of ${SETUP_GUIDE_PLACES.join(", ")}`,
        );
      }
      if (typeof run !== "function") {
        throw new Error(`plugin ${name}: setup check "${id}" run must be a function`);
      }
      const typedPlace = place as SetupGuidePlace;
      const wrapped = wrapSetupCheckRun(
        typedPlace,
        id,
        run as RegisteredSetupCheck["run"],
        perms,
        adapters,
      );
      const check: RegisteredSetupCheck = Object.freeze({
        place: typedPlace,
        run: authority.gate(wrapped, `${SETUP_CHECK_KEY_PREFIX}${id}`),
      });
      setupChecks.set(id, check);
      ledger.add({
        kind: "setup.check",
        key: id,
        dispose: async () => {
          if (setupChecks.get(id) === check) setupChecks.delete(id);
        },
      });
    },
  };
}

/** Builds `ctx.hooks`. */
export function createHooksApi(
  name: string,
  perms: NonNullable<ExtensionManifest["permissions"]>,
  authority: ExtensionAuthority,
  registeredHooks: RegisteredHook[],
  ledger: RegistrationLedger,
  isToolsSealed: () => boolean,
): ExtensionContext["hooks"] {
  const declaredHooks = new Set<string>(perms.hooks ?? []);
  const declaredPolicyHooks = new Set<string>(perms.policyHooks ?? []);
  return {
    on(mount, handler, opts) {
      if (isToolsSealed()) {
        throw new Error(
          `plugin ${name}: hooks.on is only allowed during setup; setup has completed`,
        );
      }
      // not-available / malformed registrations are programming errors, not permission denials
      checkHookRegistration(name, mount, handler, opts);
      if (!declaredHooks.has(mount)) authority.deny(`permissions.hooks ${mount}`);
      // M-1: deployment state learns policy mounts from the manifest, so they must be declared
      if (opts.mode === "policy" && !declaredPolicyHooks.has(mount)) {
        authority.deny(`permissions.policyHooks ${mount}`);
      }
      const hookKeys =
        opts.mode === "policy"
          ? [`permissions.hooks:${mount}`, `${POLICY_HOOK_KEY_PREFIX}${mount}`]
          : [`permissions.hooks:${mount}`];
      const inner = handler as unknown as (...args: unknown[]) => Promise<unknown>;
      // an unconfirmed policy hook denies (its mount stays expected: fail closed); an observe
      // hook sees nothing
      const gatedHook = (async (...args: unknown[]) => {
        if (!(await authority.dispatchable(hookKeys))) {
          return opts.mode === "policy"
            ? { deny: `The ${name} hook permission on ${mount} is not confirmed` }
            : undefined;
        }
        const result = await inner(...args);
        // A decision cannot outlive the mount's authority, even if the invalidation hint was lost.
        if (opts.mode === "policy" && authority.lease) {
          for (const key of hookKeys) {
            if (!(await authority.lease.check(key))) authority.refuseDispatch(key);
          }
        }
        return result;
      }) as unknown as HookHandler<AvailableHook>;
      const hook: RegisteredHook = {
        mount: mount as AvailableHook,
        handler: authority.lease ? gatedHook : (handler as HookHandler<AvailableHook>),
        mode: opts.mode,
      };
      registeredHooks.push(hook);
      ledger.add({
        kind: "hook",
        key: mount,
        dispose: async () => {
          const i = registeredHooks.indexOf(hook);
          if (i >= 0) registeredHooks.splice(i, 1);
        },
      });
    },
  };
}
