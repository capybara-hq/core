import type { FakeKubernetes } from "@capybara-hq/testing";
import { KubernetesClient, type KubernetesClientOptions } from "../../src/kubernetes/client.js";
import { loadInClusterConnection } from "../../src/kubernetes/in-cluster.js";
import type { PodManifest } from "../../src/kubernetes/types.js";

export const NS = "capybara-sandboxes";

/** A client for `fake` built the in-cluster way: its service account directory and env. */
export async function clientFor(
  fake: FakeKubernetes,
  options: KubernetesClientOptions = {},
): Promise<KubernetesClient> {
  const connection = await loadInClusterConnection({
    serviceAccountDir: fake.serviceAccountDir,
    env: fake.env,
  });
  return new KubernetesClient(connection, options);
}

export function podManifest(name: string, labels: Record<string, string> = {}): PodManifest {
  return {
    metadata: { name, labels: { "capybara.dev/sandbox": "1", ...labels } },
    spec: {
      restartPolicy: "Never",
      containers: [
        {
          name: "main",
          image: `ghcr.io/capybara-hq/runtime@sha256:${"a".repeat(64)}`,
          resources: {
            requests: { memory: "192Mi", cpu: "500m" },
            limits: { memory: "192Mi", cpu: "500m" },
          },
        },
      ],
    },
  };
}
