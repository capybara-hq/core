/**
 * Agent, conversation, connector, approval, identity, channel, UI, and file API error codes.
 */
export const RUNTIME_ERROR_CODES = {
  "agent.not_found": 404,
  "agent.version_conflict": 409,
  /** The profile was changed since the client read it (`expectedUpdatedAt` is stale). */
  "agent.profile_conflict": 409,
  /**
   * An avatar input's theme preset key is not a preset of the writing org's effective default
   * theme (theme brand coverage spec §4): choose one of the presets the picker shows.
   */
  "agent.avatar_unavailable": 400,
  "agent.model_unavailable": 400,
  /** A save gave `instructionFiles` and an `instructions` that is not their join. */
  "agent.instructions_mismatch": 400,
  /** `subagents` of an agent definition is refused (details: `{ reason, path, value? }`). */
  "agent.subagents_invalid": 400,
  /** Creating from a template with a visibility other than `private` without `agents.manage`. */
  "agent.visibility_forbidden": 403,
  /** Creating from a template: the template or the org changed since the preview (P4-3). */
  "agent.template_preview_stale": 409,
  /** The agent has no pending connector with that key (ruling P4-6). */
  "agent.pending_connector_not_found": 404,
  /**
   * The connector does not fit the pending entry (ruling P4-T6-1; details `[{ reason }]`:
   * `template` another or no connector template, `protocol` another kind, `tools` none of the
   * entry's tools, `not_synced` no tool snapshot yet: an OAuth connector to authorize first).
   */
  "agent.pending_connector_mismatch": 400,
  /** Requesting connector setup for an agent with no pending connectors (ruling P4-T6-7). */
  "agent.no_pending_connectors": 409,
  /**
   * An org template's bare name is a type the org can already use (spec §5 rule 10, ruling
   * P4-9; details `[{ owner, templateId }]`, `owner` as `plugin.name_taken`'s).
   */
  "agent_template.name_taken": 409,
  /** An org template was saved since the editor read it (`expectedVersion` is stale, P4-12). */
  "agent_template.version_conflict": 409,
  "conversation.not_found": 404,
  /** A manual compaction asked for while an ordinary run is active (context compaction §4.7). */
  "conversation.busy": 409,
  "conversation.output_not_found": 404,
  "conversation.artifact_not_found": 404,
  "conversation.artifact_not_previewable": 400,
  /** A file output whose stored object is gone (UI refresh B, decision 8). */
  "conversation.artifact_removed": 410,
  /** The conversation already holds `QUEUE_MAX_ITEMS` queued messages (UI refresh B). */
  "conversation.queue_full": 409,
  "conversation.queue_item_not_found": 404,
  /** A sub-agent's conversation takes no messages from people (sub-agents spec §6.1). */
  "conversation.direct_disabled": 409,
  "conversation.read_only": 409,
  /**
   * The conversation is with a local agent (an external conversation, local agents spec Part 2): it
   * does not run here, so Capybara's run controls (queue, compaction, model switch, extension UI
   * actions) do not apply to it.
   */
  "conversation.external_read_only": 409,
  /**
   * A referenced project file is not there to reference (composer menus §5): the conversation has
   * no device project, the path leaves it, or the device reports no file there;
   * `details: [{ path?, reason? }]`.
   */
  "conversation.project_file_unavailable": 422,
  /**
   * A referenced conversation cannot be referenced (@ conversations spec §1): missing, deleted,
   * another person's or org's, a sub-agent's or eval conversation, or its agent no longer visible,
   * all alike; or it has no messages yet (`reason: "empty"`); `details: [{ id, reason? }]`.
   */
  "conversation.reference_unavailable": 422,
  /** A message references the conversation it is written in; `details: [{ id }]`. */
  "conversation.reference_self": 422,
  /**
   * A connector a message names cannot be used by the conversation's agent now (composer inline
   * tokens spec §3.4); `details: [{ connectorId, reason: "not_found" | "needs_config" |
   * "not_offered" }]`.
   */
  "conversation.connector_unavailable": 422,
  /**
   * The conversation target cannot be used now (local agents spec Part 2): its extension does not
   * serve `conversation-target@1` in the org, it does not list the target (or the chosen device),
   * or it did not answer.
   */
  "conversation.target_unavailable": 409,
  /**
   * A first message mixes the fields of the two kinds: `permission` (or a message model, effort,
   * skill, tokens or files) with a `target`, or a target's `model` / `effort` / `mode` with an
   * `agentId`.
   */
  "conversation.target_fields": 400,
  /**
   * No device for an external conversation: the chosen one is not among the target's devices, or
   * without a choice neither the default device nor any ready device the target lists fits.
   */
  "conversation.target_device": 409,
  "conversation.local_service_not_started": 409,
  "conversation.local_service_restarting": 409,
  "conversation.local_service_pending": 409,
  "conversation.local_service_unauthorized": 409,
  "conversation.local_service_stop_unconfirmed": 409,
  "conversation.local_target_not_ready": 409,
  "conversation.local_service_stopping": 409,
  /** The local agent never started this external conversation (its `start` was dropped). */
  "conversation.external_ended": 409,
  /**
   * A message to an external conversation carries more than its text (tokens, files, a model or
   * effort switch, a skill, a retry); `interrupt` is for external conversations only.
   */
  "conversation.external_fields": 400,
  /** The external conversation has no request of that id (`external_request`). */
  "conversation.request_not_found": 404,
  /** The request was already answered; the first answer stands. */
  "conversation.request_answered": 409,
  /** The target closed the request without an answer (`external_request_closed`). */
  "conversation.request_closed": 409,
  "run.not_active": 409,
  /** A run that is not one of the conversation's (the live draft route, spec 2026-11-07 §3.2). */
  "run.not_found": 404,
  /** A background task that is not in this conversation (or its sub-agents), or does not exist. */
  "background_task.not_found": 404,
  /** The task's output cannot be read now (its sandbox is not running and no finish recorded it). */
  "background_task.output_unavailable": 409,
  "connector.not_found": 404,
  "connector.slug_taken": 409,
  /** The connector template's setup guide moved on since the person was shown it (guide-ack). */
  "connector.guide_changed": 409,
  "connector.kind_unavailable": 409,
  "connector.connect_failed": 502,
  "connector.tool_not_found": 404,
  "connector.tool_not_pending": 409,
  "connector.resources_disabled": 409,
  /**
   * A resource a message references has nothing to read: an MCP Apps UI template or an empty body
   * (composer inline tokens spec §3.4); `details: [{ connectorId, uri, reason: "ui_template" |
   * "empty" }]`.
   */
  "connector.resource_unreadable": 422,
  /** Per-member tool policies on a connector with one org credential (decision 2026-11-09). */
  "connector.not_personal": 409,
  /**
   * Loosening a connector's default git push policy through the Platform tool or an API token:
   * only a person in a session widens it.
   */
  "connector.git_push_widen_not_allowed": 400,
  /**
   * `connectors.preview` through the Platform tool while the org or the agent does not let the agent
   * use WebFetch without asking: an agent's preview is outbound web access (#1519); the web route
   * is unaffected.
   */
  "connector.preview_web_fetch_off": 403,
  /**
   * Creating a custom connector, or moving a connector's endpoint to another destination, through
   * the Platform tool or an API token: the endpoint decides the org's egress, only a person on the
   * web widens it (#1519).
   */
  "connector.destination_widening_not_allowed": 403,
  "approval.not_found": 404,
  "approval.already_decided": 409,
  "approval.scope_not_allowed": 409,
  "approval.not_yours": 403,
  /**
   * An approval with person fields (platform web parity spec §4.2): a value missing or not valid
   * against its schema node (`details: [{ fields: { path, problem }[] }]`, never a value).
   */
  "approval.inputs_invalid": 422,
  /** An entered value appeared in the conversation (§4.5; `details: [{ fields: path[] }]`). */
  "approval.input_leaked": 422,
  /** Inputs for an approval that asks for none, or for a path it does not ask for. */
  "approval.inputs_not_expected": 400,
  /**
   * A loopback port ask approved while the device can no longer open a local port to the browser
   * (its outside-sandbox setting, its runtime or its provider), or the service already has the
   * most local ports open: the ask stays pending.
   */
  "approval.loopback_unavailable": 409,
  "question.not_found": 404,
  "question.already_answered": 409,
  "tool_output.not_found": 404,
  "credential.missing": 409,
  "credential.reconnect_required": 409,
  "oauth.audience_mismatch": 403,
  "oauth.reconnect_required": 409,
  "identity.taken": 409,
  "identity.not_found": 404,
  "identity.last_login_method": 409,
  /** A login source update names an extension that is neither a loaded identity source nor stored. */
  "login_sources.unknown_plugin": 404,
  /** A trusted tenant is blank or refused by the source's tenant declaration. */
  "login_sources.invalid_tenant": 400,
  /** Turning a login source on while its extension's deployment config is not complete. */
  "login_sources.needs_config": 409,
  "bind.invalid": 404,
  /** The link page's ticket is unknown, expired, used, burned, or its login source is off. */
  "sso.link_expired": 410,
  /** The link page's browser binding cookie does not match the sign-in that made the ticket. */
  "sso.session_mismatch": 403,
  "channel.not_found": 404,
  "channel.provider_paused": 409,
  "channel.verify_failed": 502,
  "channel.webhook_not_found": 404,
  "channel.webhook_unavailable": 409,
  "channel.webhook_retry": 503,
  "channel.guide_changed": 409,
  /** A member changed a connection they did not make, or named an agent they do not own. */
  "channel.not_owner": 403,
  /** The org turned members' channel connections off (`channelsMemberConnect`). */
  "channel.member_connect_off": 403,
  /** A member set a field only org admins set (the unbound policy, webhook inbound). */
  "channel.admin_only_field": 403,
  "ui.not_found": 404,
  "ui.render_failed": 502,
  "ui.action_failed": 502,
  "ui.invalid_view": 502,
  "ui.timeout": 504,
  /** A component query's params are over `UI_LIMITS.componentQueryParamsBytes` as JSON. */
  "ui.query_params_too_large": 413,
  /** A component query's result is over `UI_LIMITS.componentQueryBytes` as JSON, or not JSON. */
  "ui.query_result_too_large": 502,
  /** A component query did not answer within 10 seconds (its signal aborted). */
  "ui.query_timeout": 504,
  /** A component query handler threw. */
  "ui.query_failed": 502,
  /** No query handler for that component, or the component is not offered to the caller. */
  "ui.query_not_found": 404,
  "storage.unavailable": 503,
  "attachment.not_found": 404,
  "attachment.not_ready": 409,
  "attachment.too_large": 413,
  "attachment.type_not_allowed": 415,
  "attachment.too_many_pending": 429,
  "file.not_found": 404,
  "file.not_ready": 409,
  "file.hash_mismatch": 422,
  "file.deleted": 410,
  "file.too_large": 413,
  "file.type_not_allowed": 415,
  "file.too_many_pending": 429,
} as const satisfies Record<string, number>;
