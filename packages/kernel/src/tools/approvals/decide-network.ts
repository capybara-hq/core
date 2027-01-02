import { isDeepStrictEqual } from "node:util";
import { DeviceAccessError, validatePrivateHost } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { unattendedRunOf } from "../../automations/unattended.js";
import { siteAccessInstallActive } from "../../device-access/site-access-request.js";
import { requireEnrollment, staleDecision } from "../../devices/owner-consent.js";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import { withOrderedLocks } from "../../infra/database/transaction-host.js";
import { rootConversationOf } from "../../runtime/subagents/child.js";
import { LoopbackLimitError } from "../../sandbox/loopback-grants.js";
import { exactBrowserHost } from "../../sandbox/private-destination.js";
import {
  announceDecided,
  assertPrivateDestinationCurrent,
  deviceOwnerOf,
  displayNameOf,
} from "./helpers.js";
import { isPrivateCommand, privateCommandReview } from "./private-command.js";
import {
  type ApprovalsDeps,
  type DecideOutcome,
  type NetworkDecision,
  networkAskHosts,
  notFound,
  toRecord,
} from "./records.js";
import type {
  ApprovalRecord,
  CommandNetworkAskDetail,
  DecisionInput,
  DecisionVia,
  LoopbackAskDetail,
  ServiceNetworkAskDetail,
  SiteAskDetail,
} from "./types.js";

export type DecideInRunner = (
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  network?: NetworkDecision,
  sessionAccountId?: string,
) => Promise<{ record: ApprovalRecord; toSeq: number }>;

export type DecideTxRunner = (
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  network?: NetworkDecision,
) => Promise<DecideOutcome>;

export type DecideSiteInRunner = (
  orgId: string,
  ask: ApprovalRecord,
  detail: SiteAskDetail,
  accountId: string,
  body: DecisionInput,
  via: DecisionVia,
) => Promise<{ record: ApprovalRecord; toSeq: number }>;

export type DecideLoopbackInRunner = (
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  network: NetworkDecision,
  deviceId: string,
  rootConversationId: string,
  grant: () => Promise<unknown>,
) => Promise<{ record: ApprovalRecord; toSeq: number }>;

export interface NetworkDecisionRunners {
  decideIn: DecideInRunner;
  decideSiteIn: DecideSiteInRunner;
  decideLoopbackIn: DecideLoopbackInRunner;
}

/**
 * Transactional core for deciding a site access ask.
 * Must run inside `@Transactional({ propagation: "requires_new" })`.
 */
export async function decideSiteInCore(
  deps: ApprovalsDeps,
  orgId: string,
  ask: ApprovalRecord,
  detail: SiteAskDetail,
  accountId: string,
  body: DecisionInput,
  via: DecisionVia,
  decideTx: DecideTxRunner,
): Promise<{ record: ApprovalRecord; toSeq: number }> {
  if (body.hosts !== undefined) {
    throw new ApiError("validation_failed", "A site action takes no hosts");
  }
  const approved = body.decision === "approve";
  let scope = approved ? (body.scope ?? "once") : null;
  if (
    scope !== null &&
    ((scope !== "once" && scope !== "session") || !ask.scopes.includes(scope))
  ) {
    throw new ApiError("approval.scope_not_allowed", "This site action does not offer that scope");
  }
  if (approved) {
    if (!deps.site || !deps.orgLock || !deps.extensions) {
      throw new ApiError("conflict", "Site approval is unavailable");
    }
    const instance = deps.extensions.current(detail.extension);
    const permissions = instance?.manifest.permissions?.deviceAccess;
    const active =
      instance !== undefined &&
      (await siteAccessInstallActive(deps.db.db, detail.extension, instance.sha256, true));
    const root = await deps.db
      .selectFrom("conversations")
      .select(["device_id", "account_id", "automation_id"])
      .where("org_id", "=", orgId)
      .where("id", "=", detail.rootConversationId)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const unattended = await unattendedRunOf(deps.db.db, deps.config, orgId, ask.runId);
    if (
      root?.device_id !== detail.deviceId ||
      root.account_id !== accountId ||
      root.automation_id !== null ||
      (unattended !== null && !unattended.trial) ||
      !active ||
      permissions?.siteAccess !== true ||
      !permissions.services.some((name) => `${detail.extension}.${name}` === detail.service) ||
      !(await isExtensionEnabled(deps.db.db, orgId, detail.extension))
    ) {
      throw new ApiError("conflict", "This site action is no longer available");
    }
    if (scope === "session") {
      const granted = await deps.site.grantIn(
        {
          orgId,
          deviceId: detail.deviceId,
          serviceId: detail.service,
          rootConversationId: detail.rootConversationId,
          origin: detail.origin,
          action: detail.action,
        },
        { approvalId: ask.id, actorAccountId: accountId },
      );
      if (granted === null) scope = "once";
    }
  }
  const decision = await decideTx(
    orgId,
    ask.id,
    accountId,
    scope === null ? body : { ...body, scope },
    undefined,
    { wanted: [], granted: [], outcome: scope, via },
  );
  if ("leaked" in decision) throw new Error("Unexpected site approval leak outcome");
  return decision;
}

