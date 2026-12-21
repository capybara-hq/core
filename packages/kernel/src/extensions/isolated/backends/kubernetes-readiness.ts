import { createHash } from "node:crypto";
import { sql } from "kysely";
import type { KernelConfig, SandboxClusterConfig } from "../../../config/schema.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../../infra/database/transaction-host.js";
import { Transactional } from "../../../infra/database/transactional.decorator.js";
import type { KubernetesClient } from "../../../kubernetes/client.js";
import { checkDeviceControls } from "../../../kubernetes/device-controls.js";
import { loadDeviceProbeTargets } from "../../../kubernetes/device-probe-targets.js";
import { linkSignals } from "../../../linked-signal.js";
import { ProbeRecord, runDeviceProbe } from "../../../sandbox/kubernetes/device-probe.js";
import type { SandboxProbe } from "../backend.js";
import { resolveUpstreamTarget } from "../pg-upstream-target.js";
import { verifiedPath } from "../sandbox.js";
import type { KubernetesBackend } from "./kubernetes.js";
import {
  checkCluster,
  failed,
  type ProbeRow,
  policyName,
  probeResult,
} from "./kubernetes-probe.js";

type Deps = { db: KernelDb; txHost: TransactionHost; config: KernelConfig };
async function stamp(db: KernelDb) {
  const row = (await sql<{ stamp: string }>`SELECT clock_timestamp()::text AS stamp`.execute(db.db))
    .rows[0];
  if (!row) throw Error("Missing probe timestamp");
  return row.stamp;
}
export async function refreshDevice({ db, txHost, config }: Deps, signal: AbortSignal) {
  const deps = {
    db,
    txHost,
    config: config.devices.kubernetes,
    deploymentId: config.deployment.id,
  };
  const start = await stamp(db);
  let targets: Awaited<ReturnType<typeof loadDeviceProbeTargets>>;
  try {
    targets = await loadDeviceProbeTargets();
    await checkDeviceControls(
      targets,
      [...deps.config.egressDeniedCidrs, ...deps.config.apiServerPublicCidrs],
      signal,
    );
  } catch {
    return new ProbeRecord(deps).record(start, "", "", false);
  }
  return runDeviceProbe({ ...deps, targets }, signal);
}

async function identity(
  client: KubernetesClient,
  config: SandboxClusterConfig,
  image: string,
  signal: AbortSignal,
) {
  // The replica address differs across workers. Bind shared evidence to the deployment
  // configuration and the actual namespace, admission policy and binding generations.
  const { podIp, ...settings } = config;
  const [system, ns, policy, binding] = await Promise.all([
    client.namespaces.get("kube-system", { signal }),
    client.namespaces.get(config.namespace, { signal }),
    client.validatingAdmissionPolicies.get(policyName, { signal }),
    client.validatingAdmissionPolicyBindings.get(policyName, { signal }),
  ]);
  if (
    system.metadata.name !== "kube-system" ||
    ns.metadata.name !== config.namespace ||
    policy.metadata.name !== policyName ||
    binding.metadata.name !== policyName ||
    [system, ns, policy, binding].some((o) => o.metadata.deletionTimestamp || !o.metadata.uid) ||
    policy.spec.failurePolicy !== "Fail" ||
    !policy.spec.validations?.length ||
    binding.spec.policyName !== policyName ||
    !binding.spec.validationActions.includes("Deny") ||
    binding.spec.paramRef?.name !== policyName ||
    binding.spec.paramRef.namespace !== config.namespace ||
    binding.spec.paramRef.parameterNotFoundAction !== "Deny"
  )
    throw Error("Unverified admission policy");
  return {
    uid: system.metadata.uid,
    digest: createHash("sha256")
      .update(
        JSON.stringify([
          settings,
          image,
          ns.metadata.uid,
          policy.metadata.uid,
          policy.metadata.resourceVersion,
          binding.metadata.uid,
          binding.metadata.resourceVersion,
        ]),
      )
      .digest("hex"),
  };
}

export class KubernetesReadiness {
  readonly txHost: TransactionHost;
  constructor(
    private deps: Deps,
    private backend: KubernetesBackend,
    private config: SandboxClusterConfig,
    private image: string,
  ) {
    this.txHost = deps.txHost;
  }
  private async postgres() {
    const { db, net } = this.deps.config;
    const target = await resolveUpstreamTarget({
      url: db.url,
      allowInsecureLoopback: net.allowInsecureLoopback,
    });
    if (target.kind === "socket") await verifiedPath(target.path, "socket");
  }
  async read(): Promise<SandboxProbe> {
    const {
      db,
      config: {
        deployment: { id },
      },
    } = this.deps;
    if (!id) return failed("api_access");
    const linked = linkSignals();
    linked.deadline(10000);
    try {
      const latest = async () =>
        (
          await sql<ProbeRow>`SELECT ok,failed_check,cluster_uid,namespace,policy_digest,checked_at,
 checked_at BETWEEN clock_timestamp()-interval '20 minutes' AND clock_timestamp() AS fresh
 FROM capybara.extension_kubernetes_probe WHERE deployment_id=${id}`.execute(db.db)
        ).rows[0];
      const row = await latest();
      if (!row?.fresh || !row.ok) return probeResult(row, "", this.config.namespace, "");
      const client = await this.backend.client();
      const { uid, digest } = await identity(client, this.config, this.image, linked.signal);
      const result = probeResult(row, uid, this.config.namespace, digest);
      if (result.ok) {
        try {
          await this.postgres();
        } catch {
          return failed("postgres_socket");
        }
      }
      // A failure may have committed, or the result expired, while we contacted the API.
      return result.ok ? probeResult(await latest(), uid, this.config.namespace, digest) : result;
    } catch {
      return failed("api_access");
    } finally {
      linked.dispose();
    }
  }
  async refresh(signal: AbortSignal) {
    const start = await stamp(this.deps.db);
    let result: SandboxProbe = failed("api_access");
    let facts = { uid: "", digest: "" };
    try {
      const client = await this.backend.client();
      result = await checkCluster(
        client,
        this.config,
        this.image,
        () => this.backend.probeSession(client),
        () => this.postgres(),
        signal,
        async () => {
          facts = await identity(client, this.config, this.image, signal);
        },
      );
      if (result.ok) {
        const end = await identity(client, this.config, this.image, signal);
        if (end.uid !== facts.uid || end.digest !== facts.digest)
          result = failed("admission_policy");
      }
      signal.throwIfAborted();
    } catch {
      result = failed("api_access");
    }
    await this.record(start, facts, result);
  }
  @Transactional({ propagation: "requires_new" })
  async record(
    start: string,
    { uid, digest }: { uid: string; digest: string },
    result: SandboxProbe,
  ) {
    const {
      db,
      config: {
        deployment: { id },
      },
    } = this.deps;
    if (!id) throw Error("Missing deployment identity");
    await sql`INSERT INTO capybara.extension_kubernetes_probe AS prior
 (deployment_id,cluster_uid,namespace,policy_digest,ok,failed_check,checked_at)
 VALUES(${id},${uid},${this.config.namespace},${digest},${result.ok},${result.ok ? null : result.check},${start}::timestamptz)
 ON CONFLICT(deployment_id) DO UPDATE SET cluster_uid=excluded.cluster_uid,namespace=excluded.namespace,
 policy_digest=excluded.policy_digest,ok=excluded.ok,failed_check=excluded.failed_check,checked_at=excluded.checked_at
 WHERE prior.checked_at<excluded.checked_at`.execute(db.db);
  }
}
