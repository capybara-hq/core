import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { type WebSocket, WebSocketServer } from "ws";
import { selfSignedCertificate } from "./certificate.js";
import { formatQuantity, parseQuantity } from "./quantity.js";

/**
 * A fake Kubernetes API server for the kernel's in-house client (spec
 * `2026-12-21-kubernetes-isolation-backend-design`, plan task C1). HTTPS with a generated
 * self-signed certificate (its own CA), a bearer token written to a service account directory
 * like the kubelet's projection, and in memory, per namespace:
 *
 * - `pods` (create, get, list, watch, delete), `leases` (`coordination.k8s.io/v1`: create, get,
 *   list, update, delete), `persistentvolumeclaims` and `networkpolicies` (`networking.k8s.io/v1`:
 *   create, get, list, delete), `resourcequotas` (get, list, watch; set by the test). Any other
 *   verb answers 405. `dryRun=All` runs admission and quota without persisting.
 * - Admission: the pluggable {@link FakeKubernetesOptions.admission} hook (to run the VAP fixtures;
 *   a denial answers like a ValidatingAdmissionPolicy, 422 `Invalid` by default), then quota: a pod
 *   that exceeds a ResourceQuota answers 403 `Forbidden` `exceeded quota: …` as the real quota
 *   admission does. Pods in phase Succeeded / Failed stop counting.
 * - Deleting a Lease (unless `propagationPolicy: Orphan`) deletes the pods that name it in their
 *   `ownerReferences`, as the garbage collector would.
 * - Watch: one global resourceVersion counter and an event history; a watch from a
 *   resourceVersion replays what came after it. {@link FakeKubernetes.expireWatchHistory} makes
 *   every older resourceVersion "too old" (an ERROR event with a 410 Status, as the real server
 *   answers a watch), {@link FakeKubernetes.goneNextWatch} answers the next watch with 410 (HTTP
 *   or event), {@link FakeKubernetes.dropWatches} cuts the open streams, and
 *   {@link FakeKubernetes.bookmark} sends BOOKMARK events to watches that allowed them.
 * - TokenReview (`authentication.k8s.io/v1`) for tokens minted by
 *   {@link FakeKubernetes.mintToken}, bound to a pod like a projected service account token: the
 *   user is `system:serviceaccount:NS:SA` with the `authentication.kubernetes.io/pod-name` /
 *   `pod-uid` extras. A review without audiences checks the API server's own audience; a token
 *   with no audience in common, past its expiry or whose pod is gone does not authenticate.
 * - SelfSubjectAccessReview (`authorization.k8s.io/v1`) answered from an allow list.
 * - Cluster-scoped `get` by name only (no list, no watch): namespaces (`kube-system` is seeded),
 *   RuntimeClasses (`node.k8s.io/v1`) and ValidatingAdmissionPolicies and their bindings
 *   (`admissionregistration.k8s.io/v1`), seeded with {@link FakeKubernetes.setClusterObject}.
 * - `pods/exec` over WebSocket speaking `v5.channel.k8s.io`, scripted by
 *   {@link FakeKubernetes.onExec}.
 *
 * A wrong bearer token answers 401. {@link FakeKubernetes.rotateToken} replaces the token file
 * (atomic rename, as the kubelet's projection swaps it) and from then on accepts only the new
 * token. {@link FakeKubernetes.respondNext}
 * answers the next matching request with raw bytes (oversized or malformed bodies).
 */

export type FakeKubernetesResource =
  | "configmaps"
  | "pods"
  | "leases"
  | "persistentvolumeclaims"
  | "networkpolicies"
  | "resourcequotas";

// biome-ignore lint/suspicious/noExplicitAny: fake objects are free-form JSON
export type FakeObject = Record<string, any>;

export interface FakeAdmissionRequest {
  resource: FakeKubernetesResource;
  namespace: string;
  operation: "CREATE" | "UPDATE";
  object: FakeObject;
  dryRun: boolean;
}

export type FakeAdmissionResult =
  | { allowed: true }
  | {
      allowed: false;
      message: string;
      /** The Status reason; its HTTP code follows it (default `Invalid`, 422). */
      reason?: "Invalid" | "Forbidden" | "BadRequest";
      /** Named in the message like a real denial (default `capybara-sandbox-shape`). */
      policy?: string;
      binding?: string;
    };

export type FakeAdmission = (request: FakeAdmissionRequest) => FakeAdmissionResult;

/** One SelfSubjectAccessReview allow rule; `*` matches anything. */
export interface FakeAccessRule {
  verb: string;
  resource: string;
  group?: string;
  subresource?: string;
  namespace?: string;
}

export interface FakeKubernetesOptions {
  admission?: FakeAdmission;
  /** SelfSubjectAccessReview allow list (default: everything allowed). */
  access?: FakeAccessRule[];
  /** DNS names in the server certificate (default `kubernetes.default.svc` and friends). */
  certificateNames?: string[];
  /** The subprotocol the exec endpoint selects regardless of the offer (tests a wrong answer). */
  execProtocol?: string;
}

export interface FakeTokenBinding {
  namespace: string;
  serviceAccount: string;
  podName?: string;
  podUid?: string;
  /** The token's audiences (default the API server's, `https://kubernetes.default.svc`). */
  audiences?: string[];
  /** After this the token no longer authenticates (default: never). */
  expiresAt?: Date;
}

/** Cluster-scoped objects the fake serves by name only (no list, no watch). */
export type FakeClusterResource =
  | "namespaces"
  | "runtimeclasses"
  | "validatingadmissionpolicies"
  | "validatingadmissionpolicybindings";

