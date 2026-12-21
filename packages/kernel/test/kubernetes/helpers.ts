import https from "node:https";
import { type AddressInfo, createServer, type Server } from "node:net";
import type { FakeKubernetes } from "@capybara-hq/testing";
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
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

const PROXY_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY"];
const NO_PROXY_ENV = ["NO_PROXY", "no_proxy"];

/**
 * A recording proxy installed everywhere a request could pick one up: the proxy env vars, undici's
 * global dispatcher (an EnvHttpProxyAgent, what global `fetch` would use) and `https.globalAgent`
 * (an agent with `proxyEnv`, what a default `https.request` would use). Every connection to it is
 * counted and dropped, so a request that went through any of these globals both fails and counts.
 */
export async function installRecordingProxy(): Promise<{
  connections(): number;
  restore(): Promise<void>;
}> {
  let connections = 0;
  const proxy: Server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const saved = new Map<string, string | undefined>();
  for (const name of [...PROXY_ENV, ...NO_PROXY_ENV]) saved.set(name, process.env[name]);
  for (const name of PROXY_ENV) process.env[name] = url;
  for (const name of NO_PROXY_ENV) delete process.env[name];
  const dispatcher = getGlobalDispatcher();
  setGlobalDispatcher(new EnvHttpProxyAgent({ httpProxy: url, httpsProxy: url, noProxy: "" }));
  const agent = https.globalAgent;
  // `proxyEnv` (Node >= 24.5) is not in every @types/node yet.
  https.globalAgent = new https.Agent({
    proxyEnv: { HTTPS_PROXY: url, HTTP_PROXY: url },
  } as https.AgentOptions);
  return {
    connections: () => connections,
    async restore() {
      https.globalAgent = agent;
      setGlobalDispatcher(dispatcher);
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    },
  };
}
