import type { ApiError } from "../../../errors.js";
import { clip } from "../sandbox/common.js";

// ---- model-facing texts (English, actionable) ----

export const INVALID_CREATE_TEXT =
  "Invalid input; pass name, prompt, mode (new, here, chat or subject), exactly one of cron, runAt " +
  "or trigger (an event trigger: kind event, source, types, optional filter), chat with mode chat " +
  "(connectionId, chatId, chatType, agentId), and optionally approvedTools as an array of tool keys " +
  "and unattendedAsk (fail or wait).";
export const INVALID_UPDATE_TEXT =
  "Invalid input; pass the task id and the fields to change (name, prompt, cron or runAt, mode, " +
  "chat, approvedTools).";
export const INVALID_ID_TEXT = "Invalid input; pass the task id from AutomationList.";
export const ONE_TRIGGER_TEXT =
  "Pass exactly one of cron (a repeating schedule), runAt (a single run) or trigger (run on events), not several and not none.";
export const BOTH_TRIGGERS_TEXT =
  "Pass at most one of cron or runAt: cron makes the task repeat, runAt makes it run once.";
export const NOTHING_TO_UPDATE_TEXT =
  "Nothing to change; pass at least one of name, prompt, cron, runAt, mode, chat or " +
  "approvedTools with the id.";
export const CHAT_NEEDS_CHAT_TEXT =
  'mode "chat" needs a chat; pass chat with connectionId and chatId (and optionally chatType and agentId).';
export const CHAT_ONLY_TEXT =
  'chat applies only to mode "chat"; pass mode "chat" with it, or omit it.';
export const AUTOMATIONS_UNAVAILABLE_TEXT =
  "Automations are not available on this server; ask the user to manage the task on the automations page instead.";
export const AUTOMATIONS_OFF_TEXT =
  "Automations are turned off in this organization; ask an org admin to turn them on.";

/** The card recomputed at run time differs from the one the person approved. */
export const cardChangedText = (tool: string): string =>
  `The task's time zone, target, tools or current settings changed after the user approved this ${tool} call, so nothing was changed; call ${tool} again so the user can approve the current version.`;
export const NOT_A_MEMBER_TEXT =
  "The user is no longer a member of this organization, so their automations cannot be managed here; ask them to check their membership.";

/** No task with that id is the person's own (missing, deleted, or another member's). */
export const notYoursText = (id: string): string =>
  `No automation with id ${clip(id, 100)} is the user's own; call AutomationList to see the ids of the user's tasks.`;

/** The service's refusal as an actionable English tool error. */
export function automationErrorText(e: ApiError, ctx: { id?: string; zone?: string }): string {
  const m = e.message.replace(/[.\s]+$/, "");
  switch (e.code) {
    case "automation.not_found":
    case "automation.forbidden":
      return notYoursText(ctx.id ?? "");
    case "automation.disabled":
      return AUTOMATIONS_OFF_TEXT;
    case "automation.limit_reached":
      return `${m}. Call AutomationList and ask the user which task to delete with AutomationDelete.`;
    case "automation.interval_too_short":
      return `${m}. Use a less frequent cron expression, or ask an org admin to lower the minimum interval.`;
    case "automation.invalid_cron":
      return `${m}. Pass 5 fields (minute hour day-of-month month day-of-week), e.g. "0 9 * * 1-5" for 09:00 on weekdays.`;
    case "automation.invalid_once_time":
      return "runAt is not a local date-time; pass YYYY-MM-DDTHH:mm in the user's time zone without an offset, e.g. 2026-12-01T09:00.";
    case "automation.once_in_past":
      return `runAt is not in the future in the user's time zone (${ctx.zone ?? "UTC"}); call CurrentTime and pass a later time.`;
    case "automation.invalid_time_zone":
      return `${m}. Ask the user to set their time zone in their profile, then retry.`;
    case "automation.target_invalid":
      return `${m}. Fix the target and retry, or use mode "new" to start a new conversation for every run instead.`;
    case "automation.event_source_unavailable":
      return `${m}. Ask the user which source to use, or use a schedule (cron or runAt) instead.`;
    case "automation.event_type_unknown":
      return `${m}. Pass event types of that source only, and do not use directed types.`;
    case "automation.filter_invalid":
      return `${m}. Filter only on filterable facts of every selected event type, with a value of the fact's type (eq: a scalar, in: strings on a string fact, contains: a string on a string[] fact), or drop the filter.`;
    case "automation.grant_not_allowed":
      return `${m}. Remove it from approvedTools and call again.`;
    case "forbidden":
      return "The user's role in this organization cannot manage automations (guests cannot); ask an org admin.";
    case "conflict":
      return `${m}. Check the task with AutomationList before trying again.`;
    default:
      return `${m}. Check the arguments and retry.`;
  }
}
