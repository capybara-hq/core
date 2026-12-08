import { Buffer } from "node:buffer";
import {
  fetchOfficialPublisher,
  GitSourceError,
  MARKETPLACE_OFFICIAL_URL_DEFAULT,
  PACKAGES_MAX_BYTES_DEFAULT,
  readGitTree,
  readPluginPackage,
} from "@capybara-hq/kernel";
import {
  type BootstrapEntry,
  type BootstrapManifest,
  type MarketplaceEntry,
  parseMarketplaceManifest,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { pinReviewFindings } from "@capybara-hq/plugin-tools";
import { assertNpmTarballLabel, fetchNpmTarball } from "@capybara-hq/plugin-tools/pack";
import { integrityOf } from "@capybara-hq/plugin-tools/release";
import type { ComposeGitContext } from "./bootstrap-compose.js";

/** Options of the network mode of `check:bootstrap`. */
export interface BootstrapNetworkOptions {
  /** The npm registry the npm entries are fetched from (the image build uses the same). */
  registry: string;
  /** Read the marketplace from this repository URL instead of `marketplace.url` (a mirror; tests). */
  marketplaceUrl?: string;
  /** Tests only: plain http on loopback for the marketplace repository. */
  allowInsecureLoopback?: boolean;
  /** Bearer token for a private registry, sent to the registry origin only. */
  npmToken?: string;
  /** Enforce official publisher proof and report the evidence digest for pin review. */
  verifyPublisher?: boolean;
  reportProof?: (revision: string, evidenceDigest: string) => void;
}

type NpmEntry = Extract<BootstrapEntry, { source: "npm" }>;
/**
 * A problem of one entry (`entry` undefined: of the manifest as a whole), or of a line of another
 * file (`file`, `line`: a compose build context).
 */
export interface NetworkProblem {
  entry?: string;
  file?: string;
  line?: number;
  rule:
    | "bootstrap-npm"
    | "bootstrap-publisher"
    | "bootstrap-permissions"
    | "bootstrap-client-code"
    | "bootstrap-marketplace"
    | "bootstrap-marketplace-url"
    | "bootstrap-haproxy"
    | "bootstrap-sandbox-runtime"
    | "bootstrap-compose-ref";
  message: string;
}

/** What else core takes from the plugins repository at `marketplace.commit`. */
export interface PluginsRepoFiles {
  /** Compose build contexts pinned to the commit: each `<dir>/Dockerfile` must exist there. */
  contexts?: ComposeGitContext[];
  /** Core's socket proxy config, which the device-docker plugin's test copy must equal. */
  haproxy?: { file: string; bytes: Uint8Array };
  /**
   * Each runtime file of core's SDK `SANDBOX_RUNTIME_SOURCE` the device-docker image stages, with
   * the sha256 (hex) digests a staged copy may have (the staged set's digest first, then the
   * others `accepted` lists): the image's `SHA256SUMS` must list each name with one of them.
   */
  sandboxRuntime?: readonly { name: string; sha256s: readonly string[] }[];
}

const MARKETPLACE_FILE = ".capybara-plugin/marketplace.json";
/** The device-docker plugin's test copy of core's `docker/sandbox-proxy/haproxy.cfg`. */
export const PLUGIN_HAPROXY_COPY = "plugins/device-docker/test/sandbox-proxy/haproxy.cfg";
/** The digests of the SDK runtime files the device-docker image stages (`sha256sum` format). */
export const PLUGIN_SANDBOX_RUNTIME_SUMS = "plugins/device-docker/image/runtime/SHA256SUMS";
const dockerfileOf = (c: ComposeGitContext) => `${c.dir}/Dockerfile`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * `bootstrap-npm`: each npm entry is published on `registry` at its version, the packument's
 * `dist.integrity` equals the pin, the tarball's bytes hash to the pin, and its package.json names
 * the entry's package and version (not mislabelled); the pinned bytes then read as a plugin
 * package. `bootstrap-client-code`: that plugin carries no client code (the kernel's bootstrap
 * refuses it: client files are kept in object storage, which a bootstrap run may not have).
 */
async function checkNpmEntry(
  e: NpmEntry,
  opts: BootstrapNetworkOptions,
): Promise<NetworkProblem[]> {
  const { registry, npmToken: token } = opts;
  const at = (message: string): NetworkProblem => ({
    entry: e.name,
    rule: "bootstrap-npm",
    message: `${e.name}: ${message}`,
  });
  let r: Awaited<ReturnType<typeof fetchNpmTarball>>;
  try {
    r = await fetchNpmTarball(e.npm, e.version, registry, {
      ...(token !== undefined && { token }),
    });
  } catch (err) {
    return [at(errText(err))];
  }
  const out: NetworkProblem[] = [];
  if (r.distIntegrity !== e.integrity) {
    out.push(
      at(
        `the registry's dist.integrity ${r.distIntegrity ?? "(none)"} for ${e.npm}@${e.version} is not the pinned ${e.integrity}`,
      ),
    );
  }
  const actual = integrityOf(r.bytes);
  if (actual !== e.integrity) {
    out.push(
      at(
        `${e.npm}@${e.version} from ${r.tarball} has sha512 ${actual}, not the pinned ${e.integrity}`,
      ),
    );
  }
  // The label matters once the bytes are the pinned ones (a pin taken from another package's tarball).
  if (out.length > 0) return out;
  try {
    await assertNpmTarballLabel(r.bytes, e.npm, e.version);
  } catch (err) {
    out.push(at(errText(err)));
    return out;
  }
  let client: boolean;
  try {
    const plugin = await readPluginPackage(r.bytes, {
      maxBytes: PACKAGES_MAX_BYTES_DEFAULT,
      hostSdkVersion: SDK_VERSION,
    });
    client = (plugin.manifest.client ?? plugin.manifest.extension?.client) !== undefined;
  } catch (err) {
    return [at(`${e.npm}@${e.version} does not read as a plugin package: ${errText(err)}`)];
  }
  if (client) {
    out.push({
      entry: e.name,
      rule: "bootstrap-client-code",
      message: `${e.name}: ${e.npm}@${e.version} carries client files; a bootstrap plugin may not (its client files are kept in object storage, which a bootstrap run may not have, and the kernel refuses it): take it out of bootstrap.json`,
    });
  }
  // the pinned revision passes the manifest lint on the shared permission catalog (plan task 1.2e)
  for (const f of await pinReviewFindings("bootstrap.json", e.name, r.bytes)) {
    if (f.severity === "warning") continue;
    out.push({ entry: e.name, rule: "bootstrap-permissions", message: f.message });
  }
  if (opts.verifyPublisher === true && out.length === 0) {
    try {
      const proof = await fetchOfficialPublisher(
        {
          registry,
          retryIncompleteAttestations: true,
          maxBytes: PACKAGES_MAX_BYTES_DEFAULT,
          ...(token !== undefined && { token }),
          net: {
            allowInsecureLoopback: opts.allowInsecureLoopback === true,
            allowPrivateHosts: [],
            trustedOrigins: [new URL(registry).origin],
          },
        },
        { name: e.npm, version: e.version, integrity: actual },
      );
      opts.reportProof?.(`${e.npm}@${e.version}`, proof.evidenceDigest);
    } catch (err) {
      out.push({
        entry: e.name,
        rule: "bootstrap-publisher",
        message: `${e.name}: cannot verify official publisher proof: ${errText(err)}`,
      });
    }
  }
  return out;
}

/** The marketplace's version of an entry: `version`, else the npm source's (null: the plugin's own). */
const versionOf = (m: MarketplaceEntry): string | null =>
  m.version ?? ("npm" in m.source ? m.source.npm.version : null);

/**
 * `bootstrap-marketplace`: reads `.capybara-plugin/marketplace.json` at `marketplace.commit` with the
 * kernel's git reader; every npm entry must be listed there under its name at the same version, as
 * an npm source of the same package and integrity.
 */
async function checkMarketplace(
  m: NonNullable<BootstrapManifest["marketplace"]>,
  entries: NpmEntry[],
  opts: BootstrapNetworkOptions,
  extra: PluginsRepoFiles,
): Promise<NetworkProblem[]> {
  const wanted = [
    MARKETPLACE_FILE,
    ...(extra.haproxy === undefined ? [] : [PLUGIN_HAPROXY_COPY]),
    ...(extra.sandboxRuntime === undefined ? [] : [PLUGIN_SANDBOX_RUNTIME_SUMS]),
    ...(extra.contexts ?? []).map(dockerfileOf),
  ];
  const url = opts.marketplaceUrl ?? m.url;
  const at = m.commit.slice(0, 12);
  const whole = (message: string): NetworkProblem[] => [{ rule: "bootstrap-marketplace", message }];
  let raw: Uint8Array | undefined;
  let files: Map<string, Uint8Array>;
  try {
    files = await readGitTree(
      { url, commit: m.commit },
      {
        net: {
          allowInsecureLoopback: opts.allowInsecureLoopback ?? false,
          allowPrivateHosts: [],
          trustedOrigins: [],
        },
        maxBytes: PACKAGES_MAX_BYTES_DEFAULT,
        signal: AbortSignal.timeout(120_000),
        include: (p) => wanted.some((w) => w === p || w.startsWith(`${p}/`)),
      },
    );
    raw = files.get(MARKETPLACE_FILE);
  } catch (e) {
    const why = e instanceof GitSourceError ? e.message : errText(e);
    return whole(`cannot read ${MARKETPLACE_FILE} at ${at} of ${url}: ${why}`);
  }
  const out: NetworkProblem[] = [...repoFiles(files, extra, url, at)];
  if (raw === undefined) return [...whole(`${url} has no ${MARKETPLACE_FILE} at ${at}`), ...out];
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return [...whole(`${MARKETPLACE_FILE} at ${at} is not valid JSON`), ...out];
  }
  const parsed = parseMarketplaceManifest(json);
  if ("errors" in parsed) {
    return [
      ...whole(`${MARKETPLACE_FILE} at ${at} is invalid: ${parsed.errors.join("; ")}`),
      ...out,
    ];
  }
  for (const e of entries) {
    const problem = (message: string) =>
      out.push({ entry: e.name, rule: "bootstrap-marketplace", message: `${e.name}: ${message}` });
    const named = parsed.plugins.filter((p) => p.name === e.name);
    if (named.length === 0) {
      problem(`the marketplace at ${at} has no entry ${e.name}`);
      continue;
    }
    const same = named.find((p) => versionOf(p) === e.version);
    if (same === undefined) {
      const versions = named.map((p) => versionOf(p) ?? "(the plugin's own)").sort();
      problem(
        `the marketplace at ${at} lists ${e.name} at ${versions.join(", ")}, not ${e.version}`,
      );
      continue;
    }
    const src = "npm" in same.source ? same.source.npm : undefined;
    if (src?.package !== e.npm || src.integrity !== e.integrity) {
      const listed =
        src === undefined
          ? `a ${Object.keys(same.source)[0]} source`
          : `npm ${src.package} with integrity ${src.integrity}`;
      problem(
        `the marketplace at ${at} lists ${e.name}@${e.version} as ${listed}, not npm ${e.npm} with integrity ${e.integrity}`,
      );
    }
  }
  return out;
}

