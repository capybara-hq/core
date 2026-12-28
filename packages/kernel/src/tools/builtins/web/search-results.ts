import type { WebSearchResult } from "@capybara-hq/plugin-sdk";

/** Whether `host` is `domain` or one of its subdomains. */
const covers = (domain: string, host: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

/** One usable result, its URL normalized. */
export interface Entry {
  title: string;
  url: string;
  date?: string;
  snippet?: string;
}

export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * The provider's results the model may see (web tools spec §7.2): an absolute http(s) URL, a
 * non-empty title, each URL once, within the domain lists, at most `max`. The kernel filters even
 * when the provider honored the domain hints.
 */
function normalizeResult(
  r: WebSearchResult,
  allowed: readonly string[] | undefined,
  blocked: readonly string[] | undefined,
  seen: Set<string>,
): Entry | null {
  if (typeof r?.url !== "string" || typeof r.title !== "string") return null;
  const title = oneLine(r.title);
  if (title === "") return null;
  let u: URL;
  try {
    // no base: a relative URL throws
    u = new URL(r.url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "") return null;
  if (allowed !== undefined && !allowed.some((d) => covers(d, host))) return null;
  if (blocked?.some((d) => covers(d, host))) return null;
  if (seen.has(u.href)) return null;
  seen.add(u.href);
  const date =
    typeof r.publishedAt === "string" ? /^\d{4}-\d{2}-\d{2}/.exec(r.publishedAt.trim()) : null;
  const snippet = typeof r.snippet === "string" ? oneLine(r.snippet) : "";
  return {
    title,
    url: u.href,
    ...(date !== null && { date: date[0] }),
    ...(snippet !== "" && { snippet }),
  };
}

export function usable(
  results: readonly WebSearchResult[],
  allowed: readonly string[] | undefined,
  blocked: readonly string[] | undefined,
  max: number,
): Entry[] {
  const seen = new Set<string>();
  const out: Entry[] = [];
  for (const r of results) {
    if (out.length >= max) break;
    const entry = normalizeResult(r, allowed, blocked, seen);
    if (entry !== null) out.push(entry);
  }
  return out;
}
