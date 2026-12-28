import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { can, type OrgRole } from "../../orgs/roles.js";
import { assertDisabledSkills } from "../../skills/skills.service.js";
import type { AgentView } from "../agent-lookup.js";
import { type AgentDefinition, normalizeStoredDefinition } from "../definition.js";
import { deriveInstructions } from "../instruction-files.js";
import {
  assertProfileWritable,
  canonical,
  keepPendingConnectors,
  withCanonicalTools,
  withDescription,
} from "./helpers.js";
import type { AgentsHost } from "./host.js";
import type {
  AgentWarning,
  CreateAgentInInput,
  CreateAgentRequest,
  TemplateProvenance,
  UpdateAgentRequest,
} from "./types.js";
import {
  assertSubagents,
  checkMembers,
  checkModels,
  checkTools,
  keptDisabled,
  setMembers,
} from "./validation.js";

/** Validates inputs outside the org lock and runs the transactional agent creation. */
export async function createChecked(
  host: AgentsHost,
  orgId: string,
  actorAccountId: string,
  request: CreateAgentRequest,
  template: TemplateProvenance | null,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<{ agent: AgentView; warnings: AgentWarning[]; role: OrgRole }> {
  const given = request.definition;
  const input = {
    ...request,
    givenDisabledSkills: given.disabledSkills ?? [],
    // run context spec §3.5: version 1 carries the description (the profile's when the
    // definition gives none)
    definition: withCanonicalTools(
      withDescription(
        deriveInstructions(given, null),
        given.description ?? request.profile?.description,
        undefined,
      ),
    ),
  };
  // Resolve models first (may call providers) rather than while holding the org row lock.
  const warnings = await checkModels(host, orgId, input.definition);
  const toolKeys = await checkTools(host, orgId, input.definition);
  if (input.visibility !== "members" && (input.memberIds?.length ?? 0) > 0) {
    throw new ApiError("validation_failed", "memberIds requires visibility 'members'");
  }
  assertProfileWritable(input.profile);
  // reads before the transaction: a theme key resolves against this org's presets only
  const avatarInput = input.profile?.avatar;
  const avatar =
    avatarInput == null
      ? await host.randomAvatar(orgId)
      : await host.resolveAvatarInput(orgId, avatarInput);
  const { agent, role } = await host.createIn(
    orgId,
    actorAccountId,
    { ...input, avatar },
    toolKeys,
    template,
    actorTokenId,
    auditDetail,
  );
  return { agent, warnings, role };
}

/** Transactional body for agent creation under the org row lock. */
export async function createIn(
  host: AgentsHost,
  orgId: string,
  actorAccountId: string,
  input: CreateAgentInInput,
  toolKeys: Set<string>,
  template: TemplateProvenance | null,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<{ agent: AgentView; role: OrgRole }> {
  const t = host.db;
  const { role } = await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "agents.create");
  // ruling P4-3: a member creates a template agent for themself; sharing it is an admin's call
  if (template !== null && input.visibility !== "private" && !can(role, "agents.manage")) {
    throw new ApiError(
      "agent.visibility_forbidden",
      "Only an organization admin can create an agent from a template for others; create it private",
    );
  }
  await assertDisabledSkills(t, {
    orgId,
    agentId: null,
    disabled: input.givenDisabledSkills ?? input.definition.disabledSkills ?? [],
  });
  await assertSubagents(t, {
    orgId,
    agentId: null,
    actorAccountId,
    definition: input.definition,
    toolKeys,
  });
  const memberIds =
    input.visibility === "members" ? await checkMembers(t, orgId, input.memberIds ?? []) : [];
  const id = randomUUID();
  await t
    .insertInto("agents")
    .values({
      id,
      org_id: orgId,
      owner_account_id: actorAccountId,
      visibility: input.visibility,
      current_version: 1,
      profile_avatar: input.avatar === null ? null : JSON.stringify(input.avatar),
      profile_description: input.definition.description ?? "",
      profile_quick_actions: JSON.stringify(input.profile?.quickActions ?? []),
      ...(template !== null && {
        created_from_template_id: template.id,
        created_from_template_version: template.version,
        created_from_template_name: template.name,
      }),
    })
    .execute();
  await t
    .insertInto("agent_versions")
    .values({
      agent_id: id,
      version: 1,
      definition: JSON.stringify(input.definition),
      created_by: actorAccountId,
    })
    .execute();
  await setMembers(t, id, memberIds);
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "agent.created",
    target: id,
    detail: {
      version: 1,
      visibility: input.visibility,
      ...(template !== null && { template: { id: template.id, version: template.version } }),
      ...auditDetail,
    },
  });
  return { agent: await host.lookup.view(id), role };
}

