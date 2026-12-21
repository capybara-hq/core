/**
 * The kernel's Kubernetes API client: in-house, not `@kubernetes/client-node` (coordinator ruling
 * for the Kubernetes isolation line). client-node would bring tar-fs, openid-client, socks and
 * hpagent proxies, js-yaml, form-data and generated models into the kernel's trust base, for
 * kubeconfig, OIDC, proxy and tar features the kernel never uses. This client follows the policy
 * of the in-house Engine client instead: only the few resources and verbs the kernel needs, built
 * on `undici` and `ws` (already kernel dependencies), with strict parsing and bounded responses.
 *
 * - **In-cluster only** (`in-cluster.ts`): the projected service account token, re-read on
 *   rotation and once after a 401; the cluster CA pinned (the only trusted root) with the server
 *   name `kubernetes.default.svc`. No kubeconfig, no exec credential plugins.
 * - **No proxies**: requests go through this client's own undici `Agent`, never the global
 *   dispatcher, so `HTTP(S)_PROXY` / `NODE_USE_ENV_PROXY` have no effect; exec opens its own TLS
 *   socket (`ws`).
 * - **Verbs**: pods create (also `dryRun=All`) / get / list / watch / delete, pods/exec
 *   (`exec.ts`), leases create / get / list / update / delete, persistentvolumeclaims and
 *   networkpolicies create / get / list / delete, resourcequotas get / list / watch, TokenReview
 *   and SelfSubjectAccessReview create. Delete is by name only, never a collection. Cluster-scoped
 *   reads are `get` by name only, never list or watch (the ClusterRole grants them by
 *   `resourceNames`): runtimeclasses, namespaces, validatingadmissionpolicies and their bindings.
 * - **Bounds**: a single object or review at most `maxObjectBytes` (default 2 MiB: etcd refuses
 *   objects over ~1.5 MiB), a list at most `maxListBytes` (default 16 MiB: the namespaces hold
 *   what their ResourceQuota allows, a few hundred objects of a few KiB), a watch line at most
 *   `maxWatchLineBytes` (default 2 MiB), an error body at most 64 KiB. Over the bound the request
 *   is aborted and a `too_large` error raised. Every request has a deadline (`timeoutMs`,
 *   default 10 s) besides the caller's signal; a watch has only the caller's signal and an idle
 *   bound just past its server-side `timeoutSeconds`.
 * - **Errors** are {@link KubernetesError}s; only a valid `Status` body contributes text.
 */
import { Agent, type Dispatcher } from "undici";
import { z } from "zod";
import { linkSignals } from "../linked-signal.js";
import { errorFromResponse, KubernetesError } from "./errors.js";
import type { KubernetesConnection } from "./in-cluster.js";
import {
  type AccessReviewStatus,
  accessReviewSchema,
  configMapSchema,
  type Lease,
  type LeaseManifest,
  leaseSchema,
  listMetaSchema,
  type Namespace,
  type NetworkPolicy,
  type NetworkPolicyManifest,
  namespaceSchema,
  networkPolicySchema,
  type ObjectList,
  type PersistentVolumeClaim,
  type PersistentVolumeClaimManifest,
  type Pod,
  type PodManifest,
  persistentVolumeClaimSchema,
  podSchema,
  type ResourceAttributes,
  type ResourceQuota,
  type RuntimeClass,
  resourceQuotaSchema,
  runtimeClassSchema,
  type TokenReviewSpec,
  type TokenReviewStatus,
  tokenReviewSchema,
  type ValidatingAdmissionPolicy,
  type ValidatingAdmissionPolicyBinding,
  validatingAdmissionPolicyBindingSchema,
  validatingAdmissionPolicySchema,
} from "./types.js";
import { type WatchEvent, type WatchOptions, type WatchStream, watchResource } from "./watch.js";

