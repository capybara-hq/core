import { escapeSkillInvocationTags, SKILL_INVOCATION_LIMITS } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import {
  callableProjectSkills,
  type ProjectRootPayload,
  projectSkillName,
} from "../../runtime/context/project-root.js";
import { PROJECT_SKILLS_DIR } from "../../sandbox/kernel-read.js";
import { BUILTIN } from "../../tools/builtin-names.js";
import {
  type InvocableSkill,
  type NotInvocableReason,
  notInvocable,
  type ProjectBinding,
  type RenderedInvocation,
} from "./types.js";

/** How many of the caller's bound conversations {@link latestKnownProjectRoot} looks through. */
const KNOWN_SNAPSHOT_CONVERSATIONS = 20;

/**
 * The `/` menu entries of a conversation's latest `project_root` (project root spec §4.6: what the
 * model saw, never a fresh read of the device): its skills as `project:<name>`, sorted, none for an
 * unavailable project or none. A skill whose callable name `Skill` cannot take is left out, as in
 * the model's list.
 */
export function projectInvocables(p: ProjectRootPayload | undefined): InvocableSkill[] {
  if (p === undefined || p.unavailable !== undefined) return [];
  return callableProjectSkills(p)
    .map((s) => ({
      id: projectSkillName(s.name),
      name: projectSkillName(s.name),
      source: "project" as const,
      description: s.description,
      version: 0,
      manual: false,
      fork: false,
    }))
    .sort((a, b) => {
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });
}

/**
 * Whether a recorded project skill invocation (`project:<name>`) is still one of the latest usable
 * `project_root`'s skills; null when it is.
 */
export function projectSkillBlocked(
  p: ProjectRootPayload | undefined,
  name: string,
): NotInvocableReason | null {
  return projectInvocables(p).some((s) => s.name === name) ? null : "not_found";
}

/** The payload of the conversation's latest `project_root`, read with `db`. */
// org-filter: callers verified conversationId in orgId before calling
async function latestProjectRoot(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<ProjectRootPayload | undefined> {
  const row = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "project_root")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.payload as ProjectRootPayload | undefined;
}

/**
 * The last known snapshot of a project (project skills before the first run, design §3.1): the
 * newest usable `project_root` among the caller's own chat conversations bound to the same device,
 * project name and root (each conversation's latest one). What a run of the same person read from
 * that project; the device is never asked. Undefined when none is known.
 */
export async function latestKnownProjectRoot(
  db: KernelSchemaDb,
  a: { orgId: string; accountId: string; binding: ProjectBinding },
): Promise<ProjectRootPayload | undefined> {
  // org-filter: lateral subquery correlates to conversations filtered by c.org_id = a.orgId
  const rows = await db
    .selectFrom("conversations as c")
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom("conversation_events as e")
          .select(["e.payload", "e.created_at"])
          .whereRef("e.conversation_id", "=", "c.id")
          .where("e.type", "=", "project_root")
          .orderBy("e.seq", "desc")
          .limit(1)
          .as("p"),
      (join) => join.onTrue(),
    )
    .select("p.payload")
    .where("c.org_id", "=", a.orgId)
    .where("c.account_id", "=", a.accountId)
    .where("c.kind", "=", "chat")
    .where("c.deleted_at", "is", null)
    .where("c.device_id", "=", a.binding.deviceId)
    .where("c.project_name", "=", a.binding.name)
    .where("c.project_path", "=", a.binding.path)
    .orderBy("p.created_at", "desc")
    .limit(KNOWN_SNAPSHOT_CONVERSATIONS)
    .execute();
  return rows.map((r) => r.payload as ProjectRootPayload).find((p) => p.unavailable === undefined);
}

/**
 * The snapshot a conversation's project skills come from: its own latest `project_root`, or, when
 * its runs never recorded one, the last known snapshot of its binding among its owner's
 * conversations ({@link latestKnownProjectRoot}). `own` says which. Undefined when neither exists.
 */
export async function projectSnapshotOf(
  db: KernelSchemaDb,
  a: { orgId: string; conversationId: string },
  /** The conversation's own latest `project_root` (default: read with `db`). */
  ownLatest: () => Promise<ProjectRootPayload | undefined> = () =>
    latestProjectRoot(db, a.conversationId),
): Promise<{ payload: ProjectRootPayload; own: boolean } | undefined> {
  const own = await ownLatest();
  if (own !== undefined) return { payload: own, own: true };
  const bound = await bindingOf(db, a);
  if (bound === undefined) return undefined;
  const known = await latestKnownProjectRoot(db, { orgId: a.orgId, ...bound });
  return known === undefined ? undefined : { payload: known, own: false };
}

/** The conversation's owner and project binding, or undefined for a free conversation. */
async function bindingOf(
  db: KernelSchemaDb,
  a: { orgId: string; conversationId: string },
): Promise<{ accountId: string; binding: ProjectBinding } | undefined> {
  const row = await db
    .selectFrom("conversations")
    .select(["account_id", "device_id", "project_name", "project_path"])
    .where("id", "=", a.conversationId)
    .where("org_id", "=", a.orgId)
    .executeTakeFirst();
  if (!row || row.device_id === null || row.project_name === null || row.project_path === null) {
    return undefined;
  }
  return {
    accountId: row.account_id,
    binding: { deviceId: row.device_id, name: row.project_name, path: row.project_path },
  };
}

/**
 * A person's `/project:<name>` invocation (permission activation L2, Hook 2): no device read at
 * send time (a person's send has no run, so nothing could admit it). The message is a stub
 * rendered from the conversation's latest `project_root` (the skill's name, its recorded digest,
 * its directory in the project and the person's arguments) telling the agent to load
 * `project:<name>` with its `Skill` tool, which reads it under the run's admission. Model-visible,
 * so English; tags in the arguments stay inert. Always inline, as before.
 */
export function projectSkillStub(
  a: { name: string; args: string },
  latest: ProjectRootPayload,
  bare: string,
  /**
   * Where `latest` comes from: `run`, this conversation's run start; `known`, the last known
   * snapshot of the project from another conversation (no run of this one read it yet).
   */
  from: "run" | "known" = "run",
): RenderedInvocation {
  const skill = latest.skills.find((s) => s.name === bare);
  if (skill === undefined) throw notInvocable("not_found", a.name);
  const args = a.args.trim();
  if ([...args].length > SKILL_INVOCATION_LIMITS.argumentsMaxChars) {
    throw new ApiError("validation_failed", "Request validation failed", [
      {
        path: "text",
        message: `skill arguments must be at most ${SKILL_INVOCATION_LIMITS.argumentsMaxChars} characters; shorten the arguments`,
      },
    ]);
  }
  const root =
    latest.root.length > 1 && latest.root.endsWith("/") ? latest.root.slice(0, -1) : latest.root;
  const dir = `${root === "/" ? "" : root}/${PROJECT_SKILLS_DIR}/${bare}`;
  const text = escapeSkillInvocationTags(
    [
      `The user invoked the project skill "${a.name}" with /${a.name}${args === "" ? "" : ` ${args}`}.`,
      `Its instructions are not included in this message: call ${BUILTIN.Skill} with the name "${a.name}" to load them from the project (its directory is ${dir}; the SKILL.md ${from === "run" ? "recorded at the run start" : "last recorded for this project"} has the digest ${skill.digest}), then follow them${args === "" ? "." : " with the user's arguments:"}`,
      ...(args === "" ? [] : [args]),
    ].join("\n\n"),
  );
  return {
    text,
    skill: {
      id: a.name,
      version: 0,
      source: "project",
      name: a.name,
      arguments: args,
      mode: "inline",
    },
  };
}
