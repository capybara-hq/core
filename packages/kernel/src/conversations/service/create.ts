import { randomUUID } from "node:crypto";
import type { ModelRef } from "../../agents/definition.js";
import {
  directDefinition,
  directDisabled,
  firstChatModel,
  provisionDirect,
} from "../../agents/direct.js";
import type { NewConversationDevice } from "../../devices/conversation-devices.js";
import { lockSelectedDevice, placement } from "../../devices/conversation-policy.js";
import { ApiError } from "../../errors.js";
import { projectSkillOf } from "../../runtime/context/project-root.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import type { RenderedInvocation } from "../../skills/invoke.js";
import type { LocationRef } from "../conversation-locations.js";
import type { ConversationEvent } from "../events.js";
import { userMessageIdemKey } from "../idem-keys.js";
import { NO_SELECTION, type Selection } from "../selection.js";
import { conversationView, messageFiles, viewColumns } from "./sql-helpers.js";
import {
  COLUMNS,
  type ConversationsHost,
  type ConversationView,
  type CreateInConv,
  type InternalMessageOptions,
  type NewConversationOptions,
  type ResolvedExtra,
  storedSubject,
  type UserMessageInput,
} from "./types.js";

/**
 * The project a new conversation binds to (project root design §4.3): `name` resolved against
 * the chosen device's projects by `DeviceProjectsService.resolveForBinding`, which reads only and
 * checks the owner and the device's current mode (refused with `device.not_found`,
 * `device.projects_unsupported`, `device.project_not_found` or `device.project_outside_mode`).
 * Called inside the transaction that writes the conversation. A conversation without a device
 * (no default device provider on in the org, an anonymous IM sender) cannot have one. Undefined
 * name: free mode.
 */
async function bindingFor(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  deviceId: string | null,
  name: string | undefined,
): Promise<{ name: string; path: string } | undefined> {
  if (name === undefined) return undefined;
  if (deviceId === null) {
    throw new ApiError(
      "device.projects_unsupported",
      "This conversation has no device, so it cannot be bound to a project; choose one of your devices, or start it without a project",
    );
  }
  return host.projects.resolveForBinding(orgId, deviceId, accountId, name);
}

// Backfill marked every bound root selected, even when the server had
// picked the default. Only explicit choices can conflict on a hashless row.
function matchesLegacyPlacement(
  row: { device_policy: string; device_id: string | null; project_name: string | null },
  pick: NewConversationDevice,
) {
  return (
    (pick.devicePolicy === undefined || row.device_policy === pick.devicePolicy) &&
    (pick.deviceId === undefined || row.device_id === pick.deviceId) &&
    (pick.project === undefined || row.project_name === pick.project)
  );
}

/**
 * The conversation (and its first event) an earlier first send with this id created. The id used
 * for another agent's conversation → `conflict` (the caller only checked access to `agentId`, so
 * the other conversation is never returned).
 */
async function findCreated(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  agentId: string | null,
  clientMessageId: string,
  requestHash: string,
  pick: NewConversationDevice | undefined,
): Promise<{
  conversation: ConversationView;
  event: ConversationEvent;
  events: ConversationEvent[];
  created: false;
} | null> {
  const row = await host.db
    .selectFrom("conversations")
    .select(viewColumns())
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .select("create_request_hash")
    .where("create_request_id", "=", clientMessageId)
    .executeTakeFirst();
  if (!row) return null;
  // Both conversation kinds share the request ID. Reject a collision before any project reads.
  if (
    row.kind !== "chat" ||
    (row.is_direct ? null : row.agent_id) !== agentId ||
    (row.create_request_hash !== null
      ? row.create_request_hash !== requestHash
      : !pick || !matchesLegacyPlacement(row, pick))
  ) {
    throw new ApiError(
      "conflict",
      "This clientMessageId was already used for another conversation",
    );
  }
  const event = await host.eventLog.findByIdem(row.id, userMessageIdemKey(clientMessageId));
  if (!event || !(await host.isAccessible(orgId, row.id, accountId)))
    throw new ApiError("conflict", "This first message is no longer available.");
  // what the first send wrote: the log from its start up to the message
  const events = (await host.eventLog.readAfter(row.id, 0, event.seq)).filter(
    (e) => e.seq <= event.seq,
  );
  // Recover a lost receipt even during rollback, without waking the conversation.
  const conversation = await conversationView(host, row);
  if (!conversation.directReadOnly) await host.runs.ensureRunAfterCommit(row.id);
  return {
    conversation,
    event,
    events,
    created: false,
  };
}

async function rowView(
  host: ConversationsHost,
  orgId: string,
  id: string,
): Promise<ConversationView> {
  return conversationView(
    host,
    await host.db
      .selectFrom("conversations")
      .select(viewColumns())
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow(),
  );
}

