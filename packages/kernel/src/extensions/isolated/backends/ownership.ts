import type { KubernetesClient } from "../../../kubernetes/client.js";
import { KubernetesError } from "../../../kubernetes/errors.js";
import type { Lease, OwnerReference, Pod } from "../../../kubernetes/types.js";
import { sandboxLabels } from "./pod-builder.js";

const leaseApi = "coordination.k8s.io/v1";
const expired = (time?: string | null) => !!time && Date.parse(time) < Date.now() - 60000;
export function terminal(pod: Pod) {
  return pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded";
}
export async function removePod(client: KubernetesClient, ns: string, name: string, uid: string) {
  try {
    await client.pods.delete(ns, name, { uid, gracePeriodSeconds: 1 });
  } catch (error) {
    if (!(error instanceof KubernetesError && error.kind === "not_found")) throw error;
  }
}
export async function sweepSandboxes(client: KubernetesClient, ns: string, signal?: AbortSignal) {
  const selector = { labelSelector: "capybara.dev/sandbox=true", signal };
  // List pods first so a new owner's pods cannot be mistaken for orphans.
  const pods = await client.pods.list(ns, selector);
  const leases = await client.leases.list(ns, selector);
  const owners = new Map(leases.items.map((l) => [l.metadata.name, l.metadata.uid]));
  let failed = false;
  for (const { metadata, spec } of leases.items) {
    if (signal?.aborted) return;
    if (!metadata.name.startsWith("capybara-replica-") || !expired(spec.renewTime)) continue;
    try {
      await client.leases.delete(ns, metadata.name, {
        uid: metadata.uid,
        resourceVersion: metadata.resourceVersion,
        propagationPolicy: "Background",
      });
    } catch (error) {
      if (!(error instanceof KubernetesError && ["conflict", "not_found"].includes(error.kind)))
        failed = true;
    }
  }
  for (const pod of pods.items) {
    if (signal?.aborted) return;
    const m = pod.metadata;
    if (!m.name.startsWith("capybara-ext-") || m.deletionTimestamp) continue;
    const owned = m.ownerReferences?.some(
      (o) => o.kind === "Lease" && o.apiVersion === leaseApi && owners.get(o.name) === o.uid,
    );
    if (terminal(pod) || (!owned && expired(m.creationTimestamp))) {
      try {
        await removePod(client, ns, m.name, m.uid);
      } catch {
        failed = true;
      }
    }
  }
  if (failed) throw Error("Kubernetes sandbox sweep incomplete");
}

export class ReplicaLease {
  private lease?: Lease;
  private timer?: NodeJS.Timeout;
  private writing: Promise<void> | undefined;
  private stopped = false;
  constructor(
    private client: KubernetesClient,
    private ns: string,
    private session: string,
    private lost: () => void,
  ) {}
  private async write() {
    const metadata = {
      name: `capybara-replica-${this.session}`,
      labels: sandboxLabels,
      resourceVersion: this.lease?.metadata.resourceVersion,
    };
    const spec = {
      holderIdentity: this.session,
      leaseDurationSeconds: 60,
      renewTime: new Date().toISOString().replace("Z", "000Z"),
    };
    const leases = this.client.leases;
    const next = await (this.lease
      ? leases.update(this.ns, { metadata, spec })
      : leases.create(this.ns, { metadata, spec }));
    if (this.lease && next.metadata.uid !== this.lease.metadata.uid)
      throw Error("Sandbox Lease replaced");
    this.lease = next;
    return next;
  }
  async acquire(): Promise<OwnerReference> {
    const lease = await this.write();
    this.timer = setInterval(() => {
      if (this.writing || this.stopped) return;
      this.writing = this.write()
        .then(() => {})
        .catch(() => {
          this.stopped = true;
          clearInterval(this.timer);
          this.lost();
        })
        .finally(() => {
          this.writing = undefined;
        });
    }, 10000);
    this.timer.unref();
    const { name, uid } = lease.metadata;
    return { kind: "Lease", apiVersion: leaseApi, name, uid };
  }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.writing;
    if (this.lease)
      await this.client.leases.delete(this.ns, this.lease.metadata.name, {
        uid: this.lease.metadata.uid,
        propagationPolicy: "Background",
      });
  }
}
