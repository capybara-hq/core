import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join, posix } from "node:path";
import {
  CLIENT_API_VERSION,
  CLIENT_ASSET_TYPES,
  CLIENT_LIMITS,
  type ClientRealm,
  clientCssProblem,
  type PluginClientSection,
  wrapClientCss,
} from "@capybara-hq/plugin-sdk";
import { init as lexerInit, parse as lexerParse } from "es-module-lexer";
import { type BuildFailure, build } from "esbuild";

/** What the browser bundle may import: the host provides these four (spec §4.2). */
export const CLIENT_EXTERNALS = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  "@capybara-hq/plugin-client",
] as const;

/**
 * A pack or check failure that belongs to a named rule (`client-size`, `client-undeclared`, …):
 * `capybara-plugin check` reports it under that rule instead of the generic `plugin-pack`.
 */
export class PackRuleError extends Error {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(message);
    this.name = "PackRuleError";
  }
}

/** Client sources of a plugin dir: `src/client.tsx` or `src/client.ts`, `client/styles/*.css`, `client/assets/**`. */
export function clientEntrySource(dir: string): string | undefined {
  for (const f of ["src/client.tsx", "src/client.ts"]) {
    if (existsSync(join(dir, f))) return join(dir, f);
  }
  return undefined;
}

async function filesUnder(root: string, base = root): Promise<string[]> {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const p = join(root, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p, base)));
    else if (e.isFile())
      out.push(
        p
          .slice(base.length + 1)
          .split("\\")
          .join("/"),
      );
    else throw new Error(`${p}: only regular files can be packed`);
  }
  return out.sort();
}

/** The CSS files (sorted) of `client/styles/`, as base names. */
export async function clientStyleNames(dir: string): Promise<string[]> {
  const root = join(dir, "client/styles");
  if (!existsSync(root)) return [];
  return (await readdir(root, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith(".css"))
    .map((e) => e.name)
    .sort();
}

/** Whether the plugin dir has any client code (entry, styles or assets). */
export async function hasClientSources(dir: string): Promise<boolean> {
  return (
    clientEntrySource(dir) !== undefined ||
    (await clientStyleNames(dir)).length > 0 ||
    (await filesUnder(join(dir, "client/assets"))).length > 0
  );
}

/**
 * CSS rule of the packer (spec §4.1): the SDK's `clientCssProblem`, which the kernel's import check
 * runs too, on the file as it will be stored (`wrapClientCss`), so a stylesheet that packs cleanly
 * imports cleanly. It refuses non-ASCII whitespace, zero-width
 * characters and U+FEFF, the URL-making functions (`image-set`, `cross-fade`, `src`, `image`,
 * `element`, `paint`), `@import`, any URL other than `../assets/<a file of client/assets>`, a
 * `data:` URL or a `#fragment` (escapes decoded, broken url tokens included), and a brace that
 * would end the layer early. `assets` are paths relative to `client/assets/`. The shared vectors
 * (packages/plugin-sdk/test/fixtures/client-css-vectors.json) run here too. Returns the problem
 * text, or undefined.
 */
export function cssRemoteProblem(css: string, assets: ReadonlySet<string>): string | undefined {
  return clientCssProblem(wrapClientCss(css), assets);
}

const sha384 = (data: Uint8Array) => `sha384-${createHash("sha384").update(data).digest("base64")}`;

/**
 * An asset path the kernel can look up by exact key: segments of `[A-Za-z0-9._-]` only (no `%`,
 * space, `?`, `#`, backslash or non-ASCII character), no `.` / `..` / empty segment, a file stem.
 */
export function assetPathProblem(rel: string): string | undefined {
  const segs = rel.split("/");
  if (rel.includes("%")) return "contains %; use plain characters";
  if (rel.includes("\\")) return "contains a backslash";
  if (segs.some((s) => s === "" || s === "." || s === "..")) {
    return "has an empty, . or .. segment";
  }
  if (!segs.every((s) => /^[A-Za-z0-9._-]+$/.test(s))) {
    return "may use only letters, digits, . _ - and / (no spaces, ?, # or non-ASCII characters)";
  }
  const name = segs[segs.length - 1] as string;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "has an empty file stem or no extension";
  const ext = name.slice(dot).toLowerCase();
  if (!Object.hasOwn(CLIENT_ASSET_TYPES, ext)) {
    return `has an unsupported type; allowed: ${Object.keys(CLIENT_ASSET_TYPES).join(" ")}`;
  }
  return undefined;
}

async function importIssues(code: string): Promise<string[]> {
  await lexerInit;
  const [imports] = lexerParse(code);
  const issues: string[] = [];
  for (const i of imports) {
    if (i.d === -2) continue; // import.meta
    if (i.n === undefined) {
      issues.push("a dynamic import with a non-literal specifier");
    } else if (!(CLIENT_EXTERNALS as readonly string[]).includes(i.n)) {
      issues.push(`imports "${i.n}", which the host does not provide`);
    }
  }
  return [...new Set(issues)];
}

const BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith("_")));

