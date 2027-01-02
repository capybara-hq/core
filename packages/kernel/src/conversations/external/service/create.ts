import { randomUUID } from "node:crypto";
import type {
  ConversationTarget,
  ConversationTargetInfo,
  TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { ExternalRef, LocalTitleCandidate } from "../../../db/kernel-schema.js";
import {
  agentServiceStates,
  localServiceState,
} from "../../../device-access/host-services/state.js";
import type { ConversationDevices } from "../../../devices/conversation-devices.js";
import { lockSelectedDevice } from "../../../devices/conversation-policy.js";
import type { DeviceProjectsService } from "../../../devices/device-projects.service.js";
import { readEnrollment } from "../../../devices/owner-consent.js";
import { ApiError } from "../../../errors.js";
import type { CapabilityAvailability } from "../../../extensions/capability-availability.js";
import type { ExtensionPointDefaults, PointProvider } from "../../../extensions/point-defaults.js";
import { audit } from "../../../identity/audit.js";
import type { KernelConfigService } from "../../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { KernelLogger } from "../../../log.js";
import type { DeviceCallAuthority } from "../../../sandbox/device-call-authority.js";
import type { PermissionAuthorityLock } from "../../../sandbox/permission-authority-lock.js";
import type { ConversationLocations } from "../../conversation-locations.js";
import { type ConversationView, toTargetView, viewColumns } from "../../conversations.service.js";
import type { EventLog } from "../../event-log.js";
import type { ConversationEvent } from "../../events.js";
import { userMessageIdemKey } from "../../idem-keys.js";
import { selectedLocalMode } from "../external.schemas.js";
import { externalCallJob, TARGET_POINT } from "../external-calls.js";
import {
  assertOptionsFit,
  checkLocalLaunch,
  checkLocalProject,
  type ExternalFirstMessage,
  externalRequestHash,
} from "../external-first-message.js";
import type { TargetIcons } from "../target-icons.js";
import {
  assertTextFits,
  callTargetProvider,
  errMsg,
  targetUnavailable,
  titleOf,
  validTargets,
} from "./shared.js";
import { assertCanBind, resolveTargetDevice } from "./targets.js";

/** What the first message answers (as for a chat conversation). */
export interface ExternalCreated {
  conversation: ConversationView;
  event: ConversationEvent;
  events: ConversationEvent[];
  created: boolean;
}

export interface CreateConversationInput {
  id: string;
  orgId: string;
  accountId: string;
  deviceId: string;
  label: string;
  iconKey?: string;
  targetReady?: boolean | null;
}

export interface CreateExternalDeps {
  db: KernelDb;
  eventLog: Pick<EventLog, "findByIdem" | "notify">;
  points: Pick<ExtensionPointDefaults, "providerOf">;
  availability: Pick<CapabilityAvailability, "platformAllows">;
  devices: Pick<ConversationDevices, "forNew" | "existingDefault">;
  locations: ConversationLocations;
  targetIcons: Pick<TargetIcons, "resolve">;
  config: KernelConfigService;
  log: KernelLogger;
}

export interface CreateTxDeps {
  db: KernelDb;
  eventLog: Pick<EventLog, "appendIn">;
  outbox: Pick<OutboxService, "add">;
  availability: Pick<CapabilityAvailability, "platformAllows">;
  projects: Pick<DeviceProjectsService, "resolveForBinding">;
  authority: PermissionAuthorityLock;
  locations: ConversationLocations;
}

/**
 * Creates an external conversation with its first message: the target must be listed by its
 * provider serving the org now (`conversation.target_unavailable`), and the device is one the
 * target lists ({@link resolveTargetDevice}). The project binds as for a chat conversation.
 * Writes the row (`kind = 'external'`, the title from the prompt), the `external_user_message`
 * (deliverySeq 1) and the owed `start` in one transaction; a retry with the same `clientMessageId`
 * answers with the conversation it created (`created: false`).
 */
export async function createExternalWithMessage(
  deps: CreateExternalDeps,
  orgId: string,
  accountId: string,
  req: ExternalFirstMessage,
  authority: DeviceCallAuthority,
  createIn: (
    conv: CreateConversationInput,
    req: ExternalFirstMessage,
    option?: TargetOption,
  ) => Promise<ConversationEvent | undefined>,
): Promise<ExternalCreated> {
  if (req.text.trim() === "")
    throw new ApiError("validation_failed", "A local agent's first message needs text");
  assertTextFits(req.text);
  const prior = await findCreatedExternal(deps, orgId, accountId, req);
  if (prior) return prior;
  const id = randomUUID();
  let event: ConversationEvent | undefined;
  try {
    // This switch applies to new bindings. Delivery and mirroring of an existing binding still
    // require the extension to serve the org and keep their owner and device checks.
    await assertCanBind(deps.availability, req.extension);
    const provider = await deps.points.providerOf<ConversationTarget>(
      orgId,
      TARGET_POINT,
      req.extension,
    );
    if (!provider) throw targetUnavailable("its extension does not serve the organization");
    const chosen = await resolveChosenDevice(deps, orgId, accountId, req);
    const listed = await listTargetsForCreate(
      deps,
      provider,
      orgId,
      accountId,
      req,
      chosen,
      authority,
    );
    const target = listed.find((t) => t.key === req.targetKey);
    if (!target) throw targetUnavailable("its extension does not list it");
    const deviceId = await resolveTargetDevice(
      deps.devices,
      orgId,
      accountId,
      target,
      chosen,
      req.extension === "local-agents",
    );
    assertOptionsFit(target, deviceId, req);
    const label = target.label[req.locale ?? "en"] || target.label.en || req.targetKey;
    const choice = resolveTargetChoice(target, deviceId, req);
    event = await createIn(
      {
        id,
        orgId,
        accountId,
        deviceId,
        label,
        targetReady: target.devices.find((d) => d.deviceId === deviceId)?.ready ?? null,
        ...(target.icon && { iconKey: target.icon }),
      },
      req,
      choice,
    );
  } catch (e) {
    // a concurrent first send with this id created it while this one resolved the binding
    const raced = await findCreatedExternal(deps, orgId, accountId, req);
    if (!raced) throw e;
    return raced;
  }
  if (!event) {
    const raced = await findCreatedExternal(deps, orgId, accountId, req);
    if (!raced) throw new ApiError("conflict", "The conversation is being created; retry");
    return raced;
  }
  await deps.eventLog.notify(id, event.seq);
  return {
    conversation: await readExternalView(deps, orgId, id),
    event,
    events: [event],
    created: true,
  };
}

async function resolveChosenDevice(
  deps: Pick<CreateExternalDeps, "db" | "devices" | "locations">,
  orgId: string,
  accountId: string,
  req: ExternalFirstMessage,
): Promise<string | null | undefined> {
  // Check the chosen device and any pinned root before the extension can list targets.
  const location =
    req.locationRef || req.projectBinding
      ? await deps.locations.validatePick(orgId, accountId, req)
      : undefined;
  let chosen: string | null | undefined = location?.deviceId;
  if (chosen === undefined && req.deviceId !== undefined) {
    chosen = await deps.devices.forNew(orgId, accountId, { deviceId: req.deviceId });
  }
  await checkLocalProject(
    deps.db.db,
    { orgId, accountId, deviceId: chosen },
    req,
    location?.project?.path,
  );
  return chosen;
}

async function listTargetsForCreate(
  deps: Pick<CreateExternalDeps, "config" | "log">,
  provider: PointProvider<ConversationTarget>,
  orgId: string,
  accountId: string,
  req: ExternalFirstMessage,
  chosen: string | null | undefined,
  authority: DeviceCallAuthority,
): Promise<ConversationTargetInfo[]> {
  try {
    return validTargets(
      deps.log,
      req.extension,
      // a chosen device bounds the handle; otherwise it is the person's, as on the targets route
      await callTargetProvider(
        provider,
        {
          orgId,
          accountId,
          ...(chosen !== undefined && { deviceId: chosen }),
          authority,
        },
        (a) => provider.impl.targets(a),
        deps.config.get().tools.timeoutMs,
      ),
    );
  } catch (err) {
    deps.log.warn("conversation target did not list its targets", {
      orgId,
      plugin: req.extension,
      err: errMsg(err),
    });
    throw targetUnavailable("its extension did not answer");
  }
}

function resolveTargetChoice(
  target: ConversationTargetInfo,
  deviceId: string,
  req: ExternalFirstMessage,
): TargetOption | undefined {
  const offered = target.devices.find((d) => d.deviceId === deviceId);
  let selected = req.mode ?? offered?.defaults.mode;
  if (req.extension === "local-agents") {
    try {
      selected = selectedLocalMode(req.targetKey, req.mode, offered?.defaults.mode);
    } catch {
      throw targetUnavailable("unsupported local agent");
    }
  }
  return offered?.modes.find((o) => o.id === selected);
}

/** The row, its first message and the owed `start` (undefined: a concurrent retry was first). */
export async function createConversationTx(
  deps: CreateTxDeps,
  conv: CreateConversationInput,
  req: ExternalFirstMessage,
  option?: TargetOption,
): Promise<ConversationEvent | undefined> {
  const { id, orgId, accountId, deviceId } = conv;
  let project: { name: string; path: string } | undefined;
  if (req.deviceId) await lockSelectedDevice(deps.db.db, orgId, accountId, deviceId);
  // Recheck the pin and local startup state under the device lock after discovery.
  if (req.extension === "local-agents" || req.locationRef || req.projectBinding)
    await deps.authority.acquire({ orgId, deviceId }, { kind: "admit" });
  if (req.locationRef || req.projectBinding) {
    const location = await deps.locations.validatePick(orgId, accountId, { ...req, deviceId });
    project = location.project ?? undefined;
  } else if (req.project !== undefined) {
    project = await deps.projects.resolveForBinding(orgId, deviceId, accountId, req.project);
  }
  await checkLocalProject(deps.db.db, conv, req, project?.path);
  await assertCanBind(deps.availability, req.extension);
  const launch = option?.launch;
  const root = project?.path ?? `~/.capybara/workspace/${deviceId}`;
  await checkLocalLaunch(deps.db.db, conv, req, root, option);
  if (req.extension === "local-agents") await checkServiceForStart(deps.db, conv);
  const title = titleOf(req.text);
  const modeId = randomUUID();
  const turnId = randomUUID();
  const localPerson = launch && req.extension === "local-agents";
  const candidate: LocalTitleCandidate | null = localPerson
    ? { rollout: "first_exchange", accountId, deviceId, modeId, turnId }
    : null;
  // kept with the target: every delivery of the start (a retry, the stall sweep's) reads them
  const mode = launch?.mode ?? req.mode;
  const options = {
    ...(req.model !== undefined && { model: req.model }),
    ...(req.effort !== undefined && { effort: req.effort }),
    ...(mode !== undefined && { mode }),
  };
  const row = await deps.db
    .insertInto("conversations")
    .values({
      id,
      org_id: orgId,
      kind: "external",
      agent_id: null,
      account_id: accountId,
      device_policy: req.deviceId ? "selected" : "auto",
      device_id: deviceId,
      project_name: project?.name ?? null,
      project_path: project?.path ?? null,
      title,
      local_title_candidate: candidate && JSON.stringify(candidate),
      title_source: title === null ? null : "generated",
      create_request_id: req.clientMessageId,
      create_request_hash: externalRequestHash(req),
      source: "web",
      external: JSON.stringify({
        extension: req.extension,
        targetKey: req.targetKey,
        label: conv.label,
        ...(conv.iconKey && { iconKey: conv.iconKey }),
        ...(launch && { launch }),
        options,
      } satisfies ExternalRef),
    })
    .onConflict((oc) =>
      oc
        .columns(["org_id", "account_id", "create_request_id"])
        .where("create_request_id", "is not", null)
        .doNothing(),
    )
    .returning("id")
    .executeTakeFirst();
  if (!row) return undefined;
  if (localPerson) {
    const evidence = {
      accountId,
      deviceId,
      conversationId: id,
      root,
      ...launch,
      initiator: "person",
    };
    await deps.db
      .insertInto("device_person_modes")
      .values({
        id: modeId,
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        conversation_id: id,
        agent: launch.agent,
        mode: launch.mode,
        root,
        decision: JSON.stringify(evidence),
      })
      .execute();
    await audit(deps.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.local_agent.mode",
      target: id,
      detail: evidence,
    });
  }
  const [event] = await deps.eventLog.appendIn(id, [
    {
      type: "external_user_message",
      idemKey: userMessageIdemKey(req.clientMessageId),
      payload: {
        messageId: turnId,
        clientMessageId: req.clientMessageId,
        text: req.text,
        interrupt: false,
        deliverySeq: 1,
        ...(localPerson && { localAuthority: { modeId } }),
      },
    },
  ]);
  await deps.outbox.add(externalCallJob({ orgId, conversationId: id, call: "start", seq: 1 }));
  return event;
}

