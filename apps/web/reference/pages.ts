import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = resolve(import.meta.dirname, "../../../docs/design/reference/src");

// Each screen has its own document so the viewport, fixed overlays and keyboard shortcuts
// work exactly as they do when the reference is opened manually.
export const PAGE_IDS = readdirSync(resolve(source, "pages"))
  .filter((name) => name.endsWith(".html"))
  .map((name) => name.slice(0, -5))
  .sort();

export function pageViewport(id: string) {
  return id.includes("-narrow") ? { width: 390, height: 844 } : { width: 1440, height: 900 };
}

// Discover blocks independently of both the file names and the acceptance lists. The
// existing page-header component predates the page namespace.
export function pageBlockIds() {
  const ids: string[] = [];
  for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".html")) continue;
    const html = readFileSync(resolve(source, file), "utf8");
    for (const [, id] of html.matchAll(/\bdata-ref-block\s*=\s*["'](page-[^"']+)["']/g)) {
      if (id && !(file === "page-header.html" && id.startsWith("page-header-"))) ids.push(id);
    }
  }
  return ids.sort();
}

export function pageOptions(id: string) {
  const viewport = pageViewport(id);
  const mobile = viewport.width === 390;
  return { viewport, isMobile: mobile, hasTouch: mobile };
}
