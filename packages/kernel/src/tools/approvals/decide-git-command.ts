import { staleDecision } from "../../devices/owner-consent.js";
import { ApiError } from "../../errors.js";
import { withTransactionFencePrelude } from "../../infra/database/transaction-host.js";
import { announceDecided, commandSubject, displayNameOf } from "./helpers.js";
import {
  type ApprovalsDeps,
  type CommandDecision,
  type GitDecision,
  notFound,
  toRecord,
} from "./records.js";
import type { ApprovalRecord, CommandAskDetail, DecisionInput, DecisionVia } from "./types.js";

export type DecideGitInRunner = (
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  git: GitDecision,
) => Promise<{ record: ApprovalRecord; toSeq: number }>;

export type DecideCommandInRunner = (
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  command: CommandDecision,
  sessionAccountId?: string,
) => Promise<{ record: ApprovalRecord; toSeq: number }>;

function commandPermissionLock(
  body: DecisionInput,
  command: CommandAskDetail,
  directory: boolean,
): { kind: "write"; level: "device" | "root" } | { kind: "admit" } {
  if (body.decision === "approve" && command.enableOutsideSandbox) {
    return { kind: "write", level: "device" };
  }
  if (directory) {
    return { kind: "write", level: "root" };
  }
  return { kind: "admit" };
}

/**
 * Decide a git push ask (sandbox git credentials spec §7): only the asked actor (`requested_for`)
 * decides, in a signed-in session.
 */
export async function decideGitFlow(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  via: DecisionVia,
  decideIn: DecideGitInRunner,
): Promise<ApprovalRecord> {
  const row = await deps.db
    .selectFrom("approvals")
    .selectAll()
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) throw notFound();
  const ask = toRecord(row);
  if (ask.requestedFor !== accountId) {
    // named only to the people the ask is shown to (the run's starter); any other member
    // learns nothing about it, as `get` (approval.not_found)
    const trigger = await deps.db
      .selectFrom("runs")
      .select("trigger_account_id")
      .where("id", "=", ask.runId)
      .executeTakeFirst();
    if (accountId !== trigger?.trigger_account_id) throw notFound();
    const name = ask.requestedFor === null ? null : await displayNameOf(deps, ask.requestedFor);
    throw new ApiError(
      "approval.not_yours",
      `Only ${name ?? "the person whose connection the push used"} can allow this push.`,
    );
  }
  if (actorTokenId !== undefined) {
    throw new ApiError(
      "auth.session_required",
      "Git pushes are decided in a signed-in session, not with a personal access token.",
    );
  }
  let git: GitDecision = { outcome: null, via };
  if (body.decision === "approve") {
    const scope = body.scope ?? "once";
    if (scope === "session" || !ask.scopes.includes(scope)) {
      throw new ApiError(
        "approval.scope_not_allowed",
        `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
      );
    }
    git = { outcome: scope, via };
  }
  const decided = await decideIn(orgId, id, accountId, body, actorTokenId, git);
  await announceDecided(deps, decided.record, decided.toSeq);
  return decided.record;
}

/**
 * Decide a command review ask (auto mode spec §5.4): only the device's owner (`requested_for`)
 * decides, in a signed-in session.
 */
export async function decideCommandFlow(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  via: DecisionVia,
  sessionAccountId: string | undefined,
  decideIn: DecideCommandInRunner,
): Promise<ApprovalRecord> {
  const row = await deps.db
    .selectFrom("approvals")
    .selectAll()
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) throw notFound();
  const ask = toRecord(row);
  const askCommand = ask.command;
  if (askCommand === null) throw new Error(`command ask ${id} has no detail`);
  if (ask.requestedFor !== accountId) {
    // named only to the people the ask is shown to (the run's starter); any other member
    // learns nothing about it, as `get` (approval.not_found)
    const trigger = await deps.db
      .selectFrom("runs")
      .select("trigger_account_id")
      .where("id", "=", ask.runId)
      .executeTakeFirst();
    if (accountId !== trigger?.trigger_account_id) throw notFound();
    const name = ask.requestedFor === null ? null : await displayNameOf(deps, ask.requestedFor);
    throw new ApiError(
      "approval.not_yours",
      `Only ${name ?? "the device's owner"} can allow this command on this device.`,
    );
  }
  if (actorTokenId !== undefined) {
    throw new ApiError(
      "auth.session_required",
      "Commands are decided in a signed-in session, not with a personal access token.",
    );
  }
  let command: CommandDecision = { scope: null, via };
  if (body.decision === "approve") {
    const scope = body.scope ?? "once";
    if (scope === "always" || !ask.scopes.includes(scope)) {
      throw new ApiError(
        "approval.scope_not_allowed",
        `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
      );
    }
    command = { scope, via };
  }
  const decide = () =>
    decideIn(orgId, id, accountId, body, actorTokenId, command, sessionAccountId);
  const subject = await commandSubject(deps, orgId, ask.conversationId, askCommand.deviceId);
  const permissionLocks = deps.permissionLocks;
  // approving a directory may write the conversation's directory and bump its root epoch
  // (`grantDirectoriesLocked`): the root write lock, taken before the conversation rows
  const scope = askCommand.permissionCandidate?.permissionScope;
  const directory =
    body.decision === "approve" &&
    askCommand.permissionCandidate?.scopeKind === "directories-and-hosts" &&
    (scope?.writeDirectories.length ?? 0) > 0;
  if (askCommand.machineId && !permissionLocks) throw staleDecision();
  const decided = permissionLocks
    ? await withTransactionFencePrelude(async () => {
        if (askCommand.machineId) {
          if (!deps.orgLock) throw staleDecision();
          await deps.orgLock.lockAndAuthorize(orgId, accountId, "approvals.decide");
          const deviceRow = await deps.db
            .selectFrom("devices")
            .select("id")
            .where("org_id", "=", orgId)
            .where("id", "=", askCommand.deviceId)
            .where("owner_account_id", "=", accountId)
            .where("deleted_at", "is", null)
            .forNoKeyUpdate()
            .executeTakeFirst();
          if (!deviceRow) throw staleDecision();
        }
        await permissionLocks.acquire(subject, commandPermissionLock(body, askCommand, directory));
      }, decide)
    : await decide();
  await announceDecided(deps, decided.record, decided.toSeq);
  return decided.record;
}