export interface FakeExecSession {
  namespace: string;
  pod: string;
  container: string | undefined;
  command: string[];
  /** stdin payloads, ending at the client's close-channel frame for stdin or the socket's end. */
  stdin: AsyncIterable<Buffer>;
  /** Byte sizes of the stdin messages received (channel byte included). */
  stdinFrames: number[];
  /** Terminal sizes received on the resize channel. */
  resizes: Array<{ Width: number; Height: number }>;
  stdout(data: string | Uint8Array): void;
  stderr(data: string | Uint8Array): void;
  /** Sends a raw WebSocket message (channel byte included). */
  send(frame: Buffer): void;
  /** Ends with a Success Status (0) or a NonZeroExitCode Status, then closes. */
  exit(code: number): void;
  /** Ends with this Status object on the error channel, then closes. */
  fail(status: FakeObject): void;
}

export type FakeExecHandler = (session: FakeExecSession) => void | Promise<void>;

export interface FakeKubernetesRequest {
  method: string;
  path: string;
  query: URLSearchParams;
}

export interface FakeRawResponse {
  status: number;
  body: string | Buffer;
  contentType?: string;
}

export interface FakeWatchInfo {
  resource: FakeKubernetesResource;
  namespace: string;
  resourceVersion: string | null;
  labelSelector: string | null;
  allowWatchBookmarks: boolean;
}

export interface FakeKubernetes {
  /** `https://127.0.0.1:PORT`. */
  url: string;
  host: string;
  port: number;
  /** PEM of the server certificate, which is its own CA. */
  caPem: string;
  /** A service account directory with `token`, `ca.crt` and `namespace` files. */
  serviceAccountDir: string;
  tokenPath: string;
  caPath: string;
  namespacePath: string;
  /** `KUBERNETES_SERVICE_HOST` / `_PORT` for this server. */
  env: { KUBERNETES_SERVICE_HOST: string; KUBERNETES_SERVICE_PORT: string };
  /** The bearer token the server accepts now. */
  readonly token: string;
  /**
   * Accepts only a new token from now on and writes it to the token file (atomic rename), unless
   * `write` is false (the test then writes the file itself).
   */
  rotateToken(options?: { write?: boolean }): Promise<string>;
  setAdmission(admission: FakeAdmission | undefined): void;
  setAccess(rules: FakeAccessRule[]): void;
  /** Creates or replaces a ResourceQuota; `priorityClass` scopes it to pods of that class. */
  setQuota(
    namespace: string,
    name: string,
    hard: Record<string, string>,
    scope?: { priorityClass: string },
  ): void;
  /**
   * Creates or replaces a cluster-scoped object (namespace, RuntimeClass, admission policy or
   * binding), served by name only; returns it as stored (uid, resourceVersion filled in).
   */
  setConfigMap(namespace: string, name: string, data: Record<string, string>): void;
  setClusterObject(resource: FakeClusterResource, object: FakeObject): FakeObject;
  clusterObject(resource: FakeClusterResource, name: string): FakeObject | undefined;
  /** Mints a token TokenReview accepts, bound as given. */
  mintToken(binding: FakeTokenBinding): string;
  object(resource: FakeKubernetesResource, namespace: string, name: string): FakeObject | undefined;
  objects(resource: FakeKubernetesResource, namespace: string): FakeObject[];
  /** Merges `status` into the pod's status (a kubelet update) and emits MODIFIED. */
  setPodStatus(namespace: string, name: string, status: FakeObject): FakeObject;
  /**
   * Compacts the history: every resourceVersion older than the current one is too old for a
   * watch (410 as an ERROR event). A watch from the current version still works, as on a real
   * server.
   */
  expireWatchHistory(): void;
  /** Answers the next watch with 410 Gone, as an HTTP status or as an ERROR event. */
  goneNextWatch(mode: "http" | "event"): void;
  /** Cuts every open watch stream; returns how many. */
  dropWatches(): number;
  /** Sends a BOOKMARK at the current resourceVersion to every watch that allowed bookmarks. */
  bookmark(): void;
  /** Resolves on the next watch request that `match` accepts (already open when it resolves). */
  nextWatch(match?: (watch: FakeWatchInfo) => boolean): Promise<FakeWatchInfo>;
  /** Answers the next request `match` accepts with `response` instead of the API. */
  respondNext(match: (request: FakeKubernetesRequest) => boolean, response: FakeRawResponse): void;
  onExec(handler: FakeExecHandler | undefined): void;
  /** Every request, with the TLS server name the client sent. */
  readonly requests: Array<FakeKubernetesRequest & { serverName: string | undefined }>;
  close(): Promise<void>;
}

interface ResourceDef {
  prefix: string;
  apiVersion: string;
  kind: string;
  /** Singular display name in messages (`pods "x" not found` uses the plural, as the server). */
  qualified: string;
  verbs: ReadonlySet<string>;
}

const RESOURCES: Record<FakeKubernetesResource, ResourceDef> = {
  pods: {
    prefix: "/api/v1",
    apiVersion: "v1",
    kind: "Pod",
    qualified: "pods",
    verbs: new Set(["get", "list", "watch", "create", "delete"]),
  },
  configmaps: {
    prefix: "/api/v1",
    apiVersion: "v1",
    kind: "ConfigMap",
    qualified: "configmaps",
    verbs: new Set(["get"]),
  },
  persistentvolumeclaims: {
    prefix: "/api/v1",
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    qualified: "persistentvolumeclaims",
    verbs: new Set(["get", "list", "create", "delete"]),
  },
  resourcequotas: {
    prefix: "/api/v1",
    apiVersion: "v1",
    kind: "ResourceQuota",
    qualified: "resourcequotas",
    verbs: new Set(["get", "list", "watch"]),
  },
  leases: {
    prefix: "/apis/coordination.k8s.io/v1",
    apiVersion: "coordination.k8s.io/v1",
    kind: "Lease",
    qualified: "leases.coordination.k8s.io",
    verbs: new Set(["get", "list", "create", "update", "delete"]),
  },
  networkpolicies: {
    prefix: "/apis/networking.k8s.io/v1",
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    qualified: "networkpolicies.networking.k8s.io",
    verbs: new Set(["get", "list", "create", "delete"]),
  },
};

