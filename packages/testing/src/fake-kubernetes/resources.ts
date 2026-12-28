import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  clone,
  fail,
  labelsOf,
  parseSelector,
  readBody,
  resolveVerb,
  send,
  status,
} from "./protocol.js";
import type { FakeKubernetesState } from "./state.js";
import type {
  FakeClusterResource,
  FakeKubernetesResource,
  FakeObject,
  ResourceDef,
} from "./types.js";
import { handleWatch } from "./watch.js";

function notFoundStatus(
  def: ResourceDef,
  resource: FakeKubernetesResource,
  name: string,
): FakeObject {
  return status("NotFound", `${def.qualified} "${name}" not found`, { name, kind: resource });
}

function validateWriteObject(
  verb: "create" | "update",
  def: ResourceDef,
  resource: FakeKubernetesResource,
  urlName: string | undefined,
  map: Map<string, FakeObject>,
  body: FakeObject,
): { error: FakeObject } | { objectName: string; existing: FakeObject | undefined } {
  const objectName = body.metadata?.name;
  if (typeof objectName !== "string" || objectName === "") {
    return {
      error: status("Invalid", `${def.kind} is invalid: metadata.name: Required value`),
    };
  }
  if (verb === "update" && objectName !== urlName) {
    return {
      error: status("BadRequest", "the name of the object does not match the URL"),
    };
  }
  const existing = map.get(objectName);
  if (verb === "create" && existing) {
    return {
      error: status("AlreadyExists", `${def.qualified} "${objectName}" already exists`, {
        name: objectName,
        kind: resource,
      }),
    };
  }
  if (verb === "update") {
    if (!existing) return { error: notFoundStatus(def, resource, objectName) };
    const wanted = body.metadata.resourceVersion;
    if (wanted !== undefined && wanted !== existing.metadata.resourceVersion) {
      return {
        error: status(
          "Conflict",
          `Operation cannot be fulfilled on ${def.qualified} "${objectName}": the object has been modified; please apply your changes to the latest version and try again`,
          { name: objectName, kind: resource },
        ),
      };
    }
  }
  return { objectName, existing };
}

async function handleCreateOrUpdate(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
  def: ResourceDef,
  resource: FakeKubernetesResource,
  namespace: string,
  name: string | undefined,
  verb: "create" | "update",
  dryRun: boolean,
): Promise<void> {
  const body = await readBody(req);
  if (body === undefined) return fail(res, status("BadRequest", "the request body is invalid"));
  const map = state.bucket(resource, namespace);
  const check = validateWriteObject(verb, def, resource, name, map, body);
  if ("error" in check) return fail(res, check.error);
  const { objectName, existing } = check;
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
  if (resource === "persistentvolumeclaims") object.status = { phase: "Bound" };
  const denied = state.admit(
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
    const refused = state.quotaRefusal(namespace, object);
    if (refused) return fail(res, refused);
  }
  const code = verb === "create" ? 201 : 200;
  if (dryRun) return send(res, code, object);
  object.metadata.resourceVersion = state.nextRv();
  map.set(objectName, object);
  state.emit(resource, namespace, verb === "create" ? "ADDED" : "MODIFIED", object);
  if (resource === "pods") state.refreshQuotas(namespace);
  return send(res, code, object);
}

async function handleDelete(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
  def: ResourceDef,
  resource: FakeKubernetesResource,
  namespace: string,
  name: string,
  dryRun: boolean,
): Promise<void> {
  const body = await readBody(req);
  if (body === undefined) return fail(res, status("BadRequest", "the request body is invalid"));
  const map = state.bucket(resource, namespace);
  const existing = map.get(name);
  if (!existing) return fail(res, notFoundStatus(def, resource, name));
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
    map.delete(name);
    existing.metadata.resourceVersion = state.nextRv();
    state.emit(resource, namespace, "DELETED", existing);
  } else {
    state.removeObject(resource, namespace, name);
  }
  if (resource === "pods") return send(res, 200, existing);
  return send(res, 200, {
    kind: "Status",
    apiVersion: "v1",
    metadata: {},
    status: "Success",
    details: { name, kind: resource, uid: existing.metadata.uid },
  });
}

export async function handleResource(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
  def: ResourceDef,
  resource: FakeKubernetesResource,
  namespace: string,
  name: string | undefined,
  query: URLSearchParams,
): Promise<void> {
  const verb = resolveVerb(req.method ?? "GET", name, query);
  if (!def.verbs.has(verb)) {
    return fail(res, status("MethodNotAllowed", "the server does not allow this method"));
  }
  const dryRunParam = query.get("dryRun");
  if (dryRunParam !== null && dryRunParam !== "All") {
    return fail(res, status("BadRequest", "invalid dry run option"));
  }
  const dryRun = dryRunParam === "All";
  const map = state.bucket(resource, namespace);

  if (verb === "watch") return handleWatch(state, req, res, resource, namespace, query);
  if (verb === "get") {
    const object = map.get(name as string);
    return object
      ? send(res, 200, object)
      : fail(res, notFoundStatus(def, resource, name as string));
  }
  if (verb === "list") {
    const selector = parseSelector(query.get("labelSelector"));
    return send(res, 200, {
      kind: `${def.kind}List`,
      apiVersion: def.apiVersion,
      metadata: { resourceVersion: String(state.resourceVersion) },
      items: [...map.values()].filter((o) => selector(labelsOf(o))),
    });
  }
  if (verb === "create" || verb === "update") {
    return handleCreateOrUpdate(state, req, res, def, resource, namespace, name, verb, dryRun);
  }
  return handleDelete(state, req, res, def, resource, namespace, name as string, dryRun);
}

export function handleClusterResource(
  state: FakeKubernetesState,
  res: ServerResponse,
  method: string | undefined,
  clusterKind: FakeClusterResource,
  name: string | undefined,
): void {
  // Cluster-scoped objects: get by name, nothing else (the kernel is granted no more).
  if (method !== "GET" || name === undefined) {
    fail(res, status("MethodNotAllowed", "the server does not allow this method"));
    return;
  }
  const object = state.clusterStore.get(`${clusterKind}/${name}`);
  if (object) {
    send(res, 200, object);
  } else {
    fail(
      res,
      status("NotFound", `${clusterKind} "${name}" not found`, { name, kind: clusterKind }),
    );
  }
}
