// Cluster-scoped reads by name (spec §5.1 errata: get only, by resourceNames; never list or watch).
import { type FakeKubernetes, startFakeKubernetes } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KubernetesClient } from "../../src/kubernetes/client.js";
import { KubernetesError } from "../../src/kubernetes/errors.js";
import { clientFor } from "./helpers.js";

let fake: FakeKubernetes;
let client: KubernetesClient;

beforeAll(async () => {
  fake = await startFakeKubernetes();
  client = await clientFor(fake);
});
afterAll(async () => {
  await client.close();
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

const malformed = (path: string, body: unknown) =>
  fake.respondNext((r) => r.method === "GET" && r.path === path, {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

describe("runtimeClasses.get", () => {
  it("reads the handler, scheduling and overhead", async () => {
    fake.setClusterObject("runtimeclasses", {
      metadata: { name: "capybara-gvisor" },
      handler: "runsc",
      scheduling: {
        nodeSelector: { "capybara.dev/sandbox-pool": "true" },
        tolerations: [{ key: "sandbox", operator: "Exists", effect: "NoSchedule" }],
      },
      overhead: { podFixed: { memory: "64Mi", cpu: "100m" } },
    });
    const runtimeClass = await client.runtimeClasses.get("capybara-gvisor");
    expect(runtimeClass).toMatchObject({
      metadata: { name: "capybara-gvisor" },
      handler: "runsc",
      scheduling: { nodeSelector: { "capybara.dev/sandbox-pool": "true" } },
      overhead: { podFixed: { memory: "64Mi" } },
    });
    expect(fake.requests.at(-1)?.path).toBe("/apis/node.k8s.io/v1/runtimeclasses/capybara-gvisor");
  });

  it("maps a missing class to not_found and refuses a malformed one", async () => {
    expect((await caught(client.runtimeClasses.get("absent"))).kind).toBe("not_found");
    malformed("/apis/node.k8s.io/v1/runtimeclasses/odd", {
      metadata: { name: "odd", uid: "u", resourceVersion: "1" },
    });
    expect((await caught(client.runtimeClasses.get("odd"))).kind).toBe("malformed");
  });
});

describe("namespaces.get", () => {
  it("reads kube-system's UID (the cluster identity) and a namespace's labels", async () => {
    const kubeSystem = await client.namespaces.get("kube-system");
    expect(kubeSystem.metadata.uid).toBe(
      fake.clusterObject("namespaces", "kube-system")?.metadata.uid,
    );
    fake.setClusterObject("namespaces", {
      metadata: {
        name: "capybara-sandboxes",
        labels: { "pod-security.kubernetes.io/enforce": "restricted" },
      },
    });
    const sandboxes = await client.namespaces.get("capybara-sandboxes");
    expect(sandboxes.metadata.labels).toEqual({
      "pod-security.kubernetes.io/enforce": "restricted",
    });
  });

  it("maps a missing namespace to not_found and refuses a malformed one", async () => {
    expect((await caught(client.namespaces.get("absent"))).kind).toBe("not_found");
    malformed("/api/v1/namespaces/odd", { metadata: { name: "odd" } });
    expect((await caught(client.namespaces.get("odd"))).kind).toBe("malformed");
  });
});

describe("validatingAdmissionPolicies.get and validatingAdmissionPolicyBindings.get", () => {
  it("reads the policy and the binding that references it with Deny", async () => {
    fake.setClusterObject("validatingadmissionpolicies", {
      metadata: { name: "capybara-sandbox-shape" },
      spec: {
        failurePolicy: "Fail",
        paramKind: { apiVersion: "v1", kind: "ConfigMap" },
        matchConstraints: {
          resourceRules: [
            { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods"] },
          ],
        },
        validations: [{ expression: "object.spec.runtimeClassName == params.data.runtimeClass" }],
      },
    });
    fake.setClusterObject("validatingadmissionpolicybindings", {
      metadata: { name: "capybara-sandbox-shape" },
      spec: {
        policyName: "capybara-sandbox-shape",
        validationActions: ["Deny"],
        paramRef: { name: "capybara-sandbox-shape", namespace: "capybara-system" },
        matchResources: {
          namespaceSelector: {
            matchLabels: { "kubernetes.io/metadata.name": "capybara-sandboxes" },
          },
        },
      },
    });
    const policy = await client.validatingAdmissionPolicies.get("capybara-sandbox-shape");
    expect(policy.spec.failurePolicy).toBe("Fail");
    expect(policy.spec.validations).toHaveLength(1);
    const binding = await client.validatingAdmissionPolicyBindings.get("capybara-sandbox-shape");
    expect(binding.spec).toMatchObject({
      policyName: "capybara-sandbox-shape",
      validationActions: ["Deny"],
      matchResources: {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "capybara-sandboxes" } },
      },
    });
  });

  it("preserves policy and binding restrictions for exact admission checks", async () => {
    const name = "device-shape";
    const policy = {
      failurePolicy: "Fail",
      matchConditions: [{ name: "skip", expression: "false" }],
      matchConstraints: {
        resourceRules: [{ operations: ["CREATE"], scope: "Namespaced" }],
        excludeResourceRules: [{ resources: ["pods"] }],
      },
    };
    const binding = {
      policyName: name,
      validationActions: ["Deny"],
      matchResources: { resourceRules: [{ operations: ["UPDATE"] }] },
    };
    fake.setClusterObject("validatingadmissionpolicies", { metadata: { name }, spec: policy });
    fake.setClusterObject("validatingadmissionpolicybindings", {
      metadata: { name },
      spec: binding,
    });
    expect((await client.validatingAdmissionPolicies.get(name)).spec).toStrictEqual(policy);
    expect((await client.validatingAdmissionPolicyBindings.get(name)).spec).toStrictEqual(binding);
  });

  it("maps missing objects to not_found and refuses malformed ones", async () => {
    expect((await caught(client.validatingAdmissionPolicies.get("absent"))).kind).toBe("not_found");
    expect((await caught(client.validatingAdmissionPolicyBindings.get("absent"))).kind).toBe(
      "not_found",
    );
    const meta = { name: "odd", uid: "u", resourceVersion: "1" };
    malformed("/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/odd", {
      metadata: meta,
      spec: { failurePolicy: "Sometimes" },
    });
    expect((await caught(client.validatingAdmissionPolicies.get("odd"))).kind).toBe("malformed");
    malformed("/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/odd", {
      metadata: meta,
      spec: { policyName: "p", validationActions: [] },
    });
    expect((await caught(client.validatingAdmissionPolicyBindings.get("odd"))).kind).toBe(
      "malformed",
    );
  });
});

it("offers get only on cluster-scoped objects", () => {
  expect(Object.keys(client.runtimeClasses)).toEqual(["get"]);
  expect(Object.keys(client.namespaces)).toEqual(["get"]);
  expect(Object.keys(client.validatingAdmissionPolicies)).toEqual(["get"]);
  expect(Object.keys(client.validatingAdmissionPolicyBindings)).toEqual(["get"]);
});
