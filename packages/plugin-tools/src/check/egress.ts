import { existsSync } from "node:fs";
import { SourceMap } from "node:module";
import { extname, join, resolve } from "node:path";
import { build, type Loader, transform } from "esbuild";
import { parseSync } from "oxc-parser";
import { serverBuildOptions } from "../pack/pack.js";
import {
  collectImports,
  type Finding,
  isParseError,
  type ParsedFile,
  parseFile,
  walk,
} from "./source.js";

const NODE_TRANSPORTS = new Set([
  "child_process",
  "cluster",
  "dgram",
  "dns",
  "http",
  "http2",
  "https",
  "net",
  "tls",
]);
const PACKAGE_TRANSPORTS = new Set([
  "@anthropic-ai/sdk",
  "@google/genai",
  "@larksuiteoapi/node-sdk",
  "@slack/socket-mode",
  "@slack/web-api",
  "axios",
  "cross-fetch",
  "cross-spawn",
  "execa",
  "got",
  "googleapis",
  "isomorphic-ws",
  "ky",
  "node-fetch",
  "openai",
  "shelljs",
  "socket.io-client",
  "undici",
  "websocket",
  "ws",
]);

const GLOBALS = ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"];
const EXPRESSIONS = GLOBALS.flatMap((name) => [name, `globalThis.${name}`, `global.${name}`]);
const GLOBAL_MARKERS = new Map(
  EXPRESSIONS.map((expr, i) => [`__capybara_raw_egress_${i}__`, expr]),
);
const DEFINES = Object.fromEntries([...GLOBAL_MARKERS].map(([marker, expr]) => [expr, marker]));
const HAS_GLOBAL_NAME = /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\b/;
const LOADERS: Readonly<Record<string, Loader>> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

function forbiddenModule(spec: string): string | undefined {
  const ref = spec.replace(/^node:/, "").split("/");
  const first = ref[0];
  if (!first) return undefined;
  if (NODE_TRANSPORTS.has(first)) return `node:${first}`;
  const pkg = first.startsWith("@") && ref[1] ? `${first}/${ref[1]}` : first;
  if (PACKAGE_TRANSPORTS.has(pkg) || pkg.startsWith("@aws-sdk/client-")) return pkg;
  return undefined;
}

/** A real dependency path also identifies packages installed under an npm alias. */
function resolvedPackage(path: string): string {
  const normalized = `/${path.replaceAll("\\", "/")}`;
  const boundary = normalized.lastIndexOf("/node_modules/");
  if (boundary < 0) return path;
  return normalized.slice(boundary + "/node_modules/".length);
}

function finding(file: string, line: number, what: string): Finding {
  return {
    file,
    line,
    rule: "extension-raw-egress",
    message: `\`${what}\` can bypass ctx.net. Use a brokered transport or declare permissions.fullAccess.rawEgress with its reviewed purpose.`,
  };
}

/** esbuild substitutes only unbound references, including bare references passed as callbacks. */
async function globalFindings(parsed: ParsedFile, loader: Loader): Promise<Finding[]> {
  if (!HAS_GLOBAL_NAME.test(parsed.source)) return [];
  const result = await transform(parsed.source, {
    loader,
    sourcefile: parsed.file,
    sourcemap: "external",
    define: DEFINES,
    treeShaking: false,
    logLevel: "silent",
  });
  const sourceMap = new SourceMap(JSON.parse(result.map));
  const program = parseSync("egress.js", result.code).program;
  const findings: Finding[] = [];
  walk(program, (node) => {
    if (node.type !== "Identifier") return;
    const expression = GLOBAL_MARKERS.get(String(node.name));
    if (!expression) return;
    const lines = result.code.slice(0, node.start).split("\n");
    const entry = sourceMap.findEntry(lines.length - 1, lines.at(-1)?.length ?? 0);
    if ("originalLine" in entry)
      findings.push(finding(parsed.file, entry.originalLine + 1, expression));
  });
  return findings;
}

/** Read the packer's actual server inputs, including bundles of installed dependencies. */
async function scanServerBundle(dir: string): Promise<Finding[]> {
  const { metafile } = await build({ ...serverBuildOptions(dir), write: false });
  if (!metafile) throw new Error("esbuild returned no server input graph");
  const findings: Finding[] = [];
  for (const [input, meta] of Object.entries(metafile.inputs)) {
    const loader = LOADERS[extname(input)];
    if (!loader) continue;
    const parsed = parseFile(resolve(dir, input));
    if (isParseError(parsed)) {
      findings.push(parsed);
      continue;
    }
    const imports = collectImports(parsed.program);
    for (const dep of meta.imports) {
      const spec = dep.original ?? dep.path;
      const what = forbiddenModule(spec) ?? forbiddenModule(resolvedPackage(dep.path));
      if (!what) continue;
      const source = imports.find((ref) => ref.spec === spec);
      findings.push(finding(parsed.file, source ? parsed.lineOf(source.start) : 1, what));
    }
    findings.push(...(await globalFindings(parsed, loader)));
  }
  // Several runtime uses can share a source line (e.g. a bundled CommonJS dependency).
  return [...new Map(findings.map((f) => [JSON.stringify(f), f])).values()];
}

export async function checkPluginEgress(pluginDirs: readonly string[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const pluginDir of pluginDirs) {
    const dir = resolve(pluginDir);
    const entry = join(dir, "src/index.ts");
    if (!existsSync(entry)) continue;
    try {
      findings.push(...(await scanServerBundle(dir)));
    } catch (error) {
      findings.push({
        file: entry,
        line: 1,
        rule: "extension-egress-bundle",
        message: `Cannot inspect server egress: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return findings;
}
