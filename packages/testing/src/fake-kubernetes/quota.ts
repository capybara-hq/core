import { status } from "./protocol.js";
import { formatQuantity, parseQuantity } from "./quantity.js";
import type { FakeObject } from "./types.js";

function resourceField(kind: string): "limits" | "requests" | undefined {
  if (kind === "limits") return "limits";
  if (kind === "requests") return "requests";
  return undefined;
}

/** Effective pod usage the way quota computes it: sum of containers, at least each init. */
export function podUsage(pod: FakeObject, resource: string): number | undefined {
  const [kind, name] = resource.split(".") as [string, string];
  const field = resourceField(kind);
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

export function isTerminalPod(pod: FakeObject): boolean {
  return pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed";
}

export function quotaApplies(quota: FakeObject, pod: FakeObject): boolean {
  const scoped: string | undefined = quota.spec?.scopeSelector?.matchExpressions?.[0]?.values?.[0];
  return scoped === undefined || pod.spec?.priorityClassName === scoped;
}

export function computeQuotaUsed(
  pods: Iterable<FakeObject>,
  quota: FakeObject,
): Record<string, number> {
  const used: Record<string, number> = {};
  for (const resource of Object.keys(quota.spec.hard)) used[resource] = 0;
  for (const pod of pods) {
    if (isTerminalPod(pod) || !quotaApplies(quota, pod)) continue;
    for (const resource of Object.keys(used)) {
      used[resource] =
        (used[resource] as number) + (resource === "pods" ? 1 : (podUsage(pod, resource) ?? 0));
    }
  }
  return used;
}

export function formatQuotaUsed(used: Record<string, number>): Record<string, string> {
  return Object.fromEntries(Object.entries(used).map(([r, v]) => [r, formatQuantity(r, v)]));
}

/** The quota refusal for creating `pod`, if any. */
export function checkQuotaRefusal(
  quotas: Iterable<FakeObject>,
  pods: readonly FakeObject[],
  pod: FakeObject,
): FakeObject | undefined {
  const name = pod.metadata.name as string;
  for (const quota of quotas) {
    if (!quotaApplies(quota, pod)) continue;
    const used = computeQuotaUsed(pods, quota);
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
}
