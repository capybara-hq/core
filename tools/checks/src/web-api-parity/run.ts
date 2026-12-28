import { join, relative } from "node:path";
import { API } from "typescript/unstable/sync";
import type { Finding } from "../source.js";
import { ALLOW_FILE, type AllowEntry, WEB_API_PARITY_ALLOW } from "./allow.js";
import { compareShapes, type Mismatch } from "./compare.js";
import { type KernelRoute, readKernelRoutes } from "./kernel-routes.js";
import { matchRoute } from "./match.js";
import { Shaper } from "./shapes.js";
import { type WebCall, WebResolver } from "./web-calls.js";

export interface ParityOptions {
  /** The kernel's tsconfig and the source directory its controllers live in. */
  kernel: { tsconfig: string; src: string };
  /** The web app's tsconfig and the source directory its `apiFetch` calls live in. */
  web: { tsconfig: string; src: string };
  allow?: readonly AllowEntry[];
}

export interface ParityResult {
  findings: Finding[];
  /** Web calls compared with a kernel route. */
  compared: { route: string; file: string; line: number }[];
  /** Web calls not compared, with the reason. */
  uncovered: { file: string; line: number; reason: string }[];
  routes: KernelRoute[];
}

interface PendingMismatch {
  m: Mismatch;
  route: KernelRoute;
  call: WebCall;
}

const routeLocation = (r: KernelRoute) => `${relative(process.cwd(), r.file)}:${r.line}`;

function matchCallPaths(
  call: WebCall,
  method: string,
  paths: string[],
  routes: readonly KernelRoute[],
  findings: Finding[],
): KernelRoute[] {
  const matched: KernelRoute[] = [];
  for (const path of paths) {
    const route = matchRoute(routes, method, path);
    if (route === undefined) {
      findings.push({
        file: call.file,
        line: call.line,
        rule: "web-api-route-gone",
        message: `${method} ${path}: no kernel route matches this call`,
      });
    } else if (!matched.includes(route)) {
      matched.push(route);
    }
  }
  return matched;
}

function compareCallRoute(
  call: WebCall,
  route: KernelRoute,
  present: Set<number>,
  uncovered: ParityResult["uncovered"],
): Mismatch[] {
  const ms: Mismatch[] = [];
  if (!call.readsNothing) {
    if (route.response === undefined) {
      uncovered.push({
        file: call.file,
        line: call.line,
        reason: `${route.key}: the route writes its reply itself (@Res)`,
      });
    } else if (route.response.k === "any") {
      uncovered.push({
        file: call.file,
        line: call.line,
        reason: `${route.key}: the route's return type is \`any\` / \`unknown\``,
      });
    } else {
      ms.push(...compareShapes(route.response, call.response, true, present));
    }
  }
  if (call.body !== undefined && route.body !== undefined) {
    ms.push(...compareShapes(call.body, route.body, false));
  }
  return ms;
}

function collectPendingFindings(
  pending: readonly PendingMismatch[],
  present: ReadonlySet<number>,
  allow: readonly AllowEntry[],
  used: Set<AllowEntry>,
  findings: Finding[],
): void {
  const seen = new Set<string>();
  for (const { m, route, call } of pending) {
    // An optional field of a web type shared by several routes: fine while one of them returns it.
    if (m.optionalOf !== undefined && present.has(m.optionalOf)) continue;
    const key = `${route.key}|${m.rule}|${m.field}|${m.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const a = allow.find((e) => e.route === route.key && e.field === m.field && e.rule === m.rule);
    if (a) {
      used.add(a);
      continue;
    }
    findings.push({
      file: call.file,
      line: call.line,
      rule: m.rule,
      message: `${route.key} ${m.field === "" ? "(root)" : m.field}: ${m.message} (kernel: ${routeLocation(route)})`,
    });
  }
}

function collectStaleAllows(
  allow: readonly AllowEntry[],
  used: ReadonlySet<AllowEntry>,
  findings: Finding[],
): void {
  for (const a of allow) {
    if (used.has(a)) continue;
    findings.push({
      file: ALLOW_FILE,
      line: 1,
      rule: "web-api-allow-stale",
      message: `allow entry ${a.route} ${a.field} (${a.rule}) matches no finding: remove it`,
    });
  }
}

function compareAll(
  routes: KernelRoute[],
  calls: WebCall[],
  allow: readonly AllowEntry[],
): ParityResult {
  const findings: Finding[] = [];
  const compared: ParityResult["compared"] = [];
  const uncovered: ParityResult["uncovered"] = [];
  const used = new Set<AllowEntry>();
  const present = new Set<number>();
  const pending: PendingMismatch[] = [];
  for (const call of calls) {
    const paths = call.paths.filter((x) => x.startsWith("/api/"));
    if (paths.length === 0) {
      uncovered.push({ file: call.file, line: call.line, reason: "path not resolved statically" });
      continue;
    }
    if (call.method === undefined) {
      uncovered.push({
        file: call.file,
        line: call.line,
        reason: `${paths.join(" | ")}: method not resolved statically`,
      });
      continue;
    }
    for (const route of matchCallPaths(call, call.method, paths, routes, findings)) {
      compared.push({ route: route.key, file: call.file, line: call.line });
      for (const m of compareCallRoute(call, route, present, uncovered)) {
        pending.push({ m, route, call });
      }
    }
  }
  collectPendingFindings(pending, present, allow, used, findings);
  collectStaleAllows(allow, used, findings);
  return { findings, compared, uncovered, routes };
}

export function checkWebApiParity(opts: ParityOptions): ParityResult {
  const api = new API({ cwd: opts.web.src });
  try {
    const snap = api.updateSnapshot({ openProjects: [opts.kernel.tsconfig, opts.web.tsconfig] });
    const kernel = snap.getProject(opts.kernel.tsconfig);
    const web = snap.getProject(opts.web.tsconfig);
    if (kernel === undefined || web === undefined) {
      throw new Error(
        `web-api-parity: could not open ${opts.kernel.tsconfig} or ${opts.web.tsconfig}`,
      );
    }
    const routes = readKernelRoutes(kernel, new Shaper(kernel.checker), opts.kernel.src);
    const calls = new WebResolver(web, new Shaper(web.checker, true)).calls(opts.web.src);
    return compareAll(routes, calls, opts.allow ?? WEB_API_PARITY_ALLOW);
  } finally {
    api.close();
  }
}

/** The check on the repository: the kernel's controllers against the web app's `apiFetch` calls. */
export function checkWebApiParityRepo(root: string): Finding[] {
  return checkWebApiParity({
    kernel: {
      tsconfig: join(root, "packages/kernel/tsconfig.json"),
      src: join(root, "packages/kernel/src"),
    },
    web: { tsconfig: join(root, "apps/web/tsconfig.json"), src: join(root, "apps/web/src") },
  }).findings;
}
