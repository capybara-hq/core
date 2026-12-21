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
    // A lost create can land after reconciliation, under a still-renewing Lease.
    // Use the owner's configured startup window, plus a minute for API latency.
    const lane = m.labels?.["capybara.dev/lane"];
    const wait = Number(m.annotations?.["capybara.dev/launch-wait-ms"]);
    const abandoned =
      owned &&
      pod.status?.phase === "Pending" &&
      lane &&
      m.name === `capybara-ext-${lane}` &&
      Number.isSafeInteger(wait) &&
      wait > 0 &&
      Date.parse(m.creationTimestamp ?? "") + wait + 60000 < Date.now();
    // The active check has its own deadline, independent of ordinary lane startup.
    // Protect Pending as well as the final exit codes and image IDs until the poller returns.
    // Leave its owner 120 seconds plus 30 seconds for skew. Cleanup after a crash stays bounded.
    const main = pod.spec?.containers?.[0];
    const args = main?.args;
    const age = Date.now() - Date.parse(m.creationTimestamp ?? "");
    if (
      owned &&
      (terminal(pod) || abandoned) &&
      pod.spec?.activeDeadlineSeconds === 90 &&
      main?.name === "extension" &&
      Array.isArray(args) &&
      args[4] === "kubernetes" &&
      args[5] === "probe" &&
      age >= -30000 &&
      age < 150000
    )
      continue;
    if (terminal(pod) || abandoned || (!owned && expired(m.creationTimestamp))) {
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
  private deadline = 0;
  private expiry?: NodeJS.Timeout;
  private fence() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.expiry);
    this.lost();
  }
  private observe(next: Lease) {
    if (this.stopped) return;
    const deadline = Date.parse(next.spec.renewTime ?? "") + 60000;
    if (
      next.metadata.name !== `capybara-replica-${this.session}` ||
      next.metadata.deletionTimestamp ||
      (this.lease &&
        (this.lease.metadata.uid !== next.metadata.uid || Date.now() >= this.deadline)) ||
      next.spec.holderIdentity !== this.session ||
      next.spec.leaseDurationSeconds !== 60 ||
      !Number.isFinite(deadline) ||
      deadline <= Date.now() ||
      deadline < this.deadline
    ) {
      this.fence();
      return;
    }
    this.lease = next;
    this.deadline = deadline;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.fence(), deadline - Date.now());
    this.expiry.unref();
  }
  private async renew() {
    const lease = this.lease;
    if (!lease || Date.now() >= this.deadline) return this.fence();
    try {
      await this.write();
    } catch (error) {
      if (this.stopped) return;
      if (error instanceof KubernetesError && error.kind === "not_found") return this.fence();
      // A timed-out PUT may already have committed. Recover its version without
      // extending the deadline beyond the last confirmed renewal.
      try {
        this.observe(await this.client.leases.get(this.ns, lease.metadata.name));
      } catch (readError) {
        if (readError instanceof KubernetesError && readError.kind === "not_found") this.fence();
        // The independent deadline fences even an in-flight request.
      }
    }
  }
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
    this.observe(next);
    if (this.stopped) throw Error("Sandbox Lease lost");
    return next;
  }
  async acquire(): Promise<OwnerReference> {
    const lease = await this.write();
    this.timer = setInterval(() => {
      if (this.writing || this.stopped) return;
      this.writing = this.renew().finally(() => {
        this.writing = undefined;
      });
    }, 10000);
    this.timer.unref();
    const { name, uid } = lease.metadata;
    return { kind: "Lease", apiVersion: leaseApi, name, uid };
  }
  async close() {
    if (this.stopped) return;
    clearInterval(this.timer);
    await this.writing;
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.expiry);
    if (this.lease)
      await this.client.leases.delete(this.ns, this.lease.metadata.name, {
        uid: this.lease.metadata.uid,
        resourceVersion: this.lease.metadata.resourceVersion,
        propagationPolicy: "Background",
      });
  }
}
