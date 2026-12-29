import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { pack as tarPack } from "tar-stream";

/** Fixed mtime used by npm pack so identical inputs produce byte-identical tarballs. */
const FIXED_MTIME = new Date("1985-10-26T08:15:00Z");

export async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else if (e.isFile()) out.push(relative(base, p).split("\\").join("/"));
    else throw new Error(`${p}: only regular files can be packed`);
  }
  return out;
}

/**
 * The gzip header's OS byte (RFC 1952 offset 9). zlib fills it from the host it was built for (0x13
 * on macOS, 0x03 on Unix, 0x0a on Windows), the only byte of the pack that depended on the host: it
 * is pinned to Unix so the same source and lockfile give the same tgz on every platform. Readers
 * ignore it.
 */
const GZIP_OS_BYTE = 9;
const GZIP_OS_UNIX = 0x03;

/**
 * Gzips the tar: entries sorted by path, `package/` prefix, 0644, fixed mtime, no owner; the gzip
 * header has mtime 0 and the Unix OS byte ({@link GZIP_OS_UNIX}).
 */
export async function makeTgz(files: Map<string, Buffer>): Promise<Buffer> {
  const p = tarPack();
  const chunks: Buffer[] = [];
  const collected = (async () => {
    for await (const c of p) chunks.push(c as Buffer);
  })();
  for (const path of [...files.keys()].sort()) {
    const data = files.get(path) as Buffer;
    await new Promise<void>((res, rej) => {
      p.entry(
        {
          name: `package/${path}`,
          size: data.length,
          mode: 0o644,
          mtime: FIXED_MTIME,
          uid: 0,
          gid: 0,
          uname: "",
          gname: "",
          type: "file",
        },
        data,
        (err) => (err ? rej(err) : res()),
      );
    });
  }
  p.finalize();
  await collected;
  const gz = await promisify(gzip)(Buffer.concat(chunks), { level: 9 });
  gz[GZIP_OS_BYTE] = GZIP_OS_UNIX;
  return gz;
}

/**
 * npm metadata copied verbatim from the plugin's package.json when present (F4). They only describe
 * the package on npm; `repository` (with `directory`) is required for npm provenance.
 */
export const METADATA_FIELDS = ["description", "repository", "homepage", "keywords"] as const;

export function pickMetadata(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of METADATA_FIELDS) {
    if (Object.hasOwn(o, key) && o[key] !== undefined) out[key] = o[key];
  }
  return out;
}

/** Third-party license notices of the bundled dependencies (written only when there are any). */
export const NOTICES_FILE = "THIRD-PARTY-NOTICES.txt";

const LICENSE_FILE_RE = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;

/** Nearest `LICENSE` from the plugin dir up to the workspace root (the dir with pnpm-workspace.yaml). */
function findLicense(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    const f = join(d, "LICENSE");
    if (existsSync(f)) return f;
    if (existsSync(join(d, "pnpm-workspace.yaml")) || dirname(d) === d) return undefined;
  }
}

/** `files` entries shipped (or deliberately not shipped) by other means than {@link extraFiles}. */
const SHIPPED_ELSEWHERE = [
  "dist",
  "migrations",
  "ui",
  "skills",
  "connectors",
  "agents",
  // setup guide documents: guides/<id>.md and guides/<id>.zh.md are shipped by contentFiles
  "guides",
  ".capybara-plugin",
  "README.md",
  "LICENSE",
  "NOTICE",
];

/**
 * Files shipped besides the bundle: `README.md` and `LICENSE` (the plugin's own, else the workspace's),
 * the `NOTICE` next to that `LICENSE` if there is one (Apache-2.0 4(d) asks redistributions to carry it),
 * plus every plain file named in the package.json `files` list at the plugin root (e.g. slack's
 * `app-manifest.yaml`). `dist` is replaced by the bundle, `migrations` / `ui` are handled by the
 * extension, `skills` / `connectors` / `agents` by contentFiles and `.capybara-plugin` is written by the
 * packer; any other entry (a directory, a glob, a missing path) is reported in `dropped`.
 */
export async function extraFiles(
  dir: string,
  listed: unknown,
): Promise<{ files: Map<string, Buffer>; dropped: string[] }> {
  const files = new Map<string, Buffer>();
  const dropped: string[] = [];
  if (existsSync(join(dir, "README.md"))) {
    files.set("README.md", await readFile(join(dir, "README.md")));
  }
  const license = findLicense(dir);
  if (license !== undefined) files.set("LICENSE", await readFile(license));
  const notice = license === undefined ? undefined : join(dirname(license), "NOTICE");
  if (notice !== undefined && existsSync(notice)) files.set("NOTICE", await readFile(notice));
  for (const raw of Array.isArray(listed) ? listed : []) {
    const entry = String(raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (SHIPPED_ELSEWHERE.includes(entry)) continue;
    const p = join(dir, entry);
    const plain = /^[\w.-]+$/.test(entry) && existsSync(p) && (await stat(p)).isFile();
    if (plain) files.set(entry, await readFile(p));
    else dropped.push(entry);
  }
  return { files, dropped };
}

/** Package root of a bundled input under node_modules (`.../node_modules/@scope/name` or `/name`). */
function packageRootOf(abs: string): string | undefined {
  const m = /^(.*[/\\]node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+)/.exec(abs);
  return m?.[1];
}

/**
 * THIRD-PARTY-NOTICES.txt for the npm packages esbuild bundled (from the metafile inputs): name,
 * version, license and the package's license / notice files, sorted, so MIT / BSD notices that require
 * reproduction survive bundling. Undefined when nothing third-party was bundled.
 */
export async function thirdPartyNotices(
  dir: string,
  inputs: string[],
): Promise<string | undefined> {
  const roots = new Set<string>();
  for (const i of inputs) {
    const r = packageRootOf(resolve(dir, i));
    if (r !== undefined) roots.add(r);
  }
  const entries: { id: string; text: string }[] = [];
  for (const root of roots) {
    const pj = join(root, "package.json");
    if (!existsSync(pj)) continue;
    const pkg = JSON.parse(await readFile(pj, "utf8")) as Record<string, unknown>;
    const id = `${String(pkg.name)}@${String(pkg.version)}`;
    const license = typeof pkg.license === "string" ? pkg.license : "UNKNOWN";
    const texts: string[] = [];
    for (const f of (await readdir(root)).filter((n) => LICENSE_FILE_RE.test(n)).sort()) {
      if ((await stat(join(root, f))).isFile()) {
        texts.push((await readFile(join(root, f), "utf8")).trim());
      }
    }
    const body =
      texts.length > 0
        ? texts.join("\n\n")
        : `(no license file in the package; license: ${license})`;
    entries.push({ id, text: `${id} (${license})\n\n${body}` });
  }
  if (entries.length === 0) return undefined;
  const unique = [...new Map(entries.map((e) => [e.id, e])).values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const rule = "-".repeat(72);
  return `This package bundles the third-party software listed below. Their license notices follow.\n\n${unique
    .map((e) => `${rule}\n${e.text}\n`)
    .join("\n")}`;
}

/** npm pack tarball filename: `@scope/name` -> `scope-name-<version>.tgz`. */
export const tgzName = (name: string, version: string): string =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