/**
 * Transactional core for approving a loopback port ask: device authority, then the root row
 * (`FOR NO KEY UPDATE`), then the grant, then the decision.
 * Must run inside `@Transactional({ propagation: "requires_new" })`.
 */
export async function decideLoopbackInCore(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  network: NetworkDecision,
  deviceId: string,
  rootConversationId: string,
  grant: () => Promise<unknown>,
  decideTx: DecideTxRunner,
): Promise<{ record: ApprovalRecord; toSeq: number }> {
  if (!deps.permissionLocks) throw staleDecision();
  await deps.permissionLocks.acquire({ orgId, deviceId, rootConversationId }, { kind: "admit" });
  await deps.db.db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", rootConversationId)
    .where("org_id", "=", orgId)
    .forNoKeyUpdate()
    .execute();
  try {
    await grant();
  } catch (e) {
    // the conversation was deleted meanwhile
    if (e instanceof ApiError && e.code === "conversation.not_found") throw notFound();
    if (
      e instanceof LoopbackLimitError ||
      (e instanceof DeviceAccessError && e.code === "loopback_unavailable")
    )
      throw new ApiError("approval.loopback_unavailable", e.message);
    throw e;
  }
  const o = await decideTx(orgId, id, accountId, body, undefined, network);
  if ("leaked" in o) throw new Error(`approval ${id}: a leak outcome outside a secure input`);
  return o;
}

async function decideLoopbackFlow(
  deps: ApprovalsDeps,
  orgId: string,
  ask: ApprovalRecord,
  detail: LoopbackAskDetail,
  accountId: string,
  body: DecisionInput,
  via: DecisionVia,
  panelGrantOnly: boolean,
  runners: NetworkDecisionRunners,
): Promise<ApprovalRecord> {
  if (body.hosts !== undefined) {
    throw new ApiError("validation_failed", "A loopback port ask takes no hosts", [
      { path: "hosts", message: "A loopback port ask takes no hosts" },
    ]);
  }
  const id = ask.id;
  if (body.decision !== "approve") {
    const network: NetworkDecision = { wanted: [], granted: [], outcome: null, via };
    const decided = await runners.decideIn(orgId, id, accountId, body, undefined, network);
    await announceDecided(deps, decided.record, decided.toSeq);
    return decided.record;
  }
  const scope = body.scope ?? "session";
  if (scope !== "session" || !ask.scopes.includes("session")) {
    throw new ApiError(
      "approval.scope_not_allowed",
      `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
    );
  }
  const loopback = deps.loopback;
  if (loopback === undefined) throw new Error("Loopback grants are unavailable");
  const why = await loopback.refusalNow(orgId, detail.deviceId);
  if (why !== null) {
    throw new ApiError(
      "approval.loopback_unavailable",
      `Port ${detail.port} on the device cannot be opened to the browser now: ${why}.`,
    );
  }
  const conv = await deps.db
    .selectFrom("conversations")
    .select("parent_conversation_id")
    .where("id", "=", ask.conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!conv) throw notFound();
  const rootConversationId =
    conv.parent_conversation_id === null
      ? ask.conversationId
      : await rootConversationOf(deps.db.db, conv.parent_conversation_id);
  const network: NetworkDecision = { wanted: [], granted: [], outcome: "session", via };
  const decided = await runners.decideLoopbackIn(
    orgId,
    id,
    accountId,
    body,
    network,
    detail.deviceId,
    rootConversationId,
    async () => {
      const key = {
        orgId,
        deviceId: detail.deviceId,
        serviceId: detail.service,
        rootConversationId,
        port: detail.port,
      };
      if (panelGrantOnly) {
        if ((await loopback.liveLockedIn(key)) === null)
          throw new ApiError(
            "approval.loopback_unavailable",
            `The grant of port ${detail.port} on the device ended before this approval was settled.`,
          );
        return;
      }
      await loopback.grantIn(key, {
        source: "human",
        actorAccountId: accountId,
        approvalId: id,
        call: { runId: ask.runId, callId: ask.callId, attempt: detail.attempt },
      });
    },
  );
  await announceDecided(deps, decided.record, decided.toSeq);
  return decided.record;
}

function buildHostNetworkDecision(
  ask: ApprovalRecord,
  detail: CommandNetworkAskDetail | ServiceNetworkAskDetail,
  body: DecisionInput,
  via: DecisionVia,
): NetworkDecision {
  const asked = [...new Set(networkAskHosts(detail))];
  if (body.decision !== "approve") {
    if (body.hosts !== undefined) {
      throw new ApiError("validation_failed", "hosts are only given when allowing", [
        { path: "hosts", message: "Only an approval takes hosts" },
      ]);
    }
    return { wanted: [], granted: [], outcome: null, via };
  }
  const scope = body.scope ?? "once";
  // only what the ask offers: what the device's provider enforces (device-provider spec §6.3)
  if ((scope !== "once" && scope !== "always") || !ask.scopes.includes(scope)) {
    throw new ApiError(
      "approval.scope_not_allowed",
      `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
    );
  }
  const unknown = (body.hosts ?? []).filter((h) => !asked.includes(h));
  if (unknown.length > 0) {
    throw new ApiError("validation_failed", "hosts must be among the hosts asked about", [
      { path: "hosts", message: `Not asked about: ${unknown.join(", ")}` },
    ]);
  }
  // exact hosts only: the device and the run grants never take anything else (a private
  // address: exactly the private host as asked)
  if (detail.class !== "private") throw staleDecision();
  if (
    detail.kind === "service" &&
    (detail.service !== "browser" || asked.length !== 1 || !exactBrowserHost(asked[0]))
  )
    throw staleDecision();
  const granted = [...new Set(body.hosts ?? asked)].filter(
    (h) => validatePrivateHost(h).length === 0,
  );
  if (granted.length === 0) {
    throw new ApiError("validation_failed", "No host to allow", [
      { path: "hosts", message: "Choose at least one host" },
    ]);
  }
  return { wanted: granted, granted, outcome: scope, via, privateDetail: detail };
}

