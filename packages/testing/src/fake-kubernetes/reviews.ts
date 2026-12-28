import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  API_AUDIENCE,
  fail,
  POD_NAME_EXTRA,
  POD_UID_EXTRA,
  readBody,
  send,
  status,
} from "./protocol.js";
import type { FakeKubernetesState } from "./state.js";
import type { FakeObject } from "./types.js";

export async function handleTokenReview(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readBody(req);
  const reviewed = body?.spec?.token;
  if (typeof reviewed !== "string") return fail(res, status("BadRequest", "spec.token required"));
  // No audiences in the review means the API server's own, as on a real server.
  const requested: unknown = body?.spec?.audiences;
  const wanted: string[] =
    Array.isArray(requested) && requested.length > 0 ? requested : [API_AUDIENCE];
  const binding = state.minted.get(reviewed);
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
    const pod = state.bucket("pods", binding.namespace).get(binding.podName);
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
}

export async function handleAccessReview(
  state: FakeKubernetesState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readBody(req);
  const attributes = body?.spec?.resourceAttributes;
  if (typeof attributes !== "object" || attributes === null) {
    return fail(res, status("BadRequest", "spec.resourceAttributes required"));
  }
  const field = (rule: string | undefined, value: unknown, fallback: string) =>
    rule === "*" || (rule ?? fallback) === (typeof value === "string" ? value : "");
  const allowed = state.access.some(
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
}