export interface KubernetesClientOptions {
  timeoutMs?: number;
  maxObjectBytes?: number;
  maxListBytes?: number;
  maxWatchLineBytes?: number;
  /** The server-side end of each watch request (default 300 s); the watch then resumes. */
  watchTimeoutSeconds?: number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_OBJECT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_LIST_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_WATCH_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_WATCH_TIMEOUT_SECONDS = 300;
const MAX_ERROR_BODY = 64 * 1024;
/** DNS-1123 subdomain: namespaces and the names of every resource here. */
const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

export interface ReadOptions {
  signal?: AbortSignal | undefined;
}
export interface ListOptions extends ReadOptions {
  limit?: number | undefined;
  continue?: string | undefined;
  labelSelector?: string | undefined;
}
export type CreateOptions = ReadOptions;
export interface DeleteOptions extends ReadOptions {
  /** Precondition: delete only this incarnation of the object. */
  uid?: string | undefined;
  resourceVersion?: string | undefined;
  gracePeriodSeconds?: number | undefined;
  propagationPolicy?: "Foreground" | "Background" | "Orphan" | undefined;
}
export type ResourceWatchOptions = WatchOptions & { labelSelector?: string | undefined };

interface ResourceType<R> {
  group: string;
  version: string;
  plural: string;
  kind: string;
  schema: z.ZodType<R>;
}

const POD: ResourceType<Pod> = {
  group: "",
  version: "v1",
  plural: "pods",
  kind: "Pod",
  schema: podSchema,
};
const LEASE: ResourceType<Lease> = {
  group: "coordination.k8s.io",
  version: "v1",
  plural: "leases",
  kind: "Lease",
  schema: leaseSchema,
};
const PVC: ResourceType<PersistentVolumeClaim> = {
  group: "",
  version: "v1",
  plural: "persistentvolumeclaims",
  kind: "PersistentVolumeClaim",
  schema: persistentVolumeClaimSchema,
};
const NETWORK_POLICY: ResourceType<NetworkPolicy> = {
  group: "networking.k8s.io",
  version: "v1",
  plural: "networkpolicies",
  kind: "NetworkPolicy",
  schema: networkPolicySchema,
};
const RESOURCE_QUOTA: ResourceType<ResourceQuota> = {
  group: "",
  version: "v1",
  plural: "resourcequotas",
  kind: "ResourceQuota",
  schema: resourceQuotaSchema,
};

const RUNTIME_CLASS: ResourceType<RuntimeClass> = {
  group: "node.k8s.io",
  version: "v1",
  plural: "runtimeclasses",
  kind: "RuntimeClass",
  schema: runtimeClassSchema,
};
const NAMESPACE: ResourceType<Namespace> = {
  group: "",
  version: "v1",
  plural: "namespaces",
  kind: "Namespace",
  schema: namespaceSchema,
};
const ADMISSION_POLICY: ResourceType<ValidatingAdmissionPolicy> = {
  group: "admissionregistration.k8s.io",
  version: "v1",
  plural: "validatingadmissionpolicies",
  kind: "ValidatingAdmissionPolicy",
  schema: validatingAdmissionPolicySchema,
};
const ADMISSION_POLICY_BINDING: ResourceType<ValidatingAdmissionPolicyBinding> = {
  group: "admissionregistration.k8s.io",
  version: "v1",
  plural: "validatingadmissionpolicybindings",
  kind: "ValidatingAdmissionPolicyBinding",
  schema: validatingAdmissionPolicyBindingSchema,
};

const apiVersionOf = (type: ResourceType<unknown>) =>
  type.group === "" ? type.version : `${type.group}/${type.version}`;

function checkName(what: string, value: string): string {
  if (!NAME.test(value)) {
    throw new KubernetesError("invalid", `${what} is not a valid Kubernetes name`);
  }
  return value;
}

interface Sent {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Dispatcher.ResponseData["body"];
}

export class KubernetesClient {
  readonly connection: KubernetesConnection;
  private readonly agent: Agent;
  private readonly timeoutMs: number;
  private readonly maxObjectBytes: number;
  private readonly maxListBytes: number;
  private readonly maxWatchLineBytes: number;
  private readonly watchTimeoutSeconds: number;

