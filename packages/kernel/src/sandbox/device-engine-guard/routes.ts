import { DEVICE_ENGINE_API } from "./engine-wire.js";
import { refuse } from "./reasons.js";

/**
 * The guard's own copy of the §2.5 path allowlist (spec 2026-12-19 §2.5): the guard does not rely
 * on HAProxy alone. A business request is forwarded only if its method and path match a row, and
 * its query has only the row's keys. The guard parses and checks every body itself: the create
 * body's field allowlist (`create-body.ts`) is its own, with HAProxy's regexes a second layer.
 */
export type RouteKind =
  | "plain"
  | "container-create"
  | "network-create"
  | "volume-create"
  | "egress-remove"
  | "exec-create"
  | "exec-start"
  | "image-pull";

interface Row {
  method: "GET" | "POST" | "DELETE";
  path: RegExp;
  kind: RouteKind;
  /** Optional query keys. */
  keys?: readonly string[];
  /** Required query keys and their values. */
  required?: Readonly<Record<string, RegExp>>;
}

const CAP = "cap-[A-Za-z0-9_.-]+";
const EXEC_ID = "[A-Za-z0-9]+";
const IMAGE = "[A-Za-z0-9][A-Za-z0-9_./:@-]*";
/** A full container Id: never a prefix, so it names exactly one container for its lifetime. */
export const CONTAINER_ID = /^[0-9a-f]{64}$/;
export const CAP_NAME = new RegExp(`^${CAP}$`);

const ROWS: readonly Row[] = [
  { method: "GET", path: /^\/version$/, kind: "plain" },
  {
    method: "POST",
    path: /^\/containers\/create$/,
    kind: "container-create",
    required: { name: CAP_NAME },
  },
  { method: "GET", path: new RegExp(`^/containers/${CAP}/json$`), kind: "plain" },
  {
    method: "POST",
    path: new RegExp(`^/containers/${CAP}/(start|pause|unpause)$`),
    kind: "plain",
  },
  {
    method: "POST",
    path: new RegExp(`^/containers/${CAP}/(stop|restart)$`),
    kind: "plain",
    keys: ["t"],
  },
  {
    method: "POST",
    path: new RegExp(`^/containers/${CAP}/kill$`),
    kind: "plain",
    keys: ["signal"],
  },
  {
    method: "DELETE",
    path: new RegExp(`^/containers/${CAP}$`),
    kind: "plain",
    keys: ["force", "v"],
  },
  {
    // An egress proxy removed by its inspected Id (C4b, review M1): a stale holder can never
    // remove a newer holder's proxy under the same name. The guard inspects the Id first.
    method: "DELETE",
    path: /^\/containers\/[0-9a-f]{64}$/,
    kind: "egress-remove",
    keys: ["force", "v"],
  },
  { method: "POST", path: new RegExp(`^/containers/${CAP}/exec$`), kind: "exec-create" },
  { method: "POST", path: new RegExp(`^/exec/${EXEC_ID}/start$`), kind: "exec-start" },
  { method: "GET", path: new RegExp(`^/exec/${EXEC_ID}/json$`), kind: "plain" },
  { method: "POST", path: /^\/volumes\/create$/, kind: "volume-create" },
  { method: "GET", path: new RegExp(`^/volumes/${CAP}$`), kind: "plain" },
  { method: "DELETE", path: new RegExp(`^/volumes/${CAP}$`), kind: "plain", keys: ["force"] },
  { method: "POST", path: /^\/networks\/create$/, kind: "network-create" },
  { method: "GET", path: new RegExp(`^/networks/${CAP}$`), kind: "plain" },
  { method: "DELETE", path: new RegExp(`^/networks/${CAP}$`), kind: "plain" },
  { method: "GET", path: new RegExp(`^/images/${IMAGE}/json$`), kind: "plain" },
  {
    method: "POST",
    path: /^\/images\/create$/,
    kind: "image-pull",
    required: { fromImage: new RegExp(`^${IMAGE}$`) },
  },
];

const SEGMENT = /^[A-Za-z0-9._:@-]+$/;
/** A query pair: a plain key and a value with no escape, separator or `+`. */
const PAIR = /^([A-Za-z0-9_]+)=([A-Za-z0-9_.:/@-]*)$/;

/** The query as unique plain pairs; `%`, `;`, `+`, empty pairs and duplicate keys refuse. */
export function parseQuery(query: string | undefined): Map<string, string> {
  const pairs = new Map<string, string>();
  if (query === undefined) return pairs;
  for (const pair of query.split("&")) {
    const match = PAIR.exec(pair);
    if (!match) refuse("request_refused");
    const [, key = "", value = ""] = match;
    if (pairs.has(key)) refuse("request_refused");
    pairs.set(key, value);
  }
  return pairs;
}

/** The route of a business request; anything off the allowlist refuses `request_refused`. */
export function matchRoute(
  method: string,
  url: string,
): { kind: RouteKind; path: string; query: ReadonlyMap<string, string> } {
  const at = url.indexOf("?");
  const path = at < 0 ? url : url.slice(0, at);
  const query = at < 0 ? undefined : url.slice(at + 1);
  if (!path.startsWith(`${DEVICE_ENGINE_API}/`)) refuse("request_refused");
  const rest = path.slice(DEVICE_ENGINE_API.length);
  const segments = rest.slice(1).split("/");
  if (segments.some((s) => !SEGMENT.test(s) || s === "." || s === "..")) refuse("request_refused");
  const row = ROWS.find((r) => r.method === method && r.path.test(rest));
  if (!row) refuse("request_refused");
  const pairs = parseQuery(query);
  const required = row.required ?? {};
  for (const [key, pattern] of Object.entries(required)) {
    const value = pairs.get(key);
    if (value === undefined || !pattern.test(value)) refuse("request_refused");
  }
  // Own keys only: `in` would also see `constructor`, `__proto__` and the rest of the prototype.
  for (const key of pairs.keys())
    if (!Object.hasOwn(required, key) && !row.keys?.includes(key)) refuse("request_refused");
  return { kind: row.kind, path, query: pairs };
}