/** Validates model and tool references outside the lock, then applies the update transactionally. */
export async function updateAgent(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  actorAccountId: string,
  request: UpdateAgentRequest,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<{ agent: AgentView; warnings: AgentWarning[] }> {
  const warnings = request.definition ? await checkModels(host, orgId, request.definition) : [];
  const toolKeys = request.definition
    ? await checkTools(host, orgId, request.definition, await keptDisabled(host, orgId, agentId))
    : null;
  const agent = await host.updateIn(
    orgId,
    agentId,
    actorAccountId,
    request,
    toolKeys,
    actorTokenId,
    auditDetail,
  );
  return { agent, warnings };
}

/** Transactional body for agent update under the org and agent row locks. */
export async function updateIn(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  actorAccountId: string,
  patch: UpdateAgentRequest,
  toolKeys: Set<string> | null,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<AgentView> {
  const t = host.db;
  const before = await host.lockForWrite(orgId, agentId, actorAccountId);
  if (patch.expectedVersion !== undefined && patch.expectedVersion !== before.current_version) {
    throw new ApiError(
      "agent.version_conflict",
      `The agent was changed by someone else (now version ${before.current_version}, expected ${patch.expectedVersion}); reload it and apply your changes again`,
    );
  }
  const visibility = patch.visibility ?? before.visibility;
  if (visibility !== "members" && (patch.memberIds?.length ?? 0) > 0) {
    throw new ApiError("validation_failed", "memberIds requires visibility 'members'");
  }

  let toVersion = before.current_version;
  if (patch.definition) {
    const current = await t
      .selectFrom("agent_versions")
      .select("definition")
      .where("agent_id", "=", agentId)
      .where("version", "=", before.current_version)
      .executeTakeFirstOrThrow();
    // the prompt: instructionFiles give instructions; a save given neither keeps the current one
    const currentDefinition = normalizeStoredDefinition(current.definition);
    const definition = withCanonicalTools(
      withDescription(
        keepPendingConnectors(
          deriveInstructions(patch.definition, currentDefinition),
          patch.definition.pendingConnectors,
          currentDefinition.pendingConnectors,
        ),
        patch.definition.description,
        currentDefinition.description,
      ),
    );
    // the display copy follows every description the save gives (run context spec §3.5)
    if (patch.definition.description !== undefined) {
      await t
        .updateTable("agents")
        .set({ profile_description: definition.description ?? "" })
        .where("id", "=", agentId)
        .where("org_id", "=", orgId)
        .execute();
    }
    // what the current version already turns off is not checked again (skills default-on §4)
    await assertDisabledSkills(t, {
      orgId,
      agentId,
      // as given, so `disabledSkills.<i>` names the caller's index; the canonical form is saved
      disabled: patch.definition.disabledSkills ?? [],
      kept: currentDefinition.disabledSkills ?? [],
    });
    await assertSubagents(t, {
      orgId,
      agentId,
      actorAccountId,
      definition,
      toolKeys: toolKeys ?? new Set(),
      kept: (current.definition as AgentDefinition).subagents,
    });
    if (canonical(current.definition) !== canonical(definition)) {
      // removing pending connectors in the editor narrows or cancels the setup request (P4-T6-3)
      const keys = (definition.pendingConnectors ?? []).map((c) => c.key);
      if (
        canonical((currentDefinition.pendingConnectors ?? []).map((c) => c.key)) !== canonical(keys)
      ) {
        await host.setupRequests.settleIn({
          orgId,
          agentId,
          keys,
          close: "cancelled",
          actor: actorAccountId,
          actorTokenId,
        });
      }
      toVersion = before.current_version + 1;
      await t
        .insertInto("agent_versions")
        .values({
          agent_id: agentId,
          version: toVersion,
          definition: JSON.stringify(definition),
          created_by: actorAccountId,
        })
        .execute();
    }
  }

  if (visibility !== "members") {
    await setMembers(t, agentId, []);
  } else if (patch.memberIds !== undefined) {
    await setMembers(t, agentId, await checkMembers(t, orgId, patch.memberIds));
  }

  await t
    .updateTable("agents")
    .set({ visibility, current_version: toVersion, updated_at: sql`now()` })
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .execute();
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "agent.updated",
    target: agentId,
    detail: {
      fromVersion: before.current_version,
      toVersion,
      ...(visibility !== before.visibility && {
        visibility: { from: before.visibility, to: visibility },
      }),
      ...auditDetail,
    },
  });
  return host.lookup.view(agentId);
}
