import { createHash } from "node:crypto";

/**
 * A device service name as an extension declares it (`permissions.deviceAccess.services`) and
 * names it in `ctx.deviceAccess`: 1 to 32 characters, a lower-case letter then letters, digits
 * and `-`.
 */
export const DEVICE_SERVICE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A device service id: what a device provider receives as the service's name. The kernel
 * namespaces every extension's service names by the extension (`<extension>.<name>`,
 * {@link deviceServiceId}), so two extensions declaring the same name never start, stop or reach
 * each other's process; the provider keys everything of a service (its state and code
 * directories, its socket, its process) by the id. At most 74 characters, one path segment.
 */
export const DEVICE_SERVICE_ID_RE = /^[a-z][a-z0-9-]{1,40}\.[a-z][a-z0-9-]{0,31}$/;

/**
 * The device service id of an extension's service (`<extension>.<name>`,
 * {@link DEVICE_SERVICE_ID_RE}). Throws a `TypeError` for an extension name that is not one or a
 * service name breaking {@link DEVICE_SERVICE_NAME_RE}.
 */
export function deviceServiceId(extension: string, name: string): string {
  const id = `${extension}.${name}`;
  if (!DEVICE_SERVICE_NAME_RE.test(name) || !DEVICE_SERVICE_ID_RE.test(id))
    throw new TypeError(
      `Invalid device service ${JSON.stringify(name)} of extension ${JSON.stringify(extension)}`,
    );
  return id;
}

/**
 * A long-lived service process in a device ({@link DeviceProvider.ensureService}), started on an
 * extension's behalf. It runs under the device's own sandbox (not under any one call's write
 * roots) and under the device's network rules (`opts.rules` of `ensureService`, never wider), writes
 * only in its own state directory (outside every project root; `files` are written before start
 * into its code directory, read only for the service where the provider can separate code from
 * state, else the state directory), and is killed with the instance on suspend and destroy. It
 * speaks the service socket protocol (`device-service.ts`).
 */
export interface DeviceServiceSpec {
  /**
   * One service per name per device. In `ctx.deviceAccess.ensureService` the extension's service
   * name ({@link DEVICE_SERVICE_NAME_RE}); a provider receives the kernel's service id in its place
   * (`<extension>.<name>`, {@link DEVICE_SERVICE_ID_RE}).
   */
  name: string;
  /** The provider supplies Node 22 or later. */
  runtime: "node";
  /**
   * The script to run: one of the `files` keys. The process runs
   * `node <codeDir ?? stateDir>/<entry>` (the code directory where the provider keeps code apart,
   * else the state directory) with the state directory as its working directory; that exact command passes the command review.
   */
  entry: string;
  args: string[];
  /**
   * Written into the service's code directory before start (read only for the service where the
   * provider separates code from state, else the state directory), keyed by relative path: no
   * absolute path, no `..` or `.` segment, no empty segment, no backslash, no NUL (the kernel
   * refuses a spec that breaks this before any provider call). The combined size must not exceed
   * DEVICE_SERVICE_FILES_MAX_BYTES (64 MiB).
   */
  files: Record<string, Uint8Array>;
  /**
   * Extra environment of the process (shown to the command review as `env K=V …`). The kernel
   * refuses `NODE_*`, `PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_ENGINES`,
   * `LD_*`, `DYLD_*`, `CAPYBARA_*` and the proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`,
   * `NO_PROXY`, `ALL_PROXY`, `FTP_PROXY`), any case: they change what runs or what it trusts, or
   * the provider sets them itself.
   */
  env?: Record<string, string>;
  /**
   * The service runs on the owner's personal machine outside the device sandbox (a host service),
   * not in the device's sandbox. Only from a provider declaring `hostServices`, and only for a
   * service the extension lists in `permissions.deviceAccess.hostServices`; the kernel refuses it
   * otherwise (`host_not_declared`) and when the machine's owner refused host services on it
   * (`host_consent_missing`).
   *
   * Only a reviewed platform plugin may run a host service. It must keep every descendant
   * inside the assigned containment. Never escape through a detached session, double fork
   * or reparenting. The reported containment mode grants no permission.
   */
  host?: true;
}