/**
 * What an earlier first message with this `clientMessageId` created; the id used for another
 * conversation (another kind or target) -> `conflict`.
 */
async function findCreatedExternal(
  deps: Pick<CreateExternalDeps, "db" | "eventLog" | "targetIcons">,
  orgId: string,
  accountId: string,
  req: ExternalFirstMessage,
): Promise<ExternalCreated | null> {
  const row = await deps.db
    .selectFrom("conversations")
    .select(viewColumns())
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .select(["create_request_hash", "deleted_at"])
    .where("create_request_id", "=", req.clientMessageId)
    .executeTakeFirst();
  if (!row) return null;
  if (
    row.deleted_at !== null ||
    row.kind !== "external" ||
    row.external?.extension !== req.extension ||
    row.external.targetKey !== req.targetKey ||
    row.create_request_hash !== externalRequestHash(req)
  )
    throw new ApiError(
      "conflict",
      "This clientMessageId was already used for another conversation",
    );
  const event = await deps.eventLog.findByIdem(row.id, userMessageIdemKey(req.clientMessageId));
  if (!event) throw new ApiError("conflict", "This first message is no longer available.");
  return {
    conversation: await toTargetView(deps.targetIcons, row),
    event,
    events: [event],
    created: false,
  };
}

async function readExternalView(
  deps: Pick<CreateExternalDeps, "db" | "targetIcons">,
  orgId: string,
  id: string,
): Promise<ConversationView> {
  return toTargetView(
    deps.targetIcons,
    await deps.db
      .selectFrom("conversations")
      .select(viewColumns())
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow(),
  );
}

