import { listModels } from "../agents";
import { ApiClientError } from "../api";
import { getApproval } from "../approvals";
import {
  getConnector,
  getMyToolPolicies,
  listConnectorKinds,
  listConnectorPrompts,
  listConnectorResources,
  listConnectors,
  listMentionableConnectors,
} from "../connectors";
import { getQuestion } from "../questions";
import { projectBindingKey } from "../sha256";
import { listInvocableSkills } from "../skills";
import { listUiContributions } from "../ui";
import { getUploadLimits } from "../uploads";
import { defineQuery } from "./define";
import { keys } from "./keys";

/**
 * Org-level and shared queries used by the conversation page (models, connectors, contributions,
 * limits, skills, approvals, questions).
 */

/**
 * The agent's invocable skills for the composer's `/` menu, with the conversation's trial drafts
 * when `conversationId` is the caller's own. A conversation the caller cannot read lists without it.
 */
export const invocableSkillsQuery = (
  orgId: string,
  agentId: string,
  conversationId?: string,
  /** A new conversation's picked device project: its skills as last read (no conversation yet). */
  project?: { deviceId: string; name: string; path: string },
) => {
  const pick =
    conversationId === undefined && project
      ? {
          deviceId: project.deviceId,
          name: project.name,
          binding: projectBindingKey(project.deviceId, project.name, project.path),
        }
      : undefined;
  return defineQuery({
    key: keys.org(orgId).invocableSkills(agentId, conversationId ?? null, pick),
    fn: () =>
      listInvocableSkills(orgId, agentId, conversationId, pick)
        .catch((e: unknown) => {
          if (
            conversationId !== undefined &&
            e instanceof ApiClientError &&
            e.code === "conversation.not_found"
          )
            return listInvocableSkills(orgId, agentId);
          throw e;
        })
        .then((r) => r.skills),
    freshness: "orgConfig",
  });
};

/** The extensions' UI contributions of every org-reachable slot (`useSlotContributions` filters). */
export const contributionsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).contributions(),
    fn: () => listUiContributions(orgId).then((r) => r.items),
    freshness: "orgConfig",
  });

/** The org's connectors (`{ connectors }`, as the kernel answers). */
export const connectorsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).connectors(),
    fn: () => listConnectors(orgId),
    // live like the inbox: other people's requests and switches change its request fields
    freshness: "live",
  });

/** The connector kinds the org can create connectors of (`{ kinds }`; org admins). */
export const connectorKindsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).connectorKinds(),
    fn: () => listConnectorKinds(orgId),
    freshness: "orgConfig",
  });

/** The attachment limits the composer checks files against. */
export const attachmentLimitsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).attachmentLimits(),
    fn: () => getUploadLimits(orgId),
    freshness: "orgConfig",
  });

/**
 * The org's chat models by provider (`{ providers }`, as the kernel answers): what an agent, a
 * conversation or a template can run, so every picker reads this one.
 */
export const modelsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).models("chat"),
    fn: () => listModels(orgId, "chat"),
    // live like the inbox: other people's requests and switches change its request fields
    freshness: "live",
  });

/** The org's enabled models of every kind (the purposes pick by the purpose's kind). */
export const allModelsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).models("all"),
    fn: () => listModels(orgId),
    // live like the inbox: other people's requests and switches change its request fields
    freshness: "live",
  });

/** One approval as its approver reads it (a viewer who may not decide gets a 404). */
export const approvalQuery = (orgId: string, approvalId: string) =>
  defineQuery({
    key: keys.org(orgId).approval(approvalId),
    fn: () => getApproval(orgId, approvalId).then((r) => r.approval),
    freshness: "live",
  });

/** One question (a sub-agent's, which the parent's log names only by id). */
export const questionQuery = (orgId: string, questionId: string) =>
  defineQuery({
    key: keys.org(orgId).question(questionId),
    fn: () => getQuestion(orgId, questionId).then((r) => r.question),
    freshness: "live",
  });

/** One connector's detail (its auth decides how Connect starts). */
export const connectorQuery = (orgId: string, connectorId: string) =>
  defineQuery({
    key: keys.org(orgId).connector(connectorId),
    fn: () => getConnector(orgId, connectorId).then((r) => r.connector),
    freshness: "orgConfig",
  });

/** The viewer's own tool policies for their connection of one connector (the card's Permissions). */
export const myToolPoliciesQuery = (orgId: string, connectorId: string) =>
  defineQuery({
    key: keys.org(orgId).connectorMyPolicies(connectorId),
    fn: () => getMyToolPolicies(orgId, connectorId),
    freshness: "mine",
  });

/** The connectors' prompts for the composer's `/` menu. */
export const connectorPromptsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).connectorPrompts(),
    fn: () => listConnectorPrompts(orgId),
    freshness: "orgConfig",
  });

/** One connector's resources for the `@` menu's second level, searched on the kernel by `query`. */
export const connectorResourcesQuery = (orgId: string, connectorId: string, query: string) =>
  defineQuery({
    key: keys.org(orgId).connectorResources(connectorId, query),
    fn: () => listConnectorResources(orgId, connectorId, query),
    freshness: "orgConfig",
  });

/**
 * The connectors the `@` menu offers for `agentId` (composer inline tokens spec §4): read once per
 * agent and filtered in the browser as the query changes.
 */
export const mentionableConnectorsQuery = (orgId: string, agentId: string) =>
  defineQuery({
    key: keys.org(orgId).mentionableConnectors(agentId),
    fn: () => listMentionableConnectors(orgId, agentId).then((r) => r.connectors),
    freshness: "orgConfig",
  });
