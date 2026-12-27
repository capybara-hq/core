import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { Binding, Dependency, TreeKey } from "../devices/grant-lifecycle.js";
import { LOCAL_SERVICE } from "./host-decisions.js";

/** The conversation lock orders reservations. Never infer the latest launch from
 * receipt order, binding retention, or the service's choice of tree. */
export async function replaceLocalLaunch(
  db: KernelSchemaDb,
  key: TreeKey & { instanceId: string },
  bindingId: string,
  placement: { machine_id: string; epoch: string; digest: string },
  consents: readonly {
    kind: string;
    id: string;
    revision: number;
    service: string | null;
    files_digest: string | null;
  }[],
  dependencies: readonly Dependency[],
) {
  if (key.service !== LOCAL_SERVICE) return;
  const host = consents.find((c) => c.kind === "hostServices");
  const service = consents.find(
    (c) => c.kind === "service" && c.service === key.service && c.files_digest === placement.digest,
  );
  const mode = dependencies.find((d) => d.kind === "person-mode");
  // The binding insert already cleared previous evidence, including for
  // writers that cannot provide the full set of display dependencies.
  if (!mode || !host || !service) return;
  const launch = {
    account_id: key.accountId,
    device_id: key.deviceId,
    machine_id: placement.machine_id,
    epoch: placement.epoch,
    instance_id: key.instanceId,
    service: key.service,
    digest: placement.digest,
    placement_id: key.placementId,
    tree_id: key.treeId,
    binding_id: bindingId,
    mode_id: mode.id,
    mode_revision: mode.revision,
    host_consent_id: host.id,
    host_consent_revision: host.revision,
    service_consent_id: service.id,
    service_consent_revision: service.revision,
    outcome: null,
    death_reported: false,
    stop_acknowledged: false,
    resume: null,
  };
  await db
    .insertInto("device_local_launches")
    .values({ org_id: key.orgId, conversation_id: key.conversationId, ...launch })
    .execute();
}

export function currentLaunch(db: KernelSchemaDb, key: TreeKey) {
  return db
    .updateTable("device_local_launches")
    .where("org_id", "=", key.orgId)
    .where("conversation_id", "=", key.conversationId)
    .where("account_id", "=", key.accountId)
    .where("device_id", "=", key.deviceId)
    .where("service", "=", key.service)
    .where("placement_id", "=", key.placementId)
    .where("tree_id", "=", key.treeId);
}

/** Only the worker's validated stop receipt proves an acknowledged stop.
 * Administrative retirement and detached enrollment also settle work. */
export async function acknowledgeLocalStop(db: KernelSchemaDb, b: Binding) {
  if (
    b.service !== LOCAL_SERVICE ||
    !b.conversation_id ||
    !b.machine_id ||
    !b.epoch ||
    !b.tree_id ||
    !b.placement_id
  )
    return;
  await currentLaunch(db, {
    orgId: b.org_id,
    conversationId: b.conversation_id,
    accountId: b.account_id,
    deviceId: b.device_id,
    service: b.service,
    placementId: b.placement_id,
    treeId: b.tree_id,
  })
    .set({ stop_acknowledged: true })
    .where("binding_id", "=", b.id)
    .where("instance_id", "=", b.instance_id)
    .where("machine_id", "=", b.machine_id)
    .where("epoch", "=", b.epoch)
    .execute();
}
