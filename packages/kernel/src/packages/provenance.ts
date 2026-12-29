import { NetDeniedError } from "../net/public-address.js";
import { safeFetch } from "../net/safe-fetch.js";
import { type NpmFetchConfig, readCapped } from "./npm.js";

/**
 * npm provenance for the import review (spec §5.5, Decision 7): the registry's attestations of
 * `name@version` (`<registry>/-/npm/v1/attestations/<name>@<version>`) are read and the SLSA
 * provenance statement (in-toto, inside a DSSE envelope) is parsed for the repository, commit and
 * workflow it was built from. This is display only: the sigstore signatures are not verified, and
 * nothing here ever fails an import. A registry without provenance, a network error, a timeout, an
 * oversized or malformed answer all give `{ checked: false, reason }` ("provenance not checked").
 * The registry token goes only to the registry (the attestation URL is always on its origin). The
 * request goes through `packages/kernel/src/net` under `cfg.net` like every npm download (no
 * redirects, the network rules, `net.httpsProxy`); a refused address is "not checked" too.
 */

/** What the SLSA provenance of an npm package says about its build. */
export interface Provenance {
  checked: true;
  /** The source repository, as attested (e.g. `https://github.com/acme/plugins`). */
  repository: string;
  /** The git commit the package was built from. */
  commit: string;
  /** The workflow file that built it (e.g. `.github/workflows/release.yml`). */
  workflow: string;
  /** The SLSA build type (which CI system's build definition). */
  buildType: string;
  /** Present only when the official publisher attestations were verified. */
  evidenceDigest?: string;
}

/** Provenance was not checked (no attestation, offline, or an answer that could not be read). */
export interface ProvenanceNotChecked {
  checked: false;
  reason: string;
  reasonCode?: "official_pin_only";
}

export type ProvenanceResult = Provenance | ProvenanceNotChecked;

/** The predicate type of an SLSA v1 provenance statement. */
export const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";

/** Attestation answers are a few KB; anything far larger is not one. */
const MAX_ATTESTATION_BYTES = 1024 * 1024;
/** Provenance must not hold up an import: a slow registry gives "not checked". */
export const PROVENANCE_TIMEOUT_MS = 15_000;

const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SEMVER_RE = /^[0-9A-Za-z.+-]{1,256}$/;
const COMMIT_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

