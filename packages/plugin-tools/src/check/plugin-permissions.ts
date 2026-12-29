import { resolve as resolvePath } from "node:path";
import {
  type CtxCalls,
  type ToolRegistration,
  visitManifests,
} from "./plugin-permissions/manifest.js";
import { scanFile } from "./plugin-permissions/scan.js";
import {
  type Finding,
  isParseError,
  listSourceFiles,
  type ParsedFile,
  parseFile,
} from "./source.js";

export {
  DYNAMIC_PERMISSION_MARKER,
  findMarker,
  propName,
  unwrap,
} from "./plugin-permissions/ast.js";
export type { CtxCalls, ToolRegistration } from "./plugin-permissions/manifest.js";
export type { Finding };

/** The names in static silent-tool declarations, with the manifest location for warnings. */
export function silentToolDeclarations(f: ParsedFile): { name: string; line: number }[] {
  const out: { name: string; line: number }[] = [];
  visitManifests(f, (manifest, _decls, node) => {
    for (const name of manifest.silentTools) out.push({ name, line: f.lineOf(node.start) });
  });
  return out;
}

/**
 * Static AST check for plugin permissions: compares platform capability accesses in `setup(ctx)`
 * against the `defineExtension` manifest. Rules:
 * - perm-secrets: a secret operation is missing its write, raw-read, or reference declaration;
 * - perm-http: a key of ctx.http.registerRouter ("METHOD path") is not in permissions.http;
 * - perm-tools: the name in ctx.tools.register({ name }) is not in permissions.tools;
 * - perm-extension-point: direct extension point access was removed;
 * - perm-ui: the id of ctx.ui.view|action(id) is in neither permissions.ui.views nor
 *   permissions.ui.components, or the id of ctx.ui.query(id) is not in permissions.ui.components;
 * - perm-storage: ctx.storage is used while permissions.storage is not true;
 * - perm-hooks: the mount point of ctx.hooks.on(mount, …) is not in permissions.hooks (the mount
 *   point must be a string literal or a same-file const, like the names below), or the options are
 *   `{ mode: "policy" }` and the mount point is not in permissions.policyHooks;
 * - perm-setup-check: the id of ctx.setup.check(id, …) is not in permissions.setupChecks (a string
 *   literal or same-file const, like the names below);
 * - perm-models: ctx.models is used but permissions.models is not declared (the purposes it may use
 *   are checked at run time);
 * - perm-device-access: ctx.deviceAccess is used but permissions.deviceAccess is not declared (the
 *   services it may use are checked at run time);
 * - perm-triggers: ctx.triggers is used but permissions.triggers is not declared (the event types
 *   it may emit are checked at run time);
 * - perm-inbox: ctx.inbox is used but permissions.inbox is not `true`;
 * - perm-agents / perm-conversations / perm-people: ctx.agents, ctx.conversations or ctx.people is
 *   used but permissions.agents is not `{ read: true }`, permissions.conversations is not
 *   `{ subjects: true }` or permissions.people is not `{ read: true }`;
 * - capability-undeclared: ctx.kv, ctx.lock, ctx.bus, ctx.queue or ctx.outbox without its manifest flag;
 * - perm-reserved: platform access that cannot be confirmed (a destructured ctx, a computed member).
 * Route paths, tool names, capability refs and UI ids must be string literals or same-file consts;
 * dynamic forms report "Cannot statically confirm", exempted with
 * `// capybara:allow-dynamic-permission <reason>` (end of line or alone on the preceding line,
 * reason required).
 * The scanner follows context aliases and positional arguments to local functions. The
 * revocable-capability rule also follows named relative function imports and scans dispose.
 * Dynamic manifest values, reassignment and context carried inside objects require review and
 * runtime enforcement. The scan covers non-test source files in the given directories.
 */
export function checkPluginPermissions(pluginDirs: string[]): Finding[] {
  const findings: Finding[] = [];
  for (const dir of pluginDirs) {
    const sources = new Map<string, ParsedFile>();
    for (const { file, isTest } of listSourceFiles(dir)) {
      if (isTest) continue;
      const parsed = parseFile(file);
      if (isParseError(parsed)) findings.push(parsed);
      else sources.set(resolvePath(file), parsed);
    }
    for (const parsed of sources.values()) {
      findings.push(
        ...scanFile(parsed, undefined, undefined, (path) => sources.get(path)).sort(
          (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
        ),
      );
    }
  }
  return findings;
}

/**
 * Every `ctx.tools.register({ name })` of the non-test sources under `pluginDirs`, found by the
 * same scanner as {@link checkPluginPermissions} (so it follows ctx aliases and same-file helpers).
 * Unparseable files are skipped here; the permissions check reports them.
 */
export function findToolRegistrations(pluginDirs: string[]): ToolRegistration[] {
  const out: ToolRegistration[] = [];
  for (const dir of pluginDirs) {
    for (const { file, isTest } of listSourceFiles(dir)) {
      if (isTest) continue;
      const parsed = parseFile(file);
      if (isParseError(parsed)) continue;
      scanFile(parsed, (r) => out.push(r));
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/**
 * Which of `ctx.tools.register`, `ctx.ui.view|action|query` and `ctx.hooks.on` the non-test sources
 * under `pluginDir` call, found by the same scanner as {@link checkPluginPermissions}.
 */
export function findCtxCalls(pluginDir: string): CtxCalls {
  const out: CtxCalls = { tools: false, ui: false, hooks: false };
  for (const { file, isTest } of listSourceFiles(pluginDir)) {
    if (isTest) continue;
    const parsed = parseFile(file);
    if (isParseError(parsed)) continue;
    scanFile(parsed, undefined, (area, method) => {
      if (area === "tools" && method === "register") out.tools = true;
      else if (area === "ui" && ["view", "action", "query"].includes(method ?? "")) out.ui = true;
      else if (area === "hooks" && method === "on") out.hooks = true;
    });
  }
  return out;
}
