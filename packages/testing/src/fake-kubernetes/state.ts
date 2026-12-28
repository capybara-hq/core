import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  CLUSTER_RESOURCES,
  clone,
  DEFAULT_POLICY,
  labelsOf,
  RESOURCES,
  status,
} from "./protocol.js";
import { checkQuotaRefusal, computeQuotaUsed, formatQuotaUsed } from "./quota.js";
import type {
  FakeAccessRule,
  FakeAdmission,
  FakeAdmissionRequest,
  FakeClusterResource,
  FakeExecHandler,
  FakeKubernetesOptions,
  FakeKubernetesRequest,
  FakeKubernetesResource,
  FakeObject,
  FakeRawResponse,
  FakeTokenBinding,
  FakeWatchInfo,
  ResourceDef,
  Watcher,
} from "./types.js";

export interface WatchHistoryEntry {
  rv: number;
  resource: FakeKubernetesResource;
  namespace: string;
  type: string;
  object: FakeObject;
}

export interface WatchWaiter {
  match: (w: FakeWatchInfo) => boolean;
  resolve: (w: FakeWatchInfo) => void;
}

export interface ResponseOverride {
  match: (r: FakeKubernetesRequest) => boolean;
  response: FakeRawResponse;
}

export class FakeKubernetesState {
  token: string;
  admission: FakeAdmission | undefined;
  access: FakeAccessRule[];
  execHandler: FakeExecHandler | undefined;
  resourceVersion = 0;
  historyFloor = 0;
  goneNext: "http" | "event" | undefined;
  readonly store = new Map<string, Map<string, FakeObject>>();
  readonly history: WatchHistoryEntry[] = [];
  readonly watchers = new Set<Watcher>();
  readonly watchWaiters: WatchWaiter[] = [];
  readonly overrides: ResponseOverride[] = [];
  readonly minted = new Map<string, FakeTokenBinding>();
  readonly clusterStore = new Map<string, FakeObject>();
  readonly requests: Array<FakeKubernetesRequest & { serverName: string | undefined }> = [];

  constructor(token: string, options: FakeKubernetesOptions) {
    this.token = token;
    this.admission = options.admission;
    this.access = options.access ?? [{ verb: "*", resource: "*" }];
    // A cluster always has kube-system; its UID is the cluster identity (spec §7.5).
    this.putCluster("namespaces", { metadata: { name: "kube-system" } });
  }

