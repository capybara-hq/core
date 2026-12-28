import type { BuiltinTool } from "../registry.js";
import { createAutomationTool } from "./automations/create-tool.js";
import {
  deleteAutomationTool,
  listAutomationsTool,
  targetsAutomationsTool,
} from "./automations/manage-tools.js";
import { type AutomationToolsDeps, createAutomationRuntime } from "./automations/runtime.js";
import { updateAutomationTool } from "./automations/update-tool.js";

/**
 * The automation builtins (scheduled tasks spec §11): `AutomationCreate`, `AutomationUpdate`,
 * `AutomationList`, `AutomationTargets` and `AutomationDelete` manage the automations of the run's
 * trigger account through the same service as the HTTP routes (`AutomationsService`), so the
 * org's limits and the grant rules apply unchanged.
 *
 * - `AutomationCreate` / `AutomationUpdate` are fixed asks (R3, `R3_FIXED_ASK_TOOL_KEYS`) with a
 *   per-call policy that never remembers: every call asks, no grant (conversation, always or task)
 *   covers it, and an unattended run in `fail` mode is refused. The approval card's summary is
 *   rendered here, by the kernel, from the input and the stored task: name, schedule in words with
 *   its zone, where runs go and the approved tools (an update shows what changes).
 * - The approved tools of a task are exactly the `approvedTools` of the approved input: create
 *   grants that list, and an update that passes it replaces the task's grants with it (the card
 *   lists the full new set), so nothing beyond what the person saw is ever granted.
 * - `AutomationList` (allow) lists the person's own tasks; `AutomationTargets` (allow) lists the IM
 *   chats they can deliver to (the service's `chatTargets`, the same data as the route);
 *   `AutomationDelete` (allow; deleting only narrows) deletes only the person's own task, even when
 *   they are an org admin.
 * - `mode: "here"`: a `chat` task for this conversation's IM direct chat when the conversation is
 *   delivered to one (`channel_deliveries`) and is the live DM thread of the person
 *   (`channel_threads`), else a `conversation` task for this conversation. `mode: "chat"` posts into
 *   the IM chat named by `chat`. The zone is the run's (`run_context`, else the org's, else UTC).
 */

export {
  AUTOMATIONS_OFF_TEXT,
  AUTOMATIONS_UNAVAILABLE_TEXT,
  automationErrorText,
  cardChangedText,
  NOT_A_MEMBER_TEXT,
  notYoursText,
} from "./automations/errors.js";
export { scheduleWords, type Target } from "./automations/formatting.js";
export {
  type AutomationService,
  type AutomationToolsDeps,
  AutomationToolsPort,
  AutomationUpdates,
} from "./automations/runtime.js";
export { hereTarget } from "./automations/targets.js";

/** The five automation builtins. */
export function automationTools(deps: AutomationToolsDeps): BuiltinTool[] {
  const rt = createAutomationRuntime(deps);
  return [
    createAutomationTool(rt),
    updateAutomationTool(rt),
    listAutomationsTool(rt),
    targetsAutomationsTool(rt),
    deleteAutomationTool(rt),
  ];
}
