import {
  canonicalHost,
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { networkGrantKey, unattendedFails } from "../../automations/unattended.js";
import type { AppendEvent } from "../../conversations/event-log.js";
import type { ReviewRecord } from "../../conversations/events.js";
import { coversExpansion, liveDelegation } from "../../devices/live-delegation.js";
import { ApiError } from "../../errors.js";
import { clipText } from "../../extensions/hooks.js";
import {
  type ApprovalRecord,
  type NetworkAskDetail,
  networkAskHosts,
} from "../approvals.service.js";
import {
  addressEscalationHint,
  blockedEventHosts,
  clipKept,
  type DenialHint,
  denialHintFor,
  deviceAskTerms,
  NETWORK_ASK_KEPT_MAX_BYTES,
  networkBlockedIdemKey,
  PRIVATE_ASK_OFFER,
  planNetworkAsk,
  type ReportedHost,
  serviceAskedNote,
  serviceAskTerms,
  unattendedNetworkNote,
  withNetworkNotes,
} from "../network-asks.js";
import { spillIfLarge } from "../outputs.js";
import { approvalWait } from "./helpers.js";
import { TOOL_AUTO_REASON } from "./messages.js";
import type {
  CallAudit,
  NetworkBlockedOutcome,
  PipelineRuntime,
  ToolStepContext,
} from "./types.js";

type NetworkRuntime = Pick<
  PipelineRuntime,
  "deps" | "config" | "approvalProfile" | "toolReview" | "recordMissingGrant" | "writeResultIn"
>;

async function rememberedPrivateHosts(
  runtime: Pick<PipelineRuntime, "deps">,
  orgId: string,
  deviceId: string,
) {
  const remembered = await runtime.deps.db
    .selectFrom("device_private_hosts")
    .select(["id", "host"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .execute();
  return new Map(
    remembered.flatMap((row) => {
      const host = canonicalHost(row.host);
      return validatePrivateHost(host).length ? [] : [[host, { ...row, host }] as const];
    }),
  );
}

/**
 * The automatic decision of a private address ask (device model simplification design §5.3):
 * the conversation's profile chooses the approver. Request approval leaves it to the person;
 * Full access approves it; Approve for me asks the review model, whose allow approves and whose
 * deny denies (an unsure or failed review leaves it to the person). An automatic approval is a
 * run grant only: only the person's own approval is remembered on the device.
 */
async function decidePrivateAskAutomatically(
  runtime: Pick<PipelineRuntime, "deps" | "approvalProfile" | "toolReview">,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  ask: ApprovalRecord,
  given: { command?: unknown; description?: unknown },
): Promise<void> {
  const profiles = runtime.approvalProfile;
  if (!profiles || ask.requestedFor === null || ask.detail === null) return;
  const rootConversationId = ctx.parent?.rootConversationId ?? ctx.conversationId;
  const hosts = networkAskHosts(ask.detail);
  const delegation = await liveDelegation(runtime.deps.db, {
    orgId: ctx.orgId,
    deviceId: ask.detail.deviceId,
    accountId: ask.requestedFor,
    rootConversationId,
    runId: ctx.runId,
  });
  if (!coversExpansion(delegation, false, { writeDirectories: [], hosts })) return;
  let profile: string | undefined;
  try {
    profile = (
      await profiles.resolve({
        orgId: ctx.orgId,
        rootConversationId,
        requestedFor: ask.requestedFor,
      })
    )?.profile;
  } catch (err) {
    runtime.deps.log.warn("cannot read the conversation's permission profile; asking the person", {
      conversationId: ctx.conversationId,
      callId,
      err,
    });
    return;
  }
  const decision = await resolvePrivateAutoDecision(
    runtime,
    profile,
    ctx,
    rootConversationId,
    callId,
    toolKey,
    hosts,
    given,
  );
  if (decision === null) return;
  try {
    await runtime.deps.approvals.decidePrivateAskAutomatically(ctx.orgId, ask.id, decision);
  } catch (err) {
    // The person still has the ask: an automatic decision that could not be written asks them.
    runtime.deps.log.warn("private address ask not decided automatically; asking the person", {
      conversationId: ctx.conversationId,
      callId,
      err,
    });
  }
}

async function resolvePrivateAutoDecision(
  runtime: Pick<PipelineRuntime, "toolReview">,
  profile: string | undefined,
  ctx: ToolStepContext,
  rootConversationId: string,
  callId: string,
  toolKey: string,
  hosts: string[],
  given: { command?: unknown; description?: unknown },
): Promise<{ approve: boolean; source: "review-model" | "full-access"; reason: string } | null> {
  if (profile === "full-access") {
    return { approve: true, source: "full-access", reason: TOOL_AUTO_REASON };
  }
  if (profile !== "approve-for-me" || !runtime.toolReview) return null;
  const parent = ctx.parent;
  const verdict = await runtime.toolReview.review({
    orgId: ctx.orgId,
    rootConversationId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    step: ctx.step,
    callId,
    accountId: ctx.accountId,
    signal: ctx.signal,
    toolKey,
    title: "Reach a private network address",
    summary: {
      zh: `允许在这台设备上访问内网地址 ${hosts.join(", ")}`,
      en: `Allow reaching the private address ${hosts.join(", ")} on this device`,
    },
    input: {
      command: typeof given.command === "string" ? given.command : "",
      hosts,
    },
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        hosts: { type: "array", items: { type: "string" } },
      },
    },
    ...(parent !== undefined && {
      parentRunId: parent.runId,
      ...(parent.budgetRunId !== undefined && { budgetRunId: parent.budgetRunId }),
    }),
    hookFacts: {
      accountId: ctx.accountId,
      agentId: ctx.agentId,
      agentVersion: ctx.agentVersion,
      conversationKind: ctx.conversationKind,
      parent:
        parent === undefined
          ? undefined
          : {
              conversationId: parent.conversationId,
              runId: parent.runId,
              callId: parent.callId,
            },
    },
  });
  if (verdict.decision === "ask") return null;
  return {
    approve: verdict.decision === "allow",
    source: "review-model",
    reason: verdict.reason,
  };
}

async function spillKeptForNetworkAsk(
  runtime: Pick<PipelineRuntime, "deps" | "config">,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  result: NetworkAskDetail["result"] & {
    text: string;
    review?: ReviewRecord;
    denialHint?: DenialHint;
  },
  addressNote: ReturnType<typeof planNetworkAsk>["addressNote"],
  planNotes: readonly string[],
): Promise<NetworkAskDetail["result"]> {
  let { content, outputId } = result;
  if (Buffer.byteLength(content, "utf8") > NETWORK_ASK_KEPT_MAX_BYTES && outputId === undefined) {
    // Output under the spill threshold but over what an ask keeps: archive it after all.
    const spilled = await spillIfLarge(
      result.text,
      { spillChars: 0, previewChars: runtime.config.get().tools.outputPreviewChars },
      (c) =>
        runtime.deps.outputs.save({
          orgId: ctx.orgId,
          conversationId: ctx.conversationId,
          callId,
          ...(toolKey === "Bash" && { bashRunId: ctx.runId }),
          content: c,
        }),
    );
    content = spilled.content;
    outputId = spilled.outputId;
  }
  const { text: _text, denialHint, ...rest } = result;
  return {
    ...rest,
    content: withNetworkNotes(
      clipKept(content) + denialHintFor(denialHint, addressNote),
      planNotes,
    ),
    ...(outputId !== undefined && { outputId }),
  };
}

function resolveSandboxAskTerms(
  sandbox:
    | Awaited<
        ReturnType<
          NonNullable<NonNullable<PipelineRuntime["deps"]["network"]>["sandbox"]>["hostRefusal"]
        >
      >
    | undefined,
  service: { name: string; attempt: number; url: string | null } | undefined,
  escalation: "available" | "escalated" | undefined,
) {
  if (sandbox === undefined) return {};
  if (service !== undefined) return serviceAskTerms(sandbox);
  return {
    ...deviceAskTerms(sandbox),
    // The hint follows admission's verdict for this call (never a recomputation), and
    // only the open network makes a private address the one thing escalation adds.
    escalation: addressEscalationHint(escalation, sandbox.box.networkMode),
  };
}

function buildNetworkAskDetail(
  reportDeviceId: string,
  askHosts: ReturnType<typeof planNetworkAsk>["ask"],
  appliesAt: (typeof PRIVATE_ASK_OFFER)["appliesAt"],
  kept: NetworkAskDetail["result"],
  given: { command?: unknown; description?: unknown },
  service: { name: string; attempt: number; url: string | null } | undefined,
): Parameters<PipelineRuntime["deps"]["approvals"]["requestNetwork"]>[0]["detail"] {
  if (service === undefined) {
    return {
      kind: "command",
      class: "private",
      deviceId: reportDeviceId,
      hosts: askHosts,
      command: typeof given.command === "string" ? clipText(given.command, 2000) : "",
      description: typeof given.description === "string" ? given.description : null,
      appliesAt,
      result: kept,
    };
  }
  return {
    kind: "service",
    class: "private",
    deviceId: reportDeviceId,
    service: service.name,
    url: service.url,
    hosts: askHosts.map((h) => h.host),
    attempt: service.attempt,
    appliesAt,
    result: kept,
  };
}

async function buildNetworkAskPlan(
  runtime: NetworkRuntime,
  ctx: ToolStepContext,
  report: { deviceId: string; blocked: ReportedHost[] },
  hosts: ReturnType<typeof blockedEventHosts>,
  network: NonNullable<PipelineRuntime["deps"]["network"]>,
  escalation: "available" | "escalated" | undefined,
  escalationRefusal: string | undefined,
  service: { name: string; attempt: number; url: string | null } | undefined,
  privateCommand: boolean,
  failPrivate: boolean,
) {
  const run = hosts.some((h) => h.layer === "device" || h.layer === "private")
    ? await network.grants.runState(ctx.runId, report.deviceId)
    : null;
  // Private and Browser approvals are independent of public coverage.
  const sandbox = await network.sandbox?.hostRefusal({
    orgId: ctx.orgId,
    deviceId: report.deviceId,
  });
  const taskDelegation =
    failPrivate && ctx.unattended
      ? await liveDelegation(runtime.deps.db, {
          orgId: ctx.orgId,
          accountId: ctx.accountId,
          deviceId: report.deviceId,
          taskId: ctx.unattended.taskId,
        })
      : undefined;
  const remembered = privateCommand
    ? await rememberedPrivateHosts(runtime, ctx.orgId, report.deviceId)
    : undefined;
  const sandboxTerms = resolveSandboxAskTerms(sandbox, service, escalation);
  const plan = planNetworkAsk(hosts, run, {
    unattended: ctx.unattended,
    taskCoversPrivateHost: (host) =>
      coversExpansion(taskDelegation, false, { writeDirectories: [], hosts: [host] }),
    ...(remembered && { privateHostsFull: remembered.size >= OPERATION_RULES_MAX_PRIVATE_HOSTS }),
    ...sandboxTerms,
    ...(service === undefined && escalationRefusal !== undefined && { escalationRefusal }),
  });
  // A sandbox can block a host despite its saved approval. Preserve the normal ask.
  for (const { host, layer } of hosts) {
    if (layer === "private" && remembered?.has(canonicalHost(host))) {
      plan.notes.push(
        `[network] This computer blocked remembered private host ${host}. Ask the user to remove and re-approve it on the device page.`,
      );
    }
  }
  if (ctx.unattended != null) {
    for (const key of plan.missingGrants) {
      await runtime.recordMissingGrant(ctx.unattended.taskRunId, key);
    }
  }
  return plan;
}

async function submitNetworkAsk(
  runtime: NetworkRuntime,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  input: unknown,
  report: { deviceId: string; blocked: ReportedHost[] },
  event: AppendEvent,
  plan: ReturnType<typeof planNetworkAsk>,
  offer: typeof PRIVATE_ASK_OFFER,
  ownerAccountId: string,
  kept: NetworkAskDetail["result"],
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
  isError: boolean,
  service: { name: string; attempt: number; url: string | null } | undefined,
  failPrivate: boolean,
): Promise<NetworkBlockedOutcome> {
  // The command ran: write display-only events (`device_code`, `network_blocked`) and `tool.called`
  // now, and the result once the ask settles.
  const written = await runtime.writeResultIn(
    ctx,
    callId,
    toolKey,
    { isError },
    [...pre, event],
    callAudit,
    [],
  );
  await runtime.deps.eventLog.notify(ctx.conversationId, Math.max(...written.map((e) => e.seq)));
  const given = (input ?? {}) as { command?: unknown; description?: unknown };
  let ask: ApprovalRecord;
  try {
    ask = await runtime.deps.approvals.requestNetwork({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step: ctx.step,
      callId,
      requestedFor: ownerAccountId,
      toolKey,
      detail: buildNetworkAskDetail(
        report.deviceId,
        plan.ask,
        offer.appliesAt,
        kept,
        given,
        service,
      ),
      scopes: offer.scopes,
      ...(failPrivate && { requireTaskGrant: true }),
    });
  } catch (error) {
    // The delegation may be revoked between planning and the transaction.
    if (
      failPrivate &&
      ctx.unattended &&
      error instanceof ApiError &&
      error.code === "delegation_required"
    ) {
      const refused = plan.ask.map((h) => h.host);
      for (const host of refused) {
        await runtime.recordMissingGrant(ctx.unattended.taskRunId, networkGrantKey(host));
      }
      return {
        kind: "write",
        event,
        notes: [...plan.notes, unattendedNetworkNote(refused)],
        addressNote: plan.addressNote,
      };
    }
    throw error;
  }
  if (!service && !ctx.unattended && ask.status === "pending") {
    await decidePrivateAskAutomatically(runtime, ctx, callId, toolKey, ask, given);
  }
  return { kind: "wait", wait: approvalWait(ask), content: kept.content };
}

/**
 * A foreground command's refused network hosts (network ask-to-allow spec §6.2, §6.8, §8.3):
 * the `network_blocked` event, the missing grants of an unattended run, and either notes for the
 * result written now, or (device-layer hosts worth asking) `network_blocked` and the call's
 * `tool.called` audit written now, the result kept in a network ask to the device's owner and
 * the run's wait.
 */
export async function handleNetworkBlocked(
  runtime: NetworkRuntime,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  input: unknown,
  report: { deviceId: string; blocked: ReportedHost[] },
  pre: readonly AppendEvent[],
  callAudit: CallAudit,
  result: NetworkAskDetail["result"] & {
    text: string;
    review?: ReviewRecord;
    denialHint?: DenialHint;
  },
  escalation?: "available" | "escalated",
  escalationRefusal?: string,
  service?: { name: string; attempt: number; url: string | null },
  planOnly?: true,
): Promise<NetworkBlockedOutcome> {
  const hosts = blockedEventHosts(report.blocked);
  if (hosts.length === 0) return { kind: "write", event: null, notes: [] };
  const event: AppendEvent = {
    type: "network_blocked",
    runId: ctx.runId,
    idemKey: networkBlockedIdemKey(ctx.runId, callId),
    payload: { step: ctx.step, callId, hosts },
  };
  const network = runtime.deps.network;
  if (network === undefined) return { kind: "write", event, notes: [] };

  const privateCommand = hosts.some((h) => h.layer === "private");
  if (privateCommand && service && ctx.unattended) {
    return { kind: "write", event, notes: [unattendedNetworkNote(hosts.map((h) => h.host))] };
  }
  const failPrivate = privateCommand && unattendedFails(ctx.unattended);
  const plan = await buildNetworkAskPlan(
    runtime,
    ctx,
    report,
    hosts,
    network,
    escalation,
    escalationRefusal,
    service,
    privateCommand,
    failPrivate,
  );
  const { offer, addressNote } = plan;
  if (plan.ask.length === 0 || offer !== PRIVATE_ASK_OFFER) {
    return { kind: "write", event, notes: plan.notes, addressNote };
  }
  // Plan-only pass or one-ask-per-call cap for service calls: keep notes without opening a second ask.
  if (
    planOnly === true ||
    (service !== undefined &&
      (await runtime.deps.approvals.networkForCall(ctx.runId, callId)) !== null)
  ) {
    return {
      kind: "write",
      event,
      notes: [...plan.notes, serviceAskedNote(plan.ask.map((h) => h.host))],
      addressNote,
    };
  }
  // The device's owner is the only person who may decide (spec §5.2).
  const owner = await runtime.deps.db
    .selectFrom("devices")
    .select("owner_account_id")
    .where("id", "=", report.deviceId)
    .where("org_id", "=", ctx.orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (owner === undefined) return { kind: "write", event, notes: plan.notes, addressNote };

  const kept = await spillKeptForNetworkAsk(
    runtime,
    ctx,
    callId,
    toolKey,
    result,
    addressNote,
    plan.notes,
  );
  return submitNetworkAsk(
    runtime,
    ctx,
    callId,
    toolKey,
    input,
    report,
    event,
    plan,
    offer,
    owner.owner_account_id,
    kept,
    pre,
    callAudit,
    result.isError,
    service,
    failPrivate,
  );
}