  readonly configMaps = {
    get: (namespace: string, name: string, options?: ReadOptions) =>
      this.get(
        {
          group: "",
          version: "v1",
          plural: "configmaps",
          kind: "ConfigMap",
          schema: configMapSchema,
        },
        namespace,
        name,
        options,
      ),
  };
  readonly pods: {
    create(namespace: string, pod: PodManifest, options?: CreateOptions): Promise<Pod>;
    /**
     * `dryRun=All`: admission (and quota) judge the pod, nothing is persisted. Resolves when the
     * API server would accept it; a refusal is the same typed error a real create gets.
     */
    dryRunCreate(namespace: string, pod: PodManifest, options?: ReadOptions): Promise<void>;
    get(namespace: string, name: string, options?: ReadOptions): Promise<Pod>;
    list(namespace: string, options?: ListOptions): Promise<ObjectList<Pod>>;
    delete(namespace: string, name: string, options?: DeleteOptions): Promise<void>;
    watch(namespace: string, options: ResourceWatchOptions): AsyncGenerator<WatchEvent<Pod>, void>;
  };
  readonly leases: {
    create(namespace: string, lease: LeaseManifest, options?: CreateOptions): Promise<Lease>;
    get(namespace: string, name: string, options?: ReadOptions): Promise<Lease>;
    list(namespace: string, options?: ListOptions): Promise<ObjectList<Lease>>;
    update(namespace: string, lease: LeaseManifest, options?: ReadOptions): Promise<Lease>;
    delete(namespace: string, name: string, options?: DeleteOptions): Promise<void>;
  };
  readonly persistentVolumeClaims: {
    dryRunCreate(
      namespace: string,
      claim: PersistentVolumeClaimManifest,
      options?: ReadOptions,
    ): Promise<void>;
    create(
      namespace: string,
      claim: PersistentVolumeClaimManifest,
      options?: CreateOptions,
    ): Promise<PersistentVolumeClaim>;
    get(namespace: string, name: string, options?: ReadOptions): Promise<PersistentVolumeClaim>;
    list(namespace: string, options?: ListOptions): Promise<ObjectList<PersistentVolumeClaim>>;
    delete(namespace: string, name: string, options?: DeleteOptions): Promise<void>;
  };
  readonly networkPolicies: {
    dryRunCreate(
      namespace: string,
      policy: NetworkPolicyManifest,
      options?: ReadOptions,
    ): Promise<void>;
    create(
      namespace: string,
      policy: NetworkPolicyManifest,
      options?: CreateOptions,
    ): Promise<NetworkPolicy>;
    get(namespace: string, name: string, options?: ReadOptions): Promise<NetworkPolicy>;
    list(namespace: string, options?: ListOptions): Promise<ObjectList<NetworkPolicy>>;
    delete(namespace: string, name: string, options?: DeleteOptions): Promise<void>;
  };
  readonly resourceQuotas: {
    get(namespace: string, name: string, options?: ReadOptions): Promise<ResourceQuota>;
    list(namespace: string, options?: ListOptions): Promise<ObjectList<ResourceQuota>>;
    watch(
      namespace: string,
      options: ResourceWatchOptions,
    ): AsyncGenerator<WatchEvent<ResourceQuota>, void>;
  };
  readonly runtimeClasses: {
    get(name: string, options?: ReadOptions): Promise<RuntimeClass>;
  };
  readonly namespaces: {
    get(name: string, options?: ReadOptions): Promise<Namespace>;
  };
  readonly validatingAdmissionPolicies: {
    get(name: string, options?: ReadOptions): Promise<ValidatingAdmissionPolicy>;
  };
  readonly validatingAdmissionPolicyBindings: {
    get(name: string, options?: ReadOptions): Promise<ValidatingAdmissionPolicyBinding>;
  };

