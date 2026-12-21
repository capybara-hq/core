import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { inspect } from "node:util";
import { type FakeKubernetes, startFakeKubernetes } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import { KubernetesClient as Client } from "../../src/kubernetes/client.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import { loadInClusterConnection } from "../../src/kubernetes/in-cluster.js";
import { clientFor, installRecordingProxy, NS, podManifest } from "./helpers.js";

let fake: FakeKubernetes;
const clients: KubernetesClient[] = [];
const track = (client: KubernetesClient) => {
  clients.push(client);
  return client;
};

beforeAll(async () => {
  fake = await startFakeKubernetes();
});
afterEach(async () => {
  fake.setAdmission(undefined);
  fake.setAccess([{ verb: "*", resource: "*" }]);
  await Promise.all(clients.splice(0).map((c) => c.close()));
});
afterAll(async () => {
  await fake.close();
});

async function caught(promise: Promise<unknown>): Promise<KubernetesError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(KubernetesError);
  return error as KubernetesError;
}

describe("resources", () => {
  it("creates, reads, lists by label and deletes pods with a UID precondition", async () => {
    const client = track(await clientFor(fake));
    const created = await client.pods.create(NS, podManifest("crud-a", { lane: "x" }));
    expect(created.metadata.uid).toMatch(/[0-9a-f-]{36}/);
    expect(created.status?.phase).toBe("Pending");
    await client.pods.create(NS, podManifest("crud-b", { lane: "y" }));

    const read = await client.pods.get(NS, "crud-a");
    expect(read.spec.containers[0]?.image).toContain("@sha256:");
    const listed = await client.pods.list(NS, { labelSelector: "lane=x" });
    expect(listed.items.map((p) => p.metadata.name)).toEqual(["crud-a"]);
    expect(listed.metadata.resourceVersion).toMatch(/^\d+$/);

    const wrong = await caught(
      client.pods.delete(NS, "crud-a", { uid: "00000000-0000-0000-0000-000000000000" }),
    );
    expect(wrong.kind).toBe("conflict");
    await client.pods.delete(NS, "crud-a", { uid: created.metadata.uid, gracePeriodSeconds: 0 });
    expect((await caught(client.pods.get(NS, "crud-a"))).kind).toBe("not_found");
    await client.pods.delete(NS, "crud-b");
  });

  it("preserves pod and container fields for comparison after admission", async () => {
    const client = track(await clientFor(fake));
    const manifest = podManifest("inspect");
    manifest.spec.hostNetwork = true;
    for (const container of manifest.spec.containers) {
      container.securityContext = { allowPrivilegeEscalation: true };
    }
    const created = await client.pods.create(NS, manifest);
    expect(created.spec).toStrictEqual(manifest.spec);
    await client.pods.delete(NS, "inspect");
  });

  it("dry-run create runs admission without persisting", async () => {
    const client = track(await clientFor(fake));
    const seen: boolean[] = [];
    fake.setAdmission((request) => {
      seen.push(request.dryRun);
      return request.object.spec.runtimeClassName === "capybara-gvisor"
        ? { allowed: true }
        : { allowed: false, message: "runtimeClassName must be capybara-gvisor" };
    });
    const refused = await caught(client.pods.dryRunCreate(NS, podManifest("dry")));
    expect(refused.kind).toBe("invalid");
    expect(refused.status).toBe(422);
    expect(refused.message).toContain(
      "ValidatingAdmissionPolicy 'capybara-sandbox-shape' with binding 'capybara-sandbox-shape' " +
        "denied request: runtimeClassName must be capybara-gvisor",
    );

    const manifest = podManifest("dry");
    manifest.spec.runtimeClassName = "capybara-gvisor";
    await client.pods.dryRunCreate(NS, manifest);
    expect(seen).toEqual([true, true]);
    expect((await caught(client.pods.get(NS, "dry"))).kind).toBe("not_found");
    expect(fake.object("pods", NS, "dry")).toBeUndefined();
  });

  it("surfaces a quota refusal as a typed forbidden error with the Status message", async () => {
    const client = track(await clientFor(fake));
    fake.setQuota("quota-ns", "sandboxes", { pods: "1", "limits.memory": "512Mi" });
    await client.pods.create("quota-ns", podManifest("q1"));
    const refused = await caught(client.pods.create("quota-ns", podManifest("q2")));
    expect(refused.kind).toBe("forbidden");
    expect(refused.reason).toBe("Forbidden");
    expect(refused.message).toContain("exceeded quota: sandboxes");
    const quota = await client.resourceQuotas.get("quota-ns", "sandboxes");
    expect(quota.status?.used?.pods).toBe("1");
    expect(quota.status?.hard?.["limits.memory"]).toBe("512Mi");
    const quotas = await client.resourceQuotas.list("quota-ns");
    expect(quotas.items).toHaveLength(1);
  });

  it("updates leases under optimistic concurrency and garbage-collects owned pods", async () => {
    const client = track(await clientFor(fake));
    const lease = await client.leases.create(NS, {
      metadata: { name: "capybara-replica-1" },
      spec: { holderIdentity: "replica-1", renewTime: new Date().toISOString() },
    });
    const renewed = await client.leases.update(NS, {
      ...lease,
      spec: { ...lease.spec, renewTime: new Date().toISOString() },
    });
    expect(renewed.metadata.resourceVersion).not.toBe(lease.metadata.resourceVersion);
    expect((await caught(client.leases.update(NS, lease))).kind).toBe("conflict");
    expect((await client.leases.list(NS)).items.map((l) => l.metadata.name)).toContain(
      "capybara-replica-1",
    );

    const owned = podManifest("owned");
    owned.metadata.ownerReferences = [
      {
        apiVersion: "coordination.k8s.io/v1",
        kind: "Lease",
        name: lease.metadata.name,
        uid: lease.metadata.uid,
      },
    ];
    await client.pods.create(NS, owned);
    await client.leases.delete(NS, "capybara-replica-1", { propagationPolicy: "Background" });
    expect((await caught(client.leases.get(NS, "capybara-replica-1"))).kind).toBe("not_found");
    expect((await caught(client.pods.get(NS, "owned"))).kind).toBe("not_found");
  });

  it("manages PVCs and NetworkPolicies", async () => {
    const client = track(await clientFor(fake));
    const pvc = await client.persistentVolumeClaims.create("capybara-devices", {
      metadata: { name: "cap-fs-1", labels: { "capybara.dev/device": "1" } },
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: "standard",
        resources: { requests: { storage: "20Gi" } },
      },
    });
    expect(pvc.status?.phase).toBe("Bound");
    expect(
      (await client.persistentVolumeClaims.get("capybara-devices", "cap-fs-1")).spec,
    ).toMatchObject({ storageClassName: "standard" });
    expect(
      (
        await client.persistentVolumeClaims.list("capybara-devices", {
          labelSelector: "capybara.dev/device",
        })
      ).items,
    ).toHaveLength(1);
    await client.persistentVolumeClaims.delete("capybara-devices", "cap-fs-1", {
      uid: pvc.metadata.uid,
    });

    const policy = await client.networkPolicies.create("capybara-devices", {
      metadata: { name: "cap-device-1" },
      spec: {
        podSelector: { matchLabels: { "capybara.dev/device-id": "1" } },
        policyTypes: ["Ingress", "Egress"],
        egress: [
          {
            to: [{ podSelector: { matchLabels: { "capybara.dev/egress-for": "1" } } }],
            ports: [{ protocol: "TCP", port: 3128 }],
          },
        ],
      },
    });
    expect(policy.metadata.uid).toBeTruthy();
    expect((await client.networkPolicies.list("capybara-devices")).items).toHaveLength(1);
    expect(
      (await client.networkPolicies.get("capybara-devices", "cap-device-1")).spec.policyTypes,
    ).toEqual(["Ingress", "Egress"]);
    await client.networkPolicies.delete("capybara-devices", "cap-device-1");
    expect(fake.objects("networkpolicies", "capybara-devices")).toEqual([]);
  });

  it("reviews a bound service account token", async () => {
    const client = track(await clientFor(fake));
    const pod = await client.pods.create(NS, podManifest("reviewed"));
    const token = fake.mintToken({
      namespace: NS,
      serviceAccount: "capybara-sandbox",
      podName: "reviewed",
      podUid: pod.metadata.uid,
      audiences: ["capybara-sandbox"],
    });
    const review = await client.createTokenReview({ token, audiences: ["capybara-sandbox"] });
    expect(review.authenticated).toBe(true);
    expect(review.user?.username).toBe(`system:serviceaccount:${NS}:capybara-sandbox`);
    expect(review.user?.extra?.["authentication.kubernetes.io/pod-name"]).toEqual(["reviewed"]);
    expect(review.user?.extra?.["authentication.kubernetes.io/pod-uid"]).toEqual([
      pod.metadata.uid,
    ]);
    expect(review.audiences).toEqual(["capybara-sandbox"]);

    const foreign = await client.createTokenReview({ token, audiences: ["other"] });
    expect(foreign.authenticated).toBe(false);
    // Without audiences the review checks the API server's own audience, which this token lacks.
    expect((await client.createTokenReview({ token })).authenticated).toBe(false);
    await client.pods.delete(NS, "reviewed");
    const stale = await client.createTokenReview({ token, audiences: ["capybara-sandbox"] });
    expect(stale.authenticated).toBe(false);

    const expired = fake.mintToken({
      namespace: NS,
      serviceAccount: "capybara-sandbox",
      audiences: ["capybara-sandbox"],
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(
      (await client.createTokenReview({ token: expired, audiences: ["capybara-sandbox"] }))
        .authenticated,
    ).toBe(false);
    const apiToken = fake.mintToken({ namespace: NS, serviceAccount: "default" });
    expect((await client.createTokenReview({ token: apiToken })).authenticated).toBe(true);
  });

  it("answers SelfSubjectAccessReview per verb", async () => {
    const client = track(await clientFor(fake));
    fake.setAccess([{ verb: "create", resource: "pods", namespace: NS }]);
    expect(
      await client.selfSubjectAccessReview({ namespace: NS, verb: "create", resource: "pods" }),
    ).toMatchObject({ allowed: true });
    expect(
      await client.selfSubjectAccessReview({
        namespace: NS,
        verb: "create",
        resource: "pods",
        subresource: "exec",
      }),
    ).toMatchObject({ allowed: false });
    expect(
      await client.selfSubjectAccessReview({
        namespace: NS,
        verb: "list",
        group: "coordination.k8s.io",
        resource: "leases",
      }),
    ).toMatchObject({ allowed: false });
  });
});

describe("bounded and strict responses", () => {
  const getPod = (name: string) => (r: { method: string; path: string }) =>
    r.method === "GET" && r.path.endsWith(`/pods/${name}`);

  it("refuses an oversized single object", async () => {
    const client = track(await clientFor(fake, { maxObjectBytes: 4096 }));
    const pod = {
      metadata: { name: "big", uid: "u", resourceVersion: "1" },
      spec: { containers: [] },
    };
    fake.respondNext(getPod("big"), {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...pod, padding: "x".repeat(10_000) }),
    });
    const refused = await caught(client.pods.get(NS, "big"));
    expect(refused.kind).toBe("too_large");
  });

  it("refuses an oversized list", async () => {
    const client = track(await clientFor(fake, { maxListBytes: 8192 }));
    fake.respondNext((r) => r.method === "GET" && r.path.endsWith("/pods"), {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        metadata: { resourceVersion: "1" },
        items: Array.from({ length: 200 }, (_, i) => ({
          metadata: { name: `p${i}`, uid: `u${i}`, resourceVersion: "1" },
          spec: { containers: [] },
        })),
      }),
    });
    expect((await caught(client.pods.list(NS))).kind).toBe("too_large");
    // The same list within the bound is fine.
    await client.pods.list(NS);
  });

  it("never puts a non-JSON or non-Status error body into a message", async () => {
    const client = track(await clientFor(fake));
    fake.respondNext(getPod("leak"), {
      status: 500,
      contentType: "text/html",
      body: "<html>SECRET-UPSTREAM-BYTES</html>",
    });
    const html = await caught(client.pods.get(NS, "leak"));
    expect(html.status).toBe(500);
    expect(html.reason).toBeUndefined();
    expect(html.message).not.toContain("SECRET");
    expect(String(html.stack)).not.toContain("SECRET");

    fake.respondNext(getPod("leak"), {
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ message: "SECRET-NOT-A-STATUS", kind: "Other" }),
    });
    const json = await caught(client.pods.get(NS, "leak"));
    expect(json.kind).toBe("forbidden");
    expect(json.message).not.toContain("SECRET");
  });

  it("refuses a malformed pod response", async () => {
    const client = track(await clientFor(fake));
    fake.respondNext(getPod("odd"), {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ metadata: { name: 5 }, spec: "SECRET-SHAPE" }),
    });
    const refused = await caught(client.pods.get(NS, "odd"));
    expect(refused.kind).toBe("malformed");
    expect(refused.message).not.toContain("SECRET");

    fake.respondNext(getPod("odd"), { status: 200, contentType: "application/json", body: "{" });
    expect((await caught(client.pods.get(NS, "odd"))).kind).toBe("malformed");
  });
});