const ROUTE =
  /^(\/api\/v1|\/apis\/coordination\.k8s\.io\/v1|\/apis\/networking\.k8s\.io\/v1)\/namespaces\/([a-z0-9-]+)\/([a-z]+)(?:\/([a-z0-9.-]+))?(?:\/(exec))?$/;
const EXEC_PROTOCOL = "v5.channel.k8s.io";
const API_AUDIENCE = "https://kubernetes.default.svc";
const DEFAULT_POLICY = "capybara-sandbox-shape";
const CLUSTER_ROUTE =
  /^(\/api\/v1|\/apis\/node\.k8s\.io\/v1|\/apis\/admissionregistration\.k8s\.io\/v1)\/(namespaces|runtimeclasses|validatingadmissionpolicies|validatingadmissionpolicybindings)(?:\/([a-z0-9.-]+))?$/;
const CLUSTER_RESOURCES: Record<
  FakeClusterResource,
  { prefix: string; apiVersion: string; kind: string }
> = {
  namespaces: { prefix: "/api/v1", apiVersion: "v1", kind: "Namespace" },
  runtimeclasses: {
    prefix: "/apis/node.k8s.io/v1",
    apiVersion: "node.k8s.io/v1",
    kind: "RuntimeClass",
  },
  validatingadmissionpolicies: {
    prefix: "/apis/admissionregistration.k8s.io/v1",
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
  },
  validatingadmissionpolicybindings: {
    prefix: "/apis/admissionregistration.k8s.io/v1",
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
  },
};
const MAX_REQUEST_BODY = 4 * 1024 * 1024;
const POD_NAME_EXTRA = "authentication.kubernetes.io/pod-name";
const POD_UID_EXTRA = "authentication.kubernetes.io/pod-uid";

const CODE_OF_REASON: Record<string, number> = {
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  MethodNotAllowed: 405,
  AlreadyExists: 409,
  Conflict: 409,
  Gone: 410,
  RequestEntityTooLarge: 413,
  Invalid: 422,
};

const status = (reason: string, message: string, details?: FakeObject): FakeObject => ({
  kind: "Status",
  apiVersion: "v1",
  metadata: {},
  status: "Failure",
  message,
  reason,
  ...(details ? { details } : {}),
  code: CODE_OF_REASON[reason] ?? 500,
});

const clone = <T>(value: T): T => structuredClone(value);

type Selector = (labels: Record<string, string>) => boolean;

function parseSelector(raw: string | null): Selector {
  if (raw === null || raw === "") return () => true;
  const terms = raw.split(",").map((term) => {
    const notEqual = /^([^!=]+)!=(.*)$/.exec(term);
    if (notEqual) return (l: Record<string, string>) => l[notEqual[1] as string] !== notEqual[2];
    const equal = /^([^!=]+)==?(.*)$/.exec(term);
    if (equal) return (l: Record<string, string>) => l[equal[1] as string] === equal[2];
    return (l: Record<string, string>) => term in l;
  });
  return (labels) => terms.every((t) => t(labels));
}

const labelsOf = (object: FakeObject): Record<string, string> => object.metadata?.labels ?? {};

/** Effective pod usage the way quota computes it: sum of containers, at least each init. */
function podUsage(pod: FakeObject, resource: string): number | undefined {
  const [kind, name] = resource.split(".") as [string, string];
  const field = kind === "limits" ? "limits" : kind === "requests" ? "requests" : undefined;
  if (field === undefined) return undefined;
  const read = (c: FakeObject): number | undefined => {
    const raw = c.resources?.[field]?.[name];
    return typeof raw === "string" ? parseQuantity(raw) : undefined;
  };
  const containers: FakeObject[] = pod.spec?.containers ?? [];
  const inits: FakeObject[] = pod.spec?.initContainers ?? [];
  let sum = 0;
  for (const c of containers) {
    const v = read(c);
    if (v === undefined) return undefined;
    sum += v;
  }
  for (const c of inits) sum = Math.max(sum, read(c) ?? 0);
  return sum;
}

const terminal = (pod: FakeObject) =>
  pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed";

