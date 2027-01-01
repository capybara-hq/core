import { DeviceAccessError, type ServiceAdmission } from "@capybara-hq/plugin-sdk";
import type { ExternalRef, KernelSchemaDb, LocalTitleCandidate } from "../db/kernel-schema.js";
import type { Binding, Dependency, TreeKey } from "../devices/grant-lifecycle.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import { LOCAL_SERVICE } from "./host-decisions.js";

export const rejectLocalRequest = () =>
  new DeviceAccessError(
    "invalid_request",
    "The request does not match an authorized local agent action.",
  );

export type LaunchOptions = { model: string | null; effort: string | null };

/** A start may resolve saved defaults only for choices the person left open.
 * A send that reserves a new tree supplies no evidence of its launch options. */
export function launchOptions(
  req:
    | { op: "start"; model?: string | undefined; effort?: string | undefined }
    | { op: "send" | "answer" },
  choices: ExternalRef["options"],
): LaunchOptions | undefined {
  if (req.op !== "start") return;
  for (const field of ["model", "effort"] as const) {
    const value = req[field];
    const chosen = choices?.[field];
    if (chosen !== undefined && chosen !== value) throw rejectLocalRequest();
    if (
      value !== undefined &&
      (!value.trim() ||
        Buffer.byteLength(value) > 256 ||
        value.includes("\0") ||
        /[\ud800-\udfff]/u.test(value))
    )
      throw rejectLocalRequest();
  }
  return { model: req.model ?? null, effort: req.effort ?? null };
}

/** The conversation lock orders reservations. Never infer the latest launch from
 * receipt order, binding retention, or the service's choice of tree. */
export async function replaceLocalLaunch(
  db: KernelSchemaDb,
  key: TreeKey & { instanceId: string; launchOptions?: LaunchOptions | undefined },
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
    launch_options: key.launchOptions ? JSON.stringify(key.launchOptions) : null,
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

/** Called under the conversation lock before the reservation trigger clears the old launch. */
export async function invalidateReplacedLaunch(
  db: KernelSchemaDb,
  key: TreeKey,
  hints: HintPublisher,
) {
  const previous = await db
    .selectFrom("device_local_launches")
    .select("account_id")
    .where("org_id", "=", key.orgId)
    .where("conversation_id", "=", key.conversationId)
    .where("account_id", "=", key.accountId)
    .where("outcome", "=", "accepted")
    .where((eb) => eb.or([eb("death_reported", "=", true), eb("stop_acknowledged", "=", true)]))
    .executeTakeFirst();
  if (previous) publishConversationState(hints, previous.account_id);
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
export async function acknowledgeLocalStop(
  db: KernelSchemaDb,
  b: Binding,
  hints: HintPublisher | undefined,
  clearedStop = false,
) {
  if (
    b.service !== LOCAL_SERVICE ||
    !b.conversation_id ||
    !b.machine_id ||
    !b.epoch ||
    !b.tree_id ||
    !b.placement_id
  )
    return;
  const launch = await currentLaunch(db, {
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
    .where("stop_acknowledged", "=", false)
    .returning(["outcome", "death_reported"])
    .executeTakeFirst();
  if (hints && (clearedStop || (launch?.outcome === "accepted" && !launch.death_reported)))
    publishConversationState(hints, b.account_id);
}

/** The caller holds the conversation lock and has just reserved this exact tree.
 * Recovery can replace a decision while reusing the first message ID. Only a
 * fresh claim for the original start can bind the title to a provider turn. */
export async function bindTitleLaunch(
  db: KernelSchemaDb,
  candidate: LocalTitleCandidate | null,
  prepared: { id: string; bindingId: string; admission: ServiceAdmission },
  initialMode: string | undefined,
) {
  const { id: decisionId, bindingId, admission } = prepared;
  const { action, accountId, deviceId, orgId, conversationId, treeId, placementId } = admission;
  if (!candidate || action.kind === "answer") return;
  // A follow-up on the same live binding does not supersede a sealed first exchange.
  if (
    action.kind === "turn" &&
    candidate.completion &&
    candidate.accountId === accountId &&
    candidate.deviceId === deviceId &&
    candidate.binding?.bindingId === bindingId &&
    candidate.binding.treeId === treeId &&
    candidate.binding.placementId === placementId
  )
    return;
  const eligible =
    !candidate.binding &&
    action.kind === "launch" &&
    admission.initiator === "person" &&
    initialMode !== undefined &&
    candidate.modeId === initialMode &&
    candidate.accountId === accountId &&
    candidate.deviceId === deviceId &&
    candidate.turnId === action.messageId;
  const binding = { decisionId, bindingId, treeId, placementId };
  await db
    .updateTable("conversations")
    .set({ local_title_candidate: eligible ? JSON.stringify({ ...candidate, binding }) : null })
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", deviceId)
    .execute();
}
