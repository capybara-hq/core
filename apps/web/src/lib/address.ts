/**
 * Writing the address without a navigation (#1402). Next 16 patches `history.replaceState` /
 * `pushState`: a write with a `null` state gets Next's own history state copied over it, and the
 * router moves `useSearchParams()` / `usePathname()` to the new address, keeping the page tree (no
 * remount, nothing fetched). A write whose state carries Next's marker (`__NA`, which
 * `window.history.state` holds on an App Router page) is left alone, so the router would keep the
 * old address. Every address write in the web app goes through these two functions (check rule
 * `web-ui-history-write`). Call them in an event handler or an effect, never during render
 * (web-ssr-location).
 */

/** Replaces the current history entry's address (path, search and hash: `url` as written). */
export function replaceAddress(url: string): void {
  window.history.replaceState(null, "", url);
}

/** Adds a history entry with the address `url` (Back returns to the current one). */
export function pushAddress(url: string): void {
  window.history.pushState(null, "", url);
}