  constructor(connection: KubernetesConnection, options: KubernetesClientOptions = {}) {
    this.connection = connection;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxObjectBytes = options.maxObjectBytes ?? DEFAULT_MAX_OBJECT_BYTES;
    this.maxListBytes = options.maxListBytes ?? DEFAULT_MAX_LIST_BYTES;
    this.maxWatchLineBytes = options.maxWatchLineBytes ?? DEFAULT_MAX_WATCH_LINE_BYTES;
    this.watchTimeoutSeconds = options.watchTimeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
    // Our own Agent: never the global dispatcher, so no environment proxy applies. The pinned CA
    // replaces the system roots; the certificate must name kubernetes.default.svc.
    this.agent = new Agent({
      allowH2: false,
      connect: {
        ca: connection.caPem,
        servername: connection.servername,
        rejectUnauthorized: true,
      },
    });

    this.pods = {
      create: (ns, pod, o) => this.create(POD, ns, pod, o),
      dryRunCreate: async (ns, pod, o) => {
        await this.create(POD, ns, pod, o, true);
      },
      get: (ns, name, o) => this.get(POD, ns, name, o),
      list: (ns, o) => this.list(POD, ns, o),
      delete: (ns, name, o) => this.delete(POD, ns, name, o),
      watch: (ns, o) => this.watch(POD, ns, o),
    };
    this.leases = {
      create: (ns, lease, o) => this.create(LEASE, ns, lease, o),
      get: (ns, name, o) => this.get(LEASE, ns, name, o),
      list: (ns, o) => this.list(LEASE, ns, o),
      update: (ns, lease, o) => this.update(LEASE, ns, lease, o),
      delete: (ns, name, o) => this.delete(LEASE, ns, name, o),
    };
    this.persistentVolumeClaims = {
      dryRunCreate: async (ns, v, o) => {
        await this.create(PVC, ns, v, o, true);
      },
      create: (ns, claim, o) => this.create(PVC, ns, claim, o),
      get: (ns, name, o) => this.get(PVC, ns, name, o),
      list: (ns, o) => this.list(PVC, ns, o),
      delete: (ns, name, o) => this.delete(PVC, ns, name, o),
    };
    this.networkPolicies = {
      dryRunCreate: async (ns, v, o) => {
        await this.create(NETWORK_POLICY, ns, v, o, true);
      },
      create: (ns, policy, o) => this.create(NETWORK_POLICY, ns, policy, o),
      get: (ns, name, o) => this.get(NETWORK_POLICY, ns, name, o),
      list: (ns, o) => this.list(NETWORK_POLICY, ns, o),
      delete: (ns, name, o) => this.delete(NETWORK_POLICY, ns, name, o),
    };
    this.resourceQuotas = {
      get: (ns, name, o) => this.get(RESOURCE_QUOTA, ns, name, o),
      list: (ns, o) => this.list(RESOURCE_QUOTA, ns, o),
      watch: (ns, o) => this.watch(RESOURCE_QUOTA, ns, o),
    };
    this.runtimeClasses = { get: (name, o) => this.getCluster(RUNTIME_CLASS, name, o) };
    this.namespaces = { get: (name, o) => this.getCluster(NAMESPACE, name, o) };
    this.validatingAdmissionPolicies = {
      get: (name, o) => this.getCluster(ADMISSION_POLICY, name, o),
    };
    this.validatingAdmissionPolicyBindings = {
      get: (name, o) => this.getCluster(ADMISSION_POLICY_BINDING, name, o),
    };
  }

  /** TokenReview (`authentication.k8s.io/v1`): who a bearer token belongs to. */
  async createTokenReview(
    spec: TokenReviewSpec,
    options: ReadOptions = {},
  ): Promise<TokenReviewStatus> {
    const review = await this.json(
      "POST",
      "/apis/authentication.k8s.io/v1/tokenreviews",
      "TokenReview",
      tokenReviewSchema,
      {
        body: { apiVersion: "authentication.k8s.io/v1", kind: "TokenReview", spec },
        maxBytes: this.maxObjectBytes,
        signal: options.signal,
      },
    );
    return review.status;
  }

  /** SelfSubjectAccessReview (`authorization.k8s.io/v1`): may this client do that? */
  async selfSubjectAccessReview(
    attributes: ResourceAttributes,
    options: ReadOptions = {},
  ): Promise<AccessReviewStatus> {
    const review = await this.json(
      "POST",
      "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
      "SelfSubjectAccessReview",
      accessReviewSchema,
      {
        body: {
          apiVersion: "authorization.k8s.io/v1",
          kind: "SelfSubjectAccessReview",
          spec: { resourceAttributes: attributes },
        },
        maxBytes: this.maxObjectBytes,
        signal: options.signal,
      },
    );
    return review.status;
  }

