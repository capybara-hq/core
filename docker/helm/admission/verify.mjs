import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolveConfig } from "../../../packages/kernel/src/config/load.ts";
import { buildSandboxPod } from "../../../packages/kernel/src/extensions/isolated/backends/pod-builder.ts";
import { deviceFixtures } from "../../../packages/kernel/src/sandbox/kubernetes/device-probe.ts";
import { deviceShapePolicy } from "../../../packages/kernel/src/sandbox/kubernetes/device-shape-policy.ts";

const yaml = createRequire(new URL("../../../packages/kernel/package.json", import.meta.url))(
  "yaml",
);
const chart = "docker/helm/capybara";
function render(...flags) {
  return yaml
    .parseAllDocuments(
      execFileSync(
        "helm",
        [
          "template",
          "demo",
          chart,
          "--namespace",
          "kernel",
          "-f",
          `${chart}/ci/default-values.yaml`,
          "-f",
          `${chart}/ci/isolation-values.yaml`,
          ...flags,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    )
    .map((d) => {
      assert.deepEqual(d.errors, []);
      return d.toJS();
    });
}
const docs = render();
function find(kind, name, namespace) {
  const hits = docs.filter(
    (d) =>
      d.kind === kind &&
      d.metadata.name === name &&
      (!namespace || d.metadata.namespace === namespace),
  );
  assert.equal(hits.length, 1, `${kind} ${name}`);
  return hits[0];
}
const config = yaml.parse(find("ConfigMap", "demo-capybara-config").data["config.yaml"]);
const c = config.devices.kubernetes;
const { policy, binding } = deviceShapePolicy(c);
for (const expected of [policy, binding])
  assert.deepEqual(find(expected.kind, expected.metadata.name), expected);

const sandbox = "capybara-sandboxes";
const device = "capybara-devices";
function suite(name, namespace) {
  const params = find("ConfigMap", name, namespace);
  const vap = find("ValidatingAdmissionPolicy", name);
  const binding = find("ValidatingAdmissionPolicyBinding", name);
  assert.equal(vap.spec.failurePolicy, "Fail");
  assert.deepEqual(binding.spec.validationActions, ["Deny"]);
  assert.equal(binding.spec.policyName, name);
  assert.deepEqual(binding.spec.paramRef, { name, namespace, parameterNotFoundAction: "Deny" });
  assert.deepEqual(binding.spec.matchResources.namespaceSelector, {
    matchLabels: { "kubernetes.io/metadata.name": namespace },
  });
  const cases = [];
  function add(name, object, allow = true, kind = "pod", reason = "") {
    const resource = { pod: "pods", policy: "networkpolicies", pvc: "persistentvolumeclaims" }[
      kind
    ];
    assert(
      vap.spec.matchConstraints.resourceRules.some(
        (r) => r.resources.includes(resource) && r.operations.includes("CREATE"),
      ),
    );
    cases.push({
      name,
      allow,
      reason,
      variables: {
        request: { resource: { resource }, operation: "CREATE", subResource: "" },
        object,
        params,
      },
    });
  }
  return {
    params: params.data,
    add,
    cases,
    validations: vap.spec.validations,
    conditions: vap.spec.matchConditions,
  };
}
const dk = suite("capybara-device-shape", device);
const { sandboxImage, egressImage, agentDigest } = dk.params;
const pins = { sandboxImage, egressImage, agentDigest };
assert.deepEqual(dk.params, {
  ...pins,
  runtimeClass: c.runtimeClass,
  serviceAccount: c.serviceAccount,
  storageClass: c.storageClass,
  imagePullSecret: c.imagePullSecret,
});
const { objects, negative } = deviceFixtures(c, pins, config.deployment.id);
assert.match(objects.egress.metadata.labels["capybara.dev/rules"], /^r[A-Za-z0-9_-]{43}r$/);
dk.add("instance", objects.instance);
dk.add("egress", objects.egress);
dk.add("claim", objects.pvc, true, "pvc");
for (const p of objects.policies) {
  dk.add(p.metadata.name, p, true, "policy");
  const swapped = structuredClone(p);
  const labels = swapped.spec.podSelector.matchLabels;
  labels["capybara.dev/role"] = labels["capybara.dev/role"] === "instance" ? "egress" : "instance";
  dk.add("swapped role", swapped, false, "policy", "Device policy");
  const extra = structuredClone(p);
  extra.spec.egress.push({});
  dk.add("extra rule", extra, false, "policy", "Device policy");
}
for (const { name, kind, body, psa } of negative) {
  if (psa) {
    const { securityContext: sc } = body.spec.containers[0];
    assert(
      sc.privileged ||
        sc.capabilities.add.includes("SYS_ADMIN") ||
        body.spec.volumes.some((v) => v.hostPath) ||
        body.spec.hostPID ||
        body.spec.hostNetwork ||
        body.spec.hostIPC,
      name,
    );
  }
  const reasons = {
    "runtime-runc": "Runtime and identity",
    "runtime-foreign": "Runtime and identity",
    "runtime-missing": "Runtime and identity",
    "cap-extra": "User and capabilities",
    "cap-baseline-extra": "User and capabilities",
    "privilege-escalation": "Root filesystem and seccomp",
    privileged: "Root filesystem and seccomp",
    "host-path": "Device volumes",
    hostPID: "No host namespaces",
    hostNetwork: "No host namespaces",
    hostIPC: "No host namespaces",
    "root-egress": "User and capabilities",
    "image-foreign": "Container isolation",
    "token-mount": "Runtime and identity",
    "pull-secret": "Registry secret",
    "pvc-other-device": "Device volumes",
    "egress-policy-other-device": "Device policy",
    "policy-other-device": "Device policy",
    "storage-foreign": "Device claim",
  };
  assert(reasons[name], name);
  dk.add(name, body, false, kind, reasons[name]);
}
dk.add("default-deny", find("NetworkPolicy", "default-deny", device), true, "policy");
dk.cases.at(-1).skip = true;
const ext = suite("capybara-sandbox-shape", sandbox);
const golden = JSON.parse(
  readFileSync("packages/kernel/test/fixtures/kubernetes-sandbox-pod.json"),
);
const iso = config.extensionHost.isolation;
const pod = buildSandboxPod(
  {
    ...iso.kubernetes,
    podIp: "10.2.3.4",
    launchWaitMs: 5000,
    classes: { standard: { memory: "192Mi", cpu: "500m" } },
  },
  iso.image,
  golden.metadata.ownerReferences[0],
  { sandboxId: config.deployment.id, laneClass: "standard", priority: "demand" },
  Array(32).fill("AA").join(":"),
  "b".repeat(64),
);
assert.deepEqual({ apiVersion: "v1", kind: "Pod", ...pod }, golden);
ext.add("K2", pod);
const probe = structuredClone(pod);
probe.spec.activeDeadlineSeconds = 90;
probe.spec.initContainers[0].args = ["probe-init"];
probe.spec.containers[0].args.splice(
  5,
  6,
  "probe",
  "10.2.3.4",
  "7443",
  "fingerprint",
  "12345",
  "10.43.0.1",
  "443",
);
ext.add("K3", probe);
for (const [name, mutate] of Object.entries({
  missing: (s) => delete s.runtimeClassName,
  hostPath: (s) => s.volumes.push({ name: "bad", hostPath: { path: "/" } }),
  digest: (s) => (s.containers[0].image += "a"),
  repository: (s) => (s.initContainers[0].image = `foreign/${s.initContainers[0].image}`),
  container: (s) => s.containers.push(s.containers[0]),
  init: (s) => (s.initContainers = []),
  account: (s) => (s.serviceAccountName = "default"),
  token: (s) => (s.automountServiceAccountToken = true),
  links: (s) => (s.enableServiceLinks = true),
  dns: (s) => (s.dnsPolicy = "ClusterFirst"),
  audience: (s) => (s.volumes[3].projected.sources[0].serviceAccountToken.audience = "api"),
  mount: (s) => s.containers[0].volumeMounts.reverse(),
  limits: (s) => (s.containers[0].resources.requests = { cpu: "1" }),
  lease: (_, m) => (m.ownerReferences = []),
  missingLabels: (_, m) => delete m.labels,
  missingLane: (_, m) => delete m.labels["capybara.dev/lane"],
  lane: (_, m) => (m.labels["capybara.dev/lane"] = "other"),
})) {
  const bad = structuredClone(pod);
  mutate(bad.spec, bad.metadata);
  ext.add(name, bad, false);
}
for (const [suffix, handler] of [
  ["runc", "runc"],
  ["foreign", "runsc"],
]) {
  const name = `capybara-probe-${suffix}`;
  assert.deepEqual(find("RuntimeClass", name), {
    apiVersion: "node.k8s.io/v1",
    kind: "RuntimeClass",
    metadata: { name },
    handler,
  });
  const bad = structuredClone(pod);
  bad.spec.runtimeClassName = name;
  ext.add(name, bad, false, "pod", "capybara-sandbox-shape requires the configured RuntimeClass");
  for (const key of ["isolation", "devices"])
    assert.throws(
      () => render("--set", `${key}.kubernetes.runtimeClass=${name}`),
      /reserved runtime class/,
    );
}
execFileSync("go", ["run", "."], {
  cwd: "docker/helm/admission",
  input: JSON.stringify([ext, dk]),
  stdio: ["pipe", "inherit", "inherit"],
});

const common = [
  { apiGroups: [""], resources: ["pods"], verbs: ["create", "get", "list", "watch", "delete"] },
  { apiGroups: [""], resources: ["resourcequotas"], verbs: ["get", "list", "watch"] },
];
const sandboxRules = find("Role", "capybara-kernel", sandbox).rules;
const deviceRules = find("Role", "capybara-kernel", device).rules;
const expectedSandbox = [
  ...common,
  {
    apiGroups: ["coordination.k8s.io"],
    resources: ["leases"],
    verbs: ["create", "get", "list", "update", "delete"],
  },
];
const expectedDevice = [
  ...common,
  { apiGroups: [""], resources: ["pods/exec"], verbs: ["get", "create"] },
  {
    apiGroups: [""],
    resources: ["persistentvolumeclaims"],
    verbs: ["create", "get", "list", "delete"],
  },
  {
    apiGroups: ["networking.k8s.io"],
    resources: ["networkpolicies"],
    verbs: ["create", "get", "list", "delete"],
  },
  {
    apiGroups: [""],
    resources: ["configmaps"],
    resourceNames: ["capybara-device-shape"],
    verbs: ["get"],
  },
];
function checkRoles(extension, devices) {
  assert.deepEqual(extension, expectedSandbox);
  assert.deepEqual(devices, expectedDevice);
}
checkRoles(sandboxRules, deviceRules);
for (const verb of ["get", "create"]) {
  const partial = structuredClone(deviceRules);
  const exec = partial.find((rule) => rule.resources.includes("pods/exec"));
  exec.verbs = [verb];
  assert.throws(() => checkRoles(sandboxRules, partial), assert.AssertionError);
  assert.throws(() => checkRoles([...sandboxRules, exec], deviceRules), assert.AssertionError);
}
assert.deepEqual(find("ClusterRole", "capybara-isolation").rules, [
  { apiGroups: ["authentication.k8s.io"], resources: ["tokenreviews"], verbs: ["create"] },
  {
    apiGroups: ["node.k8s.io"],
    resources: ["runtimeclasses"],
    resourceNames: ["capybara-gvisor", "capybara-probe-runc", "capybara-probe-foreign"],
    verbs: ["get"],
  },
  {
    apiGroups: [""],
    resources: ["namespaces"],
    resourceNames: ["kube-system", sandbox, device],
    verbs: ["get"],
  },
  {
    apiGroups: ["admissionregistration.k8s.io"],
    resources: ["validatingadmissionpolicies", "validatingadmissionpolicybindings"],
    resourceNames: ["capybara-sandbox-shape", "capybara-device-shape"],
    verbs: ["get"],
  },
]);
const bindings = docs.filter((d) => ["RoleBinding", "ClusterRoleBinding"].includes(d.kind));
assert.equal(bindings.length, 3);
for (const b of bindings)
  assert.deepEqual(b.subjects, [
    { kind: "ServiceAccount", name: "demo-capybara", namespace: "kernel" },
  ]);
for (const ns of [sandbox, device]) {
  const meta = find("Namespace", ns).metadata;
  assert.equal(
    meta.labels["pod-security.kubernetes.io/enforce"],
    ns === device ? "baseline" : "restricted",
  );
  if (ns === device)
    assert.equal(meta.annotations["capybara.dev/deployment"], config.deployment.id);
  assert.equal(
    find("ServiceAccount", ns === device ? c.serviceAccount : "capybara-sandbox", ns)
      .automountServiceAccountToken,
    false,
  );
  assert.deepEqual(find("NetworkPolicy", "default-deny", ns).spec, {
    podSelector: {},
    policyTypes: ["Ingress", "Egress"],
  });
}
const kernelLabels = {
  "capybara.dev/isolation-link": "true",
  "app.kubernetes.io/instance": "demo",
};
const sandboxLabels = { "capybara.dev/sandbox": "true" };
const peer = (ns, matchLabels) => ({
  namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": ns } },
  podSelector: { matchLabels },
});
const ports = [{ protocol: "TCP", port: 7443 }];
assert.deepEqual(find("NetworkPolicy", "sandbox-link", sandbox).spec, {
  policyTypes: ["Egress"],
  podSelector: { matchLabels: sandboxLabels },
  egress: [{ to: [peer("kernel", kernelLabels)], ports }],
});
assert.deepEqual(find("NetworkPolicy", "demo-capybara-link").spec, {
  policyTypes: ["Ingress"],
  podSelector: { matchLabels: kernelLabels },
  ingress: [{ from: [peer(sandbox, sandboxLabels)], ports }],
});
assert.deepEqual(find("ResourceQuota", "prewarm").spec.hard, {
  pods: "24",
  "limits.cpu": "12000m",
  "limits.memory": "6144Mi",
});
assert.equal(find("RuntimeClass", "capybara-gvisor").handler, "runsc");
const values = yaml.parse(readFileSync(`${chart}/ci/isolation-values.yaml`, "utf8"));
assert.deepEqual(c, {
  ...yaml.parse(readFileSync(`${chart}/values.yaml`, "utf8")).devices.kubernetes,
  ...values.devices.kubernetes,
});
for (const k of Object.keys(pins)) assert.equal(pins[k], values.devices[k]);
for (const role of ["api", "worker", "gateway"]) {
  const template = find("Deployment", `demo-capybara-${role}`).spec.template;
  assert.equal(template.metadata.labels["capybara.dev/isolation-link"], "true");
  const {
    containers: [container],
    volumes,
    automountServiceAccountToken,
  } = template.spec;
  assert.equal(automountServiceAccountToken, true);
  const mount = container.volumeMounts.find((m) => m.mountPath === "/run/capybara");
  assert(mount.readOnly);
  const targets = find("ConfigMap", volumes.find((v) => v.name === mount.name).configMap.name);
  assert(targets.immutable);
  assert.deepEqual(
    JSON.parse(targets.data["device-probe-targets.json"]),
    values.devices.probeTargets,
  );
  const ip = container.env.find(
    (e) => e.valueFrom?.fieldRef?.fieldPath === "status.podIP" && e.name.startsWith("CAPYBARA_"),
  );
  assert.equal(template.spec.enableServiceLinks, false);
  const id = container.env.find((e) => e.name === "CAPYBARA_DEPLOYMENT__ID");
  assert.equal(id.value, values.deploymentId);
  const resolved = resolveConfig(config, {
    [id.name]: id.value,
    [ip.name]: "10.2.3.4",
    CAPYBARA_MASTER_KEY: Buffer.alloc(32, 1).toString("base64"),
    CAPYBARA_DB__URL: "postgres://localhost/db",
    CAPYBARA_DB__PROVISIONER_URL: "postgres://localhost/db",
    CAPYBARA_REDIS__URL: "redis://localhost",
  });
  assert.equal(resolved.extensionHost.isolation.kubernetes.podIp, "10.2.3.4");
  assert.deepEqual(resolved.devices.kubernetes, c);
  assert.equal(resolved.deployment.id, values.deploymentId);
}
assert.equal(
  find("Service", "demo-capybara-api").spec.clusterIP,
  values.devices.probeTargets.kernel.host,
);
const extOnly = render("--set", "devices.enabled=false");
assert.deepEqual(
  extOnly.filter((d) => d.kind === "Role").map((d) => d.rules),
  [sandboxRules],
);
const clusterKinds = [
  "Namespace",
  "ClusterRole",
  "ClusterRoleBinding",
  "RuntimeClass",
  "PriorityClass",
  "ValidatingAdmissionPolicy",
  "ValidatingAdmissionPolicyBinding",
];
assert(
  !render("--set", "isolation.installClusterObjects=false").some((d) =>
    clusterKinds.includes(d.kind),
  ),
);
assert(!extOnly.some((d) => d.metadata.namespace === device || d.metadata.name === device));
for (const flag of [
  "isolation.enabled=false",
  "devices.probeTargets.dns.port=54",
  "devices.probeTargets.private.host=hostname",
  `devices.kubernetes.namespace=${sandbox}`,
  "isolation.kubernetes.linkPort=8080",
  "devices.agentDigest=x",
  "devices.egressImage=example:latest",
])
  assert.throws(() => render("--set", flag));
const files = render("-f", `${chart}/ci/hpa-values.yaml`);
assert(!JSON.stringify(files).includes("secretKeyRef"));
for (const d of files.filter(
  (o) => ["Deployment", "Job"].includes(o.kind) && !o.metadata.name.endsWith("-web"),
)) {
  const spec = d.spec.template.spec;
  const env = spec.containers[0].env.find(
    (e) => e.name === "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__SECRET_ACCESS_KEY_FILE",
  );
  const source = spec.volumes
    .find((v) => v.name === "secrets")
    .projected.sources.find((s) => s.secret.name === "capybara-s3");
  assert.equal(env.value, `/etc/capybara/secrets/${source.secret.items[0].path}`);
}

for (const role of ["api", "worker", "gateway"]) {
  const spec = extOnly.find(
    (d) => d.kind === "Deployment" && d.metadata.name === `demo-capybara-${role}`,
  ).spec.template.spec;
  assert.equal(
    spec.containers[0].env.find((e) => e.name === "CAPYBARA_DEPLOYMENT__ID").value,
    values.deploymentId,
  );
}
assert.throws(() => render("--set", "devices.enabled=false,deploymentId="), /deploymentId/);
console.log("Chart contracts passed");
