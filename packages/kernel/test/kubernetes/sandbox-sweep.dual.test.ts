import { startFakeKubernetes } from "@capybara-hq/testing";
import { expect, it } from "vitest";
import { sweepSandboxes } from "../../src/extensions/isolated/backends/ownership.js";
import { sandboxLabels } from "../../src/extensions/isolated/backends/pod-builder.js";
import { clientFor, NS, podManifest } from "./helpers.js";

it("collects only the dead replica’s sandbox through Lease garbage collection", async () => {
  const fake = await startFakeKubernetes();
  const a = await clientFor(fake);
  const b = await clientFor(fake);
  try {
    for (const [session, client] of [
      ["dead", a],
      ["alive", b],
    ] as const) {
      const lease = await client.leases.create(NS, {
        metadata: { name: `capybara-replica-${session}`, labels: sandboxLabels },
        spec: { holderIdentity: session, renewTime: new Date().toISOString() },
      });
      const pod = podManifest(`capybara-ext-${session}`, sandboxLabels);
      pod.metadata.ownerReferences = [
        {
          kind: "Lease",
          apiVersion: "coordination.k8s.io/v1",
          name: lease.metadata.name,
          uid: lease.metadata.uid,
        },
      ];
      await client.pods.create(NS, pod);
      if (client === a) {
        await a.leases.update(NS, {
          ...lease,
          spec: { ...lease.spec, renewTime: new Date(0).toISOString() },
        });
        await a.close();
      }
    }
    await sweepSandboxes(b, NS);
    expect((await b.pods.list(NS)).items.map((p) => p.metadata.name)).toEqual([
      "capybara-ext-alive",
    ]);
  } finally {
    await Promise.allSettled([a.close(), b.close()]);
    await fake.close();
  }
});