  /** Closes the client's connections; waits for requests in flight. */
  async close(): Promise<void> {
    await this.agent.close();
  }

  // --- resources ---

  private path(type: ResourceType<unknown>, namespace: string, name?: string): string {
    const base = type.group === "" ? `/api/${type.version}` : `/apis/${type.group}/${type.version}`;
    const ns = checkName("the namespace", namespace);
    const suffix = name === undefined ? "" : `/${checkName(`the ${type.kind} name`, name)}`;
    return `${base}/namespaces/${ns}/${type.plural}${suffix}`;
  }

  /** A cluster-scoped object by name: the only cluster-scoped verb this client has. */
  private getCluster<R>(
    type: ResourceType<R>,
    name: string,
    options: ReadOptions = {},
  ): Promise<R> {
    const base = type.group === "" ? `/api/${type.version}` : `/apis/${type.group}/${type.version}`;
    const path = `${base}/${type.plural}/${checkName(`the ${type.kind} name`, name)}`;
    return this.json("GET", path, type.kind, type.schema, {
      maxBytes: this.maxObjectBytes,
      signal: options.signal,
    });
  }

  private create<R>(
    type: ResourceType<R>,
    namespace: string,
    manifest: { metadata: { name: string } },
    options: CreateOptions = {},
    dryRun = false,
  ): Promise<R> {
    checkName(`the ${type.kind} name`, manifest.metadata.name);
    const query = new URLSearchParams({ fieldValidation: "Strict" });
    if (dryRun) query.set("dryRun", "All");
    // A dry-run answer is never persisted, so it has no resourceVersion: any object will do.
    const schema = dryRun ? (anyObject as z.ZodType<R>) : type.schema;
    return this.json("POST", this.path(type, namespace), type.kind, schema, {
      query,
      body: { apiVersion: apiVersionOf(type), kind: type.kind, ...manifest },
      maxBytes: this.maxObjectBytes,
      signal: options.signal,
    });
  }

  private get<R>(
    type: ResourceType<R>,
    namespace: string,
    name: string,
    options: ReadOptions = {},
  ): Promise<R> {
    return this.json("GET", this.path(type, namespace, name), type.kind, type.schema, {
      maxBytes: this.maxObjectBytes,
      signal: options.signal,
    });
  }

