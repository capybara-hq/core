import type { ServerResponse } from "node:http";

export type FakeKubernetesResource =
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

export interface ResourceDef {
  prefix: string;
  apiVersion: string;
  kind: string;
  /** Singular display name in messages (`pods "x" not found` uses the plural, as the server). */
  qualified: string;
  verbs: ReadonlySet<string>;
}

export type Selector = (labels: Record<string, string>) => boolean;

export interface Watcher extends FakeWatchInfo {
  res: ServerResponse;
  selector: Selector;
}