/** Device authority is locked first. Defer all writes until the approval itself is
 * locked, still pending and authorized for this scope in the same transaction. */
export async function applyPrivateDecision(
  deps: ApprovalsDeps,
  before: ApprovalRecord,
  accountId: string,
  network: NetworkDecision,
  digest: string | undefined,
) {
  const detail = before.detail;
  if (!detail || !isDeepStrictEqual(detail, network.privateDetail)) throw staleDecision();
  if (isPrivateCommand(detail)) {
    const review = privateCommandReview(detail);
    if (!review.complete || review.digest !== digest) {
      throw new ApiError(
        "conflict",
        "The private command could not be verified. Review the request again or deny it.",
      );
    }
  }
  if (network.outcome !== "always") return;
  const [host] = network.granted;
  if (!host || !deps.privateHosts) throw staleDecision();
  const live = await deps.privateHosts.rememberLocked({
    orgId: before.orgId,
    deviceId: detail.deviceId,
    host,
    approvalId: before.id,
    grantedBy: accountId,
  });
  network.rememberedHostId = live.id;
}

async function runPrivateNetworkDecision(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
  detail: CommandNetworkAskDetail | ServiceNetworkAskDetail,
  network: NetworkDecision,
  decide: () => Promise<{ record: ApprovalRecord; toSeq: number }>,
): Promise<{ record: ApprovalRecord; toSeq: number }> {
  const granted = network.granted;
  const privateHosts = deps.privateHosts;
  const locks = deps.permissionLocks;
  if (!privateHosts || !locks) throw new ApiError("conflict", "Private hosts are unavailable");
  return withOrderedLocks(async () => {
    if (!deps.orgLock) throw staleDecision();
    await deps.orgLock.lockAndAuthorize(orgId, accountId, "approvals.decide");
    await deps.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", detail.deviceId)
      .forUpdate()
      .executeTakeFirst();
    await locks.acquire({ orgId, deviceId: detail.deviceId }, { kind: "write", level: "device" });
    const [host] = granted;
    if (
      !host ||
      granted.length !== 1 ||
      !detail.machineId ||
      !detail.epoch ||
      !detail.ceilingRevision ||
      detail.privateAuthorityRevision === undefined
    )
      throw staleDecision();
    await requireEnrollment(
      deps.db.db,
      { orgId, deviceId: detail.deviceId, accountId },
      {
        machineId: detail.machineId,
        epoch: detail.epoch,
        ceilingRevision: detail.ceilingRevision,
      },
    );
    await assertPrivateDestinationCurrent(
      deps,
      orgId,
      detail.deviceId,
      accountId,
      host,
      detail.privateAuthorityRevision,
    );
  }, decide);
}

/**
 * Decide one network / loopback / site ask under `ApprovalsService.decideNetwork`'s lock.
 */