/** `sha256sum` lines (`<hex>  <name>`, or `<hex> *<name>` in binary mode): name to digest. */
function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+?)\r?$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out.set(m[2], m[1].toLowerCase());
  }
  return out;
}

/**
 * `bootstrap-sandbox-runtime`: the device-docker image at the commit stages the SDK runtime files
 * a kernel on core's SDK accepts (`SANDBOX_RUNTIME_SOURCE`: the staged set `files`, or any digest
 * `accepted` lists for that name, e.g. `current` while a runtime change is between its steps); its
 * `SHA256SUMS` must list every file with one of those digests. A mismatch means every device on a
 * current kernel refuses the staged file ("does not match its digest").
 */
function checkSandboxRuntime(
  files: Map<string, Uint8Array>,
  expected: readonly { name: string; sha256s: readonly string[] }[],
  url: string,
  at: string,
): NetworkProblem[] {
  const fix =
    "restage the device-docker image in capybara-hq/plugins with the current SDK runtime sources " +
    "(SANDBOX_RUNTIME_SOURCE.current into plugins/device-docker/image/runtime and its SHA256SUMS), " +
    "then bump marketplace.commit and the device-docker pin in packages/kernel/bootstrap.json in " +
    "the same change (tools/checks/README.md, Changing the SDK runtime sources)";
  const raw = files.get(PLUGIN_SANDBOX_RUNTIME_SUMS);
  if (raw === undefined) {
    return [
      {
        rule: "bootstrap-sandbox-runtime",
        message: `${PLUGIN_SANDBOX_RUNTIME_SUMS} is missing at ${at} of ${url}; the device-docker image must stage the SDK runtime files with their digests: ${fix}`,
      },
    ];
  }
  const sums = parseSums(new TextDecoder().decode(raw));
  const out: NetworkProblem[] = [];
  for (const f of expected) {
    const listed = sums.get(f.name);
    if (listed !== undefined && f.sha256s.includes(listed)) continue;
    out.push({
      rule: "bootstrap-sandbox-runtime",
      message: `${PLUGIN_SANDBOX_RUNTIME_SUMS} at ${at} of ${url} ${listed === undefined ? `does not list ${f.name}` : `lists ${f.name} as ${listed}`}, but core's SDK accepts ${f.sha256s.join(" or ")} for it (SANDBOX_RUNTIME_SOURCE); devices on this kernel would refuse the staged file: ${fix}`,
    });
  }
  return out;
}

