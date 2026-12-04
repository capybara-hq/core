import { vi } from "vitest";

export type Call = { url: string; method: string; body: unknown; headers: Headers };

export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const noContent = () => new Response(null, { status: 204 });

/**
 * A kernel page by number (`Page<T>`, table pagination spec §2.3): every row on page 1 at size
 * 20 unless `extra` says otherwise; `extra` also carries a route's own fields (`limitDefaults`) and
 * a snapshot's `asOf` / `newer`.
 */
export const kernelPage = <T>(items: T[], extra: Record<string, unknown> = {}) => ({
  items,
  page: 1,
  size: 20,
  total: items.length,
  totalCapped: false,
  ...extra,
});

/** A member as a test writes one for the members table (`Member`), the directory's fields of it. */
type MemberLike = {
  account: { id: string; displayName: string; email?: string | null; avatarUrl?: string | null };
  role: string;
  /** The table's own field, left out of the directory. */
  joinedAt?: string;
  anonymous?: boolean;
};

/** The member directory (`GET …/members/directory`) of members written in the table's shape. */
export const memberDirectory = (members: MemberLike[]) => ({
  members: members.map((m) => ({
    accountId: m.account.id,
    displayName: m.account.displayName,
    email: m.account.email ?? null,
    avatarUrl: m.account.avatarUrl ?? null,
    role: m.role,
    anonymous: m.anonymous ?? false,
  })),
});

type Routes = Record<string, (call: Call) => Response | Promise<Response>>;
let lastRoutes: Routes = {};

/**
 * The routes of the latest {@link stubApi} call: a page test that stubs the browser can serve the
 * page's server reads from the same routes.
 */
export const lastStubRoutes = (): Routes => lastRoutes;

/** 按 `METHOD path` 路由的 fetch 桩（path 含查询串时先按全路径匹配，再按不含查询串的路径匹配）。 */
export function stubApi(routes: Routes): Call[] {
  lastRoutes = routes;
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const call = { url, method, body: init?.body, headers: new Headers(init?.headers) };
      calls.push(call);
      const handler = routes[`${method} ${url}`] ?? routes[`${method} ${url.split("?")[0]}`];
      if (!handler) throw new Error(`unexpected ${method} ${url}`);
      return handler(call);
    }),
  );
  return calls;
}

/** 请求体（JSON）。 */
export const bodyOf = (c: Call | undefined): unknown =>
  c?.body === undefined ? undefined : JSON.parse(String(c.body));
