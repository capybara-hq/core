import { WILDCARD } from "./ast.js";
import type { KernelRoute } from "./kernel-routes.js";

function segmentMatches(webSeg: string, kernelSeg: string): boolean {
  if (kernelSeg.startsWith(":")) return webSeg !== "";
  if (!webSeg.includes(WILDCARD)) return webSeg === kernelSeg;
  const re = new RegExp(
    `^${webSeg
      .split(WILDCARD)
      .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return re.test(kernelSeg);
}

function segmentKind(w: string): "unknown" | "partial" | "literal" {
  if (w === WILDCARD) return "unknown";
  if (w.includes(WILDCARD)) return "partial";
  return "literal";
}

function segmentScore(w: string, k: string): number {
  const kind = segmentKind(w);
  if (k.startsWith(":")) return kind === "unknown" ? 4 : 2;
  if (kind === "literal") return 4;
  if (kind === "partial") return 3;
  return 0;
}

function scoreRoute(ws: string[], trimmed: string[], ks: string[]): number | undefined {
  // A trailing unknown part (a query string built at runtime) may glue onto the last segment.
  const tryMatch = (segs: string[]) =>
    segs.length === ks.length && segs.every((s, i) => segmentMatches(s, ks[i] as string));
  // Equal literals and an unknown part for a param are sure; a literal for a param, or a partly
  // known segment, less so; an unknown part for a literal least (`/conversations/${id}` is
  // `:id`, not `groups`; `/conversations/groups${query}` is `groups`).
  const scoreOf = (segs: string[]) =>
    segs.reduce((n, w, i) => n + segmentScore(w, ks[i] as string), 0);
  const scores = [ws, trimmed].filter(tryMatch).map(scoreOf);
  return scores.length === 0 ? undefined : Math.max(...scores);
}

/** The kernel route a web call reaches, by method and path segments (the surest match wins). */
export function matchRoute(
  routes: readonly KernelRoute[],
  method: string,
  path: string,
): KernelRoute | undefined {
  const ws = path.split("/").filter((s) => s !== "");
  const trimmed = ws.map((s, i) =>
    i === ws.length - 1 && s.length > 1 && s.endsWith(WILDCARD) ? s.slice(0, -1) : s,
  );
  let best: KernelRoute | undefined;
  let bestScore = -1;
  for (const r of routes) {
    if (r.method !== method) continue;
    const ks = r.path.split("/").filter((s) => s !== "");
    const score = scoreRoute(ws, trimmed, ks);
    if (score !== undefined && score > bestScore) {
      best = r;
      bestScore = score;
    }
  }
  return best;
}
