import { siteAccessDetailHash } from "../../device-access/site-access-request.js";
import { audit } from "../../identity/audit.js";
import { sha256Hex } from "../../identity/hash.js";
import {
  type ApprovalsDeps,
  type CommandDecision,
  type GitDecision,
  type NetworkDecision,
  networkAskHosts,
} from "./records.js";
import type {
  ApprovalRecord,
  ApprovalScope,
  CommandAskDetail,
  DecisionInput,
  LoopbackAskDetail,
  NetworkAskDetail,
  SiteAskDetail,
} from "./types.js";

export interface DecisionRunContext {
  trigger_account_id: string;
  is_direct?: boolean;
  agent_id: string | null;
  parent_conversation_id: string | null;
}

export interface DecisionAuditParams {
  orgId: string;
  id: string;
  accountId: string;
  actorTokenId: string | undefined;
  before: ApprovalRecord;
  ctx: DecisionRunContext;
  approved: boolean;
  scope: ApprovalScope | null;
  reason: string | undefined;
  inputsProvided: string[] | undefined;
  body: DecisionInput;
  network?: NetworkDecision | undefined;
  git?: GitDecision | undefined;
  command?: CommandDecision | undefined;
}

async function auditLoopbackDecision(
  deps: ApprovalsDeps,
  p: DecisionAuditParams,
  detail: LoopbackAskDetail,
  network: NetworkDecision,
): Promise<void> {
  // an approval's grant audited itself (`device.loopback_granted`, with this approval's id)
  if (p.approved) return;
  await audit(deps.db.db, {
    actorAccountId: p.accountId,
    orgId: p.orgId,
    action: "device.network_denied",
    target: detail.deviceId,
    detail: {
      approvalId: p.id,
      deviceId: detail.deviceId,
      serviceId: detail.service,
      port: detail.port,
      outcome: "denied",
      by: p.accountId,
      via: network.via,
      conversationId: p.before.conversationId,
      runId: p.before.runId,
      ...(p.reason !== undefined && { reason: p.reason }),
    },
  });
}

async function auditSiteDecision(
  deps: ApprovalsDeps,
  p: DecisionAuditParams,
  detail: SiteAskDetail,
  network: NetworkDecision,
): Promise<void> {
  await audit(deps.db.db, {
    actorAccountId: p.accountId,
    orgId: p.orgId,
    action: "device.site_access_decided",
    target: detail.deviceId,
    detail: {
      approvalId: p.id,
      action: detail.action,
      origin: detail.origin,
      detailSha256: siteAccessDetailHash(detail.detail),
      outcome: p.approved ? network.outcome : "denied",
      source: "human",
    },
  });
}

async function auditHostNetworkDecision(
  deps: ApprovalsDeps,
  p: DecisionAuditParams,
  detail: NetworkAskDetail,
  network: NetworkDecision,
): Promise<void> {
  const asked = [...new Set(networkAskHosts(detail))];
  const refused = asked.filter((h) => !network.wanted.includes(h));
  await audit(deps.db.db, {
    actorAccountId: p.accountId,
    orgId: p.orgId,
    action: p.approved ? "device.network_allowed" : "device.network_denied",
    target: detail.deviceId,
    detail: {
      approvalId: p.id,
      deviceId: detail.deviceId,
      hosts: p.approved ? network.wanted : asked,
      ...(p.approved && refused.length > 0 && { refused }),
      scope: p.scope,
      outcome: p.approved ? network.outcome : "denied",
      by: p.accountId,
      via: network.via,
      conversationId: p.before.conversationId,
      runId: p.before.runId,
      ...(p.reason !== undefined && { reason: p.reason }),
    },
  });
}

async function auditCommandDecision(
  deps: ApprovalsDeps,
  p: DecisionAuditParams,
  detail: CommandAskDetail,
  command: CommandDecision,
): Promise<void> {
  await audit(deps.db.db, {
    actorAccountId: p.accountId,
    ...(p.actorTokenId !== undefined && { actorTokenId: p.actorTokenId }),
    orgId: p.orgId,
    action: p.approved ? "device.command_allowed" : "device.command_denied",
    target: detail.deviceId,
    detail: {
      approvalId: p.id,
      deviceId: detail.deviceId,
      kind: detail.kind,
      rule: detail.rule,
      mode: detail.mode,
      // the hash of the whole command the approval holds: an audit can match it to the text
      ...(detail.kind === "command" && {
        commandHash: sha256Hex(detail.command),
      }),
      scope: p.scope,
      by: p.accountId,
      via: command.via,
      conversationId: p.before.conversationId,
      runId: p.before.runId,
      ...(p.reason !== undefined && { reason: p.reason }),
    },
  });
}

export async function auditDecision(deps: ApprovalsDeps, p: DecisionAuditParams): Promise<void> {
  if (p.network !== undefined && p.before.detail !== null) {
    if (p.before.detail.kind === "loopback") {
      await auditLoopbackDecision(deps, p, p.before.detail, p.network);
      return;
    }
    if (p.before.detail.kind === "site") {
      await auditSiteDecision(deps, p, p.before.detail, p.network);
      return;
    }
    await auditHostNetworkDecision(deps, p, p.before.detail, p.network);
    return;
  }
  if (p.command !== undefined && p.before.command !== null) {
    await auditCommandDecision(deps, p, p.before.command, p.command);
    return;
  }
  await audit(deps.db.db, {
    actorAccountId: p.accountId,
    ...(p.actorTokenId !== undefined && { actorTokenId: p.actorTokenId }),
    orgId: p.orgId,
    action: "approval.decided",
    target: p.id,
    detail: {
      ...(p.before.kind === "secure_input" && { kind: "secure_input" }),
      ...(p.git !== undefined &&
        p.before.git !== null && {
          kind: "git",
          host: p.before.git.host,
          repo: p.before.git.repo,
          connectorId: p.before.connectorId,
          via: p.git.via,
        }),
      toolKey: p.before.toolKey,
      conversationId: p.before.conversationId,
      runId: p.before.runId,
      ...(!p.ctx.is_direct && { agentId: p.ctx.agent_id }),
      initiatorAccountId: p.ctx.trigger_account_id,
      decision: p.approved ? "approved" : "denied",
      scope: p.scope,
      ...(p.body.note !== undefined && { note: p.body.note }),
      ...(p.reason !== undefined && { reason: p.reason }),
      ...(p.inputsProvided !== undefined && { inputsProvided: p.inputsProvided }),
    },
  });
}