export async function startFakeKubernetes(
  options: FakeKubernetesOptions = {},
): Promise<FakeKubernetes> {
  const names = options.certificateNames ?? [
    "kubernetes.default.svc",
    "kubernetes.default",
    "kubernetes",
  ];
  const { cert, key } = selfSignedCertificate(names, ["127.0.0.1"]);
  const serviceAccountDir = await mkdtemp(join(tmpdir(), "cap-fake-k8s-"));
  const tokenPath = join(serviceAccountDir, "token");
  const caPath = join(serviceAccountDir, "ca.crt");
  const namespacePath = join(serviceAccountDir, "namespace");
  let token = randomBytes(24).toString("base64url");
  const writeAtomic = async (path: string, content: string) => {
    const temp = `${path}.${randomBytes(4).toString("hex")}`;
    await writeFile(temp, content, { mode: 0o600 });
    await rename(temp, path);
  };
  await writeAtomic(tokenPath, token);
  await writeAtomic(caPath, cert);
  await writeAtomic(namespacePath, "capybara");

  let admission = options.admission;
  let access = options.access ?? [{ verb: "*", resource: "*" }];
  let execHandler: FakeExecHandler | undefined;
  let resourceVersion = 0;
  let historyFloor = 0;
  let goneNext: "http" | "event" | undefined;
  const store = new Map<string, Map<string, FakeObject>>();
  const history: Array<{
    rv: number;
    resource: FakeKubernetesResource;
    namespace: string;
    type: string;
    object: FakeObject;
  }> = [];
  interface Watcher extends FakeWatchInfo {
    res: ServerResponse;
    selector: Selector;
  }
  const watchers = new Set<Watcher>();
  const watchWaiters: Array<{
    match: (w: FakeWatchInfo) => boolean;
    resolve: (w: FakeWatchInfo) => void;
  }> = [];
  const overrides: Array<{
    match: (r: FakeKubernetesRequest) => boolean;
    response: FakeRawResponse;
  }> = [];
  const minted = new Map<string, FakeTokenBinding>();
  const clusterStore = new Map<string, FakeObject>();
  const putCluster = (resource: FakeClusterResource, object: FakeObject): FakeObject => {
    const def = CLUSTER_RESOURCES[resource];
    const name = object.metadata?.name;
    if (typeof name !== "string" || name === "") throw new Error("metadata.name is required");
    const existing = clusterStore.get(`${resource}/${name}`);
    const stored: FakeObject = {
      ...clone(object),
      apiVersion: def.apiVersion,
      kind: def.kind,
      metadata: {
        ...clone(object.metadata),
        uid: object.metadata.uid ?? existing?.metadata.uid ?? randomUUID(),
        resourceVersion: String(++resourceVersion),
        creationTimestamp: existing?.metadata.creationTimestamp ?? new Date().toISOString(),
      },
    };
    clusterStore.set(`${resource}/${name}`, stored);
    return clone(stored);
  };
  // A cluster always has kube-system; its UID is the cluster identity (spec §7.5).
  putCluster("namespaces", { metadata: { name: "kube-system" } });
  const requests: Array<FakeKubernetesRequest & { serverName: string | undefined }> = [];
  const sockets = new Set<Socket>();

  const bucket = (resource: FakeKubernetesResource, namespace: string) => {
    const key = `${resource}/${namespace}`;
    let map = store.get(key);
    if (!map) {
      map = new Map();
      store.set(key, map);
    }
    return map;
  };
  const nextRv = () => String(++resourceVersion);

  const write = (watcher: Watcher, type: string, object: FakeObject) => {
    watcher.res.write(`${JSON.stringify({ type, object })}\n`);
  };
  const emit = (
    resource: FakeKubernetesResource,
    namespace: string,
    type: string,
    object: FakeObject,
  ) => {
    const rv = Number(object.metadata.resourceVersion);
    history.push({ rv, resource, namespace, type, object: clone(object) });
    for (const watcher of watchers) {
      if (watcher.resource !== resource || watcher.namespace !== namespace) continue;
      if (watcher.selector(labelsOf(object))) write(watcher, type, object);
    }
  };

  const quotaApplies = (quota: FakeObject, pod: FakeObject) => {
    const scoped: string | undefined =
      quota.spec?.scopeSelector?.matchExpressions?.[0]?.values?.[0];
    return scoped === undefined || pod.spec?.priorityClassName === scoped;
  };
  const quotaUsed = (namespace: string, quota: FakeObject): Record<string, number> => {
    const used: Record<string, number> = {};
    for (const resource of Object.keys(quota.spec.hard)) used[resource] = 0;
    for (const pod of bucket("pods", namespace).values()) {
      if (terminal(pod) || !quotaApplies(quota, pod)) continue;
      for (const resource of Object.keys(used)) {
        used[resource] =
          (used[resource] as number) + (resource === "pods" ? 1 : (podUsage(pod, resource) ?? 0));
      }
    }
    return used;
  };
  const refreshQuotas = (namespace: string) => {
    for (const quota of bucket("resourcequotas", namespace).values()) {
      const used = Object.fromEntries(
        Object.entries(quotaUsed(namespace, quota)).map(([r, v]) => [r, formatQuantity(r, v)]),
      );
      if (JSON.stringify(used) === JSON.stringify(quota.status?.used)) continue;
      quota.status = { hard: { ...quota.spec.hard }, used };
      quota.metadata.resourceVersion = nextRv();
      emit("resourcequotas", namespace, "MODIFIED", quota);
    }
  };
  /** The quota refusal for creating `pod`, if any. */
  const quotaRefusal = (namespace: string, pod: FakeObject): FakeObject | undefined => {
    const name = pod.metadata.name as string;
    for (const quota of bucket("resourcequotas", namespace).values()) {
      if (!quotaApplies(quota, pod)) continue;
      const used = quotaUsed(namespace, quota);
      const exceeded: string[] = [];
      const requested: string[] = [];
      const usedText: string[] = [];
      const limited: string[] = [];
      for (const [resource, hardRaw] of Object.entries(quota.spec.hard as Record<string, string>)) {
        const want = resource === "pods" ? 1 : podUsage(pod, resource);
        if (want === undefined) {
          return status(
            "Forbidden",
            `pods "${name}" is forbidden: failed quota: ${quota.metadata.name}: must specify ${resource}`,
          );
        }
        const hard = parseQuantity(hardRaw);
        const now = used[resource] as number;
        if (now + want > hard) {
          exceeded.push(resource);
          requested.push(`${resource}=${formatQuantity(resource, want)}`);
          usedText.push(`${resource}=${formatQuantity(resource, now)}`);
          limited.push(`${resource}=${hardRaw}`);
        }
      }
      if (exceeded.length > 0) {
        return status(
          "Forbidden",
          `pods "${name}" is forbidden: exceeded quota: ${quota.metadata.name}, requested: ${requested.join(",")}, used: ${usedText.join(",")}, limited: ${limited.join(",")}`,
          { name, kind: "pods" },
        );
      }
    }
    return undefined;
  };

  const send = (res: ServerResponse, code: number, body: FakeObject) => {
    const text = JSON.stringify(body);
    res.writeHead(code, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  };
  const fail = (res: ServerResponse, body: FakeObject) => send(res, body.code as number, body);

  const readBody = async (req: IncomingMessage): Promise<FakeObject | undefined> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_REQUEST_BODY) return undefined;
      chunks.push(chunk as Buffer);
    }
    if (size === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return typeof parsed === "object" && parsed !== null ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  const authorized = (req: IncomingMessage) => req.headers.authorization === `Bearer ${token}`;

  const admit = (
    request: FakeAdmissionRequest,
    def: ResourceDef,
    name: string,
  ): FakeObject | undefined => {
    const verdict = admission?.(request);
    if (verdict === undefined || verdict.allowed) return undefined;
    const reason = verdict.reason ?? "Invalid";
    const policy = verdict.policy ?? DEFAULT_POLICY;
    const binding = verdict.binding ?? DEFAULT_POLICY;
    return status(
      reason,
      `${def.qualified} "${name}" is forbidden: ValidatingAdmissionPolicy '${policy}' with binding '${binding}' denied request: ${verdict.message}`,
      { name, kind: request.resource },
    );
  };

  const removeObject = (
    resource: FakeKubernetesResource,
    namespace: string,
    name: string,
  ): FakeObject | undefined => {
    const map = bucket(resource, namespace);
    const object = map.get(name);
    if (!object) return undefined;
    map.delete(name);
    object.metadata.resourceVersion = nextRv();
    emit(resource, namespace, "DELETED", object);
    if (resource === "pods") refreshQuotas(namespace);
    if (resource === "leases") {
      // The garbage collector: dependants of a deleted owner go too.
      const uid = object.metadata.uid;
      for (const pod of [...bucket("pods", namespace).values()]) {
        const owners: FakeObject[] = pod.metadata.ownerReferences ?? [];
        if (owners.some((o) => o.uid === uid)) removeObject("pods", namespace, pod.metadata.name);
      }
    }
    return object;
  };

  const handleWatch = (
    req: IncomingMessage,
    res: ServerResponse,
    resource: FakeKubernetesResource,
    namespace: string,
    query: URLSearchParams,
  ) => {
    const rvParam = query.get("resourceVersion");
    const gone = status("Gone", "too old resource version");
    const mode = goneNext;
    goneNext = undefined;
    if (mode === "http") return fail(res, gone);
    res.writeHead(200, { "content-type": "application/json" });
    res.flushHeaders();
    const expired = rvParam !== null && rvParam !== "" && Number(rvParam) < historyFloor;
    if (mode === "event" || expired) {
      res.end(`${JSON.stringify({ type: "ERROR", object: gone })}\n`);
      return;
    }
    const info: FakeWatchInfo = {
      resource,
      namespace,
      resourceVersion: rvParam,
      labelSelector: query.get("labelSelector"),
      allowWatchBookmarks: query.get("allowWatchBookmarks") === "true",
    };
    const watcher: Watcher = { ...info, res, selector: parseSelector(info.labelSelector) };
    if (rvParam === null || rvParam === "") {
      for (const object of bucket(resource, namespace).values()) {
        if (watcher.selector(labelsOf(object))) write(watcher, "ADDED", object);
      }
    } else {
      const from = Number(rvParam);
      for (const event of history) {
        if (event.rv <= from || event.resource !== resource || event.namespace !== namespace)
          continue;
        if (watcher.selector(labelsOf(event.object))) write(watcher, event.type, event.object);
      }
    }
    watchers.add(watcher);
    const drop = () => watchers.delete(watcher);
    res.on("close", drop);
    req.on("close", drop);
    for (const waiter of [...watchWaiters]) {
      if (!waiter.match(info)) continue;
      watchWaiters.splice(watchWaiters.indexOf(waiter), 1);
      waiter.resolve(info);
    }
  };

  const handleResource = async (
    req: IncomingMessage,
    res: ServerResponse,
    def: ResourceDef,
    resource: FakeKubernetesResource,
    namespace: string,
    name: string | undefined,
    query: URLSearchParams,
  ) => {
    const method = req.method ?? "GET";
    const verb =
      method === "GET"
        ? name
          ? "get"
          : query.get("watch") === "1" || query.get("watch") === "true"
            ? "watch"
            : "list"
        : method === "POST" && !name
          ? "create"
          : method === "PUT" && name
            ? "update"
            : method === "DELETE" && name
              ? "delete"
              : "unsupported";
    if (!def.verbs.has(verb)) {
      return fail(res, status("MethodNotAllowed", `the server does not allow this method`));
    }
    const dryRunParam = query.get("dryRun");
    if (dryRunParam !== null && dryRunParam !== "All") {
      return fail(res, status("BadRequest", `invalid dry run option`));
    }
    const dryRun = dryRunParam === "All";
    const map = bucket(resource, namespace);
    const notFound = (n: string) =>
      status("NotFound", `${def.qualified} "${n}" not found`, { name: n, kind: resource });

    if (verb === "watch") return handleWatch(req, res, resource, namespace, query);
    if (verb === "get") {
      const object = map.get(name as string);
      return object ? send(res, 200, object) : fail(res, notFound(name as string));
    }
    if (verb === "list") {
      const selector = parseSelector(query.get("labelSelector"));
      const items = [...map.values()].filter((o) => selector(labelsOf(o)));
      const cursor = query.get("continue")?.split(".");
      if (cursor && cursor[0] !== String(resourceVersion))
        return fail(res, status("Gone", "expired"));
      const start = Number(cursor?.[1] ?? 0);
      const end = start + Number(query.get("limit") ?? items.length);
      return send(res, 200, {
        kind: `${def.kind}List`,
        apiVersion: def.apiVersion,
        metadata: {
          resourceVersion: String(resourceVersion),
          ...(end < items.length ? { continue: `${resourceVersion}.${end}` } : {}),
        },
        items: items.slice(start, end),
      });
    }
    if (verb === "create" || verb === "update") {
      const body = await readBody(req);
      if (body === undefined) return fail(res, status("BadRequest", "the request body is invalid"));
      const objectName = body.metadata?.name;
      if (typeof objectName !== "string" || objectName === "") {
        return fail(
          res,
          status("Invalid", `${def.kind} is invalid: metadata.name: Required value`),
        );
      }
      if (verb === "update" && objectName !== name) {
        return fail(res, status("BadRequest", "the name of the object does not match the URL"));
      }
      const existing = map.get(objectName);
      if (verb === "create" && existing) {
        return fail(
          res,
          status("AlreadyExists", `${def.qualified} "${objectName}" already exists`, {
            name: objectName,
            kind: resource,
          }),
        );
      }
      if (verb === "update") {
        if (!existing) return fail(res, notFound(objectName));
        const wanted = body.metadata.resourceVersion;
        if (wanted !== undefined && wanted !== existing.metadata.resourceVersion) {
          return fail(
            res,
            status(
              "Conflict",
              `Operation cannot be fulfilled on ${def.qualified} "${objectName}": the object has been modified; please apply your changes to the latest version and try again`,
              { name: objectName, kind: resource },
            ),
          );
        }
      }
      const object: FakeObject = {
        ...clone(body),
        apiVersion: def.apiVersion,
        kind: def.kind,
        metadata: {
          ...clone(body.metadata),
          namespace,
          uid: existing?.metadata.uid ?? randomUUID(),
          creationTimestamp: existing?.metadata.creationTimestamp ?? new Date().toISOString(),
        },
      };
      if (resource === "pods") object.status = { phase: "Pending" };
      if (resource === "persistentvolumeclaims")
        object.status = { phase: "Bound", capacity: object.spec?.resources?.requests };
      const denied = admit(
        {
          resource,
          namespace,
          operation: verb === "create" ? "CREATE" : "UPDATE",
          object: clone(object),
          dryRun,
        },
        def,
        objectName,
      );
      if (denied) return fail(res, denied);
      if (resource === "pods") {
        const refused = quotaRefusal(namespace, object);
        if (refused) return fail(res, refused);
      }
      if (dryRun) return send(res, verb === "create" ? 201 : 200, object);
      object.metadata.resourceVersion = nextRv();
      map.set(objectName, object);
      emit(resource, namespace, verb === "create" ? "ADDED" : "MODIFIED", object);
      if (resource === "pods") refreshQuotas(namespace);
      return send(res, verb === "create" ? 201 : 200, object);
    }
    // delete
    const body = await readBody(req);
    if (body === undefined) return fail(res, status("BadRequest", "the request body is invalid"));
    const existing = map.get(name as string);
    if (!existing) return fail(res, notFound(name as string));
    const uid = body.preconditions?.uid;
    if (uid !== undefined && uid !== existing.metadata.uid) {
      return fail(
        res,
        status(
          "Conflict",
          `Precondition failed: UID in precondition: ${uid}, UID in object meta: ${existing.metadata.uid}`,
          { name, kind: resource },
        ),
      );
    }
    if (dryRun) return send(res, 200, existing);
    if (body.propagationPolicy === "Orphan" && resource === "leases") {
      map.delete(name as string);
      existing.metadata.resourceVersion = nextRv();
      emit(resource, namespace, "DELETED", existing);
    } else {
      removeObject(resource, namespace, name as string);
    }
    if (resource === "pods") return send(res, 200, existing);
    return send(res, 200, {
      kind: "Status",
      apiVersion: "v1",
      metadata: {},
      status: "Success",
      details: { name, kind: resource, uid: existing.metadata.uid },
    });
  };

  const handleTokenReview = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const reviewed = body?.spec?.token;
    if (typeof reviewed !== "string") return fail(res, status("BadRequest", "spec.token required"));
    // No audiences in the review means the API server's own, as on a real server.
    const requested: unknown = body?.spec?.audiences;
    const wanted: string[] =
      Array.isArray(requested) && requested.length > 0 ? requested : [API_AUDIENCE];
    const binding = minted.get(reviewed);
    const answer = (st: FakeObject) =>
      send(res, 201, {
        kind: "TokenReview",
        apiVersion: "authentication.k8s.io/v1",
        metadata: { creationTimestamp: null },
        spec: body?.spec,
        status: st,
      });
    if (!binding) return answer({ authenticated: false, error: "invalid bearer token" });
    if (binding.expiresAt !== undefined && binding.expiresAt.getTime() <= Date.now()) {
      return answer({ authenticated: false, error: "[invalid bearer token, token is expired]" });
    }
    const tokenAudiences = binding.audiences ?? [API_AUDIENCE];
    const audiences = tokenAudiences.filter((a) => wanted.includes(a));
    if (audiences.length === 0) {
      return answer({
        authenticated: false,
        error: `[invalid bearer token, token audiences ${JSON.stringify(tokenAudiences)} is invalid for the target audiences ${JSON.stringify(wanted)}]`,
      });
    }
    if (binding.podName !== undefined) {
      const pod = bucket("pods", binding.namespace).get(binding.podName);
      if (!pod || pod.metadata.uid !== binding.podUid) {
        return answer({
          authenticated: false,
          error: `[invalid bearer token, pod "${binding.podName}" not found or uid mismatch]`,
        });
      }
    }
    const extra: Record<string, string[]> = {};
    if (binding.podName !== undefined) extra[POD_NAME_EXTRA] = [binding.podName];
    if (binding.podUid !== undefined) extra[POD_UID_EXTRA] = [binding.podUid];
    return answer({
      authenticated: true,
      user: {
        username: `system:serviceaccount:${binding.namespace}:${binding.serviceAccount}`,
        uid: randomUUID(),
        groups: [
          "system:serviceaccounts",
          `system:serviceaccounts:${binding.namespace}`,
          "system:authenticated",
        ],
        extra,
      },
      audiences,
    });
  };

  const handleAccessReview = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const attributes = body?.spec?.resourceAttributes;
    if (typeof attributes !== "object" || attributes === null) {
      return fail(res, status("BadRequest", "spec.resourceAttributes required"));
    }
    const field = (rule: string | undefined, value: unknown, fallback: string) =>
      rule === "*" || (rule ?? fallback) === (typeof value === "string" ? value : "");
    const allowed = access.some(
      (rule) =>
        field(rule.verb, attributes.verb, "") &&
        field(rule.resource, attributes.resource, "") &&
        field(rule.group, attributes.group, "") &&
        field(rule.subresource, attributes.subresource, "") &&
        (rule.namespace === undefined || field(rule.namespace, attributes.namespace, "")),
    );
    return send(res, 201, {
      kind: "SelfSubjectAccessReview",
      apiVersion: "authorization.k8s.io/v1",
      metadata: { creationTimestamp: null },
      spec: body?.spec,
      status: allowed ? { allowed: true, reason: "fake allow list" } : { allowed: false },
    });
  };

  const server: Server = createServer({ cert, key }, (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "https://fake");
      const entry = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams };
      requests.push({ ...entry, serverName: (req.socket as TLSSocket).servername || undefined });
      if (!authorized(req)) return fail(res, status("Unauthorized", "Unauthorized"));
      const override = overrides.findIndex((o) => o.match(entry));
      if (override >= 0) {
        const { response } = overrides.splice(override, 1)[0] as { response: FakeRawResponse };
        res.writeHead(response.status, { "content-type": response.contentType ?? "text/plain" });
        res.end(response.body);
        return;
      }
      if (req.method === "POST" && url.pathname === "/apis/authentication.k8s.io/v1/tokenreviews") {
        return handleTokenReview(req, res);
      }
      if (
        req.method === "POST" &&
        url.pathname === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"
      ) {
        return handleAccessReview(req, res);
      }
      const cluster = CLUSTER_ROUTE.exec(url.pathname);
      const clusterKind = cluster?.[2] as FakeClusterResource | undefined;
      if (cluster && clusterKind && CLUSTER_RESOURCES[clusterKind].prefix === cluster[1]) {
        // Cluster-scoped objects: get by name, nothing else (the kernel is granted no more).
        const name = cluster[3];
        if (req.method !== "GET" || name === undefined) {
          return fail(res, status("MethodNotAllowed", "the server does not allow this method"));
        }
        const object = clusterStore.get(`${clusterKind}/${name}`);
        return object
          ? send(res, 200, object)
          : fail(
              res,
              status("NotFound", `${clusterKind} "${name}" not found`, { name, kind: clusterKind }),
            );
      }
      const match = ROUTE.exec(url.pathname);
      const resource = match?.[3] as FakeKubernetesResource | undefined;
      const def = resource ? RESOURCES[resource] : undefined;
      if (!match || !def || def.prefix !== match[1] || match[5] !== undefined) {
        return fail(res, status("NotFound", "the server could not find the requested resource"));
      }
      return handleResource(
        req,
        res,
        def,
        resource as FakeKubernetesResource,
        match[2] as string,
        match[4],
        url.searchParams,
      );
    })().catch(() => {
      if (!res.headersSent) fail(res, status("InternalError", "fake failure"));
      else res.destroy();
    });
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 64 * 1024 * 1024,
    handleProtocols: (offered) =>
      options.execProtocol ?? (offered.has(EXEC_PROTOCOL) ? EXEC_PROTOCOL : false),
  });
  const refuseUpgrade = (socket: Socket, code: number, text: string) => {
    socket.end(`HTTP/1.1 ${code} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  };
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const url = new URL(req.url ?? "/", "https://fake");
    const entry = { method: "GET", path: url.pathname, query: url.searchParams };
    requests.push({ ...entry, serverName: (socket as TLSSocket).servername || undefined });
    if (!authorized(req)) return refuseUpgrade(socket, 401, "Unauthorized");
    const match = ROUTE.exec(url.pathname);
    if (match?.[3] !== "pods" || match[5] !== "exec" || match[4] === undefined) {
      return refuseUpgrade(socket, 404, "Not Found");
    }
    const namespace = match[2] as string;
    const pod = match[4];
    if (!bucket("pods", namespace).has(pod)) return refuseUpgrade(socket, 404, "Not Found");
    wss.handleUpgrade(req, socket, head, (ws) => {
      runExec(ws, namespace, pod, url.searchParams);
    });
  });

  const runExec = (ws: WebSocket, namespace: string, pod: string, query: URLSearchParams) => {
    const queue: Buffer[] = [];
    let stdinEnded = false;
    let wake: (() => void) | undefined;
    const stdinFrames: number[] = [];
    const resizes: Array<{ Width: number; Height: number }> = [];
    let ended = false;
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (!isBinary || data.length === 0) return;
      const channel = data[0];
      if (channel === 0) {
        stdinFrames.push(data.length);
        queue.push(data.subarray(1));
      } else if (channel === 4) {
        try {
          resizes.push(JSON.parse(data.subarray(1).toString("utf8")));
        } catch {
          ws.close(1002);
        }
      } else if (channel === 255 && data[1] === 0) {
        stdinEnded = true;
      }
      wake?.();
    });
    ws.on("close", () => {
      stdinEnded = true;
      ended = true;
      wake?.();
    });
    const stdin: AsyncIterable<Buffer> = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = queue.shift();
          if (next) {
            yield next;
            continue;
          }
          if (stdinEnded) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      },
    };
    const frame = (channel: number, data: string | Uint8Array) =>
      Buffer.concat([Buffer.from([channel]), Buffer.from(data)]);
    const finish = (st: FakeObject) => {
      if (ended) return;
      ended = true;
      ws.send(frame(3, JSON.stringify(st)), { binary: true }, () => ws.close(1000));
    };
    const session: FakeExecSession = {
      namespace,
      pod,
      container: query.get("container") ?? undefined,
      command: query.getAll("command"),
      stdin,
      stdinFrames,
      resizes,
      stdout: (data) => {
        if (!ended) ws.send(frame(1, data), { binary: true });
      },
      stderr: (data) => {
        if (!ended) ws.send(frame(2, data), { binary: true });
      },
      send: (data) => {
        if (!ended) ws.send(data, { binary: true });
      },
      exit: (code) =>
        finish(
          code === 0
            ? { metadata: {}, status: "Success" }
            : {
                metadata: {},
                status: "Failure",
                message: `command terminated with non-zero exit code: error executing command [${query.getAll("command").join(" ")}], exit code ${code}`,
                reason: "NonZeroExitCode",
                details: { causes: [{ reason: "ExitCode", message: String(code) }] },
              },
        ),
      fail: (st) => finish(st),
    };
    const handler = execHandler;
    if (!handler) {
      session.fail(status("InternalError", "no exec handler"));
      return;
    }
    void Promise.resolve()
      .then(() => handler(session))
      .then(
        () => session.exit(0),
        () => session.fail(status("InternalError", "exec handler failed")),
      );
  };

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `https://127.0.0.1:${port}`,
    host: "127.0.0.1",
    port,
    caPem: cert,
    serviceAccountDir,
    tokenPath,
    caPath,
    namespacePath,
    env: { KUBERNETES_SERVICE_HOST: "127.0.0.1", KUBERNETES_SERVICE_PORT: String(port) },
    get token() {
      return token;
    },
    async rotateToken({ write = true } = {}) {
      const next = randomBytes(24).toString("base64url");
      if (write) await writeAtomic(tokenPath, next);
      token = next;
      return next;
    },
    setAdmission(next) {
      admission = next;
    },
    setAccess(rules) {
      access = rules;
    },
    setQuota(namespace, name, hard, scope) {
      const map = bucket("resourcequotas", namespace);
      const existing = map.get(name);
      const quota: FakeObject = {
        apiVersion: "v1",
        kind: "ResourceQuota",
        metadata: {
          name,
          namespace,
          uid: existing?.metadata.uid ?? randomUUID(),
          creationTimestamp: existing?.metadata.creationTimestamp ?? new Date().toISOString(),
        },
        spec: {
          hard: { ...hard },
          ...(scope
            ? {
                scopeSelector: {
                  matchExpressions: [
                    { scopeName: "PriorityClass", operator: "In", values: [scope.priorityClass] },
                  ],
                },
              }
            : {}),
        },
      };
      const used = Object.fromEntries(
        Object.entries(quotaUsed(namespace, quota)).map(([r, v]) => [r, formatQuantity(r, v)]),
      );
      quota.status = { hard: { ...hard }, used };
      quota.metadata.resourceVersion = nextRv();
      map.set(name, quota);
      emit("resourcequotas", namespace, existing ? "MODIFIED" : "ADDED", quota);
    },
    setConfigMap(namespace, name, data) {
      bucket("configmaps", namespace).set(name, {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { namespace, name, uid: randomUUID(), resourceVersion: nextRv() },
        data: clone(data),
      });
    },
    setClusterObject(resource, object) {
      return putCluster(resource, object);
    },
    clusterObject(resource, name) {
      const object = clusterStore.get(`${resource}/${name}`);
      return object ? clone(object) : undefined;
    },
    mintToken(binding) {
      const minted_ = `fake-sa.${randomBytes(18).toString("base64url")}`;
      minted.set(minted_, { ...binding });
      return minted_;
    },
    object(resource, namespace, name) {
      const object = bucket(resource, namespace).get(name);
      return object ? clone(object) : undefined;
    },
    objects(resource, namespace) {
      return [...bucket(resource, namespace).values()].map(clone);
    },
    setPodStatus(namespace, name, patch) {
      const pod = bucket("pods", namespace).get(name);
      if (!pod) throw new Error(`no pod ${namespace}/${name}`);
      pod.status = { ...pod.status, ...clone(patch) };
      pod.metadata.resourceVersion = nextRv();
      emit("pods", namespace, "MODIFIED", pod);
      refreshQuotas(namespace);
      return clone(pod);
    },
    expireWatchHistory() {
      historyFloor = resourceVersion;
    },
    goneNextWatch(mode) {
      goneNext = mode;
    },
    dropWatches() {
      const open = [...watchers];
      watchers.clear();
      for (const watcher of open) watcher.res.socket?.destroy();
      return open.length;
    },
    bookmark() {
      for (const watcher of watchers) {
        if (!watcher.allowWatchBookmarks) continue;
        write(watcher, "BOOKMARK", {
          kind: RESOURCES[watcher.resource].kind,
          apiVersion: RESOURCES[watcher.resource].apiVersion,
          metadata: { resourceVersion: String(resourceVersion) },
        });
      }
    },
    nextWatch(match = () => true) {
      return new Promise((resolve) => watchWaiters.push({ match, resolve }));
    },
    respondNext(match, response) {
      overrides.push({ match, response });
    },
    onExec(handler) {
      execHandler = handler;
    },
    requests,
    async close() {
      for (const watcher of watchers) watcher.res.destroy();
      watchers.clear();
      for (const client of wss.clients) client.terminate();
      wss.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(serviceAccountDir, { recursive: true, force: true });
    },
  };
}
