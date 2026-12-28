import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import type {
  IsolationTestAdmission,
  KERNEL_ISOLATION_TEST_SEAMS,
  KernelAppOptions,
} from "@capybara-hq/kernel";

export type { IsolationTestAdmission };

/** What a test may ask of the kernel's isolation test seams ({@link isolationTestSeams}). */
export interface IsolationSeamsInput {
  /**
   * Per plugin name, the fixture admissions the isolated tier grants a config-declared archive:
   * `identitySourceFixture` and `pushProviderFixture` change nothing since the catalog marks
   * `identity-source@1` (catalog 11) and `push-provider@1` (catalog 10) isolatable, and so does
   * `objectStoreFixture` since catalog 15 marks `object-store@1`; they stay accepted until callers
   * stop passing them. `browserFullAccess` lets a plugin's client run in the page beside its
   * isolated server. `deviceProviderFixture` substitutes test archive provenance or enables the
   * device-local test gateway. It never changes placement.
   */
  admission?: Record<string, IsolationTestAdmission>;
  /**
   * Reviewed destinations the kernel's extension egress sends to local fakes, with the PEM CA their
   * TLS certificates chain to (`ca`). A `hostname` key maps every port of that hostname to IP
   * literals; a `hostname:port` key maps that origin only to one `{ address, port }`, e.g.
   * `{ "push.vendor.example:443": { address: "127.0.0.1", port: fake.port } }` for a fake on a
   * random port. The URL, the Host header and TLS SNI keep the reviewed hostname. Every other
   * destination follows the ordinary checks.
   */
  net?: { hosts: Record<string, string[] | IsolationNetTarget>; ca?: string };
}

/** A `hostname:port` entry of {@link IsolationSeamsInput.net}: where that origin connects. */
export interface IsolationNetTarget {
  address: string;
  port: number;
}

export type Seams = NonNullable<KernelAppOptions[typeof KERNEL_ISOLATION_TEST_SEAMS]>;

const ADMISSION_FLAGS = new Set([
  "browserFullAccess",
  "identitySourceFixture",
  "pushProviderFixture",
  "objectStoreFixture",
  "deviceProviderFixture",
  "httpRoutesFixture",
  "connectorFixture",
  "webFetchFixture",
  "embedsFixture",
]);
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const isValidPort = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65_535;

function parseAdmissionSeams(
  input: Record<string, IsolationTestAdmission> | undefined,
  plugins: readonly string[],
): Record<string, IsolationTestAdmission> {
  const entries: [string, IsolationTestAdmission][] = [];
  for (const [plugin, flags] of Object.entries(input ?? {})) {
    if (!plugins.includes(plugin)) {
      throw new Error(
        `isolation admission names ${plugin}, which is not among the kernel's extensions (${plugins.join(", ") || "none"})`,
      );
    }
    for (const [flag, value] of Object.entries(flags)) {
      if (!ADMISSION_FLAGS.has(flag) || value !== true) {
        throw new Error(
          `isolation admission of ${plugin}: ${flag} must be a known flag set to true`,
        );
      }
    }
    if (Object.keys(flags).length > 0) entries.push([plugin, { ...flags }]);
  }
  return Object.fromEntries(entries);
}

function parseNetHostEntry(
  key: string,
  target: string[] | IsolationNetTarget,
): string[] | IsolationNetTarget {
  const byPort = /^(.+):([0-9]{1,5})$/.exec(key);
  const host = byPort?.[1] ?? key;
  if (!HOSTNAME.test(host) || isIP(host) !== 0) {
    throw new Error(`isolation net host ${key} must be a hostname (not an IP literal)`);
  }
  if (Array.isArray(target)) {
    if (byPort !== null) {
      throw new Error(`isolation net host ${key}: a port-specific key maps to { address, port }`);
    }
    if (target.length === 0 || target.some((ip) => isIP(ip) === 0)) {
      throw new Error(`isolation net host ${key} must map to one or more IP literals`);
    }
    return [...target];
  }
  if (byPort === null || !isValidPort(Number(byPort[2]))) {
    throw new Error(
      `isolation net host ${key}: an { address, port } target needs a hostname:port key`,
    );
  }
  if (isIP(target.address) === 0 || !isValidPort(target.port)) {
    throw new Error(`isolation net host ${key} must map to an IP literal and a port 1-65535`);
  }
  return { address: target.address, port: target.port };
}

function parseNetSeams(input: NonNullable<IsolationSeamsInput["net"]>): NonNullable<Seams["net"]> {
  const entries: [string, string[] | IsolationNetTarget][] = [];
  for (const [key, target] of Object.entries(input.hosts)) {
    entries.push([key, parseNetHostEntry(key, target)]);
  }
  if (entries.length === 0) throw new Error("isolation net needs at least one host");
  return {
    hosts: Object.fromEntries(entries),
    ...(input.ca !== undefined && { ca: input.ca }),
  };
}

/**
 * The value of `KERNEL_ISOLATION_TEST_SEAMS` for `input`, checked against the plugins the kernel
 * loads: an admission must name one of `plugins` and set only known flags to `true`, and every
 * `net` host must be a hostname mapped to at least one IP literal. Undefined when `input` asks for
 * nothing (the kernel then decides exactly as in production).
 */
export function isolationTestSeams(
  input: IsolationSeamsInput,
  plugins: readonly string[],
): Seams | undefined {
  const admission = parseAdmissionSeams(input.admission, plugins);
  const net = input.net !== undefined ? parseNetSeams(input.net) : undefined;
  const hasAdmission = Object.keys(admission).length > 0;
  if (!hasAdmission && net === undefined) return undefined;
  return {
    ...(hasAdmission && { admission }),
    ...(net !== undefined && { net }),
  };
}

/** Throws unless every entry is an absolute path to a packed plugin archive. */
export function assertArchivePaths(extensions: readonly string[]): void {
  if (extensions.length === 0) {
    throw new Error("an isolated test kernel needs at least one archive");
  }
  for (const entry of extensions) {
    if (!isAbsolute(entry) || !entry.endsWith(".tgz")) {
      throw new Error(
        `isolated extensions are packed plugin archives (an absolute .tgz path), not ${entry}: pack the plugin with packPluginArchive`,
      );
    }
  }
}
