import type { Me } from "../../session";
import { atLeast, type RouteEntry } from "./types";

/**
 * The route prefixes that are handed off in the native touch shell: a plugin's detail, enabling
 * and extension pages (management), organization settings, evals and runs, and the admin console
 * (mobile layout spec §15, decision 4). The plugins list and the channel pages are readable on
 * touch (workspace nav spec §5, decision 5); so are a plugin's package and extension pages for
 * members, who read them without configuration ({@link MEMBER_READABLE_ON_TOUCH}).
 */
export const DESKTOP_ONLY_PREFIXES = [
  "/plugins/[itemId]",
  "/plugins/extensions",
  "/capabilities/models",
  "/capabilities/web-tools",
  "/capabilities/context",
  "/capabilities/trigger-sources",
  "/capabilities/file-previews",
  "/settings",
  "/evals",
  "/trajectories",
  "/admin",
] as const;

const underPrefix = (pattern: string, prefix: string) =>
  pattern === prefix || pattern.startsWith(`${prefix}/`);

/**
 * The pages under {@link DESKTOP_ONLY_PREFIXES} a member reads (plugin package and extension
 * spec §1 "Members": read-only, no configuration): handed off in the native touch shell for org
 * admins alone. Enabling a plugin (`/plugins/[itemId]/enable`) uses the native handoff for every
 * role.
 */
export const MEMBER_READABLE_ON_TOUCH = [
  "/plugins/[itemId]",
  "/plugins/extensions",
  "/plugins/extensions/[name]",
  "/capabilities/file-previews",
] as const;

/** Flags the entries under {@link DESKTOP_ONLY_PREFIXES} with their touch-shell handoff rule. */
export function applyDesktopOnly(entries: readonly RouteEntry[]): readonly RouteEntry[] {
  const memberReadable: readonly string[] = MEMBER_READABLE_ON_TOUCH;
  return entries.map((entry) => {
    if (!DESKTOP_ONLY_PREFIXES.some((p) => underPrefix(entry.pattern, p))) return entry;
    const desktopOnly = memberReadable.includes(entry.pattern) ? ("orgAdmins" as const) : true;
    return { ...entry, desktopOnly };
  });
}

/** Whether the route is handed off in the native touch shell for this session (the shell's notice). */
export const desktopOnlyFor = (entry: RouteEntry, me: Me | null): boolean =>
  entry.desktopOnly === true || (entry.desktopOnly === "orgAdmins" && atLeast(me, "admin"));

/** The catch-all entry: a path no page serves. */
export const UNKNOWN_ROUTE = "/[...rest]";

type Seg = { kind: "static"; name: string } | { kind: "param" | "rest"; name: string };

const segsOf = (pattern: string): Seg[] =>
  pattern
    .split("/")
    .filter((s) => s !== "")
    .map((s): Seg => {
      const rest = /^\[\.\.\.(.+)\]$/.exec(s);
      if (rest?.[1] !== undefined) return { kind: "rest", name: rest[1] };
      const param = /^\[(.+)\]$/.exec(s);
      if (param?.[1] !== undefined) return { kind: "param", name: param[1] };
      return { kind: "static", name: s };
    });

const RANK = { static: 0, param: 1, rest: 2 } as const;

/** Static before dynamic before catch-all, segment by segment from the left. */
function moreSpecific(a: Seg[], b: Seg[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return x !== undefined;
    if (RANK[x.kind] !== RANK[y.kind]) return RANK[x.kind] < RANK[y.kind];
  }
  return false;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function paramsOf(segs: Seg[], parts: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i] as Seg;
    if (seg.kind === "rest") {
      if (i >= parts.length) return null;
      params[seg.name] = parts.slice(i).map(decode).join("/");
      return params;
    }
    const part = parts[i];
    if (part === undefined) return null;
    if (seg.kind === "static" && seg.name !== part) return null;
    if (seg.kind === "param") params[seg.name] = decode(part);
  }
  return segs.length === parts.length ? params : null;
}

/**
 * Matches `path` (with or without its query) against `routes`, as Next picks it: static segments
 * win over dynamic ones, and `[...rest]` matches last. `null` when no entry matches.
 */
export function matchRouteIn(
  path: string,
  routes: readonly RouteEntry[],
): { entry: RouteEntry; params: Record<string, string>; search: URLSearchParams } | null {
  const url = path.split("#")[0] ?? "";
  const qIndex = url.indexOf("?");
  const pathname = qIndex === -1 ? url : url.slice(0, qIndex);
  const query = qIndex === -1 ? "" : url.slice(qIndex + 1);
  const parts = pathname.split("/").filter((s) => s !== "");
  let best: { entry: RouteEntry; segs: Seg[]; params: Record<string, string> } | null = null;
  for (const entry of routes) {
    const segs = segsOf(entry.pattern);
    const params = paramsOf(segs, parts);
    if (params === null) continue;
    if (best === null || moreSpecific(segs, best.segs)) best = { entry, segs, params };
  }
  return best === null
    ? null
    : { entry: best.entry, params: best.params, search: new URLSearchParams(query) };
}
