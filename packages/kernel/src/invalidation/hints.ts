import { z } from "zod";
import { ORG_ROLES, type OrgRole, roleAtLeast } from "../orgs/roles.js";

/**
 * Account invalidation hints (account invalidation stream spec §3): a content-free "refetch now"
 * nudge. A hint is its kind only: no ids, counts, names or org ids, so it can reveal nothing about
 * an entry or another org. Account topics reach every org stream of the same account.
 * Each stream refreshes its own org.
 * Extra fields are rejected when the kernel publishes and when a frame is parsed.
 */
export const HINT_KINDS = [
  "inbox",
  "requests",
  "capabilities",
  "platform-inbox",
  "conversation-state",
  "conversation-read",
] as const;
export type HintKind = (typeof HINT_KINDS)[number];

export const Hint = z.strictObject({ kind: z.enum(HINT_KINDS) });
export type Hint = z.infer<typeof Hint>;

/** The hint `value` is, or undefined when it is anything else (an extra field, a wrong kind). */
export function parseHint(value: unknown): Hint | undefined {
  const r = Hint.safeParse(value);
  return r.success ? { kind: r.data.kind } : undefined;
}

/** The roles that have a role topic: guests have none (spec §3). */
export const TOPIC_ROLES = ["member", "admin", "owner"] as const satisfies readonly OrgRole[];
export type TopicRole = (typeof TOPIC_ROLES)[number];

/** A topic of the account invalidation stream, as built by the builders below. */
export type InvalidationTopic = string & { readonly __invalidationTopic: unique symbol };

/**
 * Ids that go into a topic name: kernel-generated ids, never containing the `.` that separates
 * topic segments, so one id cannot spell another topic.
 */
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function assertId(what: string, id: string): void {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new Error(`invalid ${what} for a topic`);
}

/** The topic of one account's streams: every org stream of that account listens to it. */
export function acctTopic(accountId: string): InvalidationTopic {
  assertId("account id", accountId);
  return `acct.${accountId}` as InvalidationTopic;
}

/** Conversation state and read positions are private to one account. */
export function allowsHint(topic: InvalidationTopic, hint: Hint): boolean {
  if (hint.kind !== "conversation-state" && hint.kind !== "conversation-read") return true;
  return topic.startsWith("acct.") && ID_RE.test(topic.slice("acct.".length));
}

/**
 * The topic of the members of `orgId` at or above `role`: a stream subscribes to every role topic
 * at or below its member's role, so a writer publishes once per role value.
 */
export function orgRoleTopic(orgId: string, role: TopicRole): InvalidationTopic {
  assertId("org id", orgId);
  if (!(TOPIC_ROLES as readonly string[]).includes(role)) throw new Error("invalid topic role");
  return `org-role.${orgId}.${role}` as InvalidationTopic;
}

/** The topic of committed org intent changes (capabilities): every member stream (not guests). */
export function orgCapsTopic(orgId: string): InvalidationTopic {
  assertId("org id", orgId);
  return `org-caps.${orgId}` as InvalidationTopic;
}

/** The topic of super admin streams. */
export const PLATFORM_ADMINS_TOPIC = "platform-admins" as InvalidationTopic;

/**
 * The topic of deployment-wide capability changes with no affected-org set (a platform model
 * disable, a platform skill or agent template scope change, a platform extension switch): every
 * member-and-up stream of every org listens, as to its org's caps topic; guests do not.
 */
export const PLATFORM_CAPS_TOPIC = "platform-caps" as InvalidationTopic;

/** The role topics a member with `role` listens to: every one at or below it (guest: none). */
export function roleTopicRoles(role: OrgRole): TopicRole[] {
  return TOPIC_ROLES.filter((r) => roleAtLeast(role, r));
}

/**
 * The identity a stream's topics come from, all of it verified by the kernel: the principal's
 * account id, its membership role in the stream's org (read from PG after the org guard) and its
 * super admin flag. Nothing from the request (query, headers, body, `Last-Event-ID`) goes here.
 */
export interface StreamIdentity {
  accountId: string;
  orgId: string;
  role: OrgRole;
  superAdmin: boolean;
}

/** The topics a stream of `id` subscribes to (spec §5 "Subscriptions"). */
export function streamTopics(id: StreamIdentity): InvalidationTopic[] {
  if (!(ORG_ROLES as readonly string[]).includes(id.role)) throw new Error("invalid org role");
  const topics = [acctTopic(id.accountId)];
  for (const r of roleTopicRoles(id.role)) topics.push(orgRoleTopic(id.orgId, r));
  if (roleAtLeast(id.role, "member")) topics.push(orgCapsTopic(id.orgId), PLATFORM_CAPS_TOPIC);
  if (id.superAdmin) topics.push(PLATFORM_ADMINS_TOPIC);
  return topics;
}

/** The SSE frame of a hint: `event: hint`, data the hint's JSON (its kind only). */
export const hintFrame = (h: Hint): string =>
  `event: hint\ndata: ${JSON.stringify({ kind: h.kind })}\n\n`;
