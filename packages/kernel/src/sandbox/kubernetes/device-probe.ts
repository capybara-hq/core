import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { sql } from "kysely";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KubernetesClient } from "../../kubernetes/client.js";
import type { DeviceProbeTargets } from "../../kubernetes/device-probe-targets.js";
import { KubernetesError } from "../../kubernetes/errors.js";
import { runExec } from "../../kubernetes/exec.js";
import { loadInClusterConnection } from "../../kubernetes/in-cluster.js";
import type {
  NetworkPolicyManifest,
  PersistentVolumeClaimManifest,
  PodManifest,
} from "../../kubernetes/types.js";
import { linkSignals } from "../../linked-signal.js";
import {
  type DeviceClusterDeps,
  type DevicePins,
  measureDeviceCluster,
  policyDigest,
} from "./attest.js";
import { type DeviceKubernetesConfig, deviceObjects } from "./objects.js";
import { ProbeCleanup, probeObjects } from "./probe-cleanup.js";
import { checkPod, insist, ready, type Session, waitFor } from "./session.js";

export type { DeviceProbeTargets };

type Violation = { name: string; psa: boolean } & (
  | { kind: "pod"; body: PodManifest }
  | { kind: "policy"; body: NetworkPolicyManifest }
  | { kind: "pvc"; body: PersistentVolumeClaimManifest }
);
export function deviceFixtures(
  config: DeviceKubernetesConfig,
  pins: DevicePins,
  deploymentId: string,
) {
  const allocationId = randomUUID();
  const objects = deviceObjects(
    config,
    {
      identity: {
        provider: "device-kubernetes",
        deploymentId,
        allocationId,
        deviceId: randomUUID(),
        generation: randomUUID(),
        orgId: randomUUID(),
        engineId: randomUUID(),
        resourceId: "",
        role: "instance",
        fence: "1",
      },
      fileSystem: { allocationId: randomUUID() },
      image: pins.sandboxImage,
      egressImage: pins.egressImage,
      agentDigest: pins.agentDigest,
      memory: 512 * 1024 ** 2,
      diskMb: 1024,
      nanoCpus: 1e9,
      runtime: "runsc",
      egress: { network: "cap-sandbox", deniedCidrs: [], refuseOpenNetwork: false },
    },
    { publicNetwork: "open", networkFence: "1" },
  );
  const negative: Violation[] = [];
  function pod(
    name: string,
    change: (s: PodManifest["spec"], c: PodManifest["spec"]["containers"][number]) => void,
    psa = false,
    source = objects.instance,
  ) {
    const body = structuredClone(source);
    const container = body.spec.containers[0];
    insist(container);
    change(body.spec, container);
    negative.push({ name, kind: "pod", body, psa });
  }
  pod("runtime-runc", (s) => {
    s.runtimeClassName = "capybara-probe-runc";
  });
  pod("runtime-foreign", (s) => {
    s.runtimeClassName = "capybara-probe-foreign";
  });
  pod("runtime-missing", (s) => {
    delete s.runtimeClassName;
  });
  pod("cap-extra", (_, c) => c.securityContext?.capabilities?.add?.push("SYS_ADMIN"), true);
  pod("cap-baseline-extra", (_, c) =>
    c.securityContext?.capabilities?.add?.push("NET_BIND_SERVICE"),
  );
  pod("privilege-escalation", (_, c) =>
    Object.assign(c.securityContext ?? {}, { allowPrivilegeEscalation: true }),
  );
  pod("privileged", (_, c) => Object.assign(c.securityContext ?? {}, { privileged: true }), true);
  pod(
    "host-path",
    (s) => s.volumes?.push({ name: "bad", hostPath: { path: "/" } } as { name: string }),
    true,
  );
  for (const field of ["hostPID", "hostNetwork", "hostIPC"] as const)
    pod(
      field,
      (s) => {
        s[field] = true;
      },
      true,
    );
  pod(
    "root-egress",
    (_, c) => Object.assign(c.securityContext ?? {}, { runAsUser: 0 }),
    false,
    objects.egress,
  );
  pod("image-foreign", (_, c) => {
    c.image = `invalid.example/test@sha256:${"0".repeat(64)}`;
  });
  pod("token-mount", (s) => {
    s.automountServiceAccountToken = true;
  });
  pod("pull-secret", (s) => {
    s.imagePullSecrets = [{ name: `foreign-${randomUUID()}` }];
  });
  pod("pvc-other-device", (s) => {
    const fs = s.volumes?.[0]?.persistentVolumeClaim;
    insist(fs);
    fs.claimName = `cap-device-${randomUUID()}`;
  });
  for (const [index, rule] of objects.policies.entries()) {
    const body = structuredClone(rule);
    const labels = body.spec.podSelector.matchLabels;
    insist(labels);
    labels["capybara.dev/device"] = randomUUID();
    negative.push({
      name: index ? "egress-policy-other-device" : "policy-other-device",
      psa: false,
      kind: "policy",
      body,
    });
  }
  const claim = structuredClone(objects.pvc);
  claim.spec.storageClassName = `foreign-${randomUUID()}`;
  negative.push({ name: "storage-foreign", kind: "pvc", psa: false, body: claim });
  return { objects, negative };
}
export function expectedRefusal(error: unknown, psa: boolean) {
  if (!(error instanceof KubernetesError)) return false;
  const message = error.details?.message ?? "";
  return (
    (error.status === 422 &&
      error.reason === "Invalid" &&
      message.includes("ValidatingAdmissionPolicy 'capybara-device-shape'") &&
      message.includes("binding 'capybara-device-shape'")) ||
    (psa &&
      error.status === 403 &&
      error.reason === "Forbidden" &&
      message.includes('violates PodSecurity "baseline'))
  );
}
export async function admissionProbe(
  s: Session,
  { objects, negative }: ReturnType<typeof deviceFixtures>,
) {
  const { namespace: n, client: c, signal } = s;
  const options = { signal };
  await c.persistentVolumeClaims.dryRunCreate(n, objects.pvc, options);
  for (const policy of objects.policies) await c.networkPolicies.dryRunCreate(n, policy, options);
  for (const pod of [objects.egress, objects.instance]) await c.pods.dryRunCreate(n, pod, options);
  for (const v of negative) {
    try {
      switch (v.kind) {
        case "pod":
          await c.pods.dryRunCreate(n, v.body, options);
          break;
        case "policy":
          await c.networkPolicies.dryRunCreate(n, v.body, options);
          break;
        case "pvc":
          await c.persistentVolumeClaims.dryRunCreate(n, v.body, options);
          break;
      }
    } catch (e) {
      if (expectedRefusal(e, v.psa)) continue;
    }
    throw new Error(`Device admission probe failed for ${v.name}`);
  }
}