  private list<R>(
    type: ResourceType<R>,
    namespace: string,
    options: ListOptions = {},
  ): Promise<ObjectList<R>> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1)
        throw new KubernetesError("config", "Invalid page size");
      query.set("limit", String(options.limit));
    }
    if (options.continue) query.set("continue", options.continue);
    if (options.labelSelector) query.set("labelSelector", options.labelSelector);
    return this.json(
      "GET",
      this.path(type, namespace),
      `${type.kind}List`,
      listSchemaOf(type.schema),
      { query, maxBytes: this.maxListBytes, signal: options.signal },
    );
  }

  private update<R>(
    type: ResourceType<R>,
    namespace: string,
    manifest: { metadata: { name: string } },
    options: ReadOptions = {},
  ): Promise<R> {
    const query = new URLSearchParams({ fieldValidation: "Strict" });
    return this.json(
      "PUT",
      this.path(type, namespace, manifest.metadata.name),
      type.kind,
      type.schema,
      {
        query,
        body: { apiVersion: apiVersionOf(type), kind: type.kind, ...manifest },
        maxBytes: this.maxObjectBytes,
        signal: options.signal,
      },
    );
  }

  private async delete(
    type: ResourceType<unknown>,
    namespace: string,
    name: string,
    options: DeleteOptions = {},
  ): Promise<void> {
    const preconditions: Record<string, string> = {};
    if (options.uid !== undefined) preconditions.uid = options.uid;
    if (options.resourceVersion !== undefined)
      preconditions.resourceVersion = options.resourceVersion;
    const body: Record<string, unknown> = { apiVersion: "v1", kind: "DeleteOptions" };
    if (Object.keys(preconditions).length > 0) body.preconditions = preconditions;
    if (options.gracePeriodSeconds !== undefined)
      body.gracePeriodSeconds = options.gracePeriodSeconds;
    if (options.propagationPolicy !== undefined) body.propagationPolicy = options.propagationPolicy;
    // The answer is the deleted object or a Status, depending on the resource; nothing in it is
    // needed beyond success, but it is still read within bounds and must be JSON.
    await this.json("DELETE", this.path(type, namespace, name), type.kind, anyObject, {
      body,
      maxBytes: this.maxObjectBytes,
      signal: options.signal,
    });
  }

  private watch<R extends { metadata: { resourceVersion: string } }>(
    type: ResourceType<R>,
    namespace: string,
    options: ResourceWatchOptions,
  ): AsyncGenerator<WatchEvent<R>, void> {
    const path = this.path(type, namespace);
    const selector = options.labelSelector;
    return watchResource<R>(
      {
        what: `${type.plural} in ${namespace}`,
        schema: type.schema,
        maxLineBytes: this.maxWatchLineBytes,
        list: (signal) => this.list(type, namespace, { labelSelector: selector, signal }),
        open: (resourceVersion, signal) => {
          const query = new URLSearchParams({
            watch: "1",
            resourceVersion,
            allowWatchBookmarks: "true",
            timeoutSeconds: String(this.watchTimeoutSeconds),
          });
          if (selector) query.set("labelSelector", selector);
          return this.stream(path, query, `watch ${type.plural}`, signal);
        },
      },
      options,
    );
  }

  // --- transport ---

  private async json<R>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    kind: string,
    schema: z.ZodType<R>,
    request: {
      query?: URLSearchParams;
      body?: unknown;
      maxBytes: number;
      signal?: AbortSignal | undefined;
    },
  ): Promise<R> {
    const what = `${method} ${path}`;
    const link = linkSignals([request.signal]);
    link.deadline(this.timeoutMs);
    try {
      const sent = await this.send(method, path, what, request.query, request.body, link.signal);
      if (!isJson(sent.headers)) {
        release(sent.body);
        throw new KubernetesError("malformed", `${what}: the response is not JSON`);
      }
      const bytes = await readBounded(sent, request.maxBytes, what);
      let value: unknown;
      try {
        value = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new KubernetesError("malformed", `${what}: the response is not valid JSON`);
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) {
        throw new KubernetesError("malformed", `${what}: the response is not a valid ${kind}`);
      }
      return parsed.data;
    } catch (error) {
      throw mapAbort(error, link.signal, what);
    } finally {
      link.dispose();
    }
  }

  private async stream(
    path: string,
    query: URLSearchParams,
    what: string,
    signal: AbortSignal,
  ): Promise<WatchStream> {
    try {
      const sent = await this.send("GET", path, what, query, undefined, signal, {
        bodyTimeout: (this.watchTimeoutSeconds + 30) * 1000,
      });
      if (!isJson(sent.headers)) {
        release(sent.body);
        throw new KubernetesError("malformed", `${what}: the response is not JSON`);
      }
      return {
        chunks: sent.body as AsyncIterable<Buffer>,
        close: () => release(sent.body),
      };
    } catch (error) {
      throw mapAbort(error, signal, what);
    }
  }

  /**
   * One request with the current token; a 401 re-reads the token and retries once. A non-2xx
   * answer becomes a {@link KubernetesError} built from at most 64 KiB of its body.
   */
  private async send(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    what: string,
    query: URLSearchParams | undefined,
    body: unknown,
    signal: AbortSignal,
    timeouts: { bodyTimeout?: number } = {},
  ): Promise<Sent> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const search = query && query.size > 0 ? `?${query.toString()}` : "";
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.connection.token.token();
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      };
      if (payload !== undefined) headers["content-type"] = "application/json";
      let response: Dispatcher.ResponseData;
      try {
        response = await this.agent.request({
          origin: this.connection.origin,
          path: `${path}${search}`,
          method,
          headers,
          body: payload ?? null,
          signal,
          headersTimeout: this.timeoutMs,
          bodyTimeout: timeouts.bodyTimeout ?? this.timeoutMs,
        });
      } catch (error) {
        // Connection, TLS (an unpinned CA, a wrong name) and undici timeouts; the callers map
        // an abort of their own signal.
        if (signal.aborted) throw error;
        throw mapAbort(error, signal, what);
      }
      const sent: Sent = {
        status: response.statusCode,
        headers: response.headers,
        body: response.body,
      };
      if (sent.status >= 200 && sent.status < 300) return sent;
      if (sent.status === 401 && attempt === 0) {
        release(response.body);
        this.connection.token.invalidate();
        continue;
      }
      const errorBody = await readBounded(sent, MAX_ERROR_BODY, what).catch(() => Buffer.alloc(0));
      throw errorFromResponse(what, sent.status, errorBody);
    }
  }
}