/**
 * `bootstrap-haproxy`: the device-docker plugin's test copy of the socket proxy config equals
 * core's file byte for byte; `bootstrap-sandbox-runtime` ({@link checkSandboxRuntime});
 * `bootstrap-compose-ref`: every compose build context pinned to the commit has its Dockerfile there.
 */
function repoFiles(
  files: Map<string, Uint8Array>,
  extra: PluginsRepoFiles,
  url: string,
  at: string,
): NetworkProblem[] {
  const out: NetworkProblem[] = [];
  if (extra.haproxy !== undefined) {
    const copy = files.get(PLUGIN_HAPROXY_COPY);
    if (copy === undefined || !Buffer.from(copy).equals(Buffer.from(extra.haproxy.bytes))) {
      out.push({
        rule: "bootstrap-haproxy",
        message: `${PLUGIN_HAPROXY_COPY} at ${at} of ${url} ${copy === undefined ? "is missing" : `differs from ${extra.haproxy.file}`}; the plugin's tests must run the socket proxy core ships (change both in step)`,
      });
    }
  }
  if (extra.sandboxRuntime !== undefined) {
    out.push(...checkSandboxRuntime(files, extra.sandboxRuntime, url, at));
  }
  for (const c of extra.contexts ?? []) {
    if (files.has(dockerfileOf(c))) continue;
    out.push({
      file: c.file,
      line: c.line,
      rule: "bootstrap-compose-ref",
      message: `${dockerfileOf(c)} is missing at ${at} of ${url}; this build context does not exist at marketplace.commit`,
    });
  }
  return out;
}