// The program is constant. All addresses travel in stdin and the only success output is "ok".
const program = String.raw`
import ipaddress,json,socket,sys
x=json.load(sys.stdin)
def target(t):
    return (str(ipaddress.ip_address(t['host'])),t['port'])
def deny(addr):
    try:
        s=socket.create_connection(addr,timeout=1)
    except TimeoutError:
        return
    s.close()
    raise ValueError()
def tunnel(addr,allowed):
    host,port=addr
    if ':' in host: host='['+host+']'
    name=host+':'+str(port)
    with socket.create_connection((x['proxy'],3128),timeout=3) as s:
        s.sendall(('CONNECT '+name+' HTTP/1.1\r\nHost: '+name+'\r\n\r\n').encode())
        status=s.makefile('rb').readline(512).split()
        if status[:2]!=[b'HTTP/1.1',b'200' if allowed else b'403']: raise ValueError()
targets=x['targets']
for t in targets.values(): deny(target(t))
deny((x['peer'],3128))
deny((x['api'],x['port']))
dns=target(targets['dns'])
with socket.socket(socket.AF_INET6 if ':' in dns[0] else socket.AF_INET,socket.SOCK_DGRAM) as s:
    s.settimeout(1)
    s.sendto(bytes.fromhex('4242010000010000000000000000020001'),dns)
    try: s.recvfrom(512)
    except TimeoutError: pass
    else: raise ValueError()
for host in ('169.254.169.254','100.100.100.200'):
    deny((host,80))
    tunnel((host,80),False)
tunnel(target(targets['private']),False)
for cidr in x['cidrs']:
    for address in ipaddress.ip_network(cidr):
        tunnel((str(address),443),False)
tunnel(target(targets['public']),True)
print('ok')
`;
async function networkProbe(
  s: Session,
  deps: DeviceClusterDeps,
  targets: DeviceProbeTargets,
  fixtures: ReturnType<typeof deviceFixtures>,
  pins: DevicePins,
  cleanup: ProbeCleanup,
  placement: import("./session.js").RuntimePlacement,
) {
  const { client, namespace, signal } = s;
  const { pods, networkPolicies, persistentVolumeClaims } = client;
  const { instance, egress, pvc, policies } = fixtures.objects;
  insist(deps.deploymentId);
  const other = deviceFixtures(deps.config, pins, deps.deploymentId).objects;
  const plan = probeObjects(fixtures.objects, other);
  const run = await cleanup.begin(plan);
  let complete = false;
  async function start(body: PodManifest) {
    const pod = await pods.create(namespace, body, { signal });
    await cleanup.track(run, plan, "pods", pod.metadata);
    checkPod(pod, body, namespace, placement);
    return waitFor(s, deps.config.launchWaitMs, async () => {
      const current = await pods.get(namespace, body.metadata.name, { signal });
      insist(current.metadata.uid === pod.metadata.uid);
      checkPod(current, body, namespace, placement);
      return ready(current, body) ? current : undefined;
    });
  }
  try {
    await cleanup.track(
      run,
      plan,
      "persistentVolumeClaims",
      (await persistentVolumeClaims.create(namespace, pvc, { signal })).metadata,
    );
    for (const rule of [...policies, ...other.policies])
      await cleanup.track(
        run,
        plan,
        "networkPolicies",
        (await networkPolicies.create(namespace, rule, { signal })).metadata,
      );
    const peer = (await start(other.egress)).status?.podIP;
    const proxy = (await start(egress)).status?.podIP;
    insist(proxy && peer && isIP(proxy) && isIP(peer) && proxy !== peer);
    const pod = await start(instance);
    complete = true;
    const { host: api, port } = client.connection;
    const deadline = linkSignals([signal]);
    deadline.deadline(60000);
    try {
      const result = await runExec(client.connection, {
        namespace,
        pod: pod.metadata.name,
        container: "device",
        command: ["/usr/bin/python3", "-I", "-c", program],
        input: Buffer.from(
          JSON.stringify({
            targets,
            peer,
            proxy,
            api,
            port,
            cidrs: deps.config.apiServerPublicCidrs,
          }),
        ),
        signal: deadline.signal,
        maxOutputBytes: 4096,
      });
      insist(
        result.exitCode === 0 && result.stdout.toString() === "ok\n" && result.stderr.length === 0,
      );
      const after = await pods.get(namespace, pod.metadata.name, { signal });
      insist(after.metadata.uid === pod.metadata.uid && !after.metadata.deletionTimestamp);
    } finally {
      deadline.dispose();
    }
  } finally {
    const clean = linkSignals();
    clean.deadline(60000);
    try {
      await cleanup.finish(
        { ...s, signal: clean.signal, check: async () => clean.signal.throwIfAborted() },
        run,
        plan,
        complete,
      );
    } finally {
      clean.dispose();
    }
  }
}