export async function decideNetworkFlow(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  body: DecisionInput,
  actorTokenId: string | undefined,
  via: DecisionVia,
  opts: { panelGrantOnly?: boolean },
  sessionAccountId: string | undefined,
  runners: NetworkDecisionRunners,
): Promise<ApprovalRecord> {
  const row = await deps.db
    .selectFrom("approvals")
    .selectAll()
    .select(sql<boolean>`expires_at <= now()`.as("expired"))
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) throw notFound();
  const ask = toRecord(row);
  const detail = ask.detail;
  if (detail === null) throw new Error(`network ask ${id} has no detail`);
  // Only a grant needs current ownership. The original recipient can still release the wait.
  const owner = await deviceOwnerOf(deps, orgId, detail.deviceId);
  if (ask.requestedFor !== accountId || (body.decision === "approve" && owner !== accountId)) {
    // named only to the people the ask is shown to (the run's starter, the asked owner); any
    // other member learns nothing about it, as `get` (approval.not_found)
    const trigger = await deps.db
      .selectFrom("runs")
      .select("trigger_account_id")
      .where("id", "=", ask.runId)
      .executeTakeFirst();
    if (accountId !== ask.requestedFor && accountId !== trigger?.trigger_account_id) {
      throw notFound();
    }
    const name = owner === null ? null : await displayNameOf(deps, owner);
    throw new ApiError(
      "approval.not_yours",
      `Only ${name ?? "the device's owner"} can allow network access on this device.`,
    );
  }
  if (actorTokenId !== undefined) {
    throw new ApiError(
      "auth.session_required",
      "Network access is decided in a signed-in session, not with a personal access token.",
    );
  }
  if (ask.status !== "pending") {
    throw new ApiError("approval.already_decided", "Approval has already been decided");
  }
  if (row.expired) throw new ApiError("approval.already_decided", "Approval has expired");
  if (detail.kind === "loopback") {
    return decideLoopbackFlow(
      deps,
      orgId,
      ask,
      detail,
      accountId,
      body,
      via,
      opts.panelGrantOnly ?? false,
      runners,
    );
  }
  if (detail.kind === "site") {
    if (via !== "web") {
      throw new ApiError(
        "auth.session_required",
        "Review this site action in the signed-in web app.",
      );
    }
    const decided = await withOrderedLocks(
      async () => {
        if (body.decision === "approve") {
          if (!deps.orgLock) throw new ApiError("conflict", "Site approval is unavailable");
          await deps.orgLock.lock(orgId);
          await deps.devices.lockSiteApprovalSubject(orgId, accountId, detail.deviceId);
        }
      },
      () => runners.decideSiteIn(orgId, ask, detail, accountId, body, via),
    );
    await announceDecided(deps, decided.record, decided.toSeq);
    return decided.record;
  }
  const network = buildHostNetworkDecision(ask, detail, body, via);
  const decide = () =>
    runners.decideIn(orgId, id, accountId, body, actorTokenId, network, sessionAccountId);
  const decided =
    network.outcome !== null && detail.class === "private"
      ? await runPrivateNetworkDecision(deps, orgId, accountId, detail, network, decide)
      : await decide();
  await announceDecided(deps, decided.record, decided.toSeq);
  return decided.record;
}

/**
 * Settle pending loopback asks for a port granted from the browser panel.
 */
export async function settleLoopbackAsksFlow(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
  key: { deviceId: string; serviceId: string; rootConversationId: string; port: number },
  runDecideNetwork: (approvalId: string) => Promise<ApprovalRecord>,
): Promise<{ approved: number; failed: { approvalId: string; err: unknown }[] }> {
  const rows = await deps.db
    .selectFrom("approvals")
    .innerJoin("conversations", "conversations.id", "approvals.conversation_id")
    .select(["approvals.id", "approvals.conversation_id", "conversations.parent_conversation_id"])
    .where("approvals.org_id", "=", orgId)
    .where("approvals.kind", "=", "network")
    .where("approvals.status", "=", "pending")
    .where("approvals.requested_for", "=", accountId)
    .where(sql<string>`approvals.detail->>'kind'`, "=", "loopback")
    .where(sql<string>`approvals.detail->>'deviceId'`, "=", key.deviceId)
    .where(sql<string>`approvals.detail->>'service'`, "=", key.serviceId)
    .where(sql<string>`approvals.detail->>'port'`, "=", String(key.port))
    .execute();
  let approved = 0;
  const failed: { approvalId: string; err: unknown }[] = [];
  for (const r of rows) {
    try {
      const root =
        r.parent_conversation_id === null
          ? r.conversation_id
          : await rootConversationOf(deps.db.db, r.parent_conversation_id);
      if (root !== key.rootConversationId) continue;
      await runDecideNetwork(r.id);
      approved += 1;
    } catch (e) {
      if (
        e instanceof ApiError &&
        ["approval.already_decided", "approval.not_found", "approval.not_yours"].includes(e.code)
      )
        continue;
      failed.push({ approvalId: r.id, err: e });
    }
  }
  return { approved, failed };
}
