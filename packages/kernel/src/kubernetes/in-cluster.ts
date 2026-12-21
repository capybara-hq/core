import { type FileHandle, open, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { KubernetesError } from "./errors.js";

/**
 * In-cluster credentials, the only kind the kernel's Kubernetes client accepts: the projected
 * service account token, the cluster CA and the API server address from the environment the
 * kubelet sets. No kubeconfig, no exec credential plugins, no proxies.
 */

export const SERVICE_ACCOUNT_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
/** The name the API server's certificate is checked against (and sent as SNI). */
export const API_SERVER_NAME = "kubernetes.default.svc";

const MAX_TOKEN_BYTES = 64 * 1024;
const MAX_CA_BYTES = 1024 * 1024;
const MAX_NAMESPACE_BYTES = 253;
const PEM_CERTIFICATE = "-----BEGIN CERTIFICATE-----";
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

async function readBounded(path: string, max: number, what: string): Promise<string> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(max + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > max) throw new KubernetesError("config", `${what} is larger than ${max} bytes`);
    }
    return buffer.subarray(0, size).toString("utf8");
  } catch (error) {
    if (error instanceof KubernetesError) throw error;
    throw new KubernetesError("config", `${what} cannot be read`, { cause: error });
  } finally {
    await handle?.close();
  }
}

/**
 * The service account token, re-read when the kubelet rotates it. Each call stats the file (a
 * cheap check that sees the projection's atomic swap: a new inode, size or mtime) and re-reads
 * only on change; {@link invalidate} forces a read for the request retried after a 401.
 */
export class ServiceAccountToken {
  // ECMAScript private fields: never enumerated, so JSON.stringify, util.inspect and loggers that
  // walk the connection cannot reach the token.
  #cached: { key: string; token: string } | undefined;
  #forced = false;

  constructor(readonly path: string) {}

  async token(): Promise<string> {
    let key: string;
    try {
      const s = await stat(this.path);
      key = `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch (error) {
      throw new KubernetesError("config", "the service account token cannot be read", {
        cause: error,
      });
    }
    if (this.#cached && this.#cached.key === key && !this.#forced) return this.#cached.token;
    const token = (
      await readBounded(this.path, MAX_TOKEN_BYTES, "the service account token")
    ).trim();
    if (token === "" || /\s/.test(token)) {
      throw new KubernetesError("config", "the service account token is empty or malformed");
    }
    this.#cached = { key, token };
    this.#forced = false;
    return token;
  }

  /** The next {@link token} call reads the file even when it looks unchanged. */
  invalidate(): void {
    this.#forced = true;
  }
}

export interface KubernetesConnection {
  /** `https://HOST:PORT`, an IPv6 host in brackets. */
  readonly origin: string;
  readonly host: string;
  readonly port: number;
  /** TLS server name checked against the certificate and sent as SNI. */
  readonly servername: string;
  /** The only CA the client trusts (not the system roots). */
  readonly caPem: string;
  /** The pod's own namespace, when the namespace file was readable. */
  readonly namespace: string | undefined;
  readonly token: ServiceAccountToken;
}

export interface InClusterOptions {
  /** Directory with `token`, `ca.crt` and `namespace` (default {@link SERVICE_ACCOUNT_DIR}). */
  serviceAccountDir?: string;
  tokenPath?: string;
  caPath?: string;
  namespacePath?: string;
  /** Source of `KUBERNETES_SERVICE_HOST` / `KUBERNETES_SERVICE_PORT` (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Reads the in-cluster connection. The CA is read once; the token on every request. */
export async function loadInClusterConnection(
  options: InClusterOptions = {},
): Promise<KubernetesConnection> {
  const dir = options.serviceAccountDir ?? SERVICE_ACCOUNT_DIR;
  const env = options.env ?? process.env;
  const host = env.KUBERNETES_SERVICE_HOST?.trim();
  const portText = env.KUBERNETES_SERVICE_PORT?.trim();
  if (!host || !portText) {
    throw new KubernetesError(
      "config",
      "KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be set (in-cluster only)",
    );
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new KubernetesError("config", "KUBERNETES_SERVICE_PORT is not a port number");
  }
  if (isIP(host) === 0 && !DNS_LABEL.test(host.split(".")[0] ?? "")) {
    throw new KubernetesError("config", "KUBERNETES_SERVICE_HOST is not a host");
  }
  const caPem = await readBounded(options.caPath ?? join(dir, "ca.crt"), MAX_CA_BYTES, "ca.crt");
  if (!caPem.includes(PEM_CERTIFICATE)) {
    throw new KubernetesError("config", "ca.crt holds no PEM certificate");
  }
  let namespace: string | undefined;
  try {
    const raw = (
      await readBounded(
        options.namespacePath ?? join(dir, "namespace"),
        MAX_NAMESPACE_BYTES,
        "namespace",
      )
    ).trim();
    namespace = DNS_LABEL.test(raw) ? raw : undefined;
  } catch {
    namespace = undefined;
  }
  const token = new ServiceAccountToken(options.tokenPath ?? join(dir, "token"));
  // Fail at startup, not on the first request, when the token is missing.
  await token.token();
  const hostPart = isIP(host) === 6 ? `[${host}]` : host;
  return {
    origin: `https://${hostPart}:${port}`,
    host,
    port,
    servername: API_SERVER_NAME,
    caPem,
    namespace,
    token,
  };
}
