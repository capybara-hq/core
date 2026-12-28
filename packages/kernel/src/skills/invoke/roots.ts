import { rootsOf, type SandboxHandle, SKILLS_SANDBOX_ROOT } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { projectSkillOf } from "../../runtime/context/project-root.js";
import { invocationOf, resolveSkills } from "../catalog.js";
import { projectSkillBlocked, projectSnapshotOf } from "./project.js";
import type { NotInvocableReason } from "./types.js";

/**
 * The skills root of device `deviceId` as last known (#904): its instance's handle
 * (`rootsOf`, e.g. a connected machine's `<home>/<device>/skills`), else `/skills`. Read from the
 * database only: no device call, no binding. An invocation renders `${CLAUDE_SKILL_DIR}` and its
 * files line under it, so the path the model reads is the one `Skill` copies the files to.
 */
export async function knownSkillsRoot(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string | null | undefined,
): Promise<string> {
  if (deviceId === null || deviceId === undefined) return SKILLS_SANDBOX_ROOT;
  const row = await db
    .selectFrom("device_instances")
    .select("handle")
    .where("device_id", "=", deviceId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  const handle = row?.handle as SandboxHandle | null | undefined;
  return handle ? rootsOf(handle).skills : SKILLS_SANDBOX_ROOT;
}

/** {@link knownSkillsRoot} of the device conversation `conversationId` is bound to. */
export async function conversationSkillsRoot(
  db: KernelSchemaDb,
  orgId: string,
  conversationId: string,
): Promise<string> {
  const conv = await db
    .selectFrom("conversations")
    .select("device_id")
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return knownSkillsRoot(db, orgId, conv?.device_id);
}

/**
 * Whether the skill a queued invocation recorded is still one a person can invoke in this
 * conversation (phase D Task 9, checked again at dispatch): the same skill (by id) among the
 * agent's effective skills now, with `user` not false. Its version may have changed: the queued
 * text stays as rendered when queued. Null when it is, else the reason.
 */
export async function recordedSkillBlocked(
  db: KernelSchemaDb,
  a: {
    orgId: string;
    agentId: string;
    agent: Pick<AgentDefinition, "disabledSkills">;
    conversationId: string;
    skillId: string;
  },
): Promise<NotInvocableReason | null> {
  if (projectSkillOf(a.skillId) !== undefined) {
    const snapshot = await projectSnapshotOf(db, a);
    return projectSkillBlocked(snapshot?.payload, a.skillId);
  }
  const found = (await resolveSkills(db, a)).find((r) => r.skill.id === a.skillId);
  if (!found) return "not_found";
  return invocationOf(found.manifest).user ? null : "not_user_invocable";
}
