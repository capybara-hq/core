import type { ToolCallContext, ToolWatcher } from "@capybara-hq/plugin-sdk";
import { extensionToolKey, SILENT_TOOL_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import type { ExtensionHost } from "../../extensions/host.js";
import { registrationKeys } from "../../extensions/inflight.js";
import { SupersededBeforeAdmission } from "../../extensions/isolated/rpc-frame.js";
import { callScopeOf, endCall, markCallLive } from "../call-scope.js";
import { bindHostCall } from "../host-call.js";
import { specHash } from "./helpers.js";
import type {
  BuiltinCallContext,
  BuiltinHandler,
  BuiltinResult,
  RegistryDeps,
  ResolvedTool,
} from "./types.js";

/**
 * Why `handler` refused a plugin tool's silent call of `silentGeneration`: its instance changed
 * (`reloaded`), its grant no longer serves silent use (`revoked`), or the lease cannot be
 * confirmed now (`unconfirmed`); undefined when the tool is not loaded on this replica.
 */
export function silentRefusal(
  host: Pick<ExtensionHost, "tools">,
  source: ResolvedTool["source"],
  silentGeneration: number,
): "reloaded" | "revoked" | "unconfirmed" | undefined {
  if (source.kind !== "plugin") return undefined;
  const t = host.tools().find((x) => x.plugin === source.plugin && x.spec.name === source.name);
  if (!t) return undefined;
  return t.generation !== silentGeneration ? "reloaded" : t.silentRefusal();
}

/**
 * The handler of a builtin / extension tool (for the execution pipeline); connector tools run
 * through the connector and return undefined. Also undefined when the extension was unloaded and so
 * on. Extension tools resolve the current instance live and call through the instance's in-flight
 * tracker (C17): on revocation it drains first and aborts at the limit, ending with
 * `ExtensionUnloadedError` (the pipeline turns it into an English error result for the model);
 * a revoked `permissions.tools:<name>` key aborts only this tool's calls, with
 * `RegistrationWithdrawnError` (plan task 1.5c).
 */
export function resolveHandler(
  deps: Pick<RegistryDeps, "builtinTools" | "host" | "switches" | "effective">,
  source: ResolvedTool["source"],
  silentGeneration?: number,
): BuiltinHandler | undefined {
  if (source.kind === "builtin") {
    return deps.builtinTools.list().find((b) => b.spec.name === source.name)?.run;
  }
  if (source.kind === "plugin") {
    const t = deps.host
      .tools()
      .find((x) => x.plugin === source.plugin && x.spec.name === source.name);
    if (!t) return undefined;
    if (
      silentGeneration !== undefined &&
      (t.generation !== silentGeneration || !t.silent(t.spec.name))
    )
      return undefined;
    const silent =
      silentGeneration === undefined
        ? undefined
        : {
            key: `${SILENT_TOOL_KEY_PREFIX}${t.spec.name}`,
            generation: silentGeneration,
            isCurrent: t.isCurrent,
          };
    return (input, ctx) =>
      runPluginTool(deps, t, ctx, silent === undefined && !ctx.resume, (tool, call) =>
        silent === undefined ? tool.handler(input, call) : tool.handler(input, call, silent),
      );
  }
  return undefined;
}

/**
 * The watcher an extension tool registered for watched waits (`InputRequired.watch`), called
 * through the instance's in-flight tracker like its handler; undefined for builtin and
 * connector tools, a tool registered without one, or an extension not loaded on this replica.
 */
export function resolveWatcher(
  host: Pick<ExtensionHost, "tools">,
  source: ResolvedTool["source"],
): ToolWatcher | undefined {
  if (source.kind !== "plugin") return undefined;
  const t = host.tools().find((x) => x.plugin === source.plugin && x.spec.name === source.name);
  const watch = t?.watch;
  if (t === undefined || watch === undefined) return undefined;
  return (ctx) =>
    t.inflight.run(
      ctx.signal,
      (signal) => whileLive({ ...ctx, signal }, (call) => watch(call)),
      registrationKeys.tool(t.spec.name),
    );
}

/** Silent authorizations and resumed rounds belong to the original generation. */
async function runPluginTool(
  deps: Pick<RegistryDeps, "host" | "switches" | "effective">,
  tool: ReturnType<ExtensionHost["tools"]>[number],
  ctx: BuiltinCallContext,
  movable: boolean,
  run: (
    tool: ReturnType<ExtensionHost["tools"]>[number],
    call: BuiltinCallContext,
  ) => Promise<BuiltinResult>,
): Promise<BuiltinResult> {
  const invoke = (selected: typeof tool, context: BuiltinCallContext) =>
    selected.inflight.run(
      context.signal,
      (signal) =>
        whileLive({ ...context, signal }, (call) => {
          bindHostCall(
            call,
            selected.plugin,
            extensionToolKey(selected.plugin, selected.spec.name),
          );
          return run(selected, call);
        }),
      registrationKeys.tool(selected.spec.name),
    );
  const deadline = callScopeOf(ctx)?.facts?.deadlineAt;
  try {
    if (movable && tool.inflight.installGate)
      await tool.inflight.installGate.wait(ctx.signal, deadline);
    return await invoke(tool, ctx);
  } catch (error) {
    if (!movable || !(error instanceof SupersededBeforeAdmission)) throw error;
    const next = deps.host
      .tools()
      .find((t) => t.plugin === tool.plugin && t.spec.name === tool.spec.name);
    if (
      !next ||
      !tool.inflight.canRebind(error, next.inflight, ctx.signal) ||
      specHash(next.spec) !== specHash(tool.spec) ||
      !(await deps.host.enabledPlugins(ctx.orgId)).has(tool.plugin) ||
      (await deps.switches.offKeys(ctx.orgId)).has(extensionToolKey(tool.plugin, tool.spec.name))
    )
      throw error;
    const effective = await deps.effective.get(ctx.orgId, tool.plugin);
    if (
      !effective.ok ||
      !next.isCurrent(next.generation) ||
      !tool.inflight.canRebind(error, next.inflight, ctx.signal) ||
      (deadline !== undefined && performance.now() >= deadline)
    )
      throw error;
    return invoke(next, { ...ctx, config: effective.config });
  }
}

/**
 * Runs an extension's handler (or watcher) with `call` live ({@link markCallLive}): the very
 * object the extension receives, until the handler settles or the kernel gives up on it (its
 * signal aborts, as on a timeout or a stop).
 */
async function whileLive<C extends ToolCallContext, T>(
  call: C,
  fn: (call: C) => Promise<T>,
): Promise<T> {
  markCallLive(call);
  const end = () => endCall(call);
  call.signal.addEventListener("abort", end, { once: true });
  try {
    return await fn(call);
  } finally {
    call.signal.removeEventListener("abort", end);
    endCall(call);
  }
}
