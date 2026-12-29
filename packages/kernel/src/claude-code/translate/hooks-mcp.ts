import { CLAUDE_PLUGIN_FILE, componentPath, isObj, showName } from "../manifest.js";
import { mcpServerTemplates } from "../mcp.js";
import { item, type TranslationItem } from "../report.js";
import {
  HOOKS_FILE,
  MAX_HOOK_ITEMS,
  MCP_FILE,
  NOT_APPLICABLE_FILES,
  OTHER_HARNESS,
  type PathLimiter,
  type TranslateContext,
} from "./context.js";

type HookEventMap = Map<string, { types: Set<string>; path?: string }>;

function readHookEvents(
  map: unknown,
  path: string | undefined,
  events: HookEventMap,
  hookProblems: TranslationItem[],
): void {
  if (!isObj(map)) {
    hookProblems.push(
      item("hooks_not_run", "hook", showName(path ?? "hooks"), {
        ...(path !== undefined && { path }),
        detail: { problem: "the hooks configuration is not an object" },
      }),
    );
    return;
  }
  for (const [ev, matchers] of Object.entries(map)) {
    const e = events.get(ev) ?? { types: new Set<string>(), ...(path !== undefined && { path }) };
    events.set(ev, e);
    if (!Array.isArray(matchers)) continue;
    for (const mt of matchers.slice(0, 1000)) {
      if (!isObj(mt) || !Array.isArray(mt.hooks)) continue;
      for (const h of mt.hooks.slice(0, 1000)) {
        if (isObj(h) && typeof h.type === "string") e.types.add(showName(h.type));
      }
    }
  }
}

function readHooksFile(
  ctx: TranslateContext,
  path: string,
  events: HookEventMap,
  hookProblems: TranslationItem[],
): void {
  const data = ctx.files.get(path);
  if (data === undefined) {
    hookProblems.push(
      item("hooks_not_run", "hook", showName(path), {
        path,
        detail: { problem: "file not found" },
      }),
    );
    return;
  }
  const r = ctx.readJson(path, data);
  if ("problem" in r) {
    hookProblems.push(
      item("hooks_not_run", "hook", showName(path), { path, detail: { problem: r.problem } }),
    );
    return;
  }
  readHookEvents(isObj(r.value) ? r.value.hooks : undefined, path, events, hookProblems);
}

function processHookEntry(
  ctx: TranslateContext,
  h: unknown,
  where: string,
  hookLimit: PathLimiter,
  events: HookEventMap,
  hookProblems: TranslationItem[],
): void {
  if (isObj(h)) {
    if (!hookLimit.take(undefined)) return;
    readHookEvents(
      h,
      where === CLAUDE_PLUGIN_FILE ? CLAUDE_PLUGIN_FILE : undefined,
      events,
      hookProblems,
    );
    return;
  }
  const r = componentPath(h, `${where} hooks`);
  if (!hookLimit.take("rel" in r ? r.rel : `\0${String(h)}`)) return;
  if ("problem" in r) {
    ctx.wrongType("hooks", r.problem);
    return;
  }
  if (/\.(?:[cm]?js|[cm]?ts)$/.test(r.rel)) {
    ctx.add(item("hooks_module", "hook", showName(r.rel), { path: r.rel }));
    return;
  }
  readHooksFile(ctx, r.rel, events, hookProblems);
}

/** Hooks: never run (spec §8.3); one item per event with its handler types. */
export function reportHooks(ctx: TranslateContext): { sessionStart: boolean } {
  const events: HookEventMap = new Map();
  const hookProblems: TranslationItem[] = [];

  if (ctx.files.has(HOOKS_FILE)) readHooksFile(ctx, HOOKS_FILE, events, hookProblems);
  const hookLimit = ctx.limiter("hooks");
  for (const d of ctx.decls("hooks")) {
    const list = Array.isArray(d.value) ? d.value : [d.value];
    for (const h of list) {
      processHookEntry(ctx, h, d.where, hookLimit, events, hookProblems);
    }
  }
  hookLimit.done();

  const eventItems = [...events.entries()].map(([ev, e]) =>
    item("hooks_not_run", "hook", showName(ev), {
      ...(e.path !== undefined && { path: e.path }),
      detail: { handlers: [...e.types].sort().join(", ") },
    }),
  );
  ctx.add(...eventItems.slice(0, MAX_HOOK_ITEMS), ...hookProblems.slice(0, MAX_HOOK_ITEMS));
  const moreHooks =
    Math.max(0, eventItems.length - MAX_HOOK_ITEMS) +
    Math.max(0, hookProblems.length - MAX_HOOK_ITEMS);
  if (moreHooks > 0) ctx.add(item("hooks_not_run", "hook", "…", { detail: { more: moreHooks } }));
  const sessionStart = events.has("SessionStart");
  if (sessionStart) ctx.add(item("session_start_hook", "hook", "SessionStart"));
  return { sessionStart };
}