/** Any JSON object: the answer to a delete (the object or a Status). */
const anyObject: z.ZodType<unknown> = z.record(z.string(), z.unknown());

function listSchemaOf<R>(item: z.ZodType<R>): z.ZodType<ObjectList<R>> {
  return z.object({
    metadata: listMetaSchema,
    // An empty list may come back with null items.
    items: z
      .array(item)
      .nullish()
      .transform((items) => items ?? []),
  });
}

/** Drops a body early. undici then fails it with an AbortError, which nobody else may hear. */
function release(body: Dispatcher.ResponseData["body"]): void {
  body.on("error", () => {});
  body.destroy();
}

function isJson(headers: Record<string, string | string[] | undefined>): boolean {
  const type = headers["content-type"];
  const value = Array.isArray(type) ? type[0] : type;
  return typeof value === "string" && /^application\/json\b/i.test(value.trim());
}

/** The body, refused (and the request aborted) once it passes `max` bytes. */
async function readBounded(sent: Sent, max: number, what: string): Promise<Buffer> {
  const tooLarge = () =>
    new KubernetesError("too_large", `${what}: the response is larger than ${max} bytes`, {
      status: sent.status,
    });
  const declared = Number(sent.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) {
    release(sent.body);
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of sent.body) {
    size += (chunk as Buffer).length;
    if (size > max) {
      release(sent.body);
      throw tooLarge();
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks, size);
}

const UNDICI_TIMEOUTS = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

function mapAbort(error: unknown, signal: AbortSignal, what: string): unknown {
  if (error instanceof KubernetesError) return error;
  if (!signal.aborted) {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (typeof code === "string" && UNDICI_TIMEOUTS.has(code)) {
      return new KubernetesError("timeout", `${what}: timed out`, { cause: error });
    }
    return new KubernetesError("transport", `${what}: the request failed`, { cause: error });
  }
  const reason: unknown = signal.reason;
  const timedOut = reason instanceof DOMException && reason.name === "TimeoutError";
  return new KubernetesError(
    timedOut ? "timeout" : "aborted",
    timedOut ? `${what}: timed out` : `${what}: aborted`,
    { cause: reason },
  );
}

/** Absence is usable only after the entire snapshot has been read. Never resume a 410. */
export async function listAll<T>(
  resource: { list(namespace: string, options?: ListOptions): Promise<ObjectList<T>> },
  namespace: string,
  options: ListOptions,
): Promise<T[]> {
  if (options.continue)
    throw new KubernetesError("config", "A complete list must start on page one");
  const seen = new Set<string>();
  const items: T[] = [];
  let version: string | undefined;
  let cursor: string | undefined;
  do {
    const page = await resource.list(namespace, {
      ...options,
      limit: options.limit ?? 500,
      continue: cursor,
    });
    version ??= page.metadata.resourceVersion;
    cursor = page.metadata.continue;
    if (version !== page.metadata.resourceVersion || (cursor && seen.has(cursor)))
      throw new KubernetesError("malformed", "Inconsistent Kubernetes list");
    if (cursor) seen.add(cursor);
    items.push(...page.items);
  } while (cursor);
  return items;
}