export async function createConversationTx(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
  pick: NewConversationDevice,
  opts: NewConversationOptions,
): Promise<ConversationView> {
  await host.agents.get(orgId, agentId, accountId);
  const devicePolicy = placement(pick);
  const deviceId =
    devicePolicy === "none" ? null : await host.devices.forNew(orgId, accountId, pick);
  const id = randomUUID();
  await host.permissions.lockInitial(orgId, id, deviceId);
  const profile = await host.permissions.defaultProfile(orgId, deviceId);
  const project = await bindingFor(host, orgId, accountId, deviceId, pick.project);
  const row = await host.db
    .insertInto("conversations")
    .values({
      id,
      org_id: orgId,
      permission_profile: profile,
      agent_id: agentId,
      account_id: accountId,
      device_policy: devicePolicy,
      device_id: deviceId,
      project_name: project?.name ?? null,
      project_path: project?.path ?? null,
      source: opts.source,
      subject: storedSubject(opts.subject),
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  return conversationView(host, row);
}

function firstPick(agentId: string | null, input: UserMessageInput, model: ModelRef) {
  if (agentId !== null || input.model) return input;
  return { ...input, model };
}

async function firstExecutor(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  agentId: string | null,
) {
  if (agentId !== null) return host.agents.get(orgId, agentId, accountId);
  const model = await firstChatModel(host.providers, orgId);
  if (!model) throw new ApiError("agent.model_unavailable", "Choose an enabled chat model.");
  // A fresh ID gives skill preflight only the org catalog. No agent-owned skills can be shared.
  return { id: randomUUID(), definition: directDefinition(model) };
}

export async function createWithMessageFlow(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  agentId: string | null,
  input: UserMessageInput & { clientMessageId: string },
  pick: NewConversationDevice & { locationRef?: LocationRef; projectBinding?: string },
  internal: InternalMessageOptions & NewConversationOptions,
): Promise<{
  conversation: ConversationView;
  event: ConversationEvent;
  events: ConversationEvent[];
  created: boolean;
}> {
  const readsProject =
    input.tokens?.some((t) => t.type === "projectFile") ||
    (input.skill !== undefined && projectSkillOf(input.skill.name) !== undefined);
  const requestHash = internal.initialPermission
    ? permissionScopeHash({ agentId, input, pick, permission: internal.initialPermission })
    : permissionScopeHash({ agentId, pick });
  const effectiveInternal = { ...internal, createRequestHash: requestHash };
  const replay = () =>
    findCreated(
      host,
      orgId,
      accountId,
      agentId,
      input.clientMessageId,
      requestHash,
      internal.initialPermission ? undefined : pick,
    );
  const prior = await replay();
  if (prior) return prior;
  if (agentId === null && !host.directChatEnabled) throw directDisabled();
  let all: ConversationEvent[] | undefined;
  const id = randomUUID();
  try {
    const agent = await firstExecutor(host, orgId, accountId, agentId);
    const devicePolicy = placement(
      pick,
      [
        readsProject,
        internal.initialPermission?.deviceGrant,
        internal.initialPermission?.consentScopeRevision,
      ].some(Boolean),
    );
    const location =
      pick.locationRef || pick.projectBinding
        ? await host.locations.validatePick(orgId, accountId, pick)
        : undefined;
    const deviceId =
      devicePolicy === "none" ? null : await host.devices.forNew(orgId, accountId, pick);
    // Even if another sender wins provisioning, this chat uses the choice resolved here.
    const next = await host.planSwitch(
      orgId,
      agent.definition,
      NO_SELECTION,
      firstPick(agentId, input, agent.definition.model),
      agentId === null,
    );
    const project = readsProject
      ? (location?.project ?? (await bindingFor(host, orgId, accountId, deviceId, pick.project)))
      : undefined;
    if (project && effectiveInternal.initialPermission)
      await host.permissions.preflightInitial(
        orgId,
        accountId,
        deviceId,
        project.path,
        project.name,
        effectiveInternal.initialPermission,
      );
    const extra = await host.resolveExtra(
      orgId,
      accountId,
      input,
      { deviceId, project, signal: effectiveInternal.signal },
      // The root does not exist yet. Carry only the restriction into connector discovery.
      {
        agent: agent.definition,
        source: effectiveInternal.source,
        noComputer: devicePolicy === "none",
      },
    );
    const invoked = await host.prepareSkill(
      orgId,
      accountId,
      agent.id,
      { conversationId: undefined, deviceId, ...(project !== undefined && { project }) },
      agent.definition,
      { ...(input.skill !== undefined && { skill: input.skill }), text: extra.text ?? input.text },
    );
    all = await host.createIn(
      {
        id,
        orgId,
        accountId,
        agentId: agent.id,
        ...(agentId === null && { directModel: agent.definition.model }),
        devicePolicy,
        deviceId,
        project: pick.project,
        locationRef: pick.locationRef,
        projectBinding: pick.projectBinding,
      },
      input,
      next,
      extra,
      invoked,
      effectiveInternal,
    );
  } catch (e) {
    // a concurrent first send with this id created the conversation while this one resolved its
    // binding: a refusal here (the project just went away) answers with what the first created
    const raced = await replay();
    if (!raced) throw e;
    return raced;
  }
  const written = all?.at(-1);
  if (!all || !written) {
    const raced = await replay();
    if (!raced) throw new ApiError("conflict", "The conversation is being created; retry");
    return raced;
  }
  await host.eventLog.notify(id, written.seq);
  await host.runs.ensureRunAfterCommit(id);
  return {
    conversation: await rowView(host, orgId, id),
    event: written,
    events: all,
    created: true,
  };
}

/** The conversation row and its first message (undefined: a concurrent retry committed first). */
export async function createConversationInTx(
  host: ConversationsHost,
  conv: CreateInConv,
  input: UserMessageInput & { clientMessageId: string },
  next: Selection | null,
  extra: ResolvedExtra,
  invoked: RenderedInvocation | undefined,
  internal: InternalMessageOptions & NewConversationOptions,
): Promise<ConversationEvent[] | undefined> {
  const { id, orgId, accountId } = conv;
  if (conv.directModel) {
    await host.orgLock.lockAndAuthorize(orgId, accountId, "agents.use");
    const winner = await host.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("create_request_id", "=", input.clientMessageId)
      .executeTakeFirst();
    if (winner) return undefined;
  } else if (internal.initialPermission) {
    await host.orgLock.precheck(orgId, accountId, "agents.use");
  }
  // A device grant already checks and locks the owner in lockInitial.
  if (
    internal.initialPermission &&
    conv.devicePolicy === "selected" &&
    !internal.initialPermission.deviceGrant
  )
    await lockSelectedDevice(host.db.db, orgId, accountId, conv.deviceId);
  await host.permissions.lockInitial(
    orgId,
    id,
    conv.deviceId,
    internal.initialPermission?.deviceGrant ? accountId : undefined,
    internal.initialPermission?.deviceGrant?.outsideConsent?.enabled === false,
  );
  // A normal Bot does not need provisioning. Keep independent first sends concurrent.
  if (internal.initialPermission && !conv.directModel)
    await host.agents.get(orgId, conv.agentId, accountId);
  const profile = await host.permissions.defaultProfile(orgId, conv.deviceId);
  const project =
    conv.locationRef || conv.projectBinding
      ? (await host.locations.validatePick(orgId, accountId, conv)).project
      : await bindingFor(host, orgId, accountId, conv.deviceId, conv.project);
  // the project changed since its files were checked: the blocks would name another root
  if (extra.projectRoot !== undefined && extra.projectRoot !== project?.path) {
    throw new ApiError("conflict", "The project changed while the message was sent; retry");
  }
  const agentId = conv.directModel
    ? await provisionDirect(host.db.db, orgId, accountId, conv.directModel)
    : conv.agentId;
  const row = await host.db
    .insertInto("conversations")
    .values({
      id,
      org_id: orgId,
      agent_id: agentId,
      permission_profile: profile,
      account_id: accountId,
      device_policy: conv.devicePolicy,
      device_id: conv.deviceId,
      project_name: project?.name ?? null,
      project_path: project?.path ?? null,
      create_request_id: input.clientMessageId,
      create_request_hash: internal.createRequestHash ?? null,
      automation_id: internal.schedule?.taskId ?? internal.automationEvent?.automationId ?? null,
      source: internal.source,
      subject: storedSubject(internal.subject),
    })
    .onConflict((oc) =>
      oc
        .columns(["org_id", "account_id", "create_request_id"])
        .where("create_request_id", "is not", null)
        .doNothing(),
    )
    .returning("id")
    .executeTakeFirst();
  // a concurrent retry committed first: answer with its conversation below
  if (!row) throw new ApiError("conflict", "This first message already exists.");
  const initialEvents = internal.initialPermission
    ? await host.permissions.initialize(
        orgId,
        id,
        accountId,
        conv.deviceId,
        project?.path ?? null,
        project?.name ?? null,
        internal.initialPermission,
      )
    : [];
  const blocks = await host.bindIn(
    orgId,
    id,
    accountId,
    messageFiles(input, extra),
    extra.fileLabels,
  );
  // a new conversation has no run yet, so nothing to skip
  const written = await host.writeMessage(
    orgId,
    id,
    accountId,
    input,
    next,
    extra,
    blocks,
    invoked,
    internal,
  );
  return [...initialEvents, ...written.events];
}