class NpmAttestationsError extends Error {
  constructor(
    message: string,
    /** A network or registry hiccup worth retrying soon; false for the registry's definite answers. */
    readonly transient: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
class AttestationsTooLarge extends Error {}

/**
 * Whether a {@link fetchNpmAttestations} failure may pass on a retry soon (timeouts, network
 * errors, other HTTP statuses than 404) rather than being the registry's answer (no provenance, an
 * invalid name, a malformed or oversized body).
 */
export function isTransientAttestationsFailure(e: unknown): boolean {
  if (e instanceof NpmAttestationsError) return e.transient;
  return !(e instanceof SyntaxError || e instanceof AttestationsTooLarge);
}

const notChecked = (reason: string): ProvenanceNotChecked => ({ checked: false, reason });
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= 2048 ? v : undefined;

/** The hex sha512 of a `sha512-<base64>` integrity (undefined for anything else). */
export function sha512Hex(integrity: string): string | undefined {
  for (const part of integrity.trim().split(/\s+/)) {
    const m = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(part);
    if (m) {
      const b = Buffer.from(m[1] as string, "base64");
      if (b.length === 64) return b.toString("hex");
    }
  }
  return undefined;
}

/**
 * Reads the SLSA provenance of `name@version` from the configured registry. `integrity` (the
 * tarball's `sha512-…`, when known) must be among the statement's subject digests, so a statement
 * about another tarball is not shown. Never throws (an aborted `signal` included).
 */
export async function fetchProvenance(
  cfg: NpmFetchConfig,
  name: string,
  version: string,
  signal: AbortSignal,
  opts: { integrity?: string } = {},
): Promise<ProvenanceResult> {
  try {
    return parseAttestations(
      (await fetchNpmAttestations(cfg, name, version, signal)).body,
      opts.integrity,
    );
  } catch (e) {
    return notChecked(
      e instanceof NpmAttestationsError ? e.message : `cannot read the attestations: ${errMsg(e)}`,
    );
  }
}

/**
 * {@link fetchProvenance} that also returns the attestations answer it parsed, for the caller to
 * verify the publisher from the same fetch. Never throws.
 */
export async function fetchProvenanceWithBody(
  cfg: NpmFetchConfig,
  name: string,
  version: string,
  signal: AbortSignal,
  opts: { integrity?: string } = {},
): Promise<{ provenance: ProvenanceResult; body?: unknown; transient?: boolean }> {
  let body: unknown;
  try {
    ({ body } = await fetchNpmAttestations(cfg, name, version, signal));
  } catch (e) {
    return {
      provenance: notChecked(
        e instanceof NpmAttestationsError
          ? e.message
          : `cannot read the attestations: ${errMsg(e)}`,
      ),
      transient: isTransientAttestationsFailure(e),
    };
  }
  try {
    return { provenance: parseAttestations(body, opts.integrity), body };
  } catch (e) {
    return { provenance: notChecked(`cannot read the attestations: ${errMsg(e)}`), body };
  }
}

/** Fetches bounded attestation evidence without accepting it as publisher proof. */
export async function fetchNpmAttestations(
  cfg: NpmFetchConfig,
  name: string,
  version: string,
  signal: AbortSignal,
  attempt = 1,
): Promise<{ body: unknown; headers: Headers }> {
  if (!NPM_NAME_RE.test(name) || name.length > 214 || !SEMVER_RE.test(version)) {
    throw new NpmAttestationsError("not a valid npm package name and version", false);
  }
  try {
    const registry = new URL(cfg.registry.endsWith("/") ? cfg.registry : `${cfg.registry}/`);
    // npm's CDN can reuse a cache entry despite no-cache or a query string. The public
    // registry accepts these scope separators as equivalent package names with distinct cache keys.
    let scopeSeparator = "%2f";
    if (attempt > 1 && registry.origin === "https://registry.npmjs.org") {
      scopeSeparator = attempt === 2 ? "/" : "%252f";
    }
    const url = new URL(
      `-/npm/v1/attestations/${name.replace("/", scopeSeparator)}@${encodeURIComponent(version)}`,
      registry,
    );
    const res = await (cfg.fetch ?? safeFetch)(
      url.toString(),
      {
        headers: {
          accept: "application/json",
          ...(attempt > 1 && { "cache-control": "no-cache" }),
          ...(cfg.token !== undefined && { authorization: `Bearer ${cfg.token}` }),
        },
        signal,
      },
      cfg.net,
      cfg.lookup !== undefined ? { lookup: cfg.lookup } : {},
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw res.status === 404
        ? new NpmAttestationsError("the registry has no provenance for this version", false)
        : new NpmAttestationsError(
            `the registry answered HTTP ${res.status} for the attestations`,
            true,
          );
    }
    const raw = await readCapped(
      res,
      MAX_ATTESTATION_BYTES,
      () => new AttestationsTooLarge("the attestations are too large"),
    );
    return { body: JSON.parse(raw.toString("utf8")), headers: res.headers };
  } catch (e) {
    if (signal.aborted)
      throw new NpmAttestationsError("the registry did not answer in time", true, { cause: e });
    if (e instanceof NetDeniedError) {
      throw new NpmAttestationsError(
        `the network rules refused the attestations: ${e.message}`,
        true,
        { cause: e },
      );
    }
    throw e;
  }
}

/**
 * Parses an attestations answer (`{ attestations: [{ predicateType, bundle: { dsseEnvelope } }] }`).
 * Exported for tests.
 */
function decodeInTotoStatement(
  body: unknown,
): { ok: true; stmt: Record<string, unknown> } | { ok: false; result: ProvenanceResult } {
  if (!isObject(body) || !Array.isArray(body.attestations)) {
    return { ok: false, result: notChecked("the attestations answer is not in the npm format") };
  }
  const att = body.attestations.find(
    (a): a is Record<string, unknown> => isObject(a) && a.predicateType === SLSA_PROVENANCE_V1,
  );
  if (!att) {
    return {
      ok: false,
      result: notChecked("the registry has no SLSA provenance for this version"),
    };
  }
  const env = isObject(att.bundle) ? att.bundle.dsseEnvelope : undefined;
  if (!isObject(env) || typeof env.payload !== "string") {
    return { ok: false, result: notChecked("the provenance has no DSSE envelope") };
  }
  if (env.payloadType !== "application/vnd.in-toto+json") {
    return { ok: false, result: notChecked("the provenance is not an in-toto statement") };
  }
  let stmt: unknown;
  try {
    stmt = JSON.parse(Buffer.from(env.payload, "base64").toString("utf8"));
  } catch {
    return { ok: false, result: notChecked("the provenance statement is not valid JSON") };
  }
  if (!isObject(stmt) || stmt.predicateType !== SLSA_PROVENANCE_V1 || !isObject(stmt.predicate)) {
    return { ok: false, result: notChecked("the provenance statement is not SLSA provenance v1") };
  }
  return { ok: true, stmt };
}

function subjectMatchesIntegrity(stmt: Record<string, unknown>, integrity: string): boolean {
  const want = sha512Hex(integrity);
  if (want === undefined) return false;
  const subjects = Array.isArray(stmt.subject) ? stmt.subject : [];
  return subjects.some((s) => isObject(s) && isObject(s.digest) && s.digest.sha512 === want);
}

export function parseAttestations(body: unknown, integrity?: string): ProvenanceResult {
  const decoded = decodeInTotoStatement(body);
  if (!decoded.ok) return decoded.result;
  const { stmt } = decoded;
  if (integrity !== undefined && !subjectMatchesIntegrity(stmt, integrity)) {
    return notChecked("the provenance is about another tarball than the one downloaded");
  }
  const def = (stmt.predicate as Record<string, unknown>).buildDefinition;
  if (!isObject(def)) return notChecked("the provenance has no build definition");
  const workflow = isObject(def.externalParameters) ? def.externalParameters.workflow : undefined;
  const repository = isObject(workflow) ? str(workflow.repository) : undefined;
  const path = isObject(workflow) ? str(workflow.path) : undefined;
  const deps = Array.isArray(def.resolvedDependencies) ? def.resolvedDependencies : [];
  const first = deps[0];
  const commit =
    isObject(first) && isObject(first.digest) ? str(first.digest.gitCommit) : undefined;
  const buildType = str(def.buildType);
  if (repository === undefined) return notChecked("the provenance names no repository");
  if (path === undefined) return notChecked("the provenance names no workflow");
  if (commit === undefined || !COMMIT_RE.test(commit)) {
    return notChecked("the provenance names no git commit");
  }
  if (buildType === undefined) return notChecked("the provenance names no build type");
  return { checked: true, repository, commit, workflow: path, buildType };
}

/** A repository URL compared case-insensitively, without `git+`, `.git` and a trailing `/`. */
function repoKey(url: string): string {
  const s = url
    .trim()
    .replace(/^git\+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  try {
    const u = new URL(s);
    return `${u.host}${u.pathname}`.toLowerCase().replace(/\/+$/, "");
  } catch {
    return s.toLowerCase();
  }
}

/** Two repository URLs name the same repository (scheme, `git+`, `.git`, case ignored). */
export function sameRepository(a: string, b: string): boolean {
  return repoKey(a) === repoKey(b);
}