  isAuthorized(req: IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.token}`;
  }

  bucket(resource: FakeKubernetesResource, namespace: string): Map<string, FakeObject> {
    const key = `${resource}/${namespace}`;
    let map = this.store.get(key);
    if (!map) {
      map = new Map();
      this.store.set(key, map);
    }
    return map;
  }

  nextRv(): string {
    return String(++this.resourceVersion);
  }

  putCluster(resource: FakeClusterResource, object: FakeObject): FakeObject {
    const def = CLUSTER_RESOURCES[resource];
    const name = object.metadata?.name;
    if (typeof name !== "string" || name === "") throw new Error("metadata.name is required");
    const existing = this.clusterStore.get(`${resource}/${name}`);
    const stored: FakeObject = {
      ...clone(object),
      apiVersion: def.apiVersion,
      kind: def.kind,
      metadata: {
        ...clone(object.metadata),
        uid: object.metadata.uid ?? existing?.metadata.uid ?? randomUUID(),
        resourceVersion: this.nextRv(),
        creationTimestamp: existing?.metadata.creationTimestamp ?? new Date().toISOString(),
      },
    };
    this.clusterStore.set(`${resource}/${name}`, stored);
    return clone(stored);
  }

  writeWatcher(watcher: Watcher, type: string, object: FakeObject): void {
    watcher.res.write(`${JSON.stringify({ type, object })}\n`);
  }

  emit(
    resource: FakeKubernetesResource,
    namespace: string,
    type: string,
    object: FakeObject,
  ): void {
    const rv = Number(object.metadata.resourceVersion);
    this.history.push({ rv, resource, namespace, type, object: clone(object) });
    for (const watcher of this.watchers) {
      if (watcher.resource !== resource || watcher.namespace !== namespace) continue;
      if (watcher.selector(labelsOf(object))) this.writeWatcher(watcher, type, object);
    }
  }

  refreshQuotas(namespace: string): void {
    const pods = [...this.bucket("pods", namespace).values()];
    for (const quota of this.bucket("resourcequotas", namespace).values()) {
      const used = formatQuotaUsed(computeQuotaUsed(pods, quota));
      if (JSON.stringify(used) === JSON.stringify(quota.status?.used)) continue;
      quota.status = { hard: { ...quota.spec.hard }, used };
      quota.metadata.resourceVersion = this.nextRv();
      this.emit("resourcequotas", namespace, "MODIFIED", quota);
    }
  }

  quotaRefusal(namespace: string, pod: FakeObject): FakeObject | undefined {
    return checkQuotaRefusal(
      this.bucket("resourcequotas", namespace).values(),
      [...this.bucket("pods", namespace).values()],
      pod,
    );
  }

  admit(request: FakeAdmissionRequest, def: ResourceDef, name: string): FakeObject | undefined {
    const verdict = this.admission?.(request);
    if (verdict === undefined || verdict.allowed) return undefined;
    const reason = verdict.reason ?? "Invalid";
    const policy = verdict.policy ?? DEFAULT_POLICY;
    const binding = verdict.binding ?? DEFAULT_POLICY;
    return status(
      reason,
      `${def.qualified} "${name}" is forbidden: ValidatingAdmissionPolicy '${policy}' with binding '${binding}' denied request: ${verdict.message}`,
      { name, kind: request.resource },
    );
  }

  removeObject(
    resource: FakeKubernetesResource,
    namespace: string,
    name: string,
  ): FakeObject | undefined {
    const map = this.bucket(resource, namespace);
    const object = map.get(name);
    if (!object) return undefined;
    map.delete(name);
    object.metadata.resourceVersion = this.nextRv();
    this.emit(resource, namespace, "DELETED", object);
    if (resource === "pods") this.refreshQuotas(namespace);
    if (resource === "leases") {
      // The garbage collector: dependants of a deleted owner go too.
      const uid = object.metadata.uid;
      for (const pod of [...this.bucket("pods", namespace).values()]) {
        const owners: FakeObject[] = pod.metadata.ownerReferences ?? [];
        if (owners.some((o) => o.uid === uid)) {
          this.removeObject("pods", namespace, pod.metadata.name);
        }
      }
    }
    return object;
  }

  setQuota(
    namespace: string,
    name: string,
    hard: Record<string, string>,
    scope?: { priorityClass: string },
  ): void {
    const map = this.bucket("resourcequotas", namespace);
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
    const used = formatQuotaUsed(computeQuotaUsed(this.bucket("pods", namespace).values(), quota));
    quota.status = { hard: { ...hard }, used };
    quota.metadata.resourceVersion = this.nextRv();
    map.set(name, quota);
    this.emit("resourcequotas", namespace, existing ? "MODIFIED" : "ADDED", quota);
  }

  mintToken(binding: FakeTokenBinding): string {
    const mintedToken = `fake-sa.${randomBytes(18).toString("base64url")}`;
    this.minted.set(mintedToken, { ...binding });
    return mintedToken;
  }

  setPodStatus(namespace: string, name: string, patch: FakeObject): FakeObject {
    const pod = this.bucket("pods", namespace).get(name);
    if (!pod) throw new Error(`no pod ${namespace}/${name}`);
    pod.status = { ...pod.status, ...clone(patch) };
    pod.metadata.resourceVersion = this.nextRv();
    this.emit("pods", namespace, "MODIFIED", pod);
    this.refreshQuotas(namespace);
    return clone(pod);
  }

  dropWatches(): number {
    const open = [...this.watchers];
    this.watchers.clear();
    for (const watcher of open) watcher.res.socket?.destroy();
    return open.length;
  }

  bookmark(): void {
    for (const watcher of this.watchers) {
      if (!watcher.allowWatchBookmarks) continue;
      this.writeWatcher(watcher, "BOOKMARK", {
        kind: RESOURCES[watcher.resource].kind,
        apiVersion: RESOURCES[watcher.resource].apiVersion,
        metadata: { resourceVersion: String(this.resourceVersion) },
      });
    }
  }
}
