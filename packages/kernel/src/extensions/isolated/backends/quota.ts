import { setTimeout as delay } from "node:timers/promises";
import type { SandboxClusterConfig } from "../../../config/schema.js";
import type { KubernetesClient } from "../../../kubernetes/client.js";
import type { ResourceQuota } from "../../../kubernetes/types.js";
import type { CapacityView } from "../backend.js";
import type { SandboxClass } from "../engine-admission.js";
import { observeNodeSandboxBytes } from "../metrics.js";

function quantity(value: string | undefined) {
  if (!value) return NaN;
  const match = /^(\d+(?:\.\d+)?)(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(value);
  if (!match) return NaN;
  const scale: Record<string, number> = {
    m: 0.001,
    Ki: 1024,
    Mi: 2 ** 20,
    Gi: 2 ** 30,
    Ti: 2 ** 40,
    k: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
  };
  return Number(match[1]) * (scale[match[2] ?? ""] ?? 1);
}

export class SandboxQuota implements CapacityView {
  private watchSequence = 0;
  private current: ResourceQuota["status"];
  private controller = new AbortController();
  private unobserve = observeNodeSandboxBytes(() => {
    const usedBytes = quantity(this.current?.used?.["limits.memory"]);
    const budgetBytes = quantity(this.current?.hard?.["limits.memory"]);
    return Number.isFinite(usedBytes + budgetBytes) ? { usedBytes, budgetBytes } : undefined;
  });
  private reading: Promise<void> | undefined;
  constructor(
    private config: SandboxClusterConfig,
    private client: () => Promise<KubernetesClient>,
  ) {
    void this.watch();
  }
  private async watch() {
    const { signal } = this.controller;
    while (!signal.aborted) {
      try {
        const api = (await this.client()).resourceQuotas;
        for await (const event of api.watch(this.config.namespace, { signal })) {
          if (event.type === "BOOKMARK") continue;
          if (event.type !== "RESET" && event.object.metadata.name !== "sandboxes") continue;
          this.watchSequence++;
          if (event.type === "RESET")
            this.current = event.items.find((q) => q.metadata.name === "sandboxes")?.status;
          else this.current = event.type === "DELETED" ? undefined : event.object.status;
        }
      } catch {
        /* Admission remains authoritative while the watch reconnects. */
      }
      this.watchSequence++;
      this.current = undefined;
      await delay(5000, undefined, { signal }).catch(() => {});
    }
  }
  refresh() {
    // A watch update supersedes both success and failure of an outstanding GET.
    const sequence = this.watchSequence;
    this.reading ??= this.client()
      .then((c) =>
        c.resourceQuotas.get(this.config.namespace, "sandboxes", {
          signal: this.controller.signal,
        }),
      )
      .then((q) => {
        if (sequence === this.watchSequence) this.current = q.status;
      })
      .catch(() => {
        if (sequence === this.watchSequence) this.current = undefined;
      })
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }
  admits(lane: SandboxClass) {
    const { memory, cpu } = this.config.classes[lane];
    const need = { "limits.memory": quantity(memory), "limits.cpu": quantity(cpu), pods: 1 };
    return Object.entries(need).every(
      ([key, value]) =>
        !(quantity(this.current?.used?.[key]) + value > quantity(this.current?.hard?.[key])),
    );
  }
  stop() {
    this.controller.abort();
    this.unobserve();
  }
}
