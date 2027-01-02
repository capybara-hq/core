import type {
  AutomationTemplate,
  CacheWriteByTtl,
  ConversationSource,
  ExternalConversationState,
  FileSystemHandle,
  GitHostEntry,
  OperationRules,
  ParsedTheme,
  PermissionProfile,
  SandboxHandle,
  SandboxRoots,
  SiteAccessAction,
  SkillInvocation,
  TriggerFactValue,
  TriggerSubject,
} from "@capybara-hq/plugin-sdk";
import type { ColumnType, Generated, Kysely } from "kysely";
import type { ModelRef } from "../agents/definition.js";
import type {
  AutomationChat,
  AutomationEventMarker,
  AutomationMode,
  AutomationOrigin,
  AutomationPauseReason,
  AutomationPrincipal,
  AutomationStatus,
  AutomationTemplateRef,
  AutomationTrigger,
  AutomationUnattendedAsk,
  ScheduleMarker,
  TaskRunSkipReason,
  TaskRunStatus,
} from "../automations/types.js";
import type { BrowserKillExposure } from "../client/kill-exposure.js";
import type { BrowserKillEvidence } from "../client/kill-snapshot.js";
import type { AccountAvatar } from "../identity/account-avatar.js";
import type { BuildStep, E2bBuildFailure, E2bBuildPhase } from "../sandbox/e2b-template/types.js";
import type { StartingExecutionGrants } from "../sandbox/operation-authority-types.js";
import type { AuthorityEpochVector } from "../sandbox/permission-authority-epochs.js";
import type {
  PermissionEscalation,
  PermissionExpansion,
  PermissionGrantSource,
  PermissionScopeKind,
} from "../sandbox/permission-call-types.js";
import type { PermissionConfigProjection } from "../sandbox/permission-config-publication.js";

import type { ConsumedEvents, DirectorySyncCountsJson, GuideAckJson } from "./connection-types.js";
import type { ExternalRef, LocalTitleCandidate } from "./external-conversation-types.js";

export type { ConsumedEvents, DirectorySyncCountsJson, GuideAckJson } from "./connection-types.js";
export type { ExternalRef, LocalTitleCandidate } from "./external-conversation-types.js";

/** 带默认值的时间戳列：插入可省略，读出为 Date。 */
type Ts = ColumnType<Date, Date | string | undefined, Date | string>;
type TsNullable = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
/** jsonb 列：写入时传 JSON 字符串，读出为已解析对象。 */
type Json<T = Record<string, unknown>> = ColumnType<T, string | undefined, string>;

/** Durable operation admission and outcomes; retained independently of conversation deletion. */
export interface PermissionCallGrantsTable {
  id: string;
  org_id: string;
  root_conversation_id: string;
  conversation_id: string;
  device_id: string;
  account_id: string;
  run_id: string;
  call_id: string;
  tool_key: string;
  spec_hash: string;
  call_input_hash: string;
  resolved_input_hash: string;
  profile: PermissionProfile;
  profile_revision: number;
  scope_revision: string;
  authority_revision: string;
  binding_hash: string;
  expansion: Json<PermissionExpansion>;
  expansion_hash: string;
  candidate_hash: string;
  target_path: string | null;
  scope_kind: PermissionScopeKind;
  /** A per-call sandbox escalation's justification (`scope_kind = 'sandbox-escalation'` only). */
  escalation: ColumnType<PermissionEscalation | null, string | null | undefined, string | null>;
  source: PermissionGrantSource;
  approval_id: string | null;
  review_event_seq: number | null;
  decided_by: string | null;
  created_at: Ts;
}

export interface BackgroundExecution {
  instanceId: string;
  tag: string;
  startedAt: string | null;
}

export interface SandboxOperationIntentsTable {
  legacy: Generated<boolean>;
  legacy_method: Generated<string | null>;
  owner_acknowledged_uncertain: Generated<boolean>;
  tag: string;
  rules: Json<OperationRules>;
  operation_id: string;
  org_id: string;
  account_id: string;
  device_id: string;
  root_conversation_id: string | null;
  conversation_id: string | null;
  run_id: string | null;
  call_id: string | null;
  ordinal: number;
  method: "exec" | "background" | "writeFile" | null;
  input_hash: string;
  granted_hosts: Json<string[]>;
  input: Json<unknown>;
  epochs: Json<AuthorityEpochVector>;
  provider: string;
  provider_version: string;
  instance_id: string | null;
  instance_created_at: Date | null;
  instance_machine_id: NullableText;
  instance_handle: ColumnType<SandboxHandle | null, string | null | undefined, string | null>;
  deadline: Date;
  retain_until: Date;
  state: Generated<
    | "pending"
    | "admitted"
    | "dispatching"
    | "started-or-unknown"
    | "background-running"
    | "completed"
    | "revoked"
  >;
  /** 0152: the exact typed start result of an acknowledged backgroundStart. */
  execution_ref: ColumnType<BackgroundExecution | null, string | null | undefined, string | null>;
  execution_id: string;
  holder_token: Generated<string>;
  result: Json<unknown>;
  reconcile_attempt: Generated<number>;
  revoke_attempt: Generated<number>;
  outcome_unknown: Generated<boolean>;
  revoke_acknowledged: Generated<boolean>;
  created_at: Ts;
  updated_at: Ts;
}

export interface AccountsTable {
  erasure_requested: Generated<boolean>;
  id: string;
  display_name: string;
  email: string | null;
  email_verified: Generated<boolean>;
  status: Generated<"active" | "disabled">;
  is_super_admin: Generated<boolean>;
  created_at: Ts;
  updated_at: Ts;
  /** 0064: the org the account last chose as current; a new session starts in it. */
  last_org_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0091: the person's time zone (IANA); null follows the browser (run context spec §3.4). */
  time_zone: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0090: the account must set its own password first (a generated initial password). */
  must_change_password: Generated<boolean>;
  /** 0093: the person's theme id across all their orgs; null follows the org (themes spec §7). */
  theme: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0169: the person's own avatar; null shows the SSO avatar or the initial (account profile §5.1). */
  avatar: ColumnType<AccountAvatar | null, string | null | undefined, string | null>;
  /** 0195: the person's idle compaction opt-out; null follows the org (idle compaction spec §6.3). */
  idle_compaction: ColumnType<"off" | null, "off" | null | undefined, "off" | null>;
  /**
   * 0249: account-scoped embed cutoff, stored at database precision. Verification rounds it down
   * to the signed issue second and refuses tokens from earlier seconds.
   */
  credentials_not_before: NullableTs;
}

/** 0169: an account's avatar uploads (bytes in the object store under `deployment/account-avatars/`). */
export interface AccountAvatarUploadsTable {
  id: string;
  account_id: string;
  storage_key: string;
  content_type: string;
  size: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  status: Generated<"pending" | "ready">;
  /** Null once bound to the account; an unbound upload expires and is swept. */
  expires_at: TsNullable;
  created_at: Ts;
}

/**
 * 0090: a generated initial password sealed for the person who approved the account's creation,
 * read once on the web (Platform tool spec §14.5 item 2).
 */
export interface AccountInitialPasswordsTable {
  account_id: string;
  recipient_account_id: string;
  conversation_id: string;
  run_id: string;
  call_id: string;
  master_key_id: string;
  ciphertext: Buffer;
  expires_at: Date | string;
  created_at: Ts;
}

/** A person's sealed card values for one approval (migration 0169). */
export interface PlatformSealedInputsTable {
  approval_id: string;
  recipient_account_id: string;
  conversation_id: string;
  run_id: string;
  call_id: string;
  /** The sorted field paths; part of the AAD. */
  paths: string[];
  master_key_id: string;
  ciphertext: Buffer;
  expires_at: Date | string;
  created_at: Ts;
}

/**
 * A value a Platform call made for the person who approved it, read once on the web (migration
 * 0170; first kind: an invitation link).
 */
export interface PlatformSealedRevealsTable {
  /** The subject the value belongs to (the invitation id); part of the AAD. */
  id: string;
  kind: "invitation_link";
  org_id: string;
  recipient_account_id: string;
  conversation_id: string;
  run_id: string;
  call_id: string;
  master_key_id: string;
  ciphertext: Buffer;
  expires_at: Date | string;
  created_at: Ts;
}

/** A person's mobile app push registration (migration 0172); the token is sealed. */
export interface PushRegistrationsTable {
  id: string;
  account_id: string;
  /** The session that posted it; revoking that session deletes the registration. */
  session_id: string | null;
  platform: "ios" | "android";
  app_id: string;
  /** The push-provider extension (plugin name) the registration is delivered through. */
  provider: string;
  /** sha256 hex of the token, unique per (provider, app_id). */
  token_hash: string;
  master_key_id: string;
  /** AES-256-GCM with the master keyring, AAD `pushTokenAad(id)`. */
  token_ciphertext: Buffer;
  locale: "zh" | "en";
  device_name: string;
  created_at: Ts;
  last_seen_at: Ts;
}

/** A person's switch for one push category (migration 0172); an absent row is on. */
export interface PushPreferencesTable {
  account_id: string;
  category: "waiting" | "replies" | "tasks" | "automations" | "inbox";
  enabled: boolean;
  updated_at: Ts;
}

export interface IdentitiesTable {
  source: string;
  external_id: string;
  account_id: string;
  email: string | null;
  email_verified: Generated<boolean>;
  profile: Json;
  created_at: Ts;
  /** 0019：身份行如何建立（Ruling A18）；null 为旧行，按 `sso` 处理。 */
  linked_via: ColumnType<LinkedVia | null, LinkedVia | null | undefined, LinkedVia | null>;
  /** 0169: when the row was last written (insert or login refresh); null before 0169. */
  updated_at: TsNullable;
}

/** 身份行的建立方式：IM 绑定链接、第三方登录、通讯录同步、本地登录名。 */
export type LinkedVia = "bind" | "sso" | "directory" | "local";

export interface LocalPasswordsTable {
  account_id: string;
  password_hash: string;
  updated_at: Ts;
}

export interface OrgsTable {
  id: string;
  slug: string;
  name: string;
  created_by: string | null;
  /** 0010：组织级设置（插入可省略，用列默认值 `{}`；写入传 JSON 字符串）。 */
  settings: Json;
  created_at: Ts;
  deleted_at: TsNullable;
  /** 0021：已删除组织的对象存储清理完成时间（storage/purge.ts）；插入可省略。 */
  storage_purged_at: TsNullable;
  /** 0021：清理任务的认领时间（认领超时后可重新认领）；插入可省略。 */
  storage_purge_claimed_at: TsNullable;
}