/** A device service's state ({@link DeviceProvider.ensureService}). */
export interface DeviceServiceStatus {
  /**
   * The name the status was asked for: the service id from a provider, the extension's service
   * name from `ctx.deviceAccess`.
   */
  name: string;
  state: "running" | "stopped";
  /** ISO 8601 time the running process started; null when stopped. */
  startedAt: string | null;
  /**
   * The service's state directory in the device (absolute), also when it is stopped: its working
   * directory and write root (its `files` too, unless the provider keeps code apart). The kernel
   * reviews the launch against it.
   */
  stateDir: string;
  /**
   * The directory the entry runs from (absolute), when the provider keeps the service's code
   * apart from its state (read only for the service); absent: the state directory. Known before
   * the first start like `stateDir`. The kernel's launch review shows
   * `node <codeDir ?? stateDir>/<entry>`, so a provider runs exactly that.
   */
  codeDir?: string;
  /**
   * The {@link deviceServiceFilesDigest} of the files the running process was started from, when
   * the provider knows it (absent when stopped). The kernel compares it with the spec's files: a
   * running service on other files (an upgraded extension) gets a reviewed start, which restarts
   * it on the new files.
   */
  filesDigest?: string;
}

/**
 * The digest of a service's files: `sha256:` and the hex SHA-256 over each file in path order
 * (path, NUL, byte length, NUL, bytes). Providers report it in {@link DeviceServiceStatus} and
 * may send it to a machine instead of the files.
 */
export function deviceServiceFilesDigest(files: Record<string, Uint8Array>): string {
  const cached = digests.get(files);
  if (cached !== undefined) return cached;
  const digest = digestOf(files);
  digests.set(files, digest);
  return digest;
}

/**
 * Digests already computed, by files object: a plugin passes the same `files` object on every
 * call (its service files are read once), and a browser's are megabytes. Callers never mutate a
 * spec's files after building it.
 */
const digests = new WeakMap<Record<string, Uint8Array>, string>();

/**
 * A fixed input and its {@link deviceServiceFilesDigest}, for the tests of every implementation
 * of the digest (the SDK's, capybara-device's, a provider's own): one that disagrees would restart
 * every running service at every ensure.
 */
export const DEVICE_SERVICE_FILES_DIGEST_VECTOR: {
  readonly files: Readonly<Record<string, string>>;
  readonly digest: string;
} = Object.freeze({
  files: Object.freeze({
    "main.js": "console.log(1)\n",
    "lib/a.js": "export const a = 1;\n",
    empty: "",
  }),
  digest: "sha256:7b3959ff2e10237b9f1a255bbecb5dacebd31422fe734b2867403e42913432a5",
});

function digestOf(files: Record<string, Uint8Array>): string {
  const h = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const data = files[path] as Uint8Array;
    h.update(`${path}\0${data.byteLength}\0`);
    h.update(data);
  }
  return `sha256:${h.digest("hex")}`;
}

/**
 * A message stream to a device service ({@link DeviceProvider.openStream},
 * `DialInChannel.openStream`): whole messages both ways, flow-controlled by credit.
 */
export interface DeviceStream {
  /** Sends one message; resolves when the peer has credit for it (backpressure). */
  send(message: Uint8Array): Promise<void>;
  /** The peer's messages, in order; ends when the stream closes. */
  readonly messages: AsyncIterable<Uint8Array>;
  /** Closes the stream (idempotent); `reason` reaches the peer. */
  close(reason?: string): void;
  /** Resolves once the stream is closed, by either side, with the reason. */
  readonly closed: Promise<{ reason: string }>;
}
