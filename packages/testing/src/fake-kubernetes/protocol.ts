import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  FakeClusterResource,
  FakeKubernetesResource,
  FakeObject,
  ResourceDef,
  Selector,
} from "./types.js";

export const RESOURCES: Record<FakeKubernetesResource, ResourceDef> = {
  pods: {
    prefix: "/api/v1",
    apiVersion: "v1",
    kind: "Pod",
    qualified: "pods",
    verbs: new Set(["get", "list", "watch", "create", "delete"]),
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

export const ROUTE =
  /^(\/api\/v1|\/apis\/coordination\.k8s\.io\/v1|\/apis\/networking\.k8s\.io\/v1)\/namespaces\/([a-z0-9-]+)\/([a-z]+)(?:\/([a-z0-9.-]+))?(?:\/(exec))?$/;
export const EXEC_PROTOCOL = "v5.channel.k8s.io";
export const API_AUDIENCE = "https://kubernetes.default.svc";
export const DEFAULT_POLICY = "capybara-sandbox-shape";
export const CLUSTER_ROUTE =
  /^(\/api\/v1|\/apis\/node\.k8s\.io\/v1|\/apis\/admissionregistration\.k8s\.io\/v1)\/(namespaces|runtimeclasses|validatingadmissionpolicies|validatingadmissionpolicybindings)(?:\/([a-z0-9.-]+))?$/;
export const CLUSTER_RESOURCES: Record<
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
export const MAX_REQUEST_BODY = 4 * 1024 * 1024;
export const POD_NAME_EXTRA = "authentication.kubernetes.io/pod-name";
export const POD_UID_EXTRA = "authentication.kubernetes.io/pod-uid";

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

export const status = (reason: string, message: string, details?: FakeObject): FakeObject => ({
  kind: "Status",
  apiVersion: "v1",
  metadata: {},
  status: "Failure",
  message,
  reason,
  ...(details ? { details } : {}),
  code: CODE_OF_REASON[reason] ?? 500,
});

export const clone = <T>(value: T): T => structuredClone(value);

export function parseSelector(raw: string | null): Selector {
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

export const labelsOf = (object: FakeObject): Record<string, string> =>
  object.metadata?.labels ?? {};

export function send(res: ServerResponse, code: number, body: FakeObject): void {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

export function fail(res: ServerResponse, body: FakeObject): void {
  send(res, body.code as number, body);
}

export async function readBody(req: IncomingMessage): Promise<FakeObject | undefined> {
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
}

export function resolveVerb(
  method: string,
  name: string | undefined,
  query: URLSearchParams,
): string {
  if (method === "GET") {
    if (name) return "get";
    const watch = query.get("watch");
    return watch === "1" || watch === "true" ? "watch" : "list";
  }
  if (method === "POST" && !name) return "create";
  if (method === "PUT" && name) return "update";
  if (method === "DELETE" && name) return "delete";
  return "unsupported";
}