export interface MembershipsTable {
  checklist_dismissed: Generated<boolean>;
  org_id: string;
  account_id: string;
  role: "owner" | "admin" | "member" | "guest";
  created_at: Ts;
  updated_at: Ts;
  /** 0017：成员关系来源；null = 手动 / 邀请，`"directory:<插件名>"` = 通讯录同步加入。 */
  source: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface InvitationsTable {
  id: string;
  org_id: string;
  role: "admin" | "member" | "guest";
  token_hash: string;
  created_by: string | null;
  created_at: Ts;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  accepted_at: TsNullable;
  accepted_by: string | null;
  revoked_at: TsNullable;
}

export interface SessionsTable {
  id: string;
  account_id: string;
  current_org_id: string | null;
  refresh_hash: string;
  prev_refresh_hash: string | null;
  rotated_at: TsNullable;
  user_agent: string | null;
  ip: string | null;
  created_at: Ts;
  authenticated_at: Ts;
  source: Generated<"browser" | "app">;
  last_used_at: Ts;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  revoked_at: TsNullable;
}

export interface ApiTokensTable {
  id: string;
  kind: "personal" | "service";
  account_id: string | null;
  org_id: string | null;
  role: "admin" | "member" | "guest" | null;
  name: string;
  token_hash: string;
  created_by: string | null;
  created_at: Ts;
  last_used_at: TsNullable;
  expires_at: TsNullable;
  revoked_at: TsNullable;
}

export interface DeploymentSettingsTable {
  key: string;
  value: ColumnType<unknown, string, string>;
  updated_by: string | null;
  updated_at: Ts;
}

export interface ExtensionOrgConfigsTable {
  plugin: string;
  org_id: string;
  updated_by: string | null;
  updated_at: Ts;
}

/** An org's copy of an extension's overridable deployment config fields (0086, spec A §5.4). */
export interface ExtensionOrgOverridesTable {
  cache_revision: Generated<string>;
  plugin: string;
  org_id: string;
  /** The copy's non-secret values (its secrets are in `secrets`). */
  config: ColumnType<Record<string, unknown>, string | undefined, string>;
  created_by: string | null;
  created_at: Ts;
  updated_by: string | null;
  updated_at: Ts;
}

/** Organization policy for a canonical tool or named per-call key. */
export interface OrgToolPoliciesTable {
  org_id: string;
  tool_key: string;
  policy: "allow" | "ask" | "deny";
  unattended_policy: "allow" | "ask" | "deny";
  row_revision: Generated<string>;
  updated_by: string | null;
  updated_at: Ts;
}

export interface OrgGitPushDenialsTable {
  org_id: string;
  /** A normalized owner/repository, or '*' for all repositories. */
  target: string;
  updated_by: string | null;
  updated_at: Ts;
}

/** 0145: an internal endpoint a super admin lets the org's extension requests reach. */
export interface OrgNetworkAllowancesTable {
  id: string;
  org_id: string;
  /** A hostname, `*.domain`, IP, CIDR or origin `http(s)://host[:port]`, normalized. */
  entry: string;
  created_by: string | null;
  created_at: Ts;
}

export interface AuditEventsTable {
  id: Generated<string>;
  at: Ts;
  actor_account_id: string | null;
  actor_token_id: string | null;
  org_id: string | null;
  action: string;
  target: string | null;
  detail: Json;
}

/** 0002_secrets.sql：加密值（读写走 `createSecrets`，这里只供按键查询是否存在）。 */
export interface SecretsTable {
  namespace: string;
  org_id: string;
  key: string;
  ciphertext: Buffer;
  updated_at: Ts;
}

/** 0005_agents.sql：agent 当前元数据（定义在 agent_versions）。 */
export interface AgentsTable {
  id: string;
  org_id: string;
  owner_account_id: string;
  visibility: "private" | "org" | "members";
  org_role: Generated<"admin" | "member" | "guest">;
  current_version: number;
  is_direct: Generated<boolean>;
  needs_reassignment: Generated<boolean>;
  /** 0067: the profile (display data, outside the versions). */
  profile_avatar: ColumnType<
    Record<string, unknown> | null,
    string | null | undefined,
    string | null
  >;
  profile_description: Generated<string>;
  profile_quick_actions: ColumnType<unknown[], string | undefined, string>;
  profile_updated_at: Ts;
  /** 0085: the template the agent was created from (display only, no FK). */
  created_from_template_id: NullableCol<string>;
  created_from_template_version: NullableCol<number>;
  created_from_template_name: NullableCol<string>;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0005_agents.sql：agent 定义的版本，只追加。 */
export interface AgentVersionsTable {
  agent_id: string;
  version: number;
  definition: Json;
  created_by: string | null;
  created_at: Ts;
}

/** 0005_agents.sql：visibility='members' 的 agent 名单。 */
export interface AgentMembersTable {
  agent_id: string;
  account_id: string;
}

/** PG bigint：pg 驱动读出为字符串，读取方自行 `Number()`。 */
type Int8 = ColumnType<string, number | string | undefined, number | string>;

/** 0006_conversations.sql：会话；`last_seq` 为已分配的最大事件序号。 */
export interface ConversationsTable {
  external_event_day: Generated<number>;
  external_event_count: Generated<number>;
  device_policy: Generated<"none" | "selected" | "auto">;
  selected_device_id: Generated<string | null>;
  permission_profile: Generated<"request-approval" | "approve-for-me" | "full-access">;
  permission_revision: ColumnType<number, number | undefined, number>;
  permission_consent: ColumnType<unknown | null, string | null | undefined, string | null>;
  create_request_hash: ColumnType<string | null, string | null | undefined, string | null>;
  id: string;
  org_id: string;
  /** 0227: null exactly when `kind` is 'external' (`conversations_external_shape`). */
  agent_id: string | null;
  account_id: string;
  title: string | null;
  last_seq: Int8;
  consumed_seq: Int8;
  created_at: Ts;
  updated_at: Ts;
  /** 0028：chat（普通对话）/ eval（整轮回放的隐藏对话）。 */
  kind: ColumnType<ConversationKind, ConversationKind | undefined, ConversationKind>;
  /** 0028：eval 对话所属的评测运行。 */
  eval_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0053: a sub-agent's parent conversation (kind 'subagent' only). */
  parent_conversation_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0053: the sub-agent type as resolved at the first dispatch (kind 'subagent' only). */
  subagent_type: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0057: who wrote `title` (null = nobody yet). */
  title_source: ColumnType<TitleSource | null, TitleSource | null | undefined, TitleSource | null>;
  /** 0313: only the creation transaction can open eligibility. Null is final. */
  local_title_candidate: ColumnType<
    LocalTitleCandidate | null,
    string | null | undefined,
    string | null
  >;
  /** 0057: title-generation attempts made. */
  title_attempts: ColumnType<number, number | undefined, number>;
  /** 0057: the first message's clientMessageId (idempotent create on first send). */
  create_request_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0058: the switched model / effort (`Selection`); null = never switched. */
  selection: ColumnType<unknown | null, string | null | undefined, string | null>;
  /** 0059: a run failed or was stopped with messages queued; the queue waits for resume. */
  queue_paused: ColumnType<boolean, boolean | undefined, boolean>;
  /** 0062: why the queue paused (`QueuePauseReason`); null when not paused or not recorded. */
  queue_pause_reason: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0065: when the owner archived it (hidden from the default lists); null = not archived. */
  archived_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** 0065: when the owner deleted it (soft delete: hidden everywhere for the owner); null = live. */
  deleted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** 0074: levels below the root conversation (0 = a root; a sub-agent's is its parent's + 1). */
  subagent_depth: ColumnType<number, number | undefined, number>;
  /** 0088, renamed in 0105: the device the conversation runs in; null = not chosen yet. */
  device_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0113, renamed in 0188: the automation that created it (`new` mode); null otherwise. */
  automation_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0189: the event subject the conversation serves (collaboration spec §4.5); null = none. */
  subject: ColumnType<ConversationSubject | null, string | null | undefined, string | null>;
  /**
   * 0124: where the conversation comes from, set at creation and never changed. Required on insert
   * (the column's `web` default is not relied on: a forgotten source must not read as web).
   */
  source: ColumnType<ConversationSource, ConversationSource, never>;
  /**
   * 0125: when a person stopped this root conversation and its sub-agent tree; cleared when the
   * root next starts a run. While set the tree's wakes are held (agent map spec §6).
   */
  tree_stopped_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /**
   * 0133: the project of its device it is bound to at creation (project root §4.3); null: free.
   * Written only by the insert, never updated (`never`: the binding is immutable).
   */
  project_name: ColumnType<string | null, string | null | undefined, never>;
  /** 0133: the absolute path the bound project resolved to at creation; null: free mode. */
  project_path: ColumnType<string | null, string | null | undefined, never>;
  /** 0227: the target an external conversation is held with (set once); null for other kinds. */
  external: ColumnType<ExternalRef | null, string | null | undefined, never>;
  /** 0227: what the target last reported (external conversations; 'idle' for the others). */
  external_state: Generated<ExternalConversationState>;
  /**
   * 0227: the highest `external_user_message.deliverySeq` handed to the target; -1 (written only
   * by the kernel) once the conversation's `start` was dropped after its retries.
   */
  external_delivered_seq: Int8;
}

/** 0060: an org's order of file-preview@1 previewers (UI refresh B Task 11). */
export interface FilePreviewersTable {
  org_id: string;
  plugin: string;
  previewer_id: string;
  position: number;
  disabled: ColumnType<boolean, boolean | undefined, boolean>;
}

/** 0252: an independent denial of one provider of an extension point. */
export interface PlatformCapabilityDenialsTable {
  point: string;
  extension: string;
}

/** 0252: an organization's independent denial of one provider. */
export interface OrgCapabilityDenialsTable extends PlatformCapabilityDenialsTable {
  org_id: string;
}

/** 0253: the deployment default for one web point. */
export interface PlatformExtensionPointDefaultsTable {
  point: string;
  extension: string;
}

/** 0073: an org's default provider of an `org-default` extension point. */
export interface OrgExtensionPointDefaultsTable {
  org_id: string;
  /** The extension point name without the major (`web-search`). */
  point: string;
  extension: string;
  updated_at: Ts;
  updated_by: string | null;
}

/** 0059: a queued message (not in the event log until sent). */
export interface ConversationQueueTable {
  id: string;
  conversation_id: string;
  account_id: string;
  position: Int8;
  text: string;
  /** The content blocks after the text (`@` resources, uploaded file refs). */
  content: Json<unknown>;
  /** `@` resource metadata for `user_message.payload.attachments`. */
  attachments: ColumnType<unknown, string | undefined, string>;
  /** Uploaded files' display metadata `{ attachmentId, name, mediaType }[]`. */
  files: ColumnType<unknown, string | undefined, string>;
  client_message_id: string;
  /** The model the message picks (`{ provider, model }`), or null (0061). */
  model: ColumnType<unknown, string | null | undefined, string | null>;
  /** The effort the message picks, or null (0061). */
  effort: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0062: the `user_message.skill` record of a queued skill invocation, or null. */
  skill: ColumnType<unknown, string | null | undefined, string | null>;
  /**
   * 0113: the schedule marker of an automation's message, plus the task's zone (`timeZone`, the
   * message's zone override; not copied into the logged marker); null for a person's message.
   */
  schedule: ColumnType<
    (ScheduleMarker & { timeZone?: string }) | null,
    string | null | undefined,
    string | null
  >;
  /** 0189: the event marker of an event automation's message; null otherwise. */
  automation_event: ColumnType<
    AutomationEventMarker | null,
    string | null | undefined,
    string | null
  >;
  created_at: Ts;
  updated_at: Ts;
}

export type TitleSource = "generated" | "manual";

/** `conversations.subject` (0189): what an event automation's conversation is about. */
export interface ConversationSubject {
  /** The extension that emitted the subject's events. */
  source: string;
  kind: string;
  id: string;
  title: string;
}

/**
 * chat; eval (a hidden full-run replay conversation); subagent (0053: a sub-agent's conversation);
 * external (0227: mirrored from a `conversation-target@1` target; no agent, never a run).
 */
export type ConversationKind = "chat" | "eval" | "subagent" | "external";

/** 0316: owner-bound attempts, independent for catalog and goal. */
export interface ConversationLocalReadSlotsTable {
  org_id: string;
  conversation_id: string;
  account_id: string;
  device_id: string;
  method: "readLocalCommands" | "readLocalGoal";
  sequence: Int8;
  request_id: string;
  started_at: Ts;
  expires_at: Ts;
  finished: Generated<boolean>;
  permit_digest: NullableText;
}

/** 0312: sparse positions in the owner's committed conversation output. */
export interface ConversationOutputReadsTable {
  org_id: string;
  conversation_id: string;
  account_id: string;
  latest_seq: Int8;
  read_seq: Int8;
}

/** Personal sidebar pins per account and org (bots and root conversations). */
export type SidebarPinKind = "bot" | "conversation";

export interface SidebarPinsTable {
  org_id: string;
  account_id: string;
  kind: SidebarPinKind;
  target_id: string;
  pinned_at: Generated<Date>;
}

/** 0326, 0328: cancellable follow-ups waiting for connectivity or a stop. */
export interface LocalSendWindowsTable {
  org_id: string;
  conversation_id: string;
  delivery_seq: Int8;
  message_seq: Int8;
  message_id: string;
  device_id: string;
  enrollment: string;
  expires_at: Date;
  deadline_active: Generated<boolean>;
  state: Generated<"waiting" | "claimed">;
  wake_at: Date | null;
}

/** 0315: one Stop position per clicked local message, independent of outbox delivery. */
export interface LocalStopIntentsTable {
  pending_enrollment: NullableText;
  org_id: string;
  conversation_id: string;
  message_seq: Int8;
  click_seq: ColumnType<string | null, number | string | null, number | string | null>;
  undispatched: Generated<boolean>;
}

/** 0006_conversations.sql: append-only conversation event log. */
export interface ConversationEventsTable {
  conversation_id: string;
  /** Owning org, enforced by the composite foreign key to conversations. */
  org_id: string;
  seq: Int8;
  type: string;
  run_id: string | null;
  idem_key: string | null;
  payload: Json<unknown>;
  created_at: Ts;
}

/** 0006_conversations.sql：一次 agent 运行。 */
export interface RunRecoveryCursorsTable {
  name: string;
  since: TsNullable;
  run_id: string | null;
}

export type IdleMode = "cache" | "compaction_model";

export interface RunsTable {
  /** 0135: the worker acquisition currently authorized to mutate this run. */
  execution_id: string | null;
  id: string;
  conversation_id: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "aborted";
  agent_version: number;
  trigger_account_id: string;
  /** 0008：创建运行时最新 user_message 的 seq（终态时 consumed_seq 至少推进到它）。 */
  trigger_seq: Int8;
  created_at: Ts;
  started_at: TsNullable;
  finished_at: TsNullable;
  /** 0012：进入 waiting 的时刻（续跑时清空）。 */
  waiting_since: TsNullable;
  /** 0012：累计等待时长（毫秒），不计入运行时长。 */
  waited_ms: Int8;
  /**
   * 0012: the run's job id when it is not the trigger's `runJobId`: a resume's
   * (`resumeJobId`), or `<runJobId>-<n>` for a later run of the same trigger (R34); null: the
   * trigger's first run, under `runJobId`.
   */
  job_id: string | null;
  /** 0012：最近一次（续跑）回到 queued 的时刻。 */
  queued_at: TsNullable;
  /** 0053: tokens used by this run's sub-agents (the parent run's budget counter). */
  subagent_tokens_used: Int8;
  /** 0054: when this run's `subagents` wait expires (set while it waits on sub-agents). */
  wait_expires_at: TsNullable;
  /**
   * 0074: the person-triggered root run whose budget window this run counts against (dispatches
   * and its descendants' tokens, agent map spec §6); null = the run is its own budget run.
   */
  budget_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * 0113, renamed in 0188: the automation run this run serves (set on the run the task's message triggers and
   * inherited by its unattended descendants); null = a person's run.
   */
  automation_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0189: the trigger event an event automation's run serves; null otherwise. */
  trigger_event_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * 0132: a manual compaction run (context compaction spec §4.7): it calls the shared compaction
   * execution with `force: true` instead of the agent loop, and writes no model step.
   */
  compact: ColumnType<boolean, boolean | undefined, boolean>;
  /**
   * 0195: who started a compact run (idle compaction spec §5.1): 'manual' (a person) or 'idle'
   * (the idle compaction job); null = an ordinary run, or a compact run from before 0195 (manual).
   */
  compact_origin: ColumnType<
    "manual" | "idle" | null,
    "manual" | "idle" | null | undefined,
    "manual" | "idle" | null
  >;
  /** 0200: an idle compact run's mode (compaction model spec §6.1); null on every other run. */
  idle_mode: ColumnType<IdleMode | null, IdleMode | null | undefined, IdleMode | null>;
}

/** 0053: one row per sub-agent dispatch (an `Agent` call of a parent run). */
export interface SubagentDispatchesTable {
  parent_run_id: string;
  parent_call_id: string;
  parent_conversation_id: string;
  step: number;
  child_conversation_id: string;
  child_run_id: string;
  /** A follow-up to an existing sub-agent, not a new one. */
  resumed: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: Ts;
  /** 0074: the budget run the dispatch counts against (`runs.budget_run_id` of the tree). */
  budget_run_id: string;
  /** 0074: the dispatch of a `context: fork` skill invocation (phase D). */
  for_skill: ColumnType<boolean, boolean | undefined, boolean>;
}

/** 0053: an agent template installed in an org from a plugin. */
export interface AgentTemplatesTable {
  id: string;
  /** 0084: the owner shares this template with other orgs. */
  shareable: Dflt<boolean>;
  org_id: string;
  name: string;
  catalog_item_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The plugin that installed it: the roster type is `<plugin>:<name>`; null (0081, nullable) = the bare `<name>`. */
  plugin_name: ColumnType<string | null, string | null | undefined, string | null>;
  current_version: number;
  deleted_at: TsNullable;
  created_at: Ts;
  updated_at: Ts;
  /** 0081: the platform template this copy links to (null = none). */
  platform_template_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0081: a pin keeps the copy on its own stored version (ruling B2). */
  pinned_version: ColumnType<number | null, number | null | undefined, number | null>;
}

/** 0053: one version of an agent template; `definition` is the parsed frontmatter and body. */
export interface AgentTemplateVersionsTable {
  template_id: string;
  version: number;
  definition: Json<unknown>;
  source_format: ColumnType<SourceFormat, SourceFormat | undefined, SourceFormat>;
  catalog_version: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Ts;
}

/**
 * 0010_tools.sql（0033 由 `apps` 改名）：已安装的连接器（远端服务实例）。列 `connector` 是连接器插件的 kind，
 * 改名后叫 `connectors.connector` 有点别扭，但为避免多一次 RENAME 保持原名。
 */
export interface ConnectorsTable {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  /** 连接器 kind（`Connector.kind`，如 `mcp`），由 `ToolRegistry.connector(kind)` 查找实现。 */
  connector: string;
  /** jsonb 带默认值：Json 的插入类型本身已可省略，不再包 Generated（嵌套会让插入类型失配）。 */
  endpoint: Json<unknown>;
  /** `{type, ownership: "org" | "personal", ...非密钥字段}`；凭据在 secrets。 */
  auth: Json<unknown>;
  status: Generated<"active" | "disabled">;
  /** 0183: null for a connector the kernel created as no person (a scope sync, ruling R17). */
  created_by: string | null;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
  /** 0015：最近一次成功拿到工具清单的时间；为空 = 从未拍过快照（首个快照按安装处理）。 */
  tools_synced_at: TsNullable;
  /** When the current endpoint was first written. Null for rows from before migration 0202. */
  endpoint_changed_at: TsNullable;
  /**
   * 0037, renamed in 0042: the source item (an app's template records the app item) and version
   * when installed from a catalog template.
   */
  catalog_item_id: ColumnType<string | null, string | null | undefined, string | null>;
  catalog_version: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0037：模板的 defaultToolPolicies（授权码连接器在首个快照时应用）。 */
  template_tool_policies: ColumnType<
    Record<string, "allow" | "ask" | "deny"> | null,
    string | null | undefined,
    string | null
  >;
  /** 0081: the platform connector template this connector was made from (null = none). */
  platform_template_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * 0106: the setup guide of its connector template it was last set up with (`{ guideId, version,
   * hash, mode: null }`); null when unknown (custom connectors, connectors before 0106).
   */
  guide_ack: ColumnType<GuideAckJson | null, string | null | undefined, string | null>;
  /** 0126: the git hosts this connector declares (null: none). */
  git_hosts: ColumnType<GitHostEntry[] | null, string | null | undefined, string | null>;
  /** 0126: an org-owned connector serves as a git gateway source (personal ones always do). */
  use_for_git: Generated<boolean>;
  /** 0127: the org's policy for pushes through this connector (virtual tool `git_push`). */
  git_push_policy: Generated<"allow" | "ask" | "deny">;
  /**
   * 0129: the plugin (catalog item) whose switch-off disabled this connector; null = not switched
   * off by a plugin (an org admin's own disable, or enabled). Switching that plugin back on
   * re-enables exactly the connectors it disabled.
   */
  disabled_by_plugin_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0181: the connector's own description, set by an org admin (null: none). */
  description: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * 0104: a member's own policy for one tool of a personal-credential connector, for calls made with
 * their own connection (maintainer decision 2026-11-09).
 */
export interface ConnectorToolAccountPoliciesTable {
  org_id: string;
  connector_id: string;
  account_id: string;
  tool_name: string;
  policy: "allow" | "ask" | "deny";
  updated_at: Ts;
}

/** 0010_tools.sql（0033 由 `app_tools` 改名）：连接器暴露的工具。 */
export interface ConnectorToolsTable {
  connector_id: string;
  name: string;
  spec: Json<unknown>;
  spec_hash: string;
  status: "enabled" | "disabled" | "pending_review";
  default_policy: "allow" | "ask" | "deny";
  reviewed_at: TsNullable;
  /** 0013：工具来源（`resources` = 内核为支持 resources 的连接器补上的两个工具）。 */
  source: Generated<"connector" | "resources">;
  /** 0015：变化后待复核的新定义（复核前 spec / spec_hash / source 仍是旧的）。 */
  pending_spec: ColumnType<unknown, string | null | undefined, string | null>;
  pending_spec_hash: string | null;
  pending_source: "connector" | "resources" | null;
  /** Whether the default policy comes from annotations or from a connector template. */
  policy_source: Generated<"derived" | "template">;
  /** 0015：远端不再提供该工具的时间（工具停用，行保留）。 */
  missing_since: TsNullable;
}

/** 0010_tools.sql：「以后都允许」。 */
export interface ToolGrantsTable {
  org_id: string;
  account_id: string;
  agent_id: string;
  tool_key: string;
  spec_hash: string;
  /** 连接器工具的来源连接器（插件 / 内置工具为 null；0033 由 `app_id` 改名）；授权只对同一个连接器有效。 */
  connector_id: string | null;
  created_at: Ts;
}

/** 0010_tools.sql：「本会话都允许」。 */
export interface ConversationToolGrantsTable {
  conversation_id: string;
  tool_key: string;
  spec_hash: string;
  /** 同 `ToolGrantsTable.connector_id`。 */
  connector_id: string | null;
}

/** 0010_tools.sql：工具调用审批；requested_for 与 approver_role 至少一个非空。 */
export interface ApprovalsTable {
  id: string;
  org_id: string;
  conversation_id: string;
  run_id: string;
  call_id: string;
  tool_key: string;
  /** jsonb 带默认值：Json 的插入类型本身已可省略。 */
  input: Json<unknown>;
  requested_for: string | null;
  approver_role: string | null;
  status: Generated<
    "pending" | "approved" | "denied" | "expired" | "cancelled" | "skipped" | "superseded"
  >;
  superseded_revision: Generated<number | null>;
  superseded_reason: Generated<string | null>;
  scope: "once" | "session" | "always" | null;
  decided_by: string | null;
  decided_at: TsNullable;
  expires_at: Date | string;
  created_at: Ts;
  /** 0011：所批准的工具定义指纹（写授权用）。 */
  spec_hash: string;
  /** 0011：连接器工具的来源连接器（0033 由 `app_id` 改名）。 */
  connector_id: string | null;
  /** 0012：同一调用的第几次审批（从 1 起；工具定义变化后重新审批时递增）。 */
  attempt: Generated<number>;
  /** 0056: the reason given with a denial (null without one). */
  deny_reason: Generated<string | null>;
  /** 0086: the kernel-rendered summary of the call (per-call policies; null without one). */
  summary: ColumnType<{ zh: string; en: string } | null, string | null | undefined, string | null>;
  /** 0086: the scopes the person may choose (null: derived, see `approvals.service.ts`). */
  scopes: ColumnType<
    ("once" | "session" | "always")[] | null,
    ("once" | "session" | "always")[] | null | undefined,
    ("once" | "session" | "always")[] | null
  >;
  /**
   * 0114: what is asked: a tool call ('tool') or a refused network domain ('network'); 0126: a
   * git push the gateway held ('git'); 0130: a command review ask ('command'); a secure input
   * request for a call's secret fields ('secure_input'; profiles govern every approval, R4; the
   * migration widening the CHECK comes with the approvals service change).
   */
  kind: Generated<"tool" | "network" | "git" | "command" | "secure_input">;
  /** 0114: a network or git ask's facts, kept result and outcome; 0130: a command ask's facts. */
  detail: ColumnType<unknown | null, string | null | undefined, string | null>;
}

/** 0010_tools.sql：AskUserQuestion 提问。 */
export interface QuestionsTable {
  id: string;
  org_id: string;
  conversation_id: string;
  run_id: string;
  call_id: string;
  spec: Json<unknown>;
  status: Generated<"pending" | "answered" | "skipped" | "expired" | "cancelled" | "woken">;
  answer: ColumnType<unknown, string | null | undefined, string | null>;
  answered_by: string | null;
  answered_at: TsNullable;
  expires_at: Date | string;
  created_at: Ts;
  /** 0012：同一调用的第几轮输入请求（从 1 起）。 */
  attempt: Generated<number>;
}

/** 0010_tools.sql：超大工具输出的存档。 */
export interface ToolOutputsTable {
  id: string;
  org_id: string;
  conversation_id: string;
  call_id: string;
  size_chars: number;
  line_count: number;
  content: string;
  created_at: Ts;
  expires_at: Date | string;
}

/** 0014_tool_specs.sql：工具定义快照（内容寻址，只增不改）。 */
export interface ToolSpecsTable {
  spec_hash: string;
  spec: Json<unknown>;
  /** 0201: the definition's JSON text as sent (key order kept); null on older rows. */
  spec_text: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Ts;
}

/** bytea 列：读出为 Buffer，写入可传 Buffer / Uint8Array。 */
type Bytea = ColumnType<Buffer, Buffer | Uint8Array, Buffer | Uint8Array>;

/** 0007_checkpoints.sql：LangGraph checkpoint（KyselyCheckpointSaver）。 */
export interface LgCheckpointsTable {
  thread_id: string;
  checkpoint_ns: Generated<string>;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  checkpoint_type: string;
  checkpoint: Bytea;
  metadata_type: string;
  metadata: Bytea;
  created_at: Ts;
}

/** 0007_checkpoints.sql：checkpoint 的 pending writes。 */
export interface LgCheckpointWritesTable {
  thread_id: string;
  checkpoint_ns: Generated<string>;
  checkpoint_id: string;
  task_id: string;
  idx: number;
  channel: string;
  value_type: string;
  value: Bytea;
  task_path: Generated<string>;
}

/** 0018_channels.sql：组织的渠道连接（非密钥配置；密钥在 secrets `channels:<id>:config`）。 */
export interface ChannelConnectionsTable {
  consumed_events: ColumnType<ConsumedEvents | null, string | null | undefined, string | null>;
  id: string;
  org_id: string;
  plugin: string;
  name: string;
  agent_id: string;
  config: Json;
  unbound_policy: Generated<"bind" | "anonymous">;
  status: Generated<"active" | "disabled" | "error">;
  /** 0038_channel_inbound_mode.sql: how inbound events arrive (long connection by default). */
  inbound_mode: Generated<"long_connection" | "webhook">;
  /**
   * 0185_channel_process_display.sql: how the channel shows a run's process; null follows the
   * chat type (`processDisplayOf`).
   */
  process_display: ColumnType<
    "detailed" | "brief" | "off" | null,
    "detailed" | "brief" | "off" | null | undefined,
    "detailed" | "brief" | "off" | null
  >;
  last_error: string | null;
  bot_user_id: string | null;
  tenant_id: string | null;
  /**
   * 0099_channel_connection_guide_ack.sql: the setup guide last set up with,
   * `{ guideId, version, hash, mode }`; null when unknown.
   */
  guide_ack: ColumnType<GuideAckJson | null, string | null | undefined, string | null>;
  created_by: string | null;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0018_channels.sql：IM 话题 ↔ 会话（未归档的行在 (连接, chat, thread_key, 账号) 上唯一）。 */
export interface ChannelThreadsTable {
  id: string;
  connection_id: string;
  chat_id: string;
  thread_key: string;
  account_id: string | null;
  conversation_id: string;
  created_at: Ts;
  archived_at: TsNullable;
}

/** 0018_channels.sql：会话的 IM 投递目标与已投递到的事件序号（Task 11）。 */
export interface ChannelDeliveriesTable {
  conversation_id: string;
  connection_id: string;
  target: Json<unknown>;
  last_seq: Int8;
  draft_message_id: string | null;
  fail_seq: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  fail_count: Generated<number>;
  updated_at: Ts;
  /**
   * 0113: a scheduled group run's thread is still to bind; the account its thread row gets when
   * outbound has the run's first post (thread key = that message's id). Null otherwise.
   */
  pending_thread_account_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * 0185: the run's progress message (edited in place), the run it belongs to and when its last
   * milestone was sent; null without one. `progress_reposted`: the card was posted again after a
   * rejected edit (once per run). `progress_final`: the ended run's card got its final edit (or
   * the platform refused it for good).
   */
  progress_message_id: ColumnType<string | null, string | null | undefined, string | null>;
  progress_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  milestone_at: TsNullable;
  progress_reposted: ColumnType<boolean, boolean | undefined, boolean>;
  progress_final: ColumnType<boolean, boolean | undefined, boolean>;
}

/** 0018_channels.sql：出站投递发出的审批 / 提问卡片对应的 IM 消息（Task 11，用于更新卡片状态）。 */
export interface ChannelCardMessagesTable {
  conversation_id: string;
  connection_id: string;
  card_kind: "approval" | "question";
  card_id: string;
  /** 0039: null while the row is `pending` (recorded before the send returned). */
  message_id: string | null;
  /** 0039: `pending` = recorded before sending; `sent` = message_id is known. */
  status: Generated<"pending" | "sent">;
  target: Json<unknown>;
  created_at: Ts;
}

/** 0018_channels.sql：每个组织一个的匿名访客账号。 */
export interface OrgAnonymousAccountsTable {
  org_id: string;
  account_id: string;
  created_at: Ts;
}

/** 0019：通讯录排除（Ruling A20）——手动移出 / 离开的通讯录成员，同步不再加回。 */
export interface DirectoryExclusionsTable {
  org_id: string;
  account_id: string;
  plugin: string;
  created_at: Ts;
  created_by: string | null;
}

/**
 * 0240_directory_sync_state.sql: the directory sync state of one (org, directory extension),
 * written by `DirectorySync` (`orgs/directory-sync-state.ts`).
 */
export interface DirectorySyncStateTable {
  org_id: string;
  plugin: string;
  running_since: TsNullable;
  last_started_at: TsNullable;
  last_finished_at: TsNullable;
  last_trigger: "schedule" | "changed" | "manual" | null;
  last_outcome: "synced" | "partial" | "removal_blocked" | "failed" | null;
  last_counts: ColumnType<DirectorySyncCountsJson | null, string | null | undefined, string | null>;
  last_error_code:
    | "list_failed"
    | "page_limit"
    | "cursor_loop"
    | "timeout"
    | "member_failures"
    | "changed_during_sync"
    | "no_longer_eligible"
    | "lock_lost"
    | null;
  last_error: string | null;
  last_success_at: TsNullable;
  consecutive_failures: Generated<number>;
}

/** 0022_attachments.sql：对话附件（字节在对象存储，见 conversations/attachments.service.ts）。 */
export interface AttachmentsTable {
  id: string;
  org_id: string;
  conversation_id: string | null;
  account_id: string;
  name: string;
  content_type: string;
  size: Int8;
  object_key: string;
  status: "pending" | "ready" | "deleting";
  etag: string | null;
  pages: number | null;
  created_at: Ts;
  expires_at: TsNullable;
  /** Attachment purposes are explicit on insert. */
  purpose: AttachmentPurpose;
  /** 0068: the agent whose profile uses this avatar upload (set once, when it is saved). */
  agent_id: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * What an attachment row is for: a skill package zip, an agent avatar image, or
 * (0163) an image the builtin Read stored with the calling conversation.
 */
export type AttachmentPurpose = "skill-package" | "agent-avatar" | "read";

/** 技能版本的清单（`skill_versions.manifest`）。 */
export interface SkillManifest {
  name: string;
  description: string;
  files: { path: string; size: number; sha256: string }[];
  /**
   * Phase D: how the version can be invoked, read from its SKILL.md when it was written. Absent
   * means `{ model: true, user: true }` (every version written before phase D, and ordinary skills,
   * whose manifest is unchanged). No backfill (decided 2026-10-27).
   */
  invocation?: SkillInvocation;
}

/** 0024_skills.sql：技能（组织技能库 / agent 自己的技能）。 */
export interface SkillsTable {
  id: string;
  /** 0084: the owner shares this copy with other orgs. */
  shareable: Dflt<boolean>;
  org_id: string;
  scope: "org" | "agent";
  agent_id: string | null;
  name: string;
  description: string;
  current_version: number;
  /** 0076: null for a skill the kernel created (the plugin scope sync). */
  created_by: string | null;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
  /**
   * 0037, renamed in 0042: the source item (an app's skill records the app item) and version when
   * installed from the catalog.
   */
  catalog_item_id: ColumnType<string | null, string | null | undefined, string | null>;
  catalog_version: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0081: the platform skill this copy links to (null = none). */
  platform_skill_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0081: a pin keeps the copy on its own stored version (ruling B2). */
  pinned_version: ColumnType<number | null, number | null | undefined, number | null>;
  /** 0111: the agent a shared org skill came from (cleared when that agent is deleted). */
  origin_agent_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0111: the account that maintains a shared org skill. */
  maintainer_account_id: ColumnType<string | null, string | null | undefined, string | null>;
}

/** 0024_skills.sql：技能的版本。 */
export interface SkillVersionsTable {
  skill_id: string;
  version: number;
  manifest: Json<SkillManifest>;
  object_prefix: string;
  /** 0076: null for a version the kernel created (the plugin scope sync). */
  created_by: string | null;
  created_at: Ts;
  /**
   * 0037, renamed in 0042: this version's platform catalog source (NULL for custom uploads /
   * agent skills).
   */
  catalog_item_id: ColumnType<string | null, string | null | undefined, string | null>;
  catalog_version: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0051: the format of the plugin this version came from. */
  source_format: ColumnType<SourceFormat, SourceFormat | undefined, SourceFormat>;
  /** 0051: the plugin suggests pinning this skill (spec §9.1). */
  suggest_pinned: ColumnType<boolean, boolean | undefined, boolean>;
}

/** 0051: the format a plugin version was read from. */
export type SourceFormat = "capybara" | "claude-code";

/** 0026_skill_changes.sql：技能变更申请里提议的版本。 */
export interface ProposedSkillVersion {
  /** 已有技能的 id，或新技能预先分配的 id。 */
  skillId: string;
  /** 批准后预期的版本号（试用时目录里用它）。 */
  version: number;
  manifest: SkillManifest;
}

/** 0026_skill_changes.sql：共享 agent 的技能变更申请（R4）。 */
export interface SkillChangeRequestsTable {
  id: string;
  org_id: string;
  agent_id: string;
  skill_id: string | null;
  proposed_version: Json<ProposedSkillVersion>;
  object_prefix: string;
  requested_by_account: string;
  /** 0112: null for a share request and for a version proposal registered on the web. */
  requested_in_conversation: string | null;
  status: Generated<"pending" | "approved" | "rejected" | "cancelled">;
  /** 0111: a share of an agent skill with the org, or a new version of a shared skill. */
  kind: Dflt<"share" | "version">;
  decided_by: string | null;
  decided_at: TsNullable;
  created_at: Ts;
}

/** 0070_background_tasks.sql: a Bash command running in the background in a conversation's sandbox. */
export interface BackgroundTasksTable {
  id: string;
  org_id: string;
  conversation_id: string;
  sandbox_conversation_id: string;
  run_id: string;
  call_id: string;
  trigger_account_id: string;
  description: string;
  command: string;
  output_path: string;
  status: ColumnType<
    "running" | "completed" | "failed" | "stopped" | "timed_out" | "lost",
    string | undefined,
    string
  >;
  lost_reason: ColumnType<string | null, string | null | undefined, string | null>;
  exit_code: ColumnType<number | null, number | null | undefined, number | null>;
  started_at: Ts;
  finished_at: TsNullable;
  deadline_at: Date | string;
  /** NULL while the launch is reserved but not started (0071). */
  sandbox_created_at: Date | string | null;
  read_offset: ColumnType<string, number | string | undefined, number | string>;
  /** Set while a stop is under way (0072); the poller skips such a task. */
  stopping_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** 0088, renamed in 0105: the device the task runs in. */
  device_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0152: the durable launch state of a managed task. */
  launch_state: BackgroundLaunchState;
  operation_id: NullableText;
  input_digest: NullableText;
  run_execution_id: NullableText;
  task_tag: NullableText;
  instance_id: NullableText;
  instance_provider: NullableText;
  instance_provider_version: NullableText;
  instance_generation: NullableText;
  profile_revision: ColumnType<number | null, number | null | undefined, number | null>;
  ceiling_revision: NullableText;
  permission_grant_id: NullableText;
  network_authority: ColumnType<
    StartingExecutionGrants | null,
    string | null | undefined,
    string | null
  >;
  working_root: NullableText;
  retain_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  execution_ref: ColumnType<BackgroundExecution | null, string | null | undefined, string | null>;
  cancel_requested_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** 0153: when an exact stop of a managed task was last attempted (fair owed-stop order). */
  cancel_attempted_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** 0153: who asked for a managed task's cancellation (its finish keeps their wake rule). */
  cancel_requested_by: ColumnType<
    "tool" | "person" | "conversation_deleted" | "subagent_end" | null,
    "tool" | "person" | "conversation_deleted" | "subagent_end" | null | undefined,
    "tool" | "person" | "conversation_deleted" | "subagent_end" | null
  >;
  /** 0184: why a managed task's owed stop did not settle at its last attempt; null otherwise. */
  cancel_failure: ColumnType<
    "unreachable" | "failed" | null,
    "unreachable" | "failed" | null | undefined,
    "unreachable" | "failed" | null
  >;
  /** 0184: that failure's message, clipped. */
  cancel_failure_detail: NullableText;
}

/** 0152: see the migration for the meaning of each managed launch state. */
export type BackgroundLaunchState =
  | "pending"
  | "dispatched"
  | "acknowledged"
  | "cancel-pending"
  | "terminal";

type InstanceHandle = ColumnType<
  { id: string; [k: string]: unknown } | null,
  string | null | undefined,
  string | null
>;

/**
 * 0088_environments.sql, renamed in 0105: a device, served by its provider (`provider`): one
 * instance plus a kept file system; a dial-in device's machine signs in (device_machines).
 */
export interface DevicesTable {
  files_destroyed_at: TsNullable;
  id: string;
  org_id: string;
  owner_kind: "personal";
  owner_account_id: string;
  name: ColumnType<string | null, string | null | undefined, string | null>;
  is_default: ColumnType<boolean, boolean | undefined, boolean>;
  provider: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0096: the provider a demoted default was demoted from; null for every other device. */
  demoted_from_provider: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0131: a cloud device's narrowing switch (`sandbox`); null follows the platform and the org. */
  mode: ColumnType<"sandbox" | null, "sandbox" | null | undefined, "sandbox" | null>;
  /**
   * 0176: what the device's provider last reported (a `DeviceReport` as JSON, with the instance's
   * permission support under the key `support` or null; read back through `parseDeviceReport`,
   * see `DeviceReports`); null until the first report is stored. Its `revision` drives the device
   * authority epoch.
   */
  report: ColumnType<unknown, string | null | undefined, string | null>;
  /** 0176: when {@link report} was stored. */
  report_at: TsNullable;
  /** 0259: when the machine of a device with an owner keeps itself awake; null: its default. */
  keep_awake: ColumnType<
    "off" | "while-busy" | "connected" | null,
    "off" | "while-busy" | "connected" | null | undefined,
    "off" | "while-busy" | "connected" | null
  >;
  /** 0262: when its machine logged out (`capybara-device logout`); null: logged in, or never out. */
  logged_out_at: TsNullable;
  /** 0293: when the cloud key that created it was retired as dead (`device.engine_unauthorized`). */
  engine_unauthorized_at: TsNullable;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0088_environments.sql, renamed in 0105: the instance and file system of a device. */
export interface DeviceInstancesTable {
  permission_roots: ColumnType<SandboxRoots | null, string | null | undefined, string | null>;
  device_id: string;
  org_id: string;
  provider: ColumnType<string | null, string | null | undefined, string | null>;
  /** The provider's `FileSystemHandle`; null before the file system exists or after a reset. */
  fs_handle: ColumnType<FileSystemHandle | null, string | null | undefined, string | null>;
  fs_status: ColumnType<
    "none" | "ready" | "lost",
    "none" | "ready" | "lost" | undefined,
    "none" | "ready" | "lost"
  >;
  handle: InstanceHandle;
  status: ColumnType<
    "none" | "creating" | "running" | "suspended" | "destroyed",
    "none" | "creating" | "running" | "suspended" | "destroyed" | undefined,
    "none" | "creating" | "running" | "suspended" | "destroyed"
  >;
  last_used_at: Ts;
  running_since: TsNullable;
  created_at: Ts;
  suspended_at: TsNullable;
  destroyed_at: TsNullable;
  /** Fencing number: every status / handle write under the lock compares and increments it. */
  generation: ColumnType<number, number | undefined, number>;
  /** An instance was created at least once (only ever set to true). */
  had_instance: ColumnType<boolean, boolean | undefined, boolean>;
  /** How many times the files were reset (0095); a reset may bring back the same file system id. */
  fs_resets: ColumnType<number, number | undefined, number>;
  /** The old provider's instance left behind by a provider change. */
  prev_provider: ColumnType<string | null, string | null | undefined, string | null>;
  prev_handle: InstanceHandle;
  sweep_failed_at: TsNullable;
  /**
   * 0180 (#675): when the device was deleted while its provider plugin was no longer installed
   * (`SandboxService.destroyDevice`); the row is kept as the record of the provider-side names.
   */
  abandoned_at: TsNullable;
  /**
   * 0117: the limits in force on the instance, `{ mode, network }`, plus `unapplied` when the
   * provider could not apply a newer value without a file reset; null = unknown (made before
   * 0117 or in the old `{ tier, egress }` shape). Read with `readInstanceLimits`
   * (`sandbox/modes.ts`).
   */
  instance_limits: ColumnType<unknown | null, string | null | undefined, string | null>;
}

/**
 * 0093_connected_environments.sql, renamed in 0105: the signed-in machine of a dial-in device. At
 * most one unrevoked row per device; revoking sets `revoked_at` and keeps the row. 0177 dropped
 * what the kernel's former local provider kept here (a provider keeps its own machine facts).
 */
export interface DeviceMachinesTable {
  debt_key_unavailable: Generated<boolean>;
  debt_commitment: NullableText;
  debt_attempt: NullableText;
  debt_attempt_at: TsNullable;
  debt_snapshot: NullableText;
  debt_cursor: NullableText;
  pending_ceiling_reductions: ColumnType<
    {
      lower: import("@capybara-hq/plugin-sdk").LowerCeiling;
      expected: import("@capybara-hq/plugin-sdk").MachineConsent;
    }[],
    string | undefined,
    string
  >;
  legacy_retirement: ColumnType<unknown | null, string | null | undefined, string | null>;
  /** 0268: reject new work until this enrollment proves legacy work has stopped. */
  legacy_settlement_fence: NullableText;
  /** The boot at cutover, independent of subsequent authenticated reports. */
  legacy_settlement_boot_id: NullableText;
  legacy_settlement_attempt: NullableText;
  id: Generated<string>;
  /** 0157: the OS boot identity its last connection reported; null: none reported. */
  boot_id: ColumnType<string | null, string | null | undefined, string | null>;
  org_id: string;
  device_id: string;
  account_id: string;
  /** A hash of the machine credential, never the credential itself. */
  credential_hash: string;
  name: string;
  os: string;
  arch: string;
  program_version: ColumnType<string | null, string | null | undefined, string | null>;
  /** Last reported host containment mode, for display only. */
  host_containment: ColumnType<
    "cgroup" | "process-group" | null,
    "cgroup" | "process-group" | null | undefined,
    "cgroup" | "process-group" | null
  >;
  last_seen_at: TsNullable;
  created_at: Ts;
  revoked_at: TsNullable;
  /** 0258: the consent the machine last reported (`MachineConsent`); null: none reported yet. */
  consent: ColumnType<unknown | null, string | null | undefined, string | null>;
  /** 0258: the revision of that consent report. */
  consent_revision: ColumnType<number | null, number | null | undefined, number | null>;
  /** 0263: the program run its last hello named (`programRunId`); null: none recorded yet. */
  program_run_id: ColumnType<string | null, string | null | undefined, string | null>;
}

/** 0268: one current owner decision per subject, retained on withdrawal. */
interface DeviceOwnerDecision extends DeviceOwnerColumns {
  id: string;
  revision: Generated<number>;
  decision: ColumnType<unknown, string, string>;
  revoked_at: TsNullable;
  revoked_reason: NullableText;
  created_at: Ts;
}

export interface DeviceDelegationsTable extends DeviceOwnerDecision {
  conversation_id: NullableText;
  task_id: NullableText;
  scope: ColumnType<unknown, string, string>;
  starts_at: Ts;
}

export interface DeviceOwnerConsentsTable extends DeviceOwnerDecision {
  machine_id: string;
  epoch: string;
  kind: "outsideSandbox" | "hostServices" | "service";
  service: NullableText;
  files_digest: NullableText;
}

export interface DevicePersonModesTable extends DeviceOwnerDecision {
  conversation_id: string;
  agent: string;
  mode: string;
  root: string;
}

export interface DeviceWithdrawalsTable {
  org_id: string;
  id: string;
  generation: ColumnType<string, string | undefined, never>;
  scope: "org" | "org-provider" | "platform-provider";
  provider: NullableText;
  created_at: Ts;
  state: Generated<"pending" | "running" | "complete">;
  phase: Generated<"delegation" | "directory" | "person-mode" | "consent" | "binding" | "done">;
  device_id: NullableText;
  cursor: NullableText;
}

export interface DeviceDockerServiceTagsTable {
  org_id: string;
  device_id: string;
  binding_id: string;
  tag: string;
}

/** 0268: dispatch identity and outstanding delivery survive deletion of the grant or target. */
export interface DeviceWorkBindingsTable extends DeviceOwnerColumns {
  docker_allocation_id: NullableText;
  e2b_allocation_id: NullableText;
  machine_id: NullableText;
  epoch: NullableText;
  id: string;
  instance_id: string;
  conversation_id: NullableText;
  task_id: NullableText;
  tag: NullableText;
  service: NullableText;
  placement_id: NullableText;
  tree_id: NullableText;
  required_scope: ColumnType<unknown, string, string>;
  revision: Generated<number>;
  status:
    | "admitted"
    | "dispatching"
    | "started-or-unknown"
    | "background-running"
    | "running"
    | "stopping"
    | "stopped";
  stop_reason: NullableText;
  stopped_at: TsNullable;
  created_at: Ts;
  updated_at: Ts;
}

export interface DeviceEnrollmentDebtsTable extends DeviceEnrollmentColumns {
  boot_id: NullableText;
  id: string;
  placement_id: NullableText;
  service: NullableText;
  tree_id: NullableText;
  tag: NullableText;
  instance_id: NullableText;
  created_at: Ts;
}
export interface DeviceWorkDependenciesTable {
  org_id: string;
  binding_id: string;
  authority_kind: string;
  authority_id: string;
  revision: number;
  required_scope: ColumnType<unknown, string, string>;
}

/**
 * 0258: a private host the owner let their device reach, remembered until revoked. At most one
 * live row (null `revoked_at`) per (device, host).
 */
export interface DevicePrivateHostsTable {
  id: string;
  org_id: string;
  device_id: string;
  host: string;
  /** The approval card that granted it; null when the owner added it in the device panel. */
  approval_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The account that granted it (the device's owner). */
  granted_by: string;
  created_at: Ts;
  revoked_at: TsNullable;
  /** 0260: the exec tags a revoke owes the kill of (null: not revoked). */
  kill_tags: ColumnType<string[] | null, string[] | null | undefined, string[] | null>;
  /** 0260: when the device's provider acknowledged that kill (null while owed). */
  kill_acked_at: TsNullable;
}

/**
 * 0258: a directory outside the device's projects that one conversation tree may use until it
 * is revoked. At most one live row per (root conversation, device, path).
 */
export interface ConversationDeviceDirectoriesTable {
  id: string;
  org_id: string;
  /** The tree's root conversation. */
  root_conversation_id: string;
  device_id: string;
  path: string;
  approval_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The account that decided; null when no person did. */
  granted_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Ts;
  revoked_at: TsNullable;
}

/** 0133: a device's projects (project root design §4.1), written only by the kernel. */
export interface DeviceProjectsTable {
  /** 0268: an owner-device path from before cutover still needs confirmation. */
  confirmed_at: TsNullable;
  device_id: string;
  /** The project's identity on its device (`isDeviceProjectName`). */
  name: string;
  /** The project's absolute path on the device. */
  path: string;
  created_by: string | null;
  created_at: Ts;
}

/**
 * 0187: a notice owed to a device's services about a conversation (close tabs on delete design
 * §4.1): written by the deleting transaction, deleted once delivered.
 */
export interface DeviceConversationNoticesTable {
  id: string;
  org_id: string;
  device_id: string;
  conversation_id: string;
  kind: "conversation_deleted";
  created_at: Ts;
  attempts: ColumnType<number, number | undefined, number>;
  next_attempt_at: Ts;
  /** The lease of the attempt under way; null or past: free. */
  claimed_until: TsNullable;
  /** The token of the attempt holding the lease (release and delete act only under it). */
  claim_token: ColumnType<string | null, string | null | undefined, string | null>;
  /** Consecutive failed attempts (the backoff). */
  failures: ColumnType<number, number | undefined, number>;
  /** The service ids (`<extension>.<name>`) that answered the notice. */
  acked_services: ColumnType<string[], string[] | undefined, string[]>;
  last_failure: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * 0199: a grant letting one extension service of a person's own device reach one loopback port for
 * one conversation tree (browser loopback port grants design §6). At most one live row (null
 * `revoked_at`) per (device, service, conversation, port).
 */
/**
 * 0290: the change counter of one listing binding key (isolated device access routes design,
 * "Change history in PG"), advanced only by triggers, never rewound (`ListingHistoryReader`).
 */
export interface DeviceListingChangesTable {
  org_id: string;
  kind: "conversation" | "device" | "provider" | "grant-rows";
  /** A conversation or device id, a provider name, or `<root conversation>/<device>/<service>`. */
  key: string;
  /** bigint; pg returns it as a string. */
  seq: string;
  changed_at: Generated<Date>;
}

export interface DeviceLoopbackGrantsTable {
  id: string;
  org_id: string;
  device_id: string;
  /** The service id (`<extension>.<name>`). */
  service_id: string;
  /** The root conversation. */
  conversation_id: string;
  port: number;
  source: "human" | "review-model" | "full-access" | "owner-panel";
  approval_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** The call that asked (`run_id`, `call_id`, `attempt`); null for the owner's panel. */
  run_id: ColumnType<string | null, string | null | undefined, string | null>;
  call_id: ColumnType<string | null, string | null | undefined, string | null>;
  attempt: ColumnType<number | null, number | null | undefined, number | null>;
  created_at: Ts;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  revoked_at: TsNullable;
  revoke_reason: Generated<
    "revoked" | "expired" | "conversation-deleted" | "outside-sandbox-off" | null
  >;
}

/** Durable, human-approved consent for one origin and action in a conversation tree. */
export interface DeviceSiteGrantsTable {
  id: string;
  org_id: string;
  device_id: string;
  service_id: string;
  /** The root conversation. */
  conversation_id: string;
  origin: string;
  action: SiteAccessAction;
  approval_id: ColumnType<string | null, string, string | null>;
  created_at: Ts;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  revoked_at: TsNullable;
}

/**
 * 0222: a host device service running, or being started, on a personal machine (intent first,
 * deleted on a confirmed stop); `stop_owed_at` marks a stop the kernel owes until the machine
 * confirms it.
 */
export interface DeviceHostServicesTable {
  e2b_allocation_id: ColumnType<string | null, never, never>;
  placement_id: NullableText;
  org_id: string;
  device_id: string;
  extension: string;
  /** The service's name as the extension declares it (the provider's id is `<extension>.<service>`). */
  service: string;
  /** The files digest last started (null before the first confirmed start). */
  digest: ColumnType<string | null, string | null | undefined, string | null>;
  started_at: TsNullable;
  stop_owed_at: TsNullable;
  created_at: Ts;
}

/** The latest start outcome of a host service (migration 0291): replaced by the next start. */
export interface DeviceHostServiceStartsTable {
  org_id: string;
  device_id: string;
  extension: string;
  service: string;
  placement_id: string;
  state: "waiting" | "denied" | "running";
  at: Ts;
}

/** The E2B marker secret's check value (migration 0294): one platform row, written once. */
export interface DeviceE2bMarkerCheckTable {
  singleton: ColumnType<boolean, boolean | undefined, never>;
  check_value: ColumnType<Buffer, Buffer, never>;
  created_at: ColumnType<Date, never, never>;
}

export interface DeviceE2bNetworkTable {
  org_id: string;
  device_id: string;
  fence: CleanupCounter;
  policy: NullableText;
  writer: NullableText;
  pending: NullableText;
  expires_at: TsNullable;
}

export interface DeviceE2bTagsTable {
  tree_binding_id: NullableText;
  org_id: string;
  device_id: string;
  tag: string;
  stopped: boolean;
}

export interface DeviceE2bBackstopTable {
  org_id: ColumnType<string, string, never>;
  allocation_id: ColumnType<string, string, never>;
  retry_at: Date;
}

/** A listed late-create E2B orphan the inventory sweep saw (migration 0294). */
export interface DeviceE2bInventorySightingsTable {
  org_id: ColumnType<string, string, never>;
  allocation_id: ColumnType<string, string, never>;
  route_version: ColumnType<string, string, never>;
  sandbox_id: ColumnType<string, string, never>;
  phase: Generated<"seen" | "staged" | "deleting" | "outcome_unknown">;
  first_seen_at: ColumnType<Date, never, never>;
  last_seen_at: Generated<Date>;
  attempted_at: Date | null;
  attempts: Generated<number>;
}

/** The device Engine pairing record (migration 0292): one platform row, no org, no account. */
export interface DeviceEnginePairingsTable {
  singleton: ColumnType<boolean, boolean | undefined, never>;
  deployment_id: string;
  engine_id: ColumnType<string, string, never>;
  engine_tag: string;
  mode: "paired" | "device-only";
  generation: ColumnType<number, number | undefined, number>;
  enrolled_by: "system" | "operator";
  enrolled_at: Ts;
}

/**
 * 0223: an event a host device service emitted (`ctx.devices.serviceEvent`), delivered in `seq`
 * order per (device, extension, service) to the extension's `onServiceEvent` handler;
 * `delivered_at` is set once delivered or dropped.
 */
export interface DeviceServiceEventsTable {
  org_id: string;
  device_id: string;
  extension: string;
  /** The service's name as the extension declares it (the provider's id is `<extension>.<service>`). */
  service: string;
  /** The device's sequence number of the event (from 1, per device and service). */
  seq: Int8;
  body: Buffer;
  created_at: Ts;
  delivered_at: TsNullable;
  /** Set when the sweep found the event's delivery stalled and owed it again. */
  stalled_at: TsNullable;
}

/** 0223: the last seq delivered per (device, extension, service); never swept. */
export interface DeviceServiceEventCursorsTable {
  org_id: string;
  device_id: string;
  extension: string;
  service: string;
  delivered_seq: Int8;
  updated_at: Ts;
}

/** 0088_environments.sql, renamed in 0105: the device a member's new conversations use by default. */
export interface DeviceDefaultsTable {
  org_id: string;
  account_id: string;
  device_id: string;
  updated_at: Ts;
}

/** pg numeric：驱动读出为字符串（精确小数），读取方自行 `Number()`。 */
type Numeric = ColumnType<string, number | string, number | string>;
type NumericNullable = ColumnType<string | null, number | string | null, number | string | null>;

/** 0027_model_prices.sql：模型价格（每百万 token，币种为部署设置 priceCurrency）。 */
export interface ModelPricesTable {
  provider: string;
  model: string;
  input_per_mtok: Numeric;
  output_per_mtok: Numeric;
  cache_read_per_mtok: NumericNullable;
  cache_write_per_mtok: NumericNullable;
  cache_write_per_mtok_by_ttl: Json<Record<string, number>>;
  updated_by: string | null;
  updated_at: Ts;
}

/** 0029_model_purposes.sql：模型用途映射（org_id 为 null = 部署默认；组织可覆盖）。 */
export interface ModelPurposeMappingsTable {
  org_id: string | null;
  purpose: string;
  provider: string;
  model: string;
  params: Json;
  updated_by: string | null;
  updated_at: Ts;
}

/** 0028_evals.sql：评测集（一个集合对应一个 agent；软删除）。 */
export interface EvalSetsTable {
  id: Generated<string>;
  org_id: string;
  agent_id: string;
  name: string;
  description: ColumnType<string, string | undefined, string>;
  rubric: string | null;
  created_by: string | null;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0028_evals.sql：评测用例（某次运行的日志快照，不引用原对话）。 */
export interface EvalCasesTable {
  id: Generated<string>;
  set_id: string;
  org_id: string;
  source_conversation_id: string;
  source_run_id: string;
  agent_version: number;
  title: string;
  snapshot: Json<unknown>;
  snapshot_bytes: number;
  replayable_steps: ColumnType<number, number | undefined, number>;
  /** 两种回放模式的计划（`StoredCasePlan`），写入时算好。 */
  plan_step: Json<unknown>;
  plan_run: Json<unknown>;
  /** 用例原版本的模型（`ModelRef`）；没有定义时为 null。 */
  base_model: ColumnType<unknown | null, string | null | undefined, string | null>;
  added_by: string | null;
  created_at: Ts;
}

export type EvalRunStatus = "queued" | "running" | "completed" | "cancelled" | "capped" | "failed";

/** 0028_evals.sql：评测运行（T4 起写入）。 */
export interface EvalRunsTable {
  id: Generated<string>;
  org_id: string;
  set_id: string;
  mode: "step" | "run";
  candidate: Json<unknown>;
  judge: ColumnType<boolean, boolean | undefined, boolean>;
  token_cap: Int8;
  tokens_used: Int8;
  status: ColumnType<EvalRunStatus, EvalRunStatus | undefined, EvalRunStatus>;
  cases_total: number;
  cases_done: ColumnType<number, number | undefined, number>;
  consecutive_errors: ColumnType<number, number | undefined, number>;
  error: ColumnType<unknown | null, string | null | undefined, string | null>;
  estimate: Json<unknown>;
  created_by: string | null;
  created_at: Ts;
  started_at: TsNullable;
  finished_at: TsNullable;
}

export type EvalResultStatus = "pending" | "running" | "done" | "error" | "skipped";
/** 0029：评委状态（pending = 结果已 done、评委还没做）。 */
export type JudgeStatus = "none" | "pending" | "done" | "error" | "skipped";

/** 0028_evals.sql：评测结果（每用例一行或每步一行，T4 起写入）。 */
export interface EvalResultsTable {
  id: Generated<string>;
  run_id: string;
  case_id: string;
  org_id: string;
  step: number | null;
  model_call_seq: ColumnType<
    string | null,
    number | string | null | undefined,
    number | string | null
  >;
  status: ColumnType<EvalResultStatus, EvalResultStatus | undefined, EvalResultStatus>;
  baseline: ColumnType<unknown | null, string | null | undefined, string | null>;
  candidate: ColumnType<unknown | null, string | null | undefined, string | null>;
  diff: ColumnType<unknown | null, string | null | undefined, string | null>;
  judge: ColumnType<unknown | null, string | null | undefined, string | null>;
  drift: ColumnType<string[], string[] | undefined, string[]>;
  error: ColumnType<unknown | null, string | null | undefined, string | null>;
  eval_conversation_id: string | null;
  claimed_by: ColumnType<string | null, string | null | undefined, string | null>;
  judge_status: ColumnType<JudgeStatus, JudgeStatus | undefined, JudgeStatus>;
  label: "pass" | "fail" | null;
  label_note: string | null;
  labeled_by: string | null;
  labeled_at: TsNullable;
  created_at: Ts;
  updated_at: Ts;
}

/**
 * 内核 schema（capybara）的表结构，逐列对应 0002_secrets.sql（secrets）、0003_identity.sql、
 * 0005_agents.sql、0006_conversations.sql、0007_checkpoints.sql、0010_tools.sql、0011_approvals_spec.sql、0016_plugin_permissions.sql、0018_channels.sql 与 0019_identity_trust.sql。
 */
/** 0030, renamed in 0041: content-addressed extension packages (sha256 = the whole tgz). */
export interface ExtensionPackagesTable {
  sha256: string;
  /** The extension manifest name. */
  name: string;
  /** The npm package name from package.json. */
  package_name: string;
  version: string;
  size: Int8;
  /**
   * The plugin's reviewed extension section (`PluginExtensionSection` from plugin.json); rows stored
   * before 0.1.0 hold the old `capybara` section of package.json (both carry the static manifest).
   */
  section: Json<unknown>;
  blob_store: "object" | "pg";
  source: "npm" | "file" | "catalog" | "bootstrap";
  source_ref: string;
  uploaded_by: string | null;
  created_at: Ts;
  /** 0066: the plugin.json `displayName`; null without one and for packages stored before 0066. */
  display_name: ColumnType<
    { zh: string; en: string } | null,
    string | null | undefined,
    string | null
  >;
  /** 0235: lowercase hex sha512 of the archive; filled at ingest and backfilled by plan task 1.2b. */
  sha512: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * 0100: catalog display files (plugin icons, connector template icons, setup guide files) by
 * sha256, shared by every version listing one (`catalog/catalog-files.ts`).
 */
export interface CatalogFilesTable {
  sha256: string;
  data: Buffer;
  touched_at: Ts;
}

/** 0030, renamed in 0041: package bytes when there is no object storage. */
export interface ExtensionBlobsTable {
  sha256: string;
  bytes: Buffer;
}

/** 0030, renamed in 0041: one install record (desired state) per extension. */
export interface ExtensionInstallsTable {
  install_generation: Generated<string>;
  name: string;
  sha256: string;
  version: string;
  source: "npm" | "file" | "catalog" | "bootstrap";
  desired_state: ColumnType<"enabled" | "disabled", "enabled" | "disabled" | undefined>;
  migrated_sha: string | null;
  installed_by: string | null;
  installed_at: Ts;
  updated_by: string | null;
  updated_at: Ts;
  /** 0034 (F-AA): the source item when installed through the platform catalog. */
  catalog_item_id: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * 0050: a required bootstrap plugin (enabled in every org without an org config row; cannot be
   * disabled or uninstalled). Written only by the bootstrap step.
   */
  required: ColumnType<boolean, boolean | undefined, boolean>;
  /**
   * 0097: when the desired state last became `enabled` (NULL while disabled). Of two enabled
   * providers of one single-provider extension point (left from before enabling a second was
   * refused) the earliest enabled is the one every replica loads.
   */
  enabled_at: TsNullable;
  /**
   * 0235: the approved revision and the grant generation it was promoted under, or NULL. The
   * foreign key guarantees that grant exists; its state is read at admission.
   */
  approved_version: ColumnType<string | null, string | null | undefined, string | null>;
  approved_sha512: ColumnType<string | null, string | null | undefined, string | null>;
  approved_generation: ColumnType<number | null, number | null | undefined, number | null>;
  /** 0235: a candidate revision waiting for review (it may have no grant), or NULL. */
  candidate_version: ColumnType<string | null, string | null | undefined, string | null>;
  candidate_sha512: ColumnType<string | null, string | null | undefined, string | null>;
}

/** 0266: candidate approval and predecessor identity stay separate from serving authority. */
export interface ExtensionInstallAttemptsTable {
  id: string;
  plugin: string;
  install_generation: string;
  previous_sha: string;
  previous_version: string;
  previous_sha512: string;
  previous_generation: number;
  target_sha: string;
  target_version: string;
  target_sha512: string;
  target_generation: number | null;
  reviewer: Generated<string | null>;
  review_intent: Json<{
    replaceScope: true;
    previousStamp: string | null;
    keys: string[];
    realms: Record<string, string[]>;
    scope: { mode: "all" | "optional" | "named"; orgHashes: string[] };
  } | null>;
  drain_seconds: number;
  review_hash: string;
  config_hash: string;
  phase: Generated<"warming" | "freezing" | "published" | "aborted">;
  expires_at: Ts;
  migrated_at: TsNullable;
  published_generation: Generated<string | null>;
  drain_until: TsNullable;
}

export interface ExtensionInstallParticipantsTable {
  attempt_id: string;
  replica_id: string;
  incarnation: string | null;
  targets_hash: string | null;
  warmed_at: TsNullable;
  frozen_at: TsNullable;
}

/** 0308: deployment-wide profile and serving process incarnations. */
export interface ExtensionProfileTable {
  singleton: Generated<boolean>;
  profile: string;
  generation: Generated<string>;
  batch: string | null;
}

/** 0309. Epochs are PostgreSQL bigint values kept as decimal strings. */
export interface StorageCleanupPolicyTable {
  singleton: Generated<boolean>;
  deployment: string;
  profile_generation: string;
  batch: string;
  version: string;
  sha512: string;
  sha256: string;
  tree_digest: string;
  grant_generation: number;
  alias: string | null;
  policy_digest: string;
  key_id: string;
  credential_tag: string;
  credential_generation: Generated<string>;
  epoch: Generated<string>;
  state: "pending" | "installing" | "enabled" | "whole" | "disabled";
  cause: string;
  withdrawn_epoch: string | null;
  unknown_through: Generated<string>;
}
export interface StorageCleanupAttemptTable {
  operation: string;
  incarnation: string;
  epoch: string;
  spent: Generated<boolean>;
  expires_at: Ts;
}
export interface StorageCleanupChangeTable {
  xid: Generated<string>;
  seq: Generated<string>;
  kind: string;
  version: string | null;
  sha512: string | null;
  generation: number | null;
}
export interface ExtensionProfileLeasesTable {
  incarnation: string;
  generation: string;
  expires_at: Ts;
}

/** 0235: one admin approval bound to an exact package revision (see extensions/revision-grants.ts). */
export interface ExtensionRevisionGrantsTable {
  personal_storage: Generated<string | null>;
  plugin: string;
  version: string;
  /** Lowercase hex sha512 of the package archive. */
  sha512: string;
  /** A new review of the same revision after revocation or retirement is the next generation. */
  generation: number;
  keys: Json<string[]>;
  purposes: Json<{ key: string; zh: string; en: string }[]>;
  purposes_digest: string;
  realms: ColumnType<Record<string, string[]>, string | undefined, string>;
  review_hash: string;
  approval_scope: "all" | "optional" | "named";
  source: "review" | "operator_config" | "operator_cli" | "auto" | "continuity";
  authority: "super_admin" | "operator" | "auto";
  publisher: ColumnType<Record<string, string> | null, string | null | undefined, string | null>;
  publisher_evidence: "verified" | "pin_only" | "none";
  continued_version: ColumnType<string | null, string | null | undefined, string | null>;
  continued_sha512: ColumnType<string | null, string | null | undefined, string | null>;
  continued_generation: ColumnType<number | null, number | null | undefined, number | null>;
  state: ColumnType<
    "approved" | "partially_revoked" | "revoked" | "retired",
    "approved" | undefined,
    "approved" | "partially_revoked" | "revoked" | "retired"
  >;
  revoked_by_keys: ColumnType<boolean, boolean | undefined, boolean>;
  disabled_keys: ColumnType<string[], string | undefined, string>;
  retired_keys: ColumnType<string[], string | undefined, string>;
  retired_forcing: ColumnType<Record<string, string[]>, string | undefined, string>;
  approved_by: string | null;
  approved_at: Ts;
  state_changed_by: ColumnType<string | null, string | null | undefined, string | null>;
  state_changed_at: TsNullable;
}

/** 0235: the orgs of a revision grant whose approval scope is `named`. */
export interface ExtensionRevisionGrantOrgsTable {
  plugin: string;
  version: string;
  sha512: string;
  generation: number;
  org_id: string;
}

export interface ExtensionHandoffTablesTable {
  schema_name: string;
  missing: Generated<boolean>;
  /** 0242: the provisioned handoff relation's OID (recorded by the reconcile). */
  handoff_oid: ColumnType<
    string | null,
    string | number | null | undefined,
    string | number | null
  >;
  /** 0242: its owner when recorded (`capybara_provisioner`). */
  handoff_owner: string | null;
}

export interface ExtensionAdmissionRefusalsTable {
  plugin: string;
  sha256: string;
}

/**
 * 0241: the desired state of an extension's dedicated login. The login name is
 * derived from the database and `name`, never stored. Sealed with the master keyring, AAD
 * `extensionDbLoginAad(name, login, revision)`.
 */
export interface ExtensionDbLoginsTable {
  name: string;
  desired: "active" | "disabled" | "purged";
  generation: Generated<number>;
  password_revision: Generated<number>;
  password_master_key_id: string | null;
  password_sealed: Buffer | null;
  pending_revision: number | null;
  pending_master_key_id: string | null;
  pending_password_sealed: Buffer | null;
  state: Generated<"pending" | "ready" | "disabled" | "failed">;
  error_code: string | null;
  provisioned_at: TsNullable;
  updated_at: Ts;
  /** 0242: the generation the last finished reconcile ran at (none outstanding when equal). */
  reconciled_generation: Generated<number>;
  /** 0242: the generation at which `desired` last changed. */
  desired_generation: Generated<number>;
}

/** 0241: the super admin's confirmed purge of an extension's data, bound to the login row's generation. */
export interface ExtensionDataPurgesTable {
  name: string;
  generation: number;
  /** 0242: the generation the purge was confirmed at (`generation` moves on; this stays). */
  confirmed_generation: number | null;
  /** The confirming super admin; cleared by account erasure (the audit event remains). */
  requested_by: string | null;
  confirmed_at: Ts;
  audit_id: string;
}

/** Which npm package owns an extension name (Ruling P3): written on first install, kept on uninstall. */
export interface ExtensionNameOwnersTable {
  name: string;
  package_name: string;
  created_at: Generated<Date>;
}

/** 0032, renamed in 0041: non-secret fields of the deployment-level extension config (secrets in `secrets`, org_id `_deployment`). */
export interface ExtensionDeploymentConfigsTable {
  plugin: string;
  config: ColumnType<Record<string, unknown>, string | undefined, string>;
  updated_by: string | null;
  updated_at: Ts;
}

/** The deployment grant epoch (migration 0234): one row, advanced by triggers at commit. */
export interface ExtensionGrantEpochTable {
  id: Generated<number>;
  /** bigint; pg returns it as a string. */
  epoch: Generated<string>;
  changed_at: Generated<Date>;
}

/**
 * Isolated extension usage counters (migration 0238): one row per org, plugin, hour and counter,
 * incremented by each replica's 10 s flush (`extensions/isolated/usage.ts`).
 */
export interface ExtensionCapacityOverridesTable {
  plugin: string;
  org_id: string | null;
  overrides: Json;
}

export interface ExtensionLaneDemandTable {
  plugin: string;
  revision: string;
  mode: "org" | "deployment";
  org_id: string | null;
  sampled_at: Ts;
  unary_demand: number;
  stream_demand: number;
}

export interface ExtensionUsageTable {
  org_id: string;
  plugin: string;
  hour: Ts;
  counter: string;
  /** bigint; pg returns it as a string. */
  amount: Int8;
}

/** The flush batches already applied (migration 0238): makes a retried batch count once. */
export interface ExtensionUsageBatchesTable {
  id: string;
  flushed_at: Generated<Date>;
}

/** Each replica's isolation supervisor readiness and revision placements (0239, 0247). */
export interface ExtensionReplicaIsolationTable {
  cutover_protocol: Generated<number | null>;
  cutover_incarnation: Generated<string | null>;
  cutover_reported_at: TsNullable;
  replica_id: string;
  state: "available" | "failing" | "not_configured";
  failed_check: "guard_reachability" | "engine_runtime" | "image" | "postgres_socket" | null;
  message: string | null;
  placement: ColumnType<unknown[], string | undefined, string>;
  http_replica_id: string | null;
  probed_at: TsNullable;
  heartbeat_at: Generated<Date>;
  /** 0257: the permission catalog version the replica runs; null for a replica from before. */
  catalog_version: ColumnType<number | null, number | null | undefined, number | null>;
  /** 0257: when the replica last wrote `catalog_version`; it counts only while `= heartbeat_at`. */
  catalog_reported_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

export interface ExtensionReplicaStatusTable {
  replica_id: string;
  plugin: string;
  version: string;
  sha256: string | null;
  source: "config" | "install";
  state: "loaded" | "failed" | "unloaded" | "pending";
  reason: string | null;
  detail: string | null;
  /** The old version this replica still serves when this row's version did not load (see migration 0030). */
  serving_version: Generated<string | null>;
  /**
   * 0107: the package sha256 this replica actually serves for the plugin (the row's `sha256` when
   * loaded, the older package still running when the row's version is pending or failed, null when
   * none runs). Client code is delivered for the package a live replica serves.
   */
  serving_sha256: Generated<string | null>;
  /**
   * 0244: the sha512 of the revision this replica serves for the plugin (its grant's identity: an
   * install's package digest, a config-declared archive's), null when none runs. The approval seam
   * binds a replica to the grant of exactly this revision.
   */
  serving_sha512: Generated<string | null>;
  http_replica_id: string | null;
  heartbeat_at: Ts;
}

/** A model disabled on the platform (`org_id` null) or in one org (0089, spec B §5.3). */
export interface ModelDisabledTable {
  org_id: string | null;
  provider: string;
  model: string;
  disabled_by: string | null;
  disabled_at: Ts;
}

export interface ModelBudgetUsageTable {
  org_id: string;
  period_start: string;
  bucket: string;
  tokens: string;
  amount: string;
}

export interface ModelBudgetOrgUsageTable extends ModelBudgetUsageTable {
  shard: number;
}

export interface ModelBudgetMemberUsageTable extends ModelBudgetUsageTable {
  account_id: string;
}

export interface AppliedMigrationTable {
  name: string;
  checksum: string;
  applied_at: Ts;
}

/** One model call outside a conversation, e.g. an extension's embed call (0089, spec B §5.4). */
export interface ModelUsageTable {
  id: Generated<string>;
  org_id: string;
  extension: string;
  purpose: string;
  provider: string;
  model: string;
  input_tokens: number;
  /** 0160: the call's kind: `embedding` (default) or `image_generation`. */
  kind: Generated<"embedding" | "image_generation">;
  /** 0160: images the call produced (0 for an embedding call). */
  output_images: Generated<number>;
  /** 0160: the answer's output tokens (0 for an embedding call). */
  output_tokens: Generated<number>;
  /** 0160: the answer's cache read tokens (0 for an embedding call). */
  cache_read_tokens: Generated<number>;
  /** 0160: the answer's cache write tokens (0 for an embedding call). */
  cache_write_tokens: Generated<number>;
  cache_write_by_ttl: Json<CacheWriteByTtl[] | null>;
  price_snapshot: Json<unknown>;
  occurred_at: Ts;
  reported_at: TsNullable;
  /** Set when the row's `usage.report` job gave up after its last attempt. */
  report_failed_at: TsNullable;
}

type NullableText = ColumnType<string | null, string | null | undefined, string | null>;
type NullableTs = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

/** 0113 (renamed in 0188 from the scheduled tasks table): an automation (scheduled tasks spec §4). */
export interface AutomationsTable {
  no_computer: Generated<boolean>;
  device_grant_revision: Generated<number>;
  id: string;
  org_id: string;
  account_id: string;
  agent_id: string;
  name: string;
  prompt: string;
  trigger: ColumnType<AutomationTrigger, string, string>;
  mode: AutomationMode;
  conversation_id: NullableText;
  chat: ColumnType<AutomationChat | null, string | null | undefined, string | null>;
  model: ColumnType<ModelRef | null, string | null | undefined, string | null>;
  effort: NullableText;
  device_id: NullableText;
  status: ColumnType<AutomationStatus, AutomationStatus | undefined, AutomationStatus>;
  pause_reason: ColumnType<
    AutomationPauseReason | null,
    AutomationPauseReason | null | undefined,
    AutomationPauseReason | null
  >;
  paused_by: NullableText;
  next_run_at: NullableTs;
  jitter_seconds: ColumnType<number, number | undefined, number>;
  expires_at: NullableTs;
  consecutive_failures: ColumnType<number, number | undefined, number>;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: NullableTs;
  /** 0189: who made it (collaboration spec §4.1). */
  origin: ColumnType<AutomationOrigin, AutomationOrigin | undefined, AutomationOrigin>;
  /** 0189: whom it acts as; null = the member `account_id` (reserved for agent principals). */
  principal: ColumnType<AutomationPrincipal | null, string | null | undefined, string | null>;
  /** 0189: what a question in an unattended run does; null = the default. */
  unattended_ask: ColumnType<
    AutomationUnattendedAsk | null,
    AutomationUnattendedAsk | null | undefined,
    AutomationUnattendedAsk | null
  >;
  /** 0289: the plugin automation template it was activated from (`plugin` origin only). */
  template_ref: ColumnType<AutomationTemplateRef | null, string | null | undefined, string | null>;
  /** 0289: `available` when the template has a newer version. */
  template_update: ColumnType<
    "available" | null,
    "available" | null | undefined,
    "available" | null
  >;
  /** 0289: overrides the org's coalescing window; null = the org's. */
  coalesce_seconds: ColumnType<number | null, number | null | undefined, number | null>;
}

/** Why a file share was revoked (0161). */
export type FileShareRevokeReason =
  | "creator"
  | "admin"
  | "conversation_deleted"
  | "member_offboarded"
  | "creator_lost_access"
  /** 0190: the library file the share was made from was deleted. */
  | "file_deleted";

/** 0190: a blob's state; `gone` = the hashing job found its object missing. */
export type BlobStatus = "pending" | "ready" | "deleting" | "gone";

/**
 * 0190 (file library spec §1): the bytes, content-addressed per org. `object_key` is relative to
 * `kernel/<org>/`; `sha256` is null only for a migrated blob not hashed yet.
 */
export interface BlobsTable {
  id: string;
  org_id: string;
  sha256: NullableText;
  /** bigint: pg returns it as a string. */
  size: Int8;
  etag: NullableText;
  object_key: string;
  status: BlobStatus;
  /** From when another account's upload may resolve to this blob. */
  dedup_after: Ts;
  created_at: Ts;
}

/** 0190: where a library file came from. */
export type FileOrigin = "upload" | "delivered" | "generated";
/** 0190: `uploading` (presigned, not finalized), `draft` (finalized, not sent), `ready`, `deleted`. */
export type FileStatus = "uploading" | "draft" | "ready" | "deleted";

/**
 * 0190 (file library spec §1): a file a person sees, owned by an account. `blob_id` is null while
 * `uploading` (and may be once `deleted`); `staging_key` is a migrated `uploading` row's old staging key (null for new
 * rows, which stage at `uploads/<id>`); `agent_id` has no foreign key (a label).
 */
export interface FilesTable {
  id: string;
  org_id: string;
  account_id: string;
  blob_id: NullableText;
  name: string;
  content_type: string;
  /** bigint: pg returns it as a string. */
  size: Int8;
  pages: ColumnType<number | null, number | null | undefined, number | null>;
  origin: FileOrigin;
  status: FileStatus;
  agent_id: NullableText;
  source_conversation_id: NullableText;
  source_path: NullableText;
  staging_key: NullableText;
  /** An upload's declared sha256 at create, the verified one from finalize on; null otherwise. */
  sha256: NullableText;
  /** Where an upload was started; null for deliveries and migrated rows. */
  upload_purpose: ColumnType<
    "composer" | "library" | null,
    "composer" | "library" | null | undefined,
    "composer" | "library" | null
  >;
  /**
   * The key and etag of the blob the file was first stored on: the model-visible reference stays
   * the same after the file moves to another blob. With `ref_key` set, `ref_etag` is as recorded.
   */
  ref_key: NullableText;
  ref_etag: NullableText;
  expires_at: NullableTs;
  created_at: Ts;
  deleted_at: NullableTs;
}

/** 0190: which conversation refers to which file; `first_seq` the event that first referred to it. */
export interface ConversationFilesTable {
  conversation_id: string;
  file_id: string;
  org_id: string;
  role: "attached" | "delivered";
  /** bigint: pg returns it as a string; null when not known (migrated rows). */
  first_seq: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  created_at: Ts;
}

/** 0164: the platform icon of one purpose (mobile layout spec §10.2.1); no row: the default. */
export interface PlatformIconsTable {
  purpose: "app" | "maskable" | "favicon";
  /** Relative to the kernel's `deployment/` prefix: `platform-icons/<purpose>-<sha256>.<ext>`. */
  object_key: string;
  sha256: string;
  content_type: string;
  updated_at: Ts;
}

/**
 * 0161: a link to a frozen snapshot of one conversation file (file sharing spec §1). The row stays
 * after a revoke or expiry; `blob_id` is null once the snapshot reference is released.
 */
export interface FileSharesTable {
  id: string;
  org_id: string;
  code: string;
  /** 0190: null for a share made from the library (no conversation). */
  conversation_id: NullableText;
  file_id: string;
  source_path: NullableText;
  created_by: string;
  audience: "internal" | "external";
  name: string;
  content_type: string;
  /** bigint: pg returns it as a string. */
  size: ColumnType<string, number | string, number | string>;
  generation: ColumnType<number, number | undefined, number>;
  expires_at: NullableTs;
  revoked_at: NullableTs;
  revoked_by: NullableText;
  revoke_reason: ColumnType<
    FileShareRevokeReason | null,
    FileShareRevokeReason | null | undefined,
    FileShareRevokeReason | null
  >;
  last_opened_at: NullableTs;
  created_at: Ts;
  updated_at: Ts;
  /** 0190: the blob holding the snapshot. */
  blob_id: NullableText;
  /** 0190: the library file the share was made from, when it still exists. */
  source_file_id: NullableText;
}

/**
 * 0113 (renamed in 0188 from the scheduled task runs table): one tick, event fire (0189) or trial
 * run of an automation; unique per (automation, trigger key) when not trial.
 */
export interface AutomationRunsTable {
  no_computer: Generated<boolean>;
  id: string;
  /** 0188: renamed from `task_id`. */
  automation_id: string;
  org_id: string;
  /** 0189: nullable; null for an event run. */
  scheduled_for: ColumnType<Date | null, Date | string | null, Date | string | null>;
  /** 0189: the tick as `Date.toISOString()` for a time run, the event id for an event run. */
  trigger_key: string;
  fired_at: NullableTs;
  trial: ColumnType<boolean, boolean | undefined, boolean>;
  /** A person's "run now" (trial or not): runs even while the task is paused. */
  manual: ColumnType<boolean, boolean | undefined, boolean>;
  conversation_id: NullableText;
  run_id: NullableText;
  status: ColumnType<TaskRunStatus, TaskRunStatus | undefined, TaskRunStatus>;
  skip_reason: ColumnType<
    TaskRunSkipReason | null,
    TaskRunSkipReason | null | undefined,
    TaskRunSkipReason | null
  >;
  error: NullableText;
  missing_grants: ColumnType<string[], string | undefined, string>;
  /** 0189: when the run was recorded (an event run's moment before its claim). */
  created_at: Ts;
}

/**
 * 0189: an event an extension emitted (`ctx.triggers.emit`, collaboration spec §4.2); unique per
 * (org, plugin, dedupe key).
 */
export interface TriggerEventsTable {
  id: string;
  org_id: string;
  plugin: string;
  type: string;
  subject: ColumnType<TriggerSubject, string, string>;
  facts: ColumnType<Record<string, TriggerFactValue>, string | undefined, string>;
  summary: string;
  dedupe_key: string;
  audience: ColumnType<
    { accountId: string; agentId: string } | null,
    string | null | undefined,
    string | null
  >;
  cause_account_id: NullableText;
  cause_run_id: NullableText;
  depth: ColumnType<number, number | undefined, number>;
  state: ColumnType<TriggerEventState, TriggerEventState | undefined, TriggerEventState>;
  created_at: Ts;
}

export type TriggerEventState = "pending" | "dispatched" | "undelivered" | "depth_stopped";

/**
 * 0193: a serializable trigger cause (`ctx.triggers.causeOf`, collaboration spec §4.2): an opaque
 * id bound to the org, the extension that asked for it and the run of the tool call it was made
 * from (with the depth and trigger account the run had then), accepted by `emit`
 * (`cause: { handle }`) until `expires_at`.
 */
export interface TriggerCauseHandlesTable {
  id: string;
  org_id: string;
  plugin: string;
  run_id: string;
  /** The depth an event caused through it gets (the run's at mint time). */
  depth: number;
  /** The run's trigger account at mint time. */
  cause_account_id: NullableText;
  created_at: Ts;
  expires_at: Ts;
}

/** One button of an inbox item as stored (`InboxAction` of the SDK). */
export interface StoredInboxAction {
  id: string;
  label: { zh: string; en: string };
  style?: "primary" | "danger";
  uiAction: { contribution: string; actionId: string; payload?: unknown };
}

export type InboxItemState = "open" | "resolved" | "expired";

export interface ExtensionEffectCancellationsTable {
  id: string;
  plugin: string;
  reason: string;
  cancelled_at: Ts;
}

export interface ExtensionEffectReceiptsTable {
  org_id: string;
  plugin: string;
  kind: string;
  effect_key: string;
  payload_hash: string;
  result: Json<unknown>;
}

/** 0192: a personal inbox item (collaboration spec §4.9), for one person in one org. */
export interface InboxItemsTable {
  id: string;
  org_id: string;
  account_id: string;
  source: "kernel" | "plugin";
  /** The posting extension; null for a kernel item. */
  plugin: NullableText;
  kind: string;
  /** The title as a single string; the English one when the post gave `{ zh, en }`. */
  title: string;
  body: ColumnType<string, string | undefined, string>;
  /** The post's `{ zh, en }` title as given; null when it gave a single string. */
  title_localized: ColumnType<
    { zh: string; en: string } | null,
    string | null | undefined,
    string | null
  >;
  /** The post's `{ zh, en }` body as given; null when it gave a single string or none. */
  body_localized: ColumnType<
    { zh: string; en: string } | null,
    string | null | undefined,
    string | null
  >;
  link: NullableText;
  actions: ColumnType<StoredInboxAction[], string | undefined, string>;
  dedupe_key: NullableText;
  state: ColumnType<InboxItemState, InboxItemState | undefined, InboxItemState>;
  expires_at: Ts;
  created_at: Ts;
  resolved_at: TsNullable;
  /**
   * Structured facts of a kernel item the web renders in its own copy (a declined offer: who
   * declined, for which agent, the subject's absolute URL); null for a plugin item.
   */
  detail: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
}

export type AcceptanceMode = "auto" | "confirm" | "off";

/**
 * 0194: a person's acceptance rule for one trigger source's directed events (collaboration spec
 * §4.4).
 */
export interface AutomationAcceptanceTable {
  org_id: string;
  account_id: string;
  source: string;
  mode: AcceptanceMode;
  updated_at: Ts;
}

export type AutomationOfferState = "open" | "accepted" | "declined" | "expired";

/** 0194: work offered to a person under a `confirm` rule (collaboration spec §4.4). */
export interface AutomationOffersTable {
  id: string;
  org_id: string;
  account_id: string;
  event_id: string;
  source: string;
  agent_id: string;
  automation_id: NullableText;
  inbox_item_id: NullableText;
  state: ColumnType<AutomationOfferState, AutomationOfferState | undefined, AutomationOfferState>;
  created_at: Ts;
  decided_at: TsNullable;
}

/**
 * 0189: an event that reached an automation, and the run that served it (null while it waits:
 * events of one subject coalesce, collaboration spec §4.7).
 */
export interface AutomationEventDeliveriesTable {
  org_id: string;
  automation_id: string;
  event_id: string;
  /** `<subject kind>:<subject id>`. */
  subject_key: string;
  automation_run_id: NullableText;
  created_at: Ts;
}

/** 0189: the one conversation per subject of a `subject`-mode automation (collaboration §4.5). */
export interface AutomationConversationsTable {
  org_id: string;
  automation_id: string;
  subject_kind: string;
  subject_id: string;
  conversation_id: string;
  created_at: Ts;
}

/** 0113 (renamed in 0188 from the scheduled task grants table): an automation's remembered grants (same shape as `conversation_tool_grants`). */
export interface AutomationGrantsTable {
  /** 0188: renamed from `task_id`. */
  automation_id: string;
  tool_key: string;
  spec_hash: string;
  connector_id: string | null;
  created_at: Ts;
}

/** 0001: the per-org data key, wrapped by the master key (ctx/secrets.ts reads it untyped). */
export interface OrgDataKeysTable {
  org_id: string;
  wrapped_key: Buffer;
  master_key_id: string;
  created_at: Ts;
}

/** Per-scope revision counters of the permission authority (migration 0146). */
export interface PermissionAuthorityEpochsTable {
  kind: string;
  id: string;
  revision: ColumnType<number, number | undefined, number>;
  full_revision: Generated<number>;
}

export interface DevicePermissionReportsTable {
  device_id: string;
  provider: string;
  provider_version: string;
  instance_generation: string;
  identity_hash: string;
  report: Json<unknown>;
  observed_at: Ts;
}

export interface DeviceGenerationHighWaterTable {
  device_id: string;
  /** bigint: read as a decimal string. */
  high_water_ms: ColumnType<string, string | number, string | number>;
  updated_at: Ts;
}

export interface DeviceInstanceDestructionsTable {
  confirmed: Generated<boolean>;
  device_id: string;
  provider: string;
  instance_generation: string;
  destroyed_at: Generated<Date>;
}

export interface SandboxOperationPayloadChunksTable {
  operation_id: string;
  slot: "input" | "result";
  sequence: number;
  data: Buffer;
}

export interface PermissionConfigPublicationTable {
  id: string;
  fingerprint: string;
  projection: Json<PermissionConfigProjection>;
  updated_at: Ts;
}

/** The platform writer validates the staged v4 projection before publication. */
export interface PermissionConfigStageTable {
  id: "platform";
  previous_hash: string;
  baseline: ColumnType<unknown, string, string>;
  baseline_hash: string;
}

export interface UsageReportObligationsTable {
  org_id: string;
  job_id: string;
}

export interface DataErasureRequestsTable {
  id: Generated<string>;
  kind: "org" | "account";
  org_id: string | null;
  target_id: string | null;
  generation: Generated<number>;
  stage: Generated<
    | "pending"
    | "blocked"
    | "roots"
    | "objects"
    | "rows"
    | "prefix"
    | "late"
    | "account-orgs"
    | "account-external"
    | "account-final"
    | "done"
  >;
  scope_boundaries: Generated<"third-party-conversation-content"[]>;
  progress: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  blocked_reason: NullableCol<string>;
  due_at: Ts;
  completed_at: TsNullable;
}

export interface RetentionWorkTable {
  id: Generated<string>;
  org_id: string | null;
  kind: "purge" | "org-scan" | "platform-audit";
  target: string;
  generation: Generated<number>;
  state: Generated<"ready" | "blocked" | "done">;
  cursor_id: NullableText;
  usage_cursor: NullableText;
  blocked_reason: NullableText;
  due_at: Ts;
}

export interface RetentionCoverageTable {
  org_id: string;
  usage_incomplete_since: TsNullable;
  runs_incomplete_since: TsNullable;
  usage_incomplete_through: TsNullable;
  runs_incomplete_through: TsNullable;
}

export interface E2bTemplateBuildTable {
  id: string;
  alias: string;
  recipe_digest: string;
  recipe_release: string;
  endpoint_digest: string;
  config_version: string;
  requested_by: string | null;
  phase: E2bBuildPhase;
  step: BuildStep;
  attempt: Generated<number>;
  inventory: Generated<string[]>;
  cursor_token: string | null;
  logs_offset: Generated<number>;
  template_id: string | null;
  build_id: string | null;
  failure: E2bBuildFailure | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  deadline_at: Generated<Date>;
}

export interface KernelDatabase {
  device_e2b_template_builds: E2bTemplateBuildTable;
  data_erasure_requests: DataErasureRequestsTable;
  retention_work: RetentionWorkTable;
  usage_report_obligations: UsageReportObligationsTable;
  retention_coverage: RetentionCoverageTable;
  permission_authority_epochs: PermissionAuthorityEpochsTable;
  accounts: AccountsTable;
  account_avatar_uploads: AccountAvatarUploadsTable;
  device_permission_reports: DevicePermissionReportsTable;
  /** Migration 0155: per-device generation high-water mark; outlives instance rows. */
  device_generation_high_water: DeviceGenerationHighWaterTable;
  /** Migration 0157: provider-confirmed destruction of a cloud instance incarnation. */
  device_instance_destructions: DeviceInstanceDestructionsTable;
  sandbox_operation_intents: SandboxOperationIntentsTable;
  sandbox_operation_payload_chunks: SandboxOperationPayloadChunksTable;
  permission_config_publication: PermissionConfigPublicationTable;
  permission_config_stage: PermissionConfigStageTable;
  org_data_keys: OrgDataKeysTable;
  account_initial_passwords: AccountInitialPasswordsTable;
  platform_sealed_inputs: PlatformSealedInputsTable;
  platform_sealed_reveals: PlatformSealedRevealsTable;
  push_registrations: PushRegistrationsTable;
  push_preferences: PushPreferencesTable;
  identities: IdentitiesTable;
  local_passwords: LocalPasswordsTable;
  orgs: OrgsTable;
  memberships: MembershipsTable;
  invitations: InvitationsTable;
  sessions: SessionsTable;
  api_tokens: ApiTokensTable;
  deployment_settings: DeploymentSettingsTable;
  extension_org_configs: ExtensionOrgConfigsTable;
  extension_org_overrides: ExtensionOrgOverridesTable;
  org_tool_policies: OrgToolPoliciesTable;
  org_git_push_denials: OrgGitPushDenialsTable;
  org_network_allowances: OrgNetworkAllowancesTable;
  audit_events: AuditEventsTable;
  secrets: SecretsTable;
  agents: AgentsTable;
  agent_versions: AgentVersionsTable;
  agent_members: AgentMembersTable;
  conversations: ConversationsTable;
  conversation_events: ConversationEventsTable;
  local_send_windows: LocalSendWindowsTable;
  local_stop_intents: LocalStopIntentsTable;
  conversation_local_read_slots: ConversationLocalReadSlotsTable;
  conversation_output_reads: ConversationOutputReadsTable;
  sidebar_pins: SidebarPinsTable;
  conversation_queue: ConversationQueueTable;
  file_previewers: FilePreviewersTable;
  platform_capability_denials: PlatformCapabilityDenialsTable;
  org_capability_denials: OrgCapabilityDenialsTable;
  platform_extension_point_defaults: PlatformExtensionPointDefaultsTable;
  org_extension_point_defaults: OrgExtensionPointDefaultsTable;
  runs: RunsTable;
  run_recovery_cursors: RunRecoveryCursorsTable;
  subagent_dispatches: SubagentDispatchesTable;
  agent_templates: AgentTemplatesTable;
  agent_template_versions: AgentTemplateVersionsTable;
  lg_checkpoints: LgCheckpointsTable;
  lg_checkpoint_writes: LgCheckpointWritesTable;
  connectors: ConnectorsTable;
  connector_tools: ConnectorToolsTable;
  connector_tool_account_policies: ConnectorToolAccountPoliciesTable;
  tool_grants: ToolGrantsTable;
  conversation_tool_grants: ConversationToolGrantsTable;
  approvals: ApprovalsTable;
  permission_call_grants: PermissionCallGrantsTable;
  questions: QuestionsTable;
  tool_outputs: ToolOutputsTable;
  tool_specs: ToolSpecsTable;
  channel_connections: ChannelConnectionsTable;
  channel_threads: ChannelThreadsTable;
  channel_deliveries: ChannelDeliveriesTable;
  channel_card_messages: ChannelCardMessagesTable;
  org_anonymous_accounts: OrgAnonymousAccountsTable;
  directory_exclusions: DirectoryExclusionsTable;
  directory_sync_state: DirectorySyncStateTable;
  attachments: AttachmentsTable;
  devices: DevicesTable;
  device_instances: DeviceInstancesTable;
  device_defaults: DeviceDefaultsTable;
  device_restart_cursors: RestartCursor;
  device_restart_attempts: RestartAttempt;
  device_restart_work: RestartWork;
  device_restart_reviews: RestartReview;
  device_restart_challenges: RestartChallenge;
  device_restart_receipts: RestartReceipt;
  device_machines: DeviceMachinesTable;
  device_relogin: DeviceReloginTable;
  device_delegations: DeviceDelegationsTable;
  device_owner_consents: DeviceOwnerConsentsTable;
  device_person_modes: DevicePersonModesTable;
  device_withdrawals: DeviceWithdrawalsTable;
  device_work_bindings: DeviceWorkBindingsTable;
  device_cleanup_routes: DeviceCleanupRoutesTable;
  device_cleanup_credentials: DeviceCleanupCredentialsTable;
  device_create_intents: DeviceCreateIntentsTable;
  device_erasure_passes: DeviceErasurePassesTable;
  device_cleanup_digest_keys: DeviceCleanupDigestKeysTable;
  device_cleanup_digests: DeviceCleanupDigestsTable;
  device_cleanup_resources: DeviceCleanupResourcesTable;
  device_cleanup_recovery: DeviceCleanupRecoveryTable;
  device_cleanup_lookups: DeviceCleanupLookupsTable;
  device_orphan_tickets: DeviceOrphanTicketsTable;
  device_orphan_expiry: DeviceOrphanExpiryTable;
  device_orphan_records: DeviceOrphanRecordsTable;
  device_cleanup_retired_fingerprints: DeviceCleanupRetiredFingerprintsTable;
  device_provider_allocations: DeviceProviderAllocationsTable;
  device_provider_stop_evidence: DeviceProviderStopEvidenceTable;
  device_enrollment_debts: DeviceEnrollmentDebtsTable;
  device_work_dependencies: DeviceWorkDependenciesTable;
  device_projects: DeviceProjectsTable;
  device_conversation_notices: DeviceConversationNoticesTable;
  device_loopback_grants: DeviceLoopbackGrantsTable;
  device_listing_changes: DeviceListingChangesTable;
  device_site_grants: DeviceSiteGrantsTable;
  device_service_network_history: ServiceNetworkHistoryTable;
  device_service_access_minutes: ServiceAccessMinutesTable;
  device_service_access_events: ServiceAccessEventsTable;
  device_service_networks: DeviceServiceNetworksTable;
  device_private_hosts: DevicePrivateHostsTable;
  conversation_device_directories: ConversationDeviceDirectoriesTable;
  device_service_placements: DeviceServicePlacementsTable;
  device_local_launches: DeviceLocalLaunchesTable;
  device_host_decisions: DeviceHostDecisionsTable;
  device_host_services: DeviceHostServicesTable;
  device_host_service_starts: DeviceHostServiceStartsTable;
  device_engine_pairings: DeviceEnginePairingsTable;
  device_e2b_marker_check: DeviceE2bMarkerCheckTable;
  device_e2b_network: DeviceE2bNetworkTable;
  device_docker_service_tags: DeviceDockerServiceTagsTable;
  device_e2b_tags: DeviceE2bTagsTable;
  device_e2b_backstop: DeviceE2bBackstopTable;
  device_e2b_inventory_sightings: DeviceE2bInventorySightingsTable;
  device_service_events: DeviceServiceEventsTable;
  device_service_event_cursors: DeviceServiceEventCursorsTable;
  background_tasks: BackgroundTasksTable;
  automations: AutomationsTable;
  automation_runs: AutomationRunsTable;
  automation_grants: AutomationGrantsTable;
  trigger_events: TriggerEventsTable;
  trigger_cause_handles: TriggerCauseHandlesTable;
  inbox_items: InboxItemsTable;
  extension_effect_receipts: ExtensionEffectReceiptsTable;
  extension_effect_cancellations: ExtensionEffectCancellationsTable;
  automation_acceptance: AutomationAcceptanceTable;
  automation_offers: AutomationOffersTable;
  automation_event_deliveries: AutomationEventDeliveriesTable;
  automation_conversations: AutomationConversationsTable;
  file_shares: FileSharesTable;
  blobs: BlobsTable;
  files: FilesTable;
  conversation_files: ConversationFilesTable;
  platform_icons: PlatformIconsTable;
  skills: SkillsTable;
  skill_versions: SkillVersionsTable;
  skill_change_requests: SkillChangeRequestsTable;
  model_prices: ModelPricesTable;
  eval_sets: EvalSetsTable;
  eval_cases: EvalCasesTable;
  eval_runs: EvalRunsTable;
  eval_results: EvalResultsTable;
  model_purpose_mappings: ModelPurposeMappingsTable;
  model_disabled: ModelDisabledTable;
  model_usage: ModelUsageTable;
  model_budget_org_usage: ModelBudgetOrgUsageTable;
  model_budget_member_usage: ModelBudgetMemberUsageTable;
  _migrations: AppliedMigrationTable;
  extension_packages: ExtensionPackagesTable;
  extension_blobs: ExtensionBlobsTable;
  extension_installs: ExtensionInstallsTable;
  extension_install_attempts: ExtensionInstallAttemptsTable;
  extension_install_participants: ExtensionInstallParticipantsTable;
  extension_storage_cleanup_policy: StorageCleanupPolicyTable;
  extension_storage_cleanup_attempts: StorageCleanupAttemptTable;
  extension_storage_cleanup_changes: StorageCleanupChangeTable;
  extension_profile: ExtensionProfileTable;
  extension_profile_leases: ExtensionProfileLeasesTable;
  extension_revision_grants: ExtensionRevisionGrantsTable;
  extension_revision_grant_orgs: ExtensionRevisionGrantOrgsTable;
  extension_replica_status: ExtensionReplicaStatusTable;
  extension_replica_isolation: ExtensionReplicaIsolationTable;
  extension_grant_epoch: ExtensionGrantEpochTable;
  extension_capacity_overrides: ExtensionCapacityOverridesTable;
  extension_lane_demand: ExtensionLaneDemandTable;
  extension_usage: ExtensionUsageTable;
  extension_usage_batches: ExtensionUsageBatchesTable;
  extension_name_owners: ExtensionNameOwnersTable;
  extension_handoff_tables: ExtensionHandoffTablesTable;
  extension_admission_refusals: ExtensionAdmissionRefusalsTable;
  extension_db_logins: ExtensionDbLoginsTable;
  extension_data_purges: ExtensionDataPurgesTable;
  extension_deployment_configs: ExtensionDeploymentConfigsTable;
  catalog_items: CatalogItemsTable;
  catalog_item_versions: CatalogItemVersionsTable;
  catalog_files: CatalogFilesTable;
  marketplaces: MarketplacesTable;
  marketplace_entries: MarketplaceEntriesTable;
  marketplace_icons: MarketplaceIconsTable;
  marketplace_icon_failures: MarketplaceIconFailuresTable;
  plugin_import_staging: PluginImportStagingTable;
  catalog_requests: CatalogRequestsTable;
  catalog_org_grants: CatalogOrgGrantsTable;
  catalog_dependency_edges: CatalogDependencyEdgesTable;
  catalog_item_scope_orgs: CatalogItemScopeOrgsTable;
  catalog_item_org_switches: CatalogItemOrgSwitchesTable;
  platform_skills: PlatformSkillsTable;
  platform_skill_versions: PlatformSkillVersionsTable;
  platform_agent_templates: PlatformAgentTemplatesTable;
  platform_agent_template_versions: PlatformAgentTemplateVersionsTable;
  platform_connector_templates: PlatformConnectorTemplatesTable;
  platform_themes: PlatformThemesTable;
  platform_theme_versions: PlatformThemeVersionsTable;
  component_scope_orgs: ComponentScopeOrgsTable;
  component_org_switches: ComponentOrgSwitchesTable;
  plugin_installs: PluginInstallsTable;
  plugin_install_components: PluginInstallComponentsTable;
  extension_catalog_sources: ExtensionCatalogSourcesTable;
  bootstrap_runs: BootstrapRunsTable;
  bootstrap_run_started: BootstrapRunStartedTable;
  org_notices: OrgNoticesTable;
  platform_notices: PlatformNoticesTable;
  plugin_effect_work: PluginEffectWorkTable;
  extension_client_builds: ExtensionClientBuildsTable;
  client_build_loads: ClientBuildLoadsTable;
  extension_kill_exposures: ExtensionKillExposuresTable;
  extension_kill_notification_orgs: ExtensionKillNotificationOrgsTable;
  extension_kill_snapshots: ExtensionKillSnapshotsTable;
  extension_client_reports: ExtensionClientReportsTable;
  outbox: OutboxTable;
}

/**
 * 0119: the transactional outbox (transactional outbox spec §4). A row is a BullMQ job owed by a
 * committed transaction; deleted on delivery, so only dead rows (`dead_at` set) stay.
 */
export interface OutboxTable {
  /** bigint identity; the pg driver reads it as a string. */
  id: Generated<string>;
  queue: string;
  job_name: string;
  /** Unique per queue: a second add of the same job before delivery is a no-op. */
  job_id: string;
  data: Json;
  /** The job's delay target; null runs it now. */
  run_at: Date | null;
  /** Null for platform work. */
  org_id: string | null;
  attempts: Generated<number>;
  next_attempt_at: Generated<Date>;
  last_error: string | null;
  dead_at: Date | null;
  created_at: Generated<Date>;
}

/**
 * 0107: the client files of an extension package (client extensions spec §9.1), keyed by the
 * package sha256 (the build id). Paths are the manifest keys (`./dist/client/...`); the files live
 * in object storage under `deployment/<object_prefix>`.
 */
export interface ExtensionClientBuildsTable {
  package_sha256: string;
  plugin: string;
  /** `./dist/client/client.mjs`, or null for CSS-only decoration. */
  entry: string | null;
  styles: ColumnType<string[], string[], string[]>;
  assets: ColumnType<string[], string[], string[]>;
  /** Manifest key -> `sha384-<base64>`, checked against the bytes when stored. */
  integrity: Json<Record<string, string>>;
  /** Manifest key -> size in bytes. */
  sizes: Json<Record<string, number>>;
  api_version: number;
  /** Relative to `deployment/`: `platform/client/<plugin>/<sha256>/`. */
  object_prefix: string;
  created_at: Ts;
}

/**
 * 0248: the first time an account loaded a client build's entry (browser kill containment design
 * §5.1): who ran a build, for a kill's exposure report. Deployment data, no org_id.
 */
export interface ClientBuildLoadsTable {
  account_id: string;
  /** The build: `extension_client_builds.package_sha256`. */
  build: string;
  first_loaded_at: Generated<Date>;
}

/** 0251: the organizations owed an in-page kill notification. */
export interface ExtensionKillNotificationOrgsTable {
  job_id: string;
  org_id: string;
}

/** 0251: the erasable, deployment-wide input to a pending browser kill exposure report. */
export interface ExtensionKillSnapshotsTable {
  id: Generated<string>;
  evidence: Json<BrowserKillEvidence>;
}

/** 0249: the immutable identifiers and time window of a browser kill's exposure. */
export interface ExtensionKillExposuresTable {
  id: Generated<string>;
  plugin: string;
  version: string;
  sha512: string;
  generation: number;
  builds: string[];
  suspected_compromise: Generated<boolean>;
  window_start: ColumnType<Date, Date, Date>;
  window_end: ColumnType<Date, Date, Date>;
  computed_at: Ts;
  report: Json<BrowserKillExposure>;
}

/** 0107: crash and load reports of client code (client extensions spec §10.4). */
export interface ExtensionClientReportsTable {
  plugin: string;
  build: string;
  /** Null for admin pages. */
  org_id: string | null;
  contribution: string | null;
  kind: "load" | "render" | "event" | "api" | "budget";
  count: Generated<number>;
  first_at: Ts;
  last_at: Ts;
  last_message: string;
}

/** 0084 (0121 dropped `skill_renamed`): the kinds of {@link OrgNoticesTable}. */
export type OrgNoticeKind = "item_shared" | "shared_item_updated";

/** 0082: a notice for an org's admins (an inbox item), until one of them dismisses it. */
export interface OrgNoticesTable {
  id: string;
  org_id: string;
  kind: OrgNoticeKind;
  /** The kind's shape (`OrgNoticeDetails` in `inbox/org-notices.ts`). */
  detail: Json<Record<string, unknown>>;
  created_at: Ts;
  dismissed_at: TsNullable;
  dismissed_by: NullableCol<string>;
}

/**
 * 0084: a notice for the super admins (platform inbox), until one of them dismisses it; 0173
 * added `push_auth_failed` (at most one open per plugin).
 */
export interface PlatformNoticesTable {
  id: string;
  kind: "ownership_transferred" | "push_auth_failed";
  detail: Json<Record<string, unknown>>;
  created_at: Ts;
  dismissed_at: TsNullable;
  dismissed_by: NullableCol<string>;
}

/**
 * 0083: what a failed scope sync attempt was doing: turning the plugin on, off, or installing the
 * dependencies a platform update added to a live install.
 */
export type ScopeSyncOp = "install" | "update" | "uninstall" | "dependencies";

/** The latest owed or settled generation of a plugin's effects in one org. */
export interface PluginEffectWorkTable {
  item_id: string;
  org_id: string;
  generation: string;
  state: "pending" | "settled";
  generation_started_at: Ts;
  updated_at: Ts;
}

/** 0050: one row per bootstrap manifest the bootstrap step completed. */
export interface BootstrapRunsTable {
  /** sha256 (hex) of the bootstrap manifest. */
  manifest_sha256: string;
  completed_at: Ts;
  results: ColumnType<unknown, string, string>;
  /**
   * 0178: sha256 (hex) of the extra manifest's part of the run (`bootstrapExtraSha256`); null
   * without an extra manifest and in older rows.
   */
  extra_sha256: ColumnType<string | null, string | null | undefined, string | null>;
}

/** 0178: the bootstrap run that has started writing and not completed (at most one row). */
export interface BootstrapRunStartedTable {
  singleton: ColumnType<boolean, boolean | undefined, never>;
  manifest_sha256: string;
  /** The names of the run's entries from the extra manifest (a JSON array of strings). */
  extra_plugins: ColumnType<unknown, string, string>;
  started_at: Ts;
}

/** 0034_directory.sql, renamed in 0042, one kind (plugin) since 0044: platform catalog items. */
export interface CatalogItemsTable {
  id: string;
  /** The plugin name (one live item per name). */
  name: string;
  /** 0046: null for a git plugin without package.json. */
  package_name: string | null;
  publisher: string;
  display_name: ColumnType<
    { zh: string; en: string } | null,
    string | null | undefined,
    string | null
  >;
  description: string;
  policy: ColumnType<
    "allow" | "needs_approval" | "disabled",
    "allow" | "needs_approval" | "disabled" | undefined,
    "allow" | "needs_approval" | "disabled"
  >;
  latest_version: string;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Ts;
  deleted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** 0035, renamed in 0042: the marketplace it was imported from (null once that is deleted). */
  marketplace_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0075: who the plugin is offered to (`named`: the rows of `catalog_item_scope_orgs`). */
  scope: ColumnType<
    "all" | "optional" | "named",
    "all" | "optional" | "named" | undefined,
    "all" | "optional" | "named"
  >;
  /** 0075: shipped with the deployment (required bootstrap plugins); always scope `all`. */
  builtin: ColumnType<boolean, boolean | undefined, boolean>;
  /** 0075: switched off for every org by the super admin. */
  disabled: ColumnType<boolean, boolean | undefined, boolean>;
  /** 0075: unused since design review 2026-11-16; dropped by a later contract migration. */
  scope_version: ColumnType<number, number | undefined, number>;
  /** 0077: orgs outside a `named` item's list see it as requestable (never usable). */
  shown_to_others: ColumnType<boolean, boolean | undefined, boolean>;
  /** 0082: the version its platform components were last written from (null: never). */
  platform_synced_version: NullableCol<string>;
  /** 0084: the owning org (null = the platform). */
  owner_org_id: NullableDflt<string>;
  /** 0084: the owner shares it with other orgs (the gate is `owner_org_id IS NULL OR shareable`). */
  shareable: Dflt<boolean>;
  /** 0084: an upload waits for the super admin's confirmation of its permission digest. */
  /** 0084: the uploaded version not yet confirmed. */
}

/** 0229: selected deployment versions and their resolved dependency targets. */
export interface CatalogDependencyEdgesTable {
  item_id: string;
  item_version: string;
  dependency_name: string;
  template_id: string;
  dependency_item_id: string | null;
  dependency_version: string | null;
}

/** 0075: the orgs a `named` item is offered to. */
export interface CatalogItemScopeOrgsTable {
  item_id: string;
  org_id: string;
}

/** 0075: an org's on / off switch of an item's components. */
export interface CatalogItemOrgSwitchesTable {
  item_id: string;
  org_id: string;
  enabled: boolean;
  updated_by: NullableCol<string>;
  updated_at: Ts;
}

type ScopeMode = "follow" | "own";
type ComponentScope = "all" | "optional" | "named";
type ComponentKind = "skill" | "agent_template" | "connector_template" | "theme";
type Dflt<T> = ColumnType<T, T | undefined, T>;
type NullableDflt<T> = ColumnType<T | null, T | null | undefined, T | null>;

/** 0081: the scope columns every platform component carries (ruling C2). */
interface PlatformScopeColumns {
  scope_mode: Dflt<ScopeMode>;
  scope: Dflt<ComponentScope>;
  disabled: Dflt<boolean>;
  shown_to_others: Dflt<boolean>;
  /** Unused since design review 2026-11-16; dropped by a later contract migration. */
  scope_version: Dflt<number>;
}

/** 0081: a skill owned by the deployment (ruling A2). */
export interface PlatformSkillsTable extends PlatformScopeColumns {
  id: string;
  /** 0084: the owning org (null = the platform). */
  owner_org_id: NullableDflt<string>;
  /** 0084: the org it was created in; never changed (F27). */
  origin_org_id: NullableDflt<string>;
  /** 0084: the owner shares it with other orgs. */
  shareable: Dflt<boolean>;
  catalog_item_id: NullableDflt<string>;
  plugin_name: NullableDflt<string>;
  name: string;
  description: string;
  description_zh: NullableDflt<string>;
  current_version: number;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0081: one version of a platform skill; files live under `object_prefix` in `deployment/`. */
export interface PlatformSkillVersionsTable {
  skill_id: string;
  version: number;
  manifest: Json<SkillManifest>;
  object_prefix: string;
  catalog_version: NullableDflt<string>;
  source_format: Dflt<SourceFormat>;
  suggest_pinned: Dflt<boolean>;
  updated_on_own: Dflt<boolean>;
  created_by: NullableDflt<string>;
  created_at: Ts;
}

/** 0081: an agent template owned by the deployment. */
export interface PlatformAgentTemplatesTable extends PlatformScopeColumns {
  id: string;
  /** 0084: the owning org (null = the platform). */
  owner_org_id: NullableDflt<string>;
  /** 0084: the org it was created in; never changed (F27). */
  origin_org_id: NullableDflt<string>;
  /** 0084: the owner shares it with other orgs. */
  shareable: Dflt<boolean>;
  catalog_item_id: NullableDflt<string>;
  plugin_name: NullableDflt<string>;
  name: string;
  description: NullableDflt<string>;
  description_zh: NullableDflt<string>;
  current_version: number;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0081: one version of a platform agent template. */
export interface PlatformAgentTemplateVersionsTable {
  template_id: string;
  version: number;
  definition: Json<unknown>;
  object_prefix: NullableDflt<string>;
  catalog_version: NullableDflt<string>;
  source_format: Dflt<SourceFormat>;
  suggest_pinned: Dflt<boolean>;
  updated_on_own: Dflt<boolean>;
  created_by: NullableDflt<string>;
  created_at: Ts;
}

/** 0081: a connector template of a catalog item, with its own scope; connectors stay per org. */
export interface PlatformConnectorTemplatesTable extends PlatformScopeColumns {
  id: string;
  /** 0084: the owning org (null = the platform). */
  owner_org_id: NullableDflt<string>;
  /** 0084: the owner shares it with other orgs. */
  shareable: Dflt<boolean>;
  catalog_item_id: string;
  template_id: string;
  current_version: string;
  file: Json<unknown>;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/** 0093: a theme (themes spec §6); every theme comes from a plugin, owned by the platform or an org. */
export interface PlatformThemesTable extends PlatformScopeColumns {
  id: string;
  /** The owning org (null = the platform). */
  owner_org_id: NullableDflt<string>;
  /** The org it was created in; never changed. */
  origin_org_id: NullableDflt<string>;
  /** The owner shares it with other orgs. */
  shareable: Dflt<boolean>;
  catalog_item_id: NullableDflt<string>;
  plugin_name: NullableDflt<string>;
  name: string;
  description: NullableDflt<string>;
  description_zh: NullableDflt<string>;
  current_version: number;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: TsNullable;
}

/**
 * 0093: one version of a theme; `definition` is the parsed theme file, its fonts and logo live
 * under `object_prefix` in `deployment/` (null without assets).
 */
export interface PlatformThemeVersionsTable {
  theme_id: string;
  version: number;
  definition: Json<ParsedTheme>;
  object_prefix: NullableDflt<string>;
  catalog_version: NullableDflt<string>;
  updated_on_own: Dflt<boolean>;
  created_by: NullableDflt<string>;
  created_at: Ts;
}

/** 0081: the orgs an own-scope `named` component is offered to. */
export interface ComponentScopeOrgsTable {
  kind: ComponentKind;
  component_id: string;
  org_id: string;
}

/** 0081: an org's on / off switch of a component. */
export interface ComponentOrgSwitchesTable {
  kind: ComponentKind | "extension";
  component_id: string;
  org_id: string;
  enabled: boolean;
  updated_by: NullableCol<string>;
  updated_at: Ts;
}

/**
 * 0034, renamed in 0042, reshaped in 0044: the versions of a platform catalog item. `manifest` is
 * the normalized plugin.json (skills and connector templates listed explicitly); `extension_sha256`
 * the plugin's extension package in `extension_packages` (null without an extension); `files` the
 * version's stored files: display files (icons, setup guide files) in `catalog_files` (0100), the
 * rest (skills, connector and agent templates) under `object_prefix`.
 */
export interface CatalogItemVersionsTable {
  /** Named plugin display files, by content hash. */
  icons: ColumnType<Record<string, { light: string; dark?: string }>, string | undefined, string>;
  item_id: string;
  version: string;
  manifest: Json<unknown>;
  source: "file" | "npm" | "marketplace" | "git" | "bootstrap";
  source_ref: string;
  integrity: string | null;
  /** 0046: where the plugin came from (git location, archive URL or npm registry). */
  source_detail: ColumnType<
    Record<string, unknown> | null,
    string | null | undefined,
    string | null
  >;
  /** 0046: the content digest of the imported files (null before phase A1). */
  content_digest: ColumnType<string | null, string | null | undefined, string | null>;
  object_prefix: string | null;
  extension_sha256: string | null;
  files: Json<{ path: string; size: number; sha256: string }[]>;
  /** 0289: the version's parsed automation templates with their hashes. */
  automation_templates: ColumnType<
    { template: AutomationTemplate; hash: string }[],
    string | undefined,
    string
  >;
  size: Int8;
  imported_by: string | null;
  imported_at: Generated<Date>;
  /** 0051: the format the version was read from. */
  source_format: ColumnType<SourceFormat, SourceFormat | undefined, SourceFormat>;
  /** 0051: the translation report of a Claude Code plugin (null for a native plugin). */
  translation: ColumnType<unknown | null, string | null | undefined, string | null>;
  /** 0051: the root LICENSE text (at most 64 KiB). */
  license_text: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0051: the root LICENSE was too long (or not UTF-8) to store. */
  license_truncated: ColumnType<boolean, boolean | undefined, boolean>;
  /**
   * 0084 (ruling P3-52): when the version was applied or confirmed (default: written; an org's
   * upload writes null until applied). Only applied, not rejected versions serve other orgs.
   */
  applied_at: TsNullable;
  /** 0084 (ruling P3-52): when the super admin rejected this pending org version. */
  /**
   * 0107: the keys of `suggestedAppearance.replacements` in plugin.json order (jsonb does not keep
   * key order); null without replacements.
   */
  appearance_order: ColumnType<string[] | null, string[] | null | undefined, string[] | null>;
}

/** 0035_catalogs.sql, renamed in 0042: marketplaces (official / custom). */
export interface MarketplacesTable {
  id: string;
  name: string;
  url: string;
  mirrors: Json<string[]>;
  builtin: ColumnType<boolean, boolean | undefined, boolean>;
  enabled: ColumnType<boolean, boolean | undefined, boolean>;
  etag: ColumnType<string | null, string | null | undefined, string | null>;
  last_refreshed_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  last_status: ColumnType<
    "ok" | "error" | "never",
    "ok" | "error" | "never" | undefined,
    "ok" | "error" | "never"
  >;
  last_error: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Generated<Date>;
  /** 0046: http (a marketplace.json URL) or git (a repository). */
  form: ColumnType<"http" | "git", "http" | "git" | undefined, "http" | "git">;
  /** 0046: the git ref a git marketplace follows (null = the remote HEAD). */
  ref: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0046: the commit of a git marketplace's last successful refresh. */
  last_commit: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0046: the manifest's `owner.name` at the last successful refresh. */
  owner_name: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0051: entries the last successful refresh could not store (`{ name, reason }[]`). */
  skipped: ColumnType<{ name: string; reason: string }[], string | undefined, string>;
  /** 0101: the git commit whose repository-path icons were last stored completely. */
  icons_commit: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0169: `config` when the deployment config (bootstrap.extraManifest) owns the row. */
  managed: ColumnType<"config" | null, "config" | null | undefined, "config" | null>;
  /** 0169: the Basic auth username sent with the git token (null: x-access-token). */
  username: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * 0035, renamed in 0042, reshaped in 0044: cached marketplace entries (replaced as a whole on each
 * successful refresh). One row per `marketplace.json` entry, keyed `(source_id, name, version)`;
 * `version` is `''` for an entry without one; `npm` is the npm package of an npm source (else null).
 */
export interface MarketplaceEntriesTable {
  source_id: string;
  name: string;
  version: ColumnType<string, string | undefined, string>;
  npm: ColumnType<string | null, string | null | undefined, string | null>;
  entry: Json<unknown>;
  /** 0047: the branch head of a branch-following git entry already imported (null: unknown). */
  head_commit: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0048: the git tree oid of the entry's plugin directory (path entries; git entries with a path). */
  tree_oid: ColumnType<string | null, string | null | undefined, string | null>;
  /** 0051: the Claude marketplace entry's overlay (`ClaudeEntryOverlay`; null for a Capybara entry). */
  claude: ColumnType<unknown | null, string | null | undefined, string | null>;
  updated_at: Ts;
}

/**
 * 0101: marketplace entry icons, one per (marketplace, the entry's `icon` as written), downloaded
 * on refresh (`catalog/marketplace-icons.ts`).
 */
export interface MarketplaceIconsTable {
  source_id: string;
  ref: string;
  sha256: string;
  content_type: "image/svg+xml" | "image/png";
  data: Buffer;
  fetched_at: Ts;
}

/** 0101: icon URLs whose last download failed, retried after a backoff. */
export interface MarketplaceIconFailuresTable {
  source_id: string;
  ref: string;
  failed_at: Ts;
  attempts: ColumnType<number, number | undefined, number>;
}

/**
 * 0036_app_import_staging.sql, renamed in 0043, reshaped in 0044: a staged plugin import (written by
 * prepare, deleted by confirm, expires after 24 hours). `manifest` holds what confirm writes.
 */
export interface PluginImportStagingTable {
  id: string;
  /** 0084: the org whose upload this is (null: the super admin's import). */
  org_id: NullableDflt<string>;
  review: Json<unknown>;
  manifest: Json<unknown>;
  object_prefix: string | null;
  source: Json<unknown>;
  created_by: string | null;
  created_at: Generated<Date>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
}

type NullableCol<T> = ColumnType<T | null, T | null | undefined, T | null>;

/** 0077 / 0085 / 0115: the kinds of a catalog request. */
type CatalogRequestKindCol = "access" | "import" | "enable" | "connector_setup";

/**
 * 0037, renamed in 0042, kinds since 0077: an org's catalog requests. `stage` (org / deployment) is
 * still written (`enable` -> org, else deployment) but no longer read.
 */
export interface CatalogRequestsTable {
  id: string;
  org_id: string;
  /** 0077: null for an `import` request until its confirm writes the item. */
  item_id: NullableCol<string>;
  version: NullableCol<string>;
  /** 0077: what the request asks for (spec §5.1). */
  kind: ColumnType<CatalogRequestKindCol, CatalogRequestKindCol | undefined, CatalogRequestKindCol>;
  /**
   * an `enable` request's `{ target, subject, bundle?, cancelReason? }` (`EnableRequestDetail`);
   * null for other kinds.
   */
  detail: ColumnType<unknown | null, string | null | undefined, string | null>;
  /** 0085: the agent of a `connector_setup` request (cascades with the agent). */
  agent_id: NullableCol<string>;
  /** 0085: the template connector keys a `connector_setup` request still waits for. */
  pending_keys: ColumnType<string[] | null, string | null | undefined, string | null>;
  /** 0077: the marketplace entry of an `import` request (null once the marketplace is deleted). */
  marketplace_id: NullableCol<string>;
  entry_name: NullableCol<string>;
  entry_version: NullableCol<string>;
  /** 0077: the optional reason of a rejection. */
  reason: NullableCol<string>;
  /** 0077: the prepared import of an approved `import` request. */
  staging_id: NullableCol<string>;
  /** 0077: the requester dismissed the decision from the inbox. */
  dismissed_at: NullableCol<Date>;
  stage: "org" | "deployment";
  requested_by: string | null;
  note: ColumnType<string, string | undefined, string>;
  status: ColumnType<
    "pending" | "approved" | "rejected" | "cancelled",
    "pending" | "approved" | "rejected" | "cancelled" | undefined,
    "pending" | "approved" | "rejected" | "cancelled"
  >;
  decided_by: NullableCol<string>;
  decided_at: NullableCol<Date>;
  org_decided_by: NullableCol<string>;
  org_decided_at: NullableCol<Date>;
  created_at: Generated<Date>;
}

/**
 * 0037, renamed in 0041: the catalog items that brought an extension into the deployment (plugin
 * and app items).
 */
export interface ExtensionCatalogSourcesTable {
  plugin: string;
  item_id: string;
  created_at: Generated<Date>;
}

/** 0037, renamed in 0042: a super admin's approval for an org to install a needs_approval item. */
export interface CatalogOrgGrantsTable {
  item_id: string;
  org_id: string;
  granted_by: string | null;
  granted_at: Generated<Date>;
}

/** 0049 / 0138: the states of a plugin install (`LIVE_INSTALL_STATUSES` are the live ones). */
export type PluginInstallStatus = "on" | "install_failed";

export interface PluginEffectError {
  generation: string;
  operation: ScopeSyncOp;
  code: string;
  message: string;
  attemptedAt: string;
}

/** 0037: a plugin's install in an org. */
export interface PluginInstallsTable {
  id: string;
  org_id: string;
  item_id: string;
  version: string | null;
  status: PluginInstallStatus;
  installed_by: string | null;
  installed_at: Generated<Date>;
  error: ColumnType<PluginEffectError | null, string | null | undefined, string | null>;
  /**
   * 0049: the journal of a per-org upgrade. Unused since 0138 (no code reads or writes it, every
   * row null); kept for the replicas of the previous release, dropped by a later migration.
   */
  upgrade: ColumnType<unknown, string | null | undefined, string | null>;
}

/**
 * 0037: the components of a plugin install (created = this install created it); kind 'plugin'
 * (0045) is a dependency install, ref = its plugin_installs id.
 */
export interface PluginInstallComponentsTable {
  install_id: string;
  /** 0053: 'agent_template', ref = the agent_templates id; 0093: 'theme', ref = the platform_themes id. */
  kind: "extension" | "connector" | "skill" | "plugin" | "agent_template" | "theme";
  ref: string;
  created: boolean;
  skill_version: NullableCol<number>;
  /** 0049: the connector template a connector component was created from (null otherwise). */
  template_id: NullableCol<string>;
  /**
   * 0049: an upgrade removed the component from the plugin but kept it (an agent still uses it):
   * "no longer in the plugin"; still this install's for uninstall.
   */
  dropped: ColumnType<boolean, boolean | undefined, boolean>;
}

export type KernelSchemaDb = Kysely<KernelDatabase>;

/** 把无类型的 Kysely 实例收窄成内核 schema 视图（`capybara`）。 */
// biome-ignore lint/suspicious/noExplicitAny: 入口处接收无表结构类型的实例
export function kernelDb(db: Kysely<any>): KernelSchemaDb {
  return db.withSchema("capybara") as unknown as KernelSchemaDb;
}

/** 0271. One full replacement per device service, bound to its authenticated enrollment. */
export interface DeviceServiceNetworksTable extends DeviceEnrollmentColumns {
  confirmed: Json<{ conversationId: string; scopeId: string; idleExpiresAt: number }[]>;
  confirmed_until: TsNullable;
  attempts: Generated<number>;
  service: string;
  generation: string;
  revision: Int8;
  expires_at: Ts;
  pending: boolean;
  provenance: string;
  scopes: Json<
    {
      conversationId: string;
      scopeId: string;
      hosts: string[];
      loopbackPorts?: import("@capybara-hq/plugin-sdk").ServiceNetworkLoopbackPort[];
      lastUsedAt: number;
      idleExpiresAt: number;
      authority: string;
    }[]
  >;
}

export interface DeviceOwnerColumns {
  org_id: string;
  device_id: string;
  account_id: string;
}
interface DeviceEnrollmentColumns extends DeviceOwnerColumns {
  machine_id: string;
  epoch: string;
}
export interface ServiceNetworkHistoryTable extends DeviceEnrollmentColumns {
  first_revision: Int8;
  last_revision: Int8;
  issued_ms: Json<number[]>;
  scopes: Json<{ conversationId: string; scopeId: string; hosts: string[] }[]>;
  bytes: number;
  last_issued_at: Ts;
}
export interface ServiceAccessMinutesTable extends DeviceOwnerColumns {
  minute: Int8;
  count: number;
  flushed: Generated<boolean>;
}
export interface ServiceAccessEventsTable extends DeviceEnrollmentColumns {
  revision: Int8;
  scope_id: string;
  host_index: number;
  operation_id: string;
  minute: Int8;
  conversation_id: string;
  host: string;
}

export interface DeviceServicePlacementsTable extends DeviceEnrollmentColumns {
  install_dispatched_at: TsNullable;
  extension: string;
  service: string;
  digest: string;
  placement_id: string;
  generation: number;
  status: "installing" | "ready" | "sealed" | "retiring" | "retired" | "stopped";
  spec: ColumnType<unknown, string, string>;
  rotation_from: NullableText;
  next_spec: ColumnType<unknown, string | null | undefined, string | null>;
  reservations: Generated<number>;
  updated_at: Ts;
}

export interface DeviceLocalLaunchesTable extends DeviceEnrollmentColumns {
  conversation_id: string;
  instance_id: string;
  service: string;
  digest: string;
  placement_id: string;
  tree_id: string;
  binding_id: string;
  mode_id: string;
  mode_revision: number;
  host_consent_id: string;
  host_consent_revision: number;
  service_consent_id: string;
  service_consent_revision: number;
  launch_options: ColumnType<
    { model: string | null; effort: string | null } | null,
    string | null | undefined,
    string | null
  >;
  outcome: string | null;
  death_reported: boolean;
  stop_acknowledged: boolean;
  resume: "attempt" | "new_conversation" | "unknown" | null;
}

export interface DeviceHostDecisionsTable extends DeviceOwnerColumns {
  id: string;
  kind: "start" | "request" | "message";
  conversation_id: NullableText;
  placement_id: NullableText;
  tree_id: NullableText;
  turn_id: NullableText;
  request_id: NullableText;
  scope: ColumnType<unknown, string, string>;
  decision: ColumnType<unknown, string | null | undefined, string | null>;
  expires_at: TsNullable;
  created_at: Ts;
  closed_at: TsNullable;
  dispatched_at: TsNullable;
}

type CleanupOrigin = "org" | "platform" | "keyless";
type CleanupCounter = ColumnType<string, number | string | undefined, number | string>;
type CleanupFence = ColumnType<string, number | string, never>;

interface CleanupEngine {
  provider: "device-docker" | "device-e2b";
  engine_id: string;
  deployment_id: string;
}

export interface DeviceCleanupRoutesTable extends CleanupEngine {
  e2b_private_policy: Generated<string | null>;
  route_version: string;
  endpoint_digest: Buffer;
  credential_origin: CleanupOrigin;
}

export interface DeviceCleanupDigestKeysTable {
  version_id: string;
  master_key_id: string;
  ciphertext: Buffer;
}

export interface DeviceCleanupCredentialsTable extends DeviceCleanupDigestKeysTable {
  route_version: string;
  credential_origin: Generated<"platform">;
  seq: ColumnType<string, never, never>;
  fingerprint: Buffer | null;
  fingerprint_key_version: NullableText;
  retired_at: TsNullable;
  created_at: Ts;
}

export interface DeviceOrphanTicketsTable {
  ticket: string;
  bucket: Date;
}

export interface DeviceOrphanExpiryTable {
  orphan_id: Generated<string>;
  ticket: ColumnType<string, never, never>;
  abandoned_at: Ts;
}

type CleanupRole = "instance" | "workspace" | "skills" | "services" | "network";

/** The allocation identity a lookup, an intent and an allocation-keyed orphan record share. */
export interface CleanupIdentity extends CleanupEngine {
  allocation_id: string;
  instance_generation: string;
  resource_role: CleanupRole;
  created_at: Date;
}

export type OrphanReason =
  | "erasure_unresolved"
  | "erasure_abandoned"
  | "key_revoked"
  | "create_multiple"
  | "create_unresolved";

/** Exactly one of allocation_id and cleanup_resource_id is set (0293). */
export interface DeviceOrphanRecordsTable extends CleanupEngine {
  orphan_id: string;
  allocation_id: NullableText;
  cleanup_resource_id: NullableText;
  reason: OrphanReason;
  instance_generation: NullableText;
  resource_role: CleanupRole | null;
  created_at: Date | null;
}

export interface DeviceCreateIntentsTable extends CleanupIdentity {
  org_id: string;
  source_id: NullableText;
  parent_fs_allocation_id: NullableText;
  fence: CleanupFence;
  route_version: string;
  credential_origin: CleanupOrigin;
  org_key_owner: NullableText;
  org_version: NullableText;
  org_ciphertext: Buffer | null;
  platform_version: NullableText;
  request_digest: Buffer;
  dispatch_lease: string;
  dispatch_until: Date;
  dispatched_at: TsNullable;
  engine_resource_id: NullableText;
  phase: Generated<
    "pending" | "identified" | "no_effect" | "transferred" | "deleted" | "abandoned_unresolved"
  >;
  claim_generation: CleanupCounter;
  claim_until: TsNullable;
  retry_at: Ts;
  /** 0296: failed lost-create lookups; the reconcile abandons at 20 (spec §5.2). */
  reconcile_failures: Generated<number>;
}

export interface DeviceErasurePassesTable {
  org_id: string;
  started_at: Ts;
  deadline_at: Ts;
  phase: Generated<"lookup" | "staging" | "cleanup" | "complete">;
  owner_generation: CleanupCounter;
}

export interface DeviceCleanupDigestsTable {
  key_version: string;
  digest: Buffer;
}

export interface DeviceCleanupResourcesTable extends DeviceCleanupDigestsTable, CleanupEngine {
  engine_resource_id: string;
}

interface CleanupAttempt extends DeviceCleanupDigestsTable {
  route_version: string;
  platform_version: NullableText;
  fence: CleanupFence;
  staged_at: Ts;
  failures: Generated<number>;
  retry_at: Ts;
  claim_generation: CleanupCounter;
  claim_until: TsNullable;
}

/** The fingerprint of a retired credential version (0293), kept after release; never changed. */
export interface DeviceCleanupRetiredFingerprintsTable {
  route_version: ColumnType<string, never, never>;
  fingerprint_key_version: ColumnType<string, never, never>;
  fingerprint: ColumnType<Buffer, never, never>;
  retired_at: ColumnType<Date, never, never>;
}

export interface DeviceCleanupRecoveryTable extends CleanupAttempt {
  e2b_allocation_id: NullableText;
  e2b_dispatch_until: TsNullable;
  credential_origin: CleanupOrigin;
  master_key_id: NullableText;
  ciphertext: Buffer | null;
  phase: Generated<"stop" | "stopped_verified" | "deleting">;
}

export interface DeviceCleanupLookupsTable extends CleanupAttempt, CleanupIdentity {
  e2b_dispatch_until: TsNullable;
  e2b_request_digest: ColumnType<Buffer | null, Buffer | null | undefined, never>;
  credential_origin: "platform" | "keyless";
  phase: Generated<"lookup">;
}

export interface DeviceProviderAllocationsTable {
  docker_incarnation: NullableText;
  docker_config: ColumnType<unknown | null, string | null | undefined, string | null>;
  e2b_template_alias: ColumnType<string | null, string | null | undefined, never>;
  e2b_template_id: ColumnType<string | null, string | null | undefined, never>;
  e2b_timeout_seconds: ColumnType<number | null, number | null | undefined, never>;
  docker_disk_mb: ColumnType<number | null, number | null | undefined, never>;
  org_id: string;
  allocation_id: string;
  device_id: string;
  provider: string;
  deployment_id: string;
  engine_id: string;
  profile_digest: string;
  resource_role: string;
  instance_generation: string;
  fence: ColumnType<string, number | string, never>;
  parent_fs_allocation_id: NullableText;
  cleanup_credential_ref: NullableText;
  credential_origin: CleanupOrigin;
  /** Generated: the pin when credential_origin is platform (FK, ON DELETE RESTRICT). */
  platform_credential_ref: ColumnType<string | null, never, never>;
  engine_resource_id: NullableText;
  state: Generated<"reserved" | "bound" | "retiring" | "retired">;
  created_at: Ts;
}

export interface DeviceProviderStopEvidenceTable {
  org_id: string;
  obligation_id: Generated<string>;
  device_id: string;
  source_kind: "operation" | "binding" | "host" | "retirement";
  source_id: string;
  target_kind: "tag" | "tree" | "service" | "instance";
  target_id: string;
  allocation_id: NullableText;
  machine_id: NullableText;
  epoch: NullableText;
  stop_owed_at: ColumnType<Date, Date | string | undefined, never>;
  settled_at: TsNullable;
  retired_at: TsNullable;
}

/** 0287: one replacement decision. Approval details exist only while it is pending. */
export interface DeviceReloginTable {
  candidate_hash: string;
  code_hash: string;
  org_id: string;
  device_id: string;
  predecessor_id: string;
  successor_id: NullableText;
  outcome: ColumnType<
    "pending" | "cancelled" | "committed",
    "pending" | "cancelled" | "committed" | undefined,
    "pending" | "cancelled" | "committed"
  >;
  account_id: NullableText;
  session_id: NullableText;
  provider: NullableText;
  machine: ColumnType<unknown, string | null | undefined, string | null>;
  expires_at: TsNullable;
}

// 0317: Device restart proof history is independent of ordinary stop receipts.
interface RestartEnrollment extends DeviceOwnerColumns {
  machine_id: string;
  service: "local-agents.agents";
}

interface RestartSnapshot extends DeviceOwnerColumns {
  snapshot_id: string;
}

interface RestartLease extends RestartSnapshot {
  connection_id: string;
  issued_at: ColumnType<Date, Date | string, Date | string>;
  deadline: ColumnType<Date, Date | string, Date | string>;
}

export interface RestartCursor extends RestartEnrollment {
  writer_horizon: ColumnType<string | null, undefined, string>;
  boot_changed_through: Int8;
  high_water: Int8;
  authority_generation: Int8;
}

export interface RestartAttempt extends RestartEnrollment {
  snapshot_id: string;
  sequence: ColumnType<string, string | number, string | number>;
  authority_generation: ColumnType<string, string | number, string | number>;
  pin: string;
  epoch: string;
  placement_id: string;
  generation: number;
  digest: string;
  entry: string;
  seal_digest: string;
  boot_id: string;
  scope_digest: string;
  tree_count: number;
  created_at: ColumnType<Date, Date | string, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  phase:
    | "collecting"
    | "preparing"
    | "prepared"
    | "observed"
    | "delivering"
    | "finishing"
    | "finished"
    | "expired"
    | "abandoned";
  observed_boot_id: string | null;
  review_id: string | null;
  decision_id: string | null;
  committed_at: TsNullable;
  journal_complete_at: TsNullable;
  finished_at: TsNullable;
}

export interface RestartWork extends RestartSnapshot {
  ordinal: number;
  tree_id: string;
  instance_id: string;
  binding_id: string;
  binding_revision: number;
  conversation_id: string;
  start_id: string;
  dispatched_at: ColumnType<Date, Date | string, Date | string>;
  decision_digest: string;
  launch_digest: string;
  mode_id: string;
  mode_revision: number;
  host_consent_id: string;
  host_consent_revision: number;
  service_consent_id: string;
  service_consent_revision: number;
}

export interface RestartReview extends RestartLease {
  review_id: string;
  session_hash: string;
  observed_boot_id: string;
  consumed_at: TsNullable;
  invalidated_at: TsNullable;
}

export interface RestartChallenge extends RestartLease {
  attempt: string;
  nonce: string;
  phase: "prepare" | "observe" | "confirm" | "deliver" | "finish";
  review_id: string | null;
  decision_id: string | null;
  observed_boot_id: string | null;
  closed_at: TsNullable;
  verified_outcome: "proof" | "progress" | "complete" | "finished" | null;
}

export interface RestartReceipt extends RestartSnapshot {
  attempt: string;
  decision_id: string;
  tree_id: string;
  acknowledged_at: ColumnType<Date, Date | string, Date | string>;
}
