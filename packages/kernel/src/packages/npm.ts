import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import semver from "semver";
import type { KernelFetch } from "../net/kernel-fetch-owner.js";
import { type LookupFn, NetDeniedError, type NetPolicy } from "../net/public-address.js";
import { safeFetch } from "../net/safe-fetch.js";

/**
 * Downloads plugin packages from an npm registry (D14 / C21 / C26). The registry URL comes from
 * the config (trusted), but whatever it returns is external input:
 * - every request goes through `packages/kernel/src/net` ({@link safeFetch}) under `cfg.net`
 *   (the kernel passes `marketplaceNetPolicy`: the registry's origin is trusted, any other host
 *   must resolve to public addresses unless `net.allowPrivateHosts` exempts it, https
 *   tunnels through `net.httpsProxy`, and the connection is pinned to the checked address);
 * - redirects are never followed (a 3xx fails): one registry redirect could otherwise send the
 *   download (and the token) anywhere;
 * - metadata and tarball are counted while read and aborted past their caps;
 * - without `opts` the tarball must be on the registry's origin (the only origin the token goes
 *   to) and is verified against the packument's `dist.integrity` (sha512 SRI); with
 *   `opts.expectedIntegrity` (marketplace imports, T24) only that integrity counts;
 * - `opts.tarballUrl` (a download URL the marketplace gives) must be https (loopback http in tests
 *   under `net.allowInsecureLoopback`), needs `expectedIntegrity`, and never gets the registry
 *   token unless it is on the registry's origin.
 */

/**
 * A download or verification failed (the HTTP layer maps it to `packages.npm_failed`, 502). The
 * message is English and never carries the token. `transient`: the failure may go away on its own
 * (a network error such as a reset, a DNS failure, a timeout, HTTP 408 / 429 / 5xx, a body cut off
 * while read), so a caller may retry; never set for a refused connection (nothing listens), a
 * refusal by the network rules, another 4xx such as 404, bad metadata or a mismatch.
 */
export class NpmFetchError extends Error {
  readonly transient: boolean;
  constructor(message: string, options?: { cause?: unknown; transient?: boolean }) {
    super(message, options);
    this.name = "NpmFetchError";
    this.transient = options?.transient === true;
  }
}

/** 下载内容与期望的 integrity 不符（`expected` / `actual` 为 `sha512-<base64>`）。 */
export class IntegrityMismatchError extends NpmFetchError {
  constructor(
    message: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(message);
    this.name = "IntegrityMismatchError";
  }
}