// The provider can list a saved choice even while its host is stopped. Unknown
// readiness alone (e.g. offline) must not prevent ordinary queueing or first review.
async function checkServiceForStart(db: KernelDb, conv: CreateConversationInput) {
  const { orgId, accountId, deviceId } = conv;
  const states = await agentServiceStates(db.db, orgId, accountId, "local-agents", deviceId);
  const state = await localServiceState(db.db, conv, states.get(deviceId));
  if (state === "stopping" || state === "service_stopping")
    throw new ApiError(
      "conversation.local_service_stopping",
      "Wait for the previous local work and service to stop.",
    );
  if (state === "restarting")
    throw new ApiError(
      "conversation.local_service_restarting",
      "Wait for the local agent service to restart.",
    );
  if (state === "stop_unconfirmed" || state === "retiring")
    throw new ApiError(
      "conversation.local_service_stop_unconfirmed",
      "The computer has not confirmed that the previous service stopped.",
    );
  if (state === "pending")
    throw new ApiError(
      "conversation.local_service_pending",
      "The local agent service start has not been confirmed.",
    );
  if (state === "unauthorized")
    throw new ApiError(
      "conversation.local_service_unauthorized",
      "Check the host service permission for this device.",
    );
  if (state === "not_started")
    throw new ApiError(
      "conversation.local_service_not_started",
      "Start the local agent service in settings first.",
    );
  if (conv.targetReady === false || !(await readEnrollment(db.db, conv)))
    throw new ApiError(
      "conversation.local_target_not_ready",
      "The local tool is not ready. Check its sign-in, version and detection status.",
    );
}