const SKIP = Symbol("capybara-skip");

/**
 * Specifiers the client bundle must never contain even when they resolve (a second React or the
 * SDK inside the bundle): `node:*`, `react-dom` subpaths (`react-dom/server`, `/client`), `react`
 * subpaths other than `react/jsx-runtime`, and every `@capybara-hq/*` but `@capybara-hq/plugin-client`.
 */
function forbiddenSpecifier(spec: string): string | undefined {
  const refuse = (why: string) => `import "${spec}" is not allowed: ${why}`;
  if (spec.startsWith("node:")) return `Node builtin "${spec}" is not available in the browser`;
  if (spec.startsWith("react-dom/")) return refuse("only react-dom itself is provided by the host");
  if (spec.startsWith("react/") && spec !== "react/jsx-runtime") {
    return refuse("only react and react/jsx-runtime are provided by the host");
  }
  if (spec.startsWith("@capybara-hq/") && spec !== "@capybara-hq/plugin-client") {
    return refuse("a client bundle may import only @capybara-hq/plugin-client");
  }
  return undefined;
}

const forbidden = (message: string) => new PackRuleError("client-import-forbidden", message);

/**
 * Builds a plugin's client code into `<stage>/package/dist/client/` and returns the client section
 * (null when the plugin has no client code):
 * - `src/client.tsx` / `src/client.ts` → `client.mjs` (esbuild, browser, ESM, es2022, minified; only
 *   {@link CLIENT_EXTERNALS} stay bare imports; Node builtins, unresolved packages and any other
 *   import are `client-import-forbidden`);
 * - `client/styles/*.css` (sorted) → `styles/<name>.css`, each wrapped in `@layer extensions { … }`
 *   (`client-css-remote` for `@import` and absolute `url()`);
 * - `client/assets/**` → `assets/**` (allowed types, plain paths);
 * - the sizes against `CLIENT_LIMITS` (`client-size`) and a sha384 of every written file.
 */
type PutClientFile = (rel: string, data: Buffer) => Promise<void>;
type SizeError = (what: string, bytes: number, limit: number) => PackRuleError;

function noBuiltinsPlugin() {
  return {
    name: "capybara-client-no-builtins",
    setup(b: Parameters<NonNullable<Parameters<typeof build>[0]["plugins"]>[number]["setup"]>[0]) {
      b.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData === SKIP) return undefined;
        const bad = forbiddenSpecifier(args.path);
        if (bad !== undefined) return { errors: [{ text: bad }] };
        // a bare builtin name (`events`, `buffer`) is allowed when an npm package of that
        // name resolves; `node:*` never is
        const top = args.path.split("/")[0] as string;
        if (!args.path.startsWith("node:") && BUILTINS.has(top)) {
          const r = await b.resolve(args.path, {
            resolveDir: args.resolveDir,
            importer: args.importer,
            kind: args.kind,
            pluginData: SKIP,
          });
          if (r.errors.length > 0) {
            return {
              errors: [{ text: `Node builtin "${args.path}" is not available in the browser` }],
            };
          }
        }
        return undefined;
      });
    },
  };
}

async function buildClientEntry(
  dir: string,
  entrySrc: string,
  outRoot: string,
  put: PutClientFile,
  tooBig: SizeError,
): Promise<string> {
  let result: Awaited<ReturnType<typeof build>>;
  try {
    result = await build({
      absWorkingDir: dir,
      entryPoints: [entrySrc],
      outfile: join(outRoot, "client.mjs"),
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      minify: true,
      jsx: "automatic",
      external: [...CLIENT_EXTERNALS],
      plugins: [noBuiltinsPlugin()],
      charset: "utf8",
      logLevel: "silent",
      legalComments: "none",
      metafile: true,
      write: false,
    });
  } catch (e) {
    const errors = (e as BuildFailure).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const texts = errors.map((x) => x.text);
      if (texts.every((t) => /Could not resolve|Node builtin|is not allowed/.test(t))) {
        throw forbidden(`client entry: ${texts.join("; ")}`);
      }
      throw new Error(`client entry: esbuild failed: ${texts.join("; ")}`);
    }
    throw e;
  }
  const out = result.outputFiles?.find((f) => f.path.endsWith("client.mjs"));
  if (out === undefined) throw new Error("client entry: esbuild produced no output");
  const code = Buffer.from(out.contents);
  const issues = await importIssues(code.toString("utf8"));
  if (issues.length > 0) throw forbidden(`client entry: ${issues.join("; ")}`);
  if (code.length > CLIENT_LIMITS.entryBytes) {
    throw tooBig("client entry", code.length, CLIENT_LIMITS.entryBytes);
  }
  await put("client.mjs", code);
  return "./dist/client/client.mjs";
}

