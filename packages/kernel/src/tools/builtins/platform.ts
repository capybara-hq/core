import type { ToolSpec } from "@capybara-hq/plugin-sdk";
import { PLATFORM_UNAVAILABLE_OFF } from "../../platform/availability.js";
import { PLATFORM_DOMAINS } from "../../platform/operation.js";
import { BUILTIN } from "../builtin-names.js";
import type {
  BuiltinCallContext,
  BuiltinResult,
  BuiltinTool,
  CallPolicy,
  CallPolicyContext,
} from "../registry.js";
import { executeCall, PERSON_INPUTS_EXPIRED_TEXT } from "./platform/execute.js";
import { paramsLine, withoutPersonAvatars } from "./platform/format.js";
import { buildCallPolicy } from "./platform/policy.js";
import {
  browseDomain,
  browseRoot,
  describeOperation,
  readDoc,
  searchOperations,
} from "./platform/read-actions.js";
import {
  LIST_MAX,
  type PlatformInput,
  type PlatformToolDeps,
  platformInputSchema,
} from "./platform/types.js";

/**
 * The `Platform` builtin (Platform tool spec §3–§6): one tool through which an agent discovers and
 * calls the platform's own operations as the run's trigger account, and reads the agent docs.
 * - `browse` / `search` / `describe` / `read` only read; their policy is the tool's `allow`.
 * - `call` gets a per-call policy key `Platform:<operation>` ({@link BuiltinTool.callPolicy}): a
 *   read runs, a write asks (remembered only for `personal`), an operation that cannot run now is
 *   denied with its reason, and so is a write whose `precheck` knows it would fail (spec §14.2
 *   item 2: no card). The policy is derived again when an approved call resumes, so a precheck
 *   that fails by then returns its error and nothing runs. Right before `op.run` the availability
 *   is checked again on fresh facts (the actor may have lost the role while the confirmation
 *   waited).
 * - An `ApiError` gets the next step the operation declares for its code and the actor's role.
 * - The actor, the agent and the conversation come from the runtime context, never from input.
 * - A write with person fields (platform web parity spec §4: `op.personFields`) is planned at the
 *   policy step: a secret in `values` is denied before any card, and the asked fields go to the
 *   pipeline through {@link CallPolicy.personFields}, which asks for them in a secure input request
 *   after the consent (profiles govern every approval, R4). The call reads the person's sealed
 *   values by that request (`BuiltinCallContext.secureInputId`) through `personInputs`, and its
 *   result names the request and each entered path, never a value.
 * - A write that takes a file in place of an upload (spec §5: `op.fileRef`) resolves it at the
 *   policy step: a file over the limit or of another type is denied before the card; the card
 *   shows it (`CallPolicy.file`, never remembered) and the approval binds its sha256, or, with no
 *   approval, the automatic decision does (R7). Right before `op.run` the file is read again, and
 *   bytes with another sha256 are refused.
 * - A write whose result is shown once to the run's person (`op.revealsOnce`) carries the
 *   reveal view, which the web reads by the call (R6).
 * - Results are JSON text; a list an operation returns is capped at {@link LIST_MAX} entries.
 */

export {
  LIST_MAX,
  PERSON_INPUTS_EXPIRED_TEXT,
  type PlatformToolDeps,
  paramsLine,
  withoutPersonAvatars,
};

export function platformTool(deps: PlatformToolDeps): BuiltinTool {
  const spec: ToolSpec = {
    name: BUILTIN.Platform,
    description:
      "Discover and use the platform's own operations (agents, skills, templates, plugins, " +
      "connectors, extensions, conversations, devices, models, evals, channels, requests, " +
      "approvals and the inbox, org settings, and for admins accounts, orgs and the admin console) " +
      'and its documentation, as the person you are working for. Start with action "browse", which ' +
      'lists every domain; "describe" gives an operation\'s input schema and an example. ' +
      "Writes may need approval, depending on the conversation's permission profile. Use " +
      '"read" for how-to documentation (plugin format, skills, extension points).',
    // the fixed domain list, the same on every replica and in every org
    inputSchema: platformInputSchema(PLATFORM_DOMAINS.map((d) => d.id)),
    // The row shows the first key argument present: the operation a call or describe names (a
    // running row reads "Platform conversations.delete"), a search's query, a browsed domain;
    // else the action (the first string input).
    keyArgs: ["operation", "query", "domain"],
  };

  function callPolicy(raw: unknown, ctx: CallPolicyContext): Promise<CallPolicy | null> {
    return buildCallPolicy(deps, raw, ctx);
  }

  async function run(raw: unknown, ctx: BuiltinCallContext): Promise<BuiltinResult> {
    const input = raw as PlatformInput;
    switch (input.action) {
      case "browse":
        return input.domain === undefined
          ? browseRoot(deps)
          : browseDomain(deps, input.domain, ctx);
      case "search":
        return searchOperations(deps, input.query, ctx);
      case "describe":
        return describeOperation(deps, input.operation, ctx);
      case "call":
        return executeCall(deps, input, ctx);
      case "read":
        return readDoc(deps, input.topic);
    }
  }

  return {
    spec,
    defaultPolicy: "allow",
    run,
    callPolicy,
    async unavailable({ orgId }) {
      return (await deps.setting(orgId)) === "off" ? PLATFORM_UNAVAILABLE_OFF : null;
    },
  };
}