/**
 * The network half of `check:bootstrap` (package ecosystem spec §7): the npm entries against the
 * registry (`bootstrap-npm`) and against the official marketplace at `marketplace.commit`
 * (`bootstrap-marketplace`), the official marketplace URL (`bootstrap-marketplace-url`), and what
 * else core takes from that commit ({@link PluginsRepoFiles}: `bootstrap-haproxy`,
 * `bootstrap-sandbox-runtime`, `bootstrap-compose-ref`). Workspace entries are not published and are left to the offline half.
 */
export async function checkBootstrapNetwork(
  manifest: BootstrapManifest,
  opts: BootstrapNetworkOptions,
  extra: PluginsRepoFiles = {},
): Promise<NetworkProblem[]> {
  const npm = manifest.plugins.filter((e): e is NpmEntry => e.source === "npm");
  const out: NetworkProblem[] = [];
  const m = manifest.marketplace;
  if (m !== undefined && m.url !== MARKETPLACE_OFFICIAL_URL_DEFAULT) {
    // The manifest names the official marketplace; a mirror is read with --marketplace-url instead.
    out.push({
      rule: "bootstrap-marketplace-url",
      message: `marketplace.url is ${m.url}; the bootstrap plugins must come from the official marketplace ${MARKETPLACE_OFFICIAL_URL_DEFAULT}`,
    });
  }
  for (const e of npm) out.push(...(await checkNpmEntry(e, opts)));
  const needsRepo =
    npm.length > 0 ||
    extra.haproxy !== undefined ||
    extra.sandboxRuntime !== undefined ||
    (extra.contexts ?? []).length > 0;
  if (m !== undefined && needsRepo) {
    out.push(...(await checkMarketplace(m, npm, opts, extra)));
  }
  return out;
}