describe("in-cluster authentication", () => {
  it("re-reads a rotated token file", async () => {
    const own = await startFakeKubernetes();
    try {
      const client = track(await clientFor(own));
      await client.pods.list(NS);
      const before = own.requests.length;
      await own.rotateToken();
      await client.pods.list(NS);
      // Picked up from the changed file, without a refused request first.
      expect(own.requests.length).toBe(before + 1);
    } finally {
      await own.close();
    }
  });

  it("re-reads the token once after a 401 even when the file looks unchanged", async () => {
    const own = await startFakeKubernetes();
    try {
      // Whole seconds, so restoring the mtime is exact on every file system.
      const fixed = new Date(1_700_000_000_000);
      await utimes(own.tokenPath, fixed, fixed);
      const client = track(await clientFor(own));
      await client.pods.list(NS);
      const next = await own.rotateToken({ write: false });
      // Same inode, size and mtime: only the 401 reveals the change.
      await writeFile(own.tokenPath, next);
      await utimes(own.tokenPath, fixed, fixed);
      let before = own.requests.length;
      await client.pods.list(NS);
      expect(own.requests.length).toBe(before + 2);

      // A token still refused after the re-read is unauthorized, retried only once.
      await own.rotateToken({ write: false });
      before = own.requests.length;
      const refused = await caught(client.pods.list(NS));
      expect(refused.kind).toBe("unauthorized");
      expect(refused.status).toBe(401);
      expect(own.requests.length).toBe(before + 2);
    } finally {
      await own.close();
    }
  });

  it("pins the cluster CA and sends kubernetes.default.svc as the server name", async () => {
    const client = track(await clientFor(fake));
    await client.pods.list(NS);
    expect(fake.requests.at(-1)?.serverName).toBe("kubernetes.default.svc");

    // Another server (a different CA) is refused before any request reaches it.
    const other = await startFakeKubernetes();
    try {
      const connection = await loadInClusterConnection({
        serviceAccountDir: fake.serviceAccountDir,
        env: other.env,
      });
      const pinned = track(new Client(connection));
      expect((await caught(pinned.pods.list(NS))).kind).toBe("transport");
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }

    // The pinned CA's certificate without the kubernetes.default.svc name is refused too.
    const misnamed = await startFakeKubernetes({ certificateNames: ["elsewhere.example"] });
    try {
      const client2 = track(await clientFor(misnamed));
      expect((await caught(client2.pods.list(NS))).kind).toBe("transport");
      expect(misnamed.requests).toHaveLength(0);
    } finally {
      await misnamed.close();
    }
  });

  it("refuses a missing token, an empty token and a CA file without a certificate", async () => {
    const config = async (promise: Promise<unknown>) => {
      const error = await caught(promise);
      expect(error.kind).toBe("config");
      return error;
    };
    await config(
      loadInClusterConnection({ serviceAccountDir: "/nonexistent-capybara-sa", env: fake.env }),
    );
    expect(
      (
        await config(
          loadInClusterConnection({ serviceAccountDir: fake.serviceAccountDir, env: {} }),
        )
      ).message,
    ).toContain("KUBERNETES_SERVICE_HOST");

    const dir = await mkdtemp(join(tmpdir(), "cap-k8s-sa-"));
    try {
      await writeFile(join(dir, "ca.crt"), "not a certificate");
      await writeFile(join(dir, "token"), "t");
      await config(loadInClusterConnection({ serviceAccountDir: dir, env: fake.env }));
      await writeFile(join(dir, "ca.crt"), fake.caPem);
      await writeFile(join(dir, "token"), "  \n");
      await config(loadInClusterConnection({ serviceAccountDir: dir, env: fake.env }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores HTTP(S)_PROXY and the global dispatcher", async () => {
    const proxy = await installRecordingProxy();
    try {
      const client = track(await clientFor(fake));
      await client.pods.list(NS);
      expect(proxy.connections()).toBe(0);
      // The recording proxy is live: a request through the globals reaches it.
      await fetch(`${fake.url}/api/v1/namespaces/${NS}/pods`).catch(() => undefined);
      expect(proxy.connections()).toBeGreaterThan(0);
    } finally {
      await proxy.restore();
    }
  });

  it("keeps the pinned CA when the process trusts more roots", async () => {
    // What NODE_EXTRA_CA_CERTS does at startup, done in-process: add the other server's CA to
    // the default store. The client must still refuse it, since it passes `ca` explicitly.
    const other = await startFakeKubernetes();
    const defaults = tls.getCACertificates("default");
    tls.setDefaultCACertificates([...defaults, other.caPem]);
    try {
      const connection = await loadInClusterConnection({
        serviceAccountDir: fake.serviceAccountDir,
        env: other.env,
      });
      const pinned = track(new Client(connection));
      expect((await caught(pinned.pods.list(NS))).kind).toBe("transport");
      expect(other.requests).toHaveLength(0);
    } finally {
      tls.setDefaultCACertificates(defaults);
      await other.close();
    }
  });

  it("never exposes the token through the client or its connection", async () => {
    const client = track(await clientFor(fake));
    await client.pods.list(NS);
    const token = fake.token;
    expect(JSON.stringify(client.connection)).not.toContain(token);
    expect(
      inspect(client.connection, { depth: Number.POSITIVE_INFINITY, showHidden: true }),
    ).not.toContain(token);
    expect(inspect(client, { depth: Number.POSITIVE_INFINITY, showHidden: true })).not.toContain(
      token,
    );
    expect(JSON.stringify(client.connection.token)).not.toContain(token);
  });
});
it("rejects repeated tokens and expired pages without returning partial results", async () => {
  const { listAll } = await import("../../src/kubernetes/client.js");
  const page = { metadata: { resourceVersion: "1", continue: "opaque" }, items: ["one"] };
  await expect(listAll({ list: async () => page }, NS, {})).rejects.toThrow();
  await expect(
    listAll(
      {
        list: async (_, o) => {
          if (o?.continue) throw new KubernetesError("gone", "expired");
          return page;
        },
      },
      NS,
      {},
    ),
  ).rejects.toThrow("expired");
});
it("reads every page and dry runs claims and policies without persistence", async () => {
  const { listAll } = await import("../../src/kubernetes/client.js");
  const client = track(await clientFor(fake));
  for (const name of ["a", "b", "c"]) await client.pods.create("paged", podManifest(name));
  expect((await listAll(client.pods, "paged", { limit: 1 })).map((p) => p.metadata.name)).toEqual([
    "a",
    "b",
    "c",
  ]);
  await client.persistentVolumeClaims.dryRunCreate(NS, {
    metadata: { name: "dry" },
    spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
  });
  await client.networkPolicies.dryRunCreate(NS, {
    metadata: { name: "dry" },
    spec: { podSelector: {}, policyTypes: ["Ingress", "Egress"] },
  });
  expect(fake.objects("persistentvolumeclaims", NS)).toEqual([]);
  expect(fake.objects("networkpolicies", NS)).toEqual([]);
  expect((await caught(client.configMaps.get(NS, "capybara-device-shape"))).kind).toBe("not_found");
});
