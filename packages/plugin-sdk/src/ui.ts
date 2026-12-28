import { EMBED_PROTOCOL, type EmbedChildMessage } from "./ui/types.js";

export * from "./ui/types.js";
export { validateUiView } from "./ui/validate-view.js";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const NAV_MAX = 2000;
const RESIZE_MAX = 10000;
const TOAST_MAX = 500;
// capybara:embed-nav-begin (this section is verbatim identical in packages/plugin-sdk/src/ui.ts and apps/web/src/lib/embed-bridge.ts, checked by a test)
// Control characters and backslash: browsers treat `/\host` as `//host`, and strip newlines / tabs
// inside a path
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what must be rejected
const NAV_BAD = /[\u0000-\u001f\u007f\\]/;
/**
 * Encoded `/`, `\` and control characters in the path part (any case): decoding them would change
 * the path structure.
 */
const NAV_BAD_ENCODED = /%(?:2f|5c|[01][0-9a-f]|7f)/i;

/**
 * In-site path: starts with a single `/`, has no `//` anywhere, no control characters or
 * backslashes; the path part has no `.` / `..` segments
 * (including `%2e` in any case), no encoded `/` (`%2f`), `\` (`%5c`) or control characters
 * (`%00`–`%1f`, `%7f`);
 * and after URL normalization it is exactly identical to the original and does not start with `//`:
 * normalization cannot turn it into another path,
 * so handing it to in-site routing cannot jump outside the site or to a parent directory.
 */
function isInSitePath(p: string): boolean {
  if (!p.startsWith("/") || p.includes("//") || NAV_BAD.test(p)) return false;
  const path = p.split(/[?#]/, 1)[0] ?? "";
  if (NAV_BAD_ENCODED.test(path)) return false;
  for (const seg of path.split("/")) {
    const s = seg.toLowerCase().replaceAll("%2e", ".");
    if (s === "." || s === "..") return false;
  }
  let u: URL;
  try {
    u = new URL(p, "http://x");
  } catch {
    return false;
  }
  return u.pathname + u.search + u.hash === p && !u.pathname.startsWith("//");
}
// capybara:embed-nav-end

/**
 * Parses a message sent by the iframe: returns it only when protocol, type and fields are all right
 * (a new object keeping only known fields), otherwise null.
 * The outer page must also first check that the message source is this iframe.
 */
export function parseEmbedChildMessage(m: unknown): EmbedChildMessage | null {
  if (!isObj(m) || m.protocol !== EMBED_PROTOCOL) return null;
  const protocol = EMBED_PROTOCOL;
  switch (m.type) {
    case "resize":
      return typeof m.height === "number" &&
        Number.isFinite(m.height) &&
        m.height >= 0 &&
        m.height <= RESIZE_MAX
        ? { protocol, type: "resize", height: m.height }
        : null;
    case "navigate": {
      const p = m.path;
      if (typeof p !== "string" || p.length > NAV_MAX) return null;
      if (!isInSitePath(p)) return null;
      return { protocol, type: "navigate", path: p };
    }
    case "toast":
      return typeof m.text === "string" && m.text !== "" && m.text.length <= TOAST_MAX
        ? { protocol, type: "toast", text: m.text }
        : null;
    case "panel-mode":
      return typeof m.full === "boolean" ? { protocol, type: "panel-mode", full: m.full } : null;
    case "token-expired":
      return Object.keys(m).length === 2 ? { protocol, type: "token-expired" } : null;
    default:
      return null;
  }
}