function takeMcpServers(
  ctx: TranslateContext,
  map: unknown,
  path: string | undefined,
  servers: Map<string, unknown>,
  serverPaths: Map<string, string>,
): void {
  if (!isObj(map)) {
    ctx.add(
      item("mcp_invalid", "mcpServer", showName(path ?? "mcpServers"), {
        ...(path !== undefined && { path }),
        detail: { reason: "not an object" },
      }),
    );
    return;
  }
  const inner = isObj(map.mcpServers) ? map.mcpServers : map;
  for (const [k, v] of Object.entries(inner)) {
    if (k === "__proto__") {
      ctx.add(
        item("mcp_invalid", "mcpServer", k, {
          ...(path !== undefined && { path }),
          detail: { reason: "the server name __proto__ is not allowed" },
        }),
      );
      continue;
    }
    if (servers.size >= 200 && !servers.has(k)) {
      ctx.add(
        item("mcp_invalid", "mcpServer", showName(k), {
          ...(path !== undefined && { path }),
          detail: { reason: "too many servers" },
        }),
      );
      continue;
    }
    servers.set(k, v);
    if (path !== undefined) serverPaths.set(k, path);
    else serverPaths.delete(k);
  }
}

function readMcpFile(
  ctx: TranslateContext,
  path: string,
  servers: Map<string, unknown>,
  serverPaths: Map<string, string>,
): void {
  const data = ctx.files.get(path);
  const r = data === undefined ? { problem: "file not found" } : ctx.readJson(path, data);
  if ("problem" in r) {
    ctx.add(
      item("mcp_invalid", "mcpServer", showName(path), { path, detail: { reason: r.problem } }),
    );
    return;
  }
  takeMcpServers(ctx, r.value, path, servers, serverPaths);
}

function processMcpEntry(
  ctx: TranslateContext,
  s: unknown,
  where: string,
  mcpLimit: PathLimiter,
  servers: Map<string, unknown>,
  serverPaths: Map<string, string>,
): void {
  if (!mcpLimit.take(isObj(s) ? undefined : `\0${String(s)}`)) return;
  if (isObj(s)) {
    takeMcpServers(
      ctx,
      s,
      where === CLAUDE_PLUGIN_FILE ? CLAUDE_PLUGIN_FILE : undefined,
      servers,
      serverPaths,
    );
    return;
  }
  if (typeof s === "string" && /^https:\/\//.test(s) && /\.(?:mcpb|dxt)$/.test(s)) {
    ctx.add(
      item("mcp_unsupported_transport", "mcpServer", showName(s), {
        detail: { transport: "mcpb" },
      }),
    );
    return;
  }
  const r = componentPath(s, `${where} mcpServers`);
  if ("problem" in r) {
    ctx.wrongType("mcpServers", r.problem);
    return;
  }
  if (/\.(?:mcpb|dxt)$/.test(r.rel)) {
    ctx.add(
      item("mcp_unsupported_transport", "mcpServer", showName(r.rel), {
        path: r.rel,
        detail: { transport: r.rel.endsWith(".dxt") ? "dxt" : "mcpb" },
      }),
    );
    return;
  }
  readMcpFile(ctx, r.rel, servers, serverPaths);
}

/** MCP servers: .mcp.json first, then each declaration; a later name replaces an earlier one. */
export function collectMcpServers(
  ctx: TranslateContext,
  pluginName: string,
  allowInsecureLoopback: boolean | undefined,
): ReturnType<typeof mcpServerTemplates> {
  // A Map: an untrusted "__proto__" key must never touch an object's prototype.
  const servers = new Map<string, unknown>();
  const serverPaths = new Map<string, string>();

  if (ctx.files.has(MCP_FILE)) readMcpFile(ctx, MCP_FILE, servers, serverPaths);
  const mcpLimit = ctx.limiter("mcpServers");
  for (const d of ctx.decls("mcpServers")) {
    const list = Array.isArray(d.value) ? d.value : [d.value];
    for (const s of list) {
      processMcpEntry(ctx, s, d.where, mcpLimit, servers, serverPaths);
    }
  }
  mcpLimit.done();
  const mcp = mcpServerTemplates(servers, pluginName, {
    paths: serverPaths,
    ...(allowInsecureLoopback === true && { allowInsecureLoopback: true }),
  });
  ctx.add(...mcp.items);
  return mcp;
}

/** Not applicable files and other harnesses' manifests. */
export function reportNotApplicableAndHarness(ctx: TranslateContext): void {
  for (const f of NOT_APPLICABLE_FILES) {
    const present = f.endsWith("/") ? ctx.dirExists(f.slice(0, -1)) : ctx.files.has(f);
    if (present) {
      ctx.add(item("not_applicable", "file", f.replace(/\/$/, ""), { path: f.replace(/\/$/, "") }));
    }
  }
  const harness = new Set<string>();
  for (const p of ctx.keys) {
    const top = p.split("/")[0] as string;
    if (
      p.includes("/") &&
      /^\.[^/]+-plugin$/.test(top) &&
      top !== ".claude-plugin" &&
      top !== ".capybara-plugin"
    ) {
      harness.add(top);
    }
  }
  for (const f of OTHER_HARNESS) {
    if (f.endsWith("/") ? ctx.dirExists(f.slice(0, -1)) : ctx.files.has(f)) {
      harness.add(f.replace(/\/$/, ""));
    }
  }
  for (const h of harness) ctx.add(item("other_harness", "file", h, { path: h }));
}
