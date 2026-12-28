import { BROWSER_FULL_ACCESS_KEY } from "../../client/browser-kill.js";
import { ApiError } from "../../errors.js";
import { NEEDS_CONFIG_REASON } from "../../extensions/effective-config.js";
import type { LoadedUiContribution } from "../../extensions/host.js";
import { canUseSlot, UUID_RE } from "../registry.js";
import { platformEntry } from "./helpers.js";
import {
  notFound,
  type ResolvedArgs,
  type UiOrgTarget,
  type UiPlatformTarget,
  type UiTarget,
  type UiViewsDeps,
} from "./types.js";

export type UiResolveNeed = "render" | "action" | "query" | "embed";

/**
 * The browser kill switch (plan task 1.5b, `client/browser-kill.ts`): a component's view, action
 * and query calls are its client code's kernel bridge, refused once the code lost browser full
 * access.
 */
export async function bridgeAllows(deps: UiViewsDeps, t: UiTarget): Promise<boolean> {
  const host = deps.host;
  if (t.clientBuild === undefined) {
    return host.checkRevisionKey(t.plugin, BROWSER_FULL_ACCESS_KEY);
  }
  const serving = host.current(t.plugin)?.sha256 ?? undefined;
  if (!(await host.checkRevisionKey(t.plugin, BROWSER_FULL_ACCESS_KEY, serving))) return false;
  return t.clientBuild === serving || !(await deps.buildKilled(t.plugin, t.clientBuild));
}

/**
 * The platform gate (UI slots spec §7): the contribution is a `platform.page` of a running
 * extension (no org enablement applies), given the platform's deployment config.
 */
export function platformArgs(
  deps: UiViewsDeps,
  t: UiPlatformTarget,
  entry: LoadedUiContribution,
): ResolvedArgs {
  const effective = deps.effective.platform(t.plugin);
  // `platform()` fails only when the extension is not running here: not found
  if (!effective.ok) throw notFound();
  return {
    scope: "platform",
    accountId: t.accountId,
    role: "superAdmin",
    slot: entry.slot.id,
    locale: t.locale,
    config: effective.config,
  };
}

function findContributionEntry(
  deps: UiViewsDeps,
  t: UiTarget,
  need: UiResolveNeed,
): LoadedUiContribution | undefined {
  return deps.host.uiContributions().find((c) => {
    if (c.plugin !== t.plugin || c.contribution.id !== t.id) return false;
    if (need === "embed") return c.contribution.kind === "embed";
    // a view, or a component's server view or query (served like a view of its slot)
    return (
      (c.contribution.kind === "view" || c.contribution.kind === "component") &&
      c[need] !== undefined
    );
  });
}

async function resolveAgentScope(
  deps: UiViewsDeps,
  t: UiOrgTarget,
  entry: LoadedUiContribution,
  base: Extract<ResolvedArgs, { scope: Exclude<ResolvedArgs["scope"], "platform"> }>,
  what: "embed" | "view",
): Promise<{ entry: LoadedUiContribution; args: ResolvedArgs }> {
  if (t.conversationId !== undefined) {
    throw new ApiError("validation_failed", `conversationId is not allowed for an agent ${what}`);
  }
  const agentId = t.agentId;
  if (agentId === undefined) {
    throw new ApiError("validation_failed", `agentId is required for an agent ${what}`);
  }
  if (!UUID_RE.test(agentId) || !(await deps.canReadAgent(t.orgId, agentId, t.accountId))) {
    throw notFound();
  }
  return { entry, args: { ...base, agentId } };
}

async function verifyRecordedCard(
  deps: UiViewsDeps,
  conversationId: string,
  entry: LoadedUiContribution,
  t: UiOrgTarget,
): Promise<void> {
  if (t.card === undefined) return;
  // args.card is attested: an inline view, and a tool_result of this conversation recorded this
  // very card (plugin, the requested id, key); else it is not found
  const recorded =
    entry.slot.id === "conversation.tool-result.card" && deps.recordedCard !== undefined
      ? await deps.recordedCard(conversationId, t.card.callId)
      : null;
  if (
    recorded === null ||
    recorded.plugin !== t.plugin ||
    recorded.view !== t.id ||
    recorded.key !== t.card.key
  ) {
    throw notFound();
  }
}

