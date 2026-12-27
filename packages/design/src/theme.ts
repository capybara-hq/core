export { PAGE_BACKGROUND } from "./tokens";

export type Theme = "dark" | "light";

export const THEME_COOKIE = "cb-theme";

/**
 * The scheme the server renders from the `cb-theme` cookie: an absent or invalid value falls back
 * to dark (the server cannot see the system scheme; {@link SYSTEM_SCHEME_SCRIPT} corrects it
 * before the first paint).
 */
export function parseTheme(v: string | undefined): Theme {
  return v === "light" ? "light" : "dark";
}

/**
 * The scheme to draw: the visitor's choice (a valid `cb-theme` value), else the system's
 * (`prefers-color-scheme`) until they choose (#1226).
 */
export function schemeOf(cookie: string | undefined, prefersLight: boolean): Theme {
  if (cookie === "light" || cookie === "dark") return cookie;
  return prefersLight ? "light" : "dark";
}

/** {@link schemeOf} in the browser: the cookie value given, the system scheme read here. */
export function browserScheme(cookie: string | undefined): Theme {
  const light =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches;
  return schemeOf(cookie, light);
}

/**
 * The first visit's no-flash script (#1226): a classic inline script in the root layout's
 * `<head>` (before the first paint, with the request's CSP nonce). Without a choice in the
 * `cb-theme` cookie the server rendered dark; when the system prefers light it sets
 * `<html data-theme="light">` ({@link schemeOf}). It writes no cookie: the system decides until
 * the visitor picks (`applyTheme`). A fixed string: nothing of the request is interpolated.
 */
export const SYSTEM_SCHEME_SCRIPT =
  "(function(){try{" +
  "var m=document.cookie.match(/(?:^|;\\s*)cb-theme=([^;]*)/);" +
  "if(m&&(m[1]==='light'||m[1]==='dark'))return;" +
  "var w=window;if(typeof w.matchMedia!=='function')return;" +
  "if(w.matchMedia('(prefers-color-scheme: light)').matches)" +
  "document.documentElement.setAttribute('data-theme','light');" +
  "}catch(e){}})();";

/** Apply the scheme in one paint and persist it for the server-rendered first paint. */
export function applyTheme(t: Theme): void {
  const root = document.documentElement;
  if (root.dataset.theme !== t) {
    // Resolve all surfaces with transitions suppressed before restoring hover feedback.
    root.setAttribute("data-cb-switching-scheme", "");
    root.dataset.theme = t;
    void root.offsetWidth;
    root.removeAttribute("data-cb-switching-scheme");
  }
  // biome-ignore lint/suspicious/noDocumentCookie: 需同步写入，Cookie Store API 为异步且支持不全
  document.cookie = `${THEME_COOKIE}=${t}; max-age=31536000; path=/; samesite=lax`;
}