async function buildClientStyles(
  dir: string,
  styleNames: string[],
  assetSet: ReadonlySet<string>,
  put: PutClientFile,
  tooBig: SizeError,
): Promise<string[]> {
  if (styleNames.length > CLIENT_LIMITS.styleFiles) {
    throw tooBig("client/styles file count", styleNames.length, CLIENT_LIMITS.styleFiles);
  }
  const styles: string[] = [];
  for (const name of styleNames) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.css$/.test(name)) {
      throw new Error(`client/styles/${name}: use letters, digits, . _ - in the file name`);
    }
    const css = await readFile(join(dir, "client/styles", name), "utf8");
    const problem = cssRemoteProblem(css, assetSet);
    if (problem !== undefined) {
      throw new PackRuleError("client-css-remote", `client/styles/${name}: ${problem}`);
    }
    const wrapped = Buffer.from(wrapClientCss(css));
    if (wrapped.length > CLIENT_LIMITS.styleBytes) {
      throw tooBig(`client/styles/${name}`, wrapped.length, CLIENT_LIMITS.styleBytes);
    }
    await put(`styles/${name}`, wrapped);
    styles.push(`./dist/client/styles/${name}`);
  }
  return styles;
}

async function buildClientAssets(
  dir: string,
  assetRels: string[],
  put: PutClientFile,
  tooBig: SizeError,
): Promise<string[]> {
  if (assetRels.length > CLIENT_LIMITS.assetFiles) {
    throw tooBig("client/assets file count", assetRels.length, CLIENT_LIMITS.assetFiles);
  }
  const assets: string[] = [];
  for (const rel of assetRels) {
    const problem = assetPathProblem(rel);
    if (problem !== undefined) throw new Error(`client/assets/${rel}: ${problem}`);
    const abs = join(dir, "client/assets", rel);
    const size = (await stat(abs)).size;
    if (size > CLIENT_LIMITS.assetBytes) {
      throw tooBig(`client/assets/${rel}`, size, CLIENT_LIMITS.assetBytes);
    }
    await put(posix.join("assets", rel), await readFile(abs));
    assets.push(`./dist/client/assets/${rel}`);
  }
  return assets;
}

export async function buildClient(
  dir: string,
  stage: string,
  realm?: ClientRealm,
): Promise<PluginClientSection | null> {
  const entrySrc = clientEntrySource(dir);
  const styleNames = await clientStyleNames(dir);
  const assetRels = await filesUnder(join(dir, "client/assets"));
  if (entrySrc === undefined && styleNames.length === 0 && assetRels.length === 0) return null;
  if (entrySrc === undefined && styleNames.length === 0) {
    throw new Error("client/assets has files but there is no entry or style file to use them");
  }

  const outRoot = join(stage, "package", "dist", "client");
  const written = new Map<string, Buffer>(); // "./dist/client/…" → bytes
  const put: PutClientFile = async (rel, data) => {
    const file = join(outRoot, rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    written.set(`./dist/client/${rel}`, data);
  };
  const tooBig: SizeError = (what, bytes, limit) =>
    new PackRuleError("client-size", `${what} is ${bytes} bytes; the limit is ${limit}`);

  const entry =
    entrySrc !== undefined
      ? await buildClientEntry(dir, entrySrc, outRoot, put, tooBig)
      : undefined;
  // the URLs a stylesheet may use: ../assets/<path> of a file of client/assets
  const styles = await buildClientStyles(dir, styleNames, new Set(assetRels), put, tooBig);
  const assets = await buildClientAssets(dir, assetRels, put, tooBig);

  let total = 0;
  for (const data of written.values()) total += data.length;
  if (total > CLIENT_LIMITS.totalBytes) {
    throw tooBig("the client section", total, CLIENT_LIMITS.totalBytes);
  }

  const integrity: Record<string, string> = {};
  for (const [path, data] of written) integrity[path] = sha384(data);
  return {
    ...(entry !== undefined && { entry }),
    ...(realm !== undefined && { realm }),
    ...(styles.length > 0 && { styles }),
    ...(assets.length > 0 && { assets }),
    integrity,
    apiVersion: CLIENT_API_VERSION,
  };
}
