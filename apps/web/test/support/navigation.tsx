/**
 * `src/i18n/navigation` 的测试替身：页面测试里 `vi.mock("../src/i18n/navigation", () => import("./support/navigation"))`，
 * 再从本模块取 `router` 断言跳转。
 */
import type { ReactNode } from "react";
import { vi } from "vitest";

export const router = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
  forward: vi.fn(),
};

export const pathname = { current: "/" };

export const usePathname = () => pathname.current;
/**
 * The router's search params as Next 16 keeps them: they follow `history.replaceState` /
 * `pushState` and Back, except a write whose state carries Next's own marker (`__NA` / `_N`),
 * which Next leaves alone (so passing `window.history.state` through does not reach
 * `useSearchParams`). A test changes the address with `window.history.replaceState(null, …)`.
 */
const routerSearch = { current: window.location.search };
type Patched = History["replaceState"] & { capRouterSync?: true };
if (!(window.history.replaceState as Patched).capRouterSync) {
  const follow =
    (write: History["replaceState"]): Patched =>
    (data, unused, url) => {
      write(data, unused, url);
      const marked = data as { __NA?: unknown; _N?: unknown } | null | undefined;
      if (!(marked?.__NA || marked?._N)) routerSearch.current = window.location.search;
    };
  const replace = follow(window.history.replaceState.bind(window.history));
  replace.capRouterSync = true;
  window.history.replaceState = replace;
  window.history.pushState = follow(window.history.pushState.bind(window.history));
  window.addEventListener("popstate", () => {
    routerSearch.current = window.location.search;
  });
}
export const useSearchParams = () => new URLSearchParams(routerSearch.current);
export const useRouter = () => router;
export const redirect = vi.fn();
export const getPathname = vi.fn();

export function Link({
  href,
  children,
  locale: _locale,
  replace,
  ...rest
}: {
  href: string;
  children?: ReactNode;
  locale?: string;
  replace?: boolean;
  [k: string]: unknown;
}) {
  // next/link's `replace` is no DOM attribute: a test reads it as `data-replace`
  return (
    <a href={href} {...(replace ? { "data-replace": "true" } : {})} {...rest}>
      {children}
    </a>
  );
}

export function resetNavigation(path = "/") {
  pathname.current = path;
  // a list-detail item or an open span lives in the hash: a test must not inherit the last one
  if (typeof window !== "undefined" && window.location.hash !== "") {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  for (const fn of Object.values(router)) fn.mockReset();
}
