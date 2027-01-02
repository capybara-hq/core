// The clickable references also work outside Playwright. Build their data module in memory
// from the same fixture and artwork as the design package, never from a second SVG bundle.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { tsImport } from "tsx/esm/api";

const design = new URL("../../../packages/design/", import.meta.url);
const require = createRequire(new URL("package.json", design));
const lucide = dirname(require.resolve("lucide-static/package.json"));

// Some reference icons have no design component yet. Use the pinned Lucide source for
// all of them, with the same file names and grid as packages/design/scripts/gen-icons.mjs.
const names = `bell inbox square-pen layout-dashboard layers clock-3 blocks search panel-left panel-right
chevron-right chevron-down plus ellipsis folder folder-git-2 settings monitor-smartphone arrow-up
pin archive check x git-branch plug shield terminal file-pen file-text house corner-down-left
pencil pause trash-2 folder-input external-link sun moon laptop message-square copy eye brain
triangle-alert send list-checks book-open users circle-dashed check-check paperclip at-sign`;

function icon(name) {
  const svg = readFileSync(join(lucide, "icons", `${name}.svg`), "utf8");
  return svg.slice(svg.indexOf(">", svg.indexOf("<svg")) + 1, svg.lastIndexOf("</svg>")).trim();
}

export async function pageAssets() {
  const source = (file) => tsImport(new URL(`src/${file}`, design).href, import.meta.url);
  const { PAGE_FIXTURE } = await source("fixtures/pages.ts");
  const { AVATAR_PRESETS } = await source("display/avatar-presets.ts");
  const { CAPYBARA_BITMAP, bitmapCells } = await source("display/logo.tsx");
  const avatars = Object.fromEntries(
    Object.entries(AVATAR_PRESETS).map(([key, { bitmap, palette, ground }]) => {
      const paths = Object.entries(palette)
        .map(
          ([cell, color]) =>
            `<path fill="var(--cb-${color})" d="${bitmapCells(bitmap, 1, 0, cell)}"/>`,
        )
        .join("");
      return [key, { ground, paths }];
    }),
  );
  const icons = Object.fromEntries(names.split(/\s+/).map((name) => [name, icon(name)]));
  const data = { fixture: PAGE_FIXTURE, icons, avatars, logo: bitmapCells(CAPYBARA_BITMAP, 1) };
  return Object.entries(data)
    .map(([key, value]) => `export const ${key} = ${JSON.stringify(value)};`)
    .join("\n");
}