async function resolveConversationScope(
  deps: UiViewsDeps,
  t: UiOrgTarget,
  entry: LoadedUiContribution,
  base: Extract<ResolvedArgs, { scope: Exclude<ResolvedArgs["scope"], "platform"> }>,
  what: "embed" | "view",
  need: UiResolveNeed,
): Promise<{ entry: LoadedUiContribution; args: ResolvedArgs }> {
  const conversationId = t.conversationId;
  if (conversationId === undefined) {
    throw new ApiError(
      "validation_failed",
      `conversationId is required for a conversation ${what}`,
    );
  }
  if (
    !UUID_RE.test(conversationId) ||
    !(await deps.canAccessConversation(t.orgId, conversationId, t.accountId))
  ) {
    throw notFound();
  }
  // an action is a person's write: a sub-agent's conversation takes none (views still render)
  if (need === "action") await deps.checkWritable?.(t.orgId, conversationId, t.accountId);
  await verifyRecordedCard(deps, conversationId, entry, t);
  return {
    entry,
    args: {
      ...base,
      conversationId,
      ...(t.item !== undefined && { item: t.item }),
      ...(t.card !== undefined && { card: t.card }),
    },
  };
}

/**
 * The single access gate of the org and platform UI routes (UI slots spec §7).
 */
export async function resolveUiTarget(
  deps: UiViewsDeps,
  t: UiTarget,
  need: UiResolveNeed,
  checkBridge: (target: UiTarget) => Promise<boolean>,
  buildPlatformArgs: (target: UiPlatformTarget, entry: LoadedUiContribution) => ResolvedArgs,
): Promise<{ entry: LoadedUiContribution; args: ResolvedArgs }> {
  const entry = findContributionEntry(deps, t, need);
  if (entry?.contribution.kind === "component" && !(await checkBridge(t))) {
    throw notFound();
  }
  if (t.scope === "platform") {
    const found = platformEntry(entry);
    return { entry: found, args: buildPlatformArgs(t, found) };
  }
  if (!entry || entry.slot.scope === "platform" || !canUseSlot(entry.slot, t.role)) {
    throw notFound();
  }
  if (!(await deps.enabledPlugins(t.orgId)).has(t.plugin)) throw notFound();
  // spec A §6: the extension is not called for an org whose effective config is not valid
  const effective = await deps.effective.get(t.orgId, t.plugin);
  if (!effective.ok) {
    throw new ApiError("extension.needs_config", `Extension ${t.plugin} ${NEEDS_CONFIG_REASON}`);
  }
  const scope = entry.slot.scope;
  const base = {
    orgId: t.orgId,
    accountId: t.accountId,
    role: t.role,
    slot: entry.slot.id,
    scope,
    locale: t.locale,
    config: effective.config,
  };
  const what = need === "embed" ? "embed" : "view";
  const conversational = scope === "conversation" || scope === "file";
  if (!conversational && (t.item !== undefined || t.card !== undefined)) {
    throw new ApiError("validation_failed", "item and callId are for conversation views");
  }
  if (scope !== "agent" && t.agentId !== undefined) {
    throw new ApiError("validation_failed", `agentId is only allowed for an agent ${what}`);
  }
  if (scope === "agent") return resolveAgentScope(deps, t, entry, base, what);
  if (!conversational) {
    if (t.conversationId !== undefined) {
      throw new ApiError(
        "validation_failed",
        `conversationId is not allowed for an organization page ${what}`,
      );
    }
    return { entry, args: base };
  }
  return resolveConversationScope(deps, t, entry, base, what, need);
}