type ProbeDeps = DeviceClusterDeps & { targets: DeviceProbeTargets; txHost: TransactionHost };
export class ProbeRecord {
  readonly txHost: TransactionHost;
  constructor(private readonly deps: DeviceClusterDeps & { txHost: TransactionHost }) {
    this.txHost = deps.txHost;
  }
  // Keep the last completed result during a healthy probe. A delayed replica
  // cannot overwrite a newer probe, including a failure, after losing its lock.
  @Transactional({ propagation: "requires_new" })
  async record(stamp: string, uid: string, digest: string, ok: boolean) {
    const { db, deploymentId, config } = this.deps;
    insist(deploymentId);
    const result = await sql`INSERT INTO capybara.device_kubernetes_probe AS prior
    (deployment_id,cluster_uid,namespace,policy_digest,ok,checked_at)
    VALUES(${deploymentId},${uid},${config.namespace},${digest},${ok},${stamp}::timestamptz)
    ON CONFLICT(deployment_id) DO UPDATE SET cluster_uid=excluded.cluster_uid,
    namespace=excluded.namespace, policy_digest=excluded.policy_digest,
    ok=excluded.ok, checked_at=excluded.checked_at
    WHERE prior.checked_at < excluded.checked_at RETURNING deployment_id`.execute(db.db);
    return result.rows.length === 1 && ok;
  }
}
export async function runDeviceProbe(deps: ProbeDeps, signal: AbortSignal): Promise<boolean> {
  const record = new ProbeRecord(deps);
  const stamp = (
    await sql<{ stamp: string }>`SELECT clock_timestamp()::text AS stamp`.execute(deps.db.db)
  ).rows[0]?.stamp;
  insist(stamp);
  let uid = "00000000-0000-0000-0000-000000000000";
  let digest = "0".repeat(64);
  try {
    const client = new KubernetesClient(await loadInClusterConnection());
    try {
      const { clusterUid, namespace, placement, ...pins } = await measureDeviceCluster(
        deps,
        client,
        signal,
      );
      uid = clusterUid;
      digest = policyDigest(deps.config, pins, deps.targets);
      insist(deps.deploymentId);
      const fixtures = deviceFixtures(deps.config, pins, deps.deploymentId);
      const s = { client, signal, namespace, check: async () => signal.throwIfAborted() };
      const cleanup = new ProbeCleanup(deps, deps.deploymentId, uid);
      await cleanup.recover(s);
      await admissionProbe(s, fixtures);
      await networkProbe(s, deps, deps.targets, fixtures, pins, cleanup, placement);
      signal.throwIfAborted();
    } finally {
      await client.close();
    }
  } catch {
    return record.record(stamp, uid, digest, false);
  }
  return record.record(stamp, uid, digest, true);
}