/** The package exceeds the size limit (the HTTP layer maps it to `extension.package_too_large`, 413). */
export class PackageTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the package is larger than ${maxBytes} bytes`);
    this.name = "PackageTooLargeError";
  }
}

export interface NpmFetchConfig {
  registry: string;
  token?: string;
  maxBytes: number;
  /**
   * The network rules of every request (`marketplaceNetPolicy` in the kernel, which trusts the
   * registry's origin). `allowInsecureLoopback` also lets `opts.tarballUrl` use loopback http.
   */
  net: NetPolicy;
  /** Tests only: replaces the DNS lookup. */
  lookup?: LookupFn;
  /** The owner's transport (connection reuse); default: one dispatcher per request. */
  fetch?: KernelFetch;
}

/** packument（包元数据）的大小上限：热门包的完整元数据可以有几十 MB，插件包不会这么多。 */
const MAX_METADATA_BYTES = 16 * 1024 * 1024;

// npm 包名（简化，与 plugin-sdk 的规则一致）：可带 scope，小写，≤ 214 字符。
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 回环地址（`localhost`、`127.*`、`::1`）。 */
export const isLoopback = (host: string) => {
  const h = host.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || (isIP(h) === 4 && h.startsWith("127."));
};

/** 读响应体，累计超过 `max` 立即取消并抛 `onTooLarge()`。 */
export async function readCapped(
  res: Response,
  max: number,
  onTooLarge: () => Error,
): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw onTooLarge();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw onTooLarge();
    }
    chunks.push(value);
  }
  if (chunks.length === 1) {
    const c = chunks[0] as Uint8Array;
    return Buffer.from(c.buffer, c.byteOffset, c.byteLength);
  }
  return Buffer.concat(chunks);
}

/**
 * One GET through {@link safeFetch} under `cfg.net` (no redirects, the network rules); a refusal,
 * a network error or a non-2xx answer is an {@link NpmFetchError} with an English message.
 */
export async function npmGet(
  cfg: Pick<NpmFetchConfig, "net" | "lookup" | "fetch">,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  what: string,
): Promise<Response> {
  let res: Response;
  try {
    res = await (cfg.fetch ?? safeFetch)(
      url.toString(),
      { headers, signal },
      cfg.net,
      cfg.lookup !== undefined ? { lookup: cfg.lookup } : {},
    );
  } catch (e) {
    if (e instanceof NetDeniedError && e.code === "net.redirect") {
      throw new NpmFetchError(
        `the ${what} responded with a redirect (${e.status}); redirects are not followed`,
        { cause: e },
      );
    }
    // A refusal by the network rules stays a refusal (a DNS failure may be a passing one), and so
    // does a refused connection: nothing listens there, a wrong URL or a registry that is down
    const transient =
      e instanceof NetDeniedError ? e.code === "net.dns_failed" : !hasErrorCode(e, "ECONNREFUSED");
    throw new NpmFetchError(`cannot fetch the ${what}: ${errMsg(e)}`, { cause: e, transient });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    const transient = res.status === 408 || res.status === 429 || res.status >= 500;
    throw new NpmFetchError(`the ${what} responded with HTTP ${res.status}`, { transient });
  }
  return res;
}

/** Whether `e`, its `cause` chain or an `AggregateError`'s errors carry the system error `code`. */
function hasErrorCode(e: unknown, code: string, depth = 0): boolean {
  if (depth > 8 || typeof e !== "object" || e === null) return false;
  if ((e as { code?: unknown }).code === code) return true;
  const errors = e instanceof AggregateError ? e.errors : [];
  return [(e as { cause?: unknown }).cause, ...errors].some((x) =>
    hasErrorCode(x, code, depth + 1),
  );
}

/** {@link readCapped}, with a body cut off while read as a transient {@link NpmFetchError}. */
async function readBody(
  res: Response,
  max: number,
  onTooLarge: () => Error,
  what: string,
): Promise<Buffer> {
  try {
    return await readCapped(res, max, onTooLarge);
  } catch (e) {
    if (e instanceof NpmFetchError || e instanceof PackageTooLargeError) throw e;
    throw new NpmFetchError(`cannot read the ${what}: ${errMsg(e)}`, { cause: e, transient: true });
  }
}

/** `sha512-<base64>` 形式的 SRI；可能有空格分隔的多个，取其中的 sha512。 */
function sha512Of(integrity: string): Buffer | undefined {
  for (const part of integrity.trim().split(/\s+/)) {
    const m = /^sha512-([A-Za-z0-9+/]+={0,2})(?:\?.*)?$/.exec(part);
    if (m) {
      const b = Buffer.from(m[1] as string, "base64");
      if (b.length === 64) return b;
    }
  }
  return undefined;
}

function verify(bytes: Uint8Array, integrity: string, label: string): void {
  const want = sha512Of(integrity);
  if (!want) throw new NpmFetchError(`${label} is not a sha512 integrity`);
  const got = createHash("sha512").update(bytes).digest();
  if (!timingSafeEqual(want, got)) {
    throw new IntegrityMismatchError(
      `the downloaded package does not match ${label}`,
      `sha512-${want.toString("base64")}`,
      `sha512-${got.toString("base64")}`,
    );
  }
}

interface ResolvedTarball {
  tarball: URL;
  resolved: string;
  integrity: string;
  tarballHeaders: Record<string, string>;
}

function resolveDirectTarball(
  cfg: NpmFetchConfig,
  registry: URL,
  authHeaders: Record<string, string>,
  version: string | undefined,
  tarballUrl: string,
  expectedIntegrity: string | undefined,
): ResolvedTarball {
  if (expectedIntegrity === undefined) {
    throw new NpmFetchError("a tarballUrl needs an expectedIntegrity to verify the download");
  }
  if (version === undefined || semver.valid(version) === null) {
    throw new NpmFetchError("a tarballUrl needs an exact version");
  }
  let tarball: URL;
  try {
    tarball = new URL(tarballUrl);
  } catch {
    throw new NpmFetchError("the tarball URL is not a valid URL");
  }
  const insecureOk =
    cfg.net.allowInsecureLoopback && tarball.protocol === "http:" && isLoopback(tarball.hostname);
  if (tarball.protocol !== "https:" && !insecureOk) {
    throw new NpmFetchError("the tarball URL must use https");
  }
  // the token goes only to the registry origin
  const tarballHeaders = tarball.origin === registry.origin ? authHeaders : {};
  return { tarball, resolved: version, integrity: expectedIntegrity, tarballHeaders };
}

function pickRegistryVersion(
  versions: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }>,
  tags: Record<string, unknown>,
  want: string,
): string | undefined {
  if (Object.hasOwn(versions, want) && semver.valid(want) !== null) return want;
  if (TAG_RE.test(want) && typeof tags[want] === "string" && semver.valid(want) === null) {
    return tags[want] as string;
  }
  if (semver.validRange(want) !== null) {
    return (
      semver.maxSatisfying(
        Object.keys(versions).filter((v) => semver.valid(v) !== null),
        want,
      ) ?? undefined
    );
  }
  return undefined;
}

async function resolveRegistryTarball(
  cfg: NpmFetchConfig,
  registry: URL,
  authHeaders: Record<string, string>,
  name: string,
  version: string | undefined,
  signal: AbortSignal,
  expectedIntegrity: string | undefined,
): Promise<ResolvedTarball> {
  // Encode `/` in scoped package names as %2f per npm client conventions
  const docUrl = new URL(name.replace("/", "%2f"), registry);
  const res = await npmGet(
    cfg,
    docUrl,
    { ...authHeaders, accept: "application/json" },
    signal,
    "npm registry",
  );
  const raw = await readBody(
    res,
    MAX_METADATA_BYTES,
    () => new NpmFetchError("the npm package metadata is too large"),
    "npm package metadata",
  );
  let doc: {
    "dist-tags"?: Record<string, unknown>;
    versions?: Record<string, { dist?: { tarball?: unknown; integrity?: unknown } }>;
  };
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new NpmFetchError("the npm package metadata is not valid JSON");
  }
  const versions = doc.versions && typeof doc.versions === "object" ? doc.versions : {};
  const tags = doc["dist-tags"] && typeof doc["dist-tags"] === "object" ? doc["dist-tags"] : {};
  const want = version ?? "latest";
  const picked = pickRegistryVersion(versions, tags, want);
  const entry =
    picked !== undefined && Object.hasOwn(versions, picked) ? versions[picked] : undefined;
  if (picked === undefined || !entry) {
    throw new NpmFetchError(`npm package ${name} has no version matching "${want}"`);
  }
  const dist = entry.dist ?? {};
  if (typeof dist.tarball !== "string") {
    throw new NpmFetchError(`npm package ${name}@${picked} has no tarball`);
  }
  let tarball: URL;
  try {
    tarball = new URL(dist.tarball);
  } catch {
    throw new NpmFetchError(`npm package ${name}@${picked} has an invalid tarball URL`);
  }
  if (tarball.origin !== registry.origin) {
    throw new NpmFetchError(
      `the tarball of ${name}@${picked} is not on the registry origin ${registry.origin}`,
    );
  }
  let integrity: string;
  if (expectedIntegrity !== undefined) integrity = expectedIntegrity;
  else if (typeof dist.integrity === "string") integrity = dist.integrity;
  else throw new NpmFetchError(`npm package ${name}@${picked} has no integrity to verify`);
  return { tarball, resolved: picked, integrity, tarballHeaders: authHeaders };
}

/**
 * Downloads `name@version` (exact version, dist-tag, or range; defaults to `latest`) and returns
 * the tgz bytes, resolved version, and verified integrity. Throws {@link NpmFetchError} (including
 * {@link IntegrityMismatchError}) or {@link PackageTooLargeError} on failure.
 */
export async function fetchNpmPackage(
  cfg: NpmFetchConfig,
  name: string,
  version: string | undefined,
  signal: AbortSignal,
  opts: { expectedIntegrity?: string; tarballUrl?: string } = {},
): Promise<{ bytes: Uint8Array; version: string; integrity: string }> {
  if (typeof name !== "string" || name.length > 214 || !NPM_NAME_RE.test(name)) {
    throw new NpmFetchError(`"${String(name)}" is not a valid npm package name`);
  }
  const registry = new URL(cfg.registry.endsWith("/") ? cfg.registry : `${cfg.registry}/`);
  const authHeaders: Record<string, string> =
    cfg.token !== undefined ? { authorization: `Bearer ${cfg.token}` } : {};
  const tooLarge = () => new PackageTooLargeError(cfg.maxBytes);

  const { tarball, resolved, integrity, tarballHeaders } =
    opts.tarballUrl !== undefined
      ? resolveDirectTarball(
          cfg,
          registry,
          authHeaders,
          version,
          opts.tarballUrl,
          opts.expectedIntegrity,
        )
      : await resolveRegistryTarball(
          cfg,
          registry,
          authHeaders,
          name,
          version,
          signal,
          opts.expectedIntegrity,
        );

  const res = await npmGet(cfg, tarball, tarballHeaders, signal, "package tarball");
  const bytes = await readBody(res, cfg.maxBytes, tooLarge, "package tarball");
  verify(
    bytes,
    integrity,
    opts.expectedIntegrity !== undefined ? "the expected integrity" : "the npm dist.integrity",
  );
  return {
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    version: resolved,
    integrity,
  };
}
