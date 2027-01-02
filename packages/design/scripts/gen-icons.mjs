// Writes src/icons/paths.ts from lucide-static (ISC, src/icons/LICENSE.txt): the one line-icon set
// (24 grid; Icon draws it at stroke 1.5). The IconName union grows only here.
// Run: pnpm --filter @capybara-hq/design gen:icons
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(join(pkg, "package.json"));
const lucideDir = dirname(require.resolve("lucide-static/package.json"));
const { version } = JSON.parse(readFileSync(join(lucideDir, "package.json"), "utf8"));

/** The child elements of icons/<file>.svg as [tag, attrs] (Lucide's children are all self-closing). */
function readIcon(file) {
  const svg = readFileSync(join(lucideDir, "icons", `${file}.svg`), "utf8");
  const inner = svg.slice(svg.indexOf(">", svg.indexOf("<svg")) + 1, svg.lastIndexOf("</svg>"));
  return [...inner.matchAll(/<([a-z]+)\b([^>]*?)\/>/g)].map(([, tag, attrs]) => [
    tag,
    Object.fromEntries(
      [...attrs.matchAll(/([a-z][a-z0-9-]*)="([^"]*)"/g)].map(([, k, v]) => [k, v]),
    ),
  ]);
}

/** IconName -> Lucide icon file name. */
const ICONS = {
  plus: "plus",
  search: "search",
  "search-x": "search-x",
  home: "house",
  agent: "bot",
  skills: "sparkles",
  lightbulb: "lightbulb",
  terminal: "terminal",
  inbox: "inbox",
  connector: "plug",
  catalog: "library",
  channel: "message-square",
  evals: "flask-conical",
  admin: "shield",
  extension: "puzzle",
  settings: "settings",
  "chevron-down": "chevron-down",
  "chevron-right": "chevron-right",
  "chevron-left": "chevron-left",
  "chevron-up": "chevron-up",
  "chevrons-left": "chevrons-left",
  "chevrons-right": "chevrons-right",
  check: "check",
  x: "x",
  "more-horizontal": "ellipsis",
  "more-vertical": "ellipsis-vertical",
  spinner: "loader-circle",
  file: "file",
  "file-text": "file-text",
  "file-code": "file-code",
  image: "image",
  refresh: "refresh-cw",
  "external-link": "external-link",
  "arrow-up": "arrow-up",
  "arrow-down": "arrow-down",
  "arrow-up-down": "arrow-up-down",
  "circle-alert": "circle-alert",
  "triangle-alert": "triangle-alert",
  "circle-x": "circle-x",
  "circle-check": "circle-check",
  circle: "circle",
  pause: "pause",
  ban: "ban",
  diamond: "diamond",
  copy: "copy",
  download: "download",
  upload: "upload",
  paperclip: "paperclip",
  menu: "menu",
  "panel-left": "panel-left",
  chats: "messages-square",
  "log-out": "log-out",
  languages: "languages",
  sun: "sun",
  moon: "moon",
  user: "user",
  building: "building-2",
  empty: "circle-slash",
  "trending-up": "trending-up",
  "trending-down": "trending-down",
  square: "square",
  // Conversation page (UI refresh B).
  "panel-right": "panel-right",
  "maximize-2": "maximize-2",
  "minimize-2": "minimize-2",
  "square-pen": "square-pen",
  "trash-2": "trash-2",
  "list-checks": "list-checks",
  link: "link",
  share: "share-2",
  "zoom-in": "zoom-in",
  // The image viewer (§6.16.20).
  "zoom-out": "zoom-out",
  "corner-down-right": "corner-down-right",
  // The composer's prompt suggestion button (§6.16.2, state `suggestion`).
  "corner-down-left": "corner-down-left",
  // Sidebar v3 (web order).
  "chevrons-up-down": "chevrons-up-down",
  "arrow-up-right": "arrow-up-right",
  "arrow-left": "arrow-left",
  archive: "archive",
  filter: "list-filter",
  gauge: "gauge",
  store: "store",
  cpu: "cpu",
  sliders: "sliders-horizontal",
  // Role pass: the no-access state.
  lock: "lock",
  // The setup frame: a step waiting for someone else.
  clock: "clock",
  // Config forms: the Repeater's drag handle.
  "grip-vertical": "grip-vertical",
  // The composer toolbar's quick actions (§6.16.27).
  zap: "zap",
  // The composer's permission profiles (§6.16.3): request approval, approve for me, full access.
  hand: "hand",
  "shield-check": "shield-check",
  "lock-open": "lock-open",
  // A section's hint behind a tooltip (§6.16.17), and a client component's sound control.
  info: "info",
  volume: "volume-2",
  globe: "globe",
  // The composer's + menu (§6.16.30): Project files, a file of the device's project.
  folder: "folder",
  // The conversation sidebar marks a confirmed local process stop.
  power: "power",
  // V2 workspace shell, navigation, local devices and direct chat controls.
  "clock-3": "clock-3",
  blocks: "blocks",
  "folder-git-2": "folder-git-2",
  "monitor-smartphone": "monitor-smartphone",
  "circle-dashed": "circle-dashed",
  laptop: "laptop",
  "triangle-alert": "triangle-alert",
  pin: "pin",
  pencil: "pencil",
  "at-sign": "at-sign",
  users: "users",
};

const entries = Object.entries(ICONS).map(([name, file]) => {
  const n = readIcon(file);
  if (!Array.isArray(n) || n.length === 0) throw new Error(`lucide-static has no icon "${file}"`);
  return [name, n];
});

const out = join(pkg, "src/icons/paths.ts");
const body = [
  `// Generated by pnpm --filter @capybara-hq/design gen:icons from lucide-static@${version} (ISC); do not edit.`,
  "",
  "/** Every icon name, in the order gen-icons.mjs lists them. */",
  `export const ICON_NAMES = ${JSON.stringify(entries.map(([n]) => n))} as const;`,
  "",
  "export type IconName = (typeof ICON_NAMES)[number];",
  "",
  "/** One child element of a 24-grid icon: tag and attributes. */",
  "export type IconNode = readonly [tag: string, attrs: Readonly<Record<string, string>>];",
  "",
  "export const ICON_NODES: Record<IconName, readonly IconNode[]> = {",
  ...entries.map(([n, v]) => `${JSON.stringify(n)}: ${JSON.stringify(v)},`),
  "};",
  "",
].join("\n");
writeFileSync(out, body);
copyFileSync(join(lucideDir, "LICENSE"), join(pkg, "src/icons/LICENSE.txt"));
execFileSync("pnpm", ["exec", "biome", "format", "--write", out], { cwd: pkg, stdio: "inherit" });
console.log(`wrote ${entries.length} icons from lucide-static@${version}`);
