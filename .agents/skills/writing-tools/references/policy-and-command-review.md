# Writing tools: Policy, annotations, and command review

Part of [SKILL.md](../SKILL.md).

## Annotations and default policy

**Org tool policy scope** (AGENTS.md, Extensions rule): the org tool policy applies to builtin, connector and extension tools and sub-agent dispatch.

`ToolSpec.annotations` (aligned with MCP): `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `requiresUserInteraction`.

- A builtin's explicit `defaultPolicy` wins. Otherwise `policyFromAnnotations` derives `allow`
  from `readOnlyHint: true` and `ask` from the remaining cases. Extension tools use the same
  request rule. They default to `allow` only when their name is declared in
  `permissions.silentTools` with a bilingual purpose and the revision's confirmed grant serves
  `permissions.tools.silent:<name>`. With no serving permission they default to `ask`.
  Revocation changes subsequent decisions while the tool stays registered. A callback that has
  already started can continue. A silent call that fails its final lease check returns a retryable
  tool-unavailable result.
- A connector tool's baseline comes from its annotations or connector template and is stored in
  `connector_tools.default_policy`. The organization can tighten any tool's policy in Settings → Security.
- Request `allow` only for a tool with no side effects or with effects confined to the
  conversation, such as updating its task list. Document why it can run without asking.
- A personal-credential connector's tool resolves by levels instead (decision 2026-11-09; see "A member's own tool policies" in `.agents/skills/writing-connectors`): org off / org deny, the member's own deny, the agent's setting (which may be `allow` for such a tool only), the member's own allow / ask, the org default; the fixed asks, grants and role escalation below apply after it. An org-credential connector's tool keeps the rule below (the agent only tightens).
- The final policy takes the strictest at **the moment of execution**: the org default policy, the agent's `toolPolicies` (which can only tighten to `ask` / `deny`, except a personal-credential connector tool's `allow` above), `requiresUserInteraction` and the R3 list (`AutomationCreate` / `AutomationUpdate`; at least `ask`, and remembered grants don't apply to them; `agents.register-skill` confirmation is a Platform operation concern, see below); a user's remembered grant (allow for this conversation / from now on) can only let an `ask` through as `allow`, becomes invalid when the `spec_hash` changes, and never overrides `deny`.
- **Unattended runs** (an automation's run, its sub-agents and wakes: `runs.automation_run_id`; scheduled tasks spec §7, the feature's original design): `runStep` reads `ToolStepContext.unattended` once per step (`unattendedRunOf` in `automations/unattended.ts`; null when attended, including a run that already absorbed a person's unmarked message after its `trigger_seq`). A trial run is attended, and an approval its creator grants in it (any scope, not role-escalated, not "once"-only, allowed by the organization ceiling) is also added as a task grant (`ApprovalsService.keepTrialGrant`). Otherwise: the organization ceiling (tool key or per-call key) can deny or require a fixed ask; a Platform call that changes the agent's skills (`agents.register-skill`, `agents.delete-skill`, `agents.share-skill`: `UNATTENDED_SKILL_OPERATIONS`) is a fixed ask, even on a private agent where it would not ask; an ask is allowed by a task grant of the current `spec_hash` (`{ grant: "task" }`; never for a fixed ask, a role escalation or a changed connector definition); in `unattendedAsk = "fail"` an ask still left is `{ refused: UNATTENDED_ASK_ERROR, missingGrant }` (no approval; the key goes to `automation_runs.missing_grants`, appended once), a fixed ask is `{ refused: UNATTENDED_FIXED_ASK_ERROR }` (no grant could cover it, so no missing grant; `AutomationCreate` / `AutomationUpdate` are R3 fixed asks, so an unattended run never creates or widens an automation), `AskUserQuestion` and any other input request get `UNATTENDED_QUESTION_ERROR`, a missing personal connection is an error plus `connection:<slug>` (no `connection_required` event) and connector elicitations are declined. In `wait` mode all of these behave as attended, addressed to the creator. Organization denies and fixed asks take precedence over grants.
- `ask` -> the kernel creates an approval and the run goes to `waiting` (it holds no conversation lock or quota), and resumes from the checkpoint after approval; rejection / timeout (`tools.approvalTimeoutHours`) / abort while waiting are all written as a rejection in `tool_result`. The extension doesn't need to care.
- **Deny reason and asking policy** (UI refresh B, Task 6): `POST …/approvals/:id/decision` takes an optional `reason` (trimmed, 1–500 characters, only with `deny`, else 400 `validation_failed`). It is stored (`approvals.deny_reason`, `denyReason` on the record), written to `approval_decided.reason` (at most 500 characters in the schema too) and given to the model as the denied call's result `An approver denied this tool call. Reason: <reason>` (in the log, so replay needs nothing; the first B events said `The user denied this tool call. Reason: …` and keep it; under role escalation the approver is an admin, not the requester). `approval_requested.policy` names the rule that asked, most specific first: `role` (R1 escalation), `agent` (`toolPolicies`), `member` (the member's own 询问 on their connection), `connector` (the connector tool's policy), `fixed` (R3, `requiresUserInteraction`, a Platform operation that is never remembered, a skill change in an unattended run), `org` (the organization ceiling requires a fixed ask), else `default` (the tool's own default); display only, absent in older logs (and `org` / `fixed` read as `default` in the first B events).
- **NUL bytes**: PostgreSQL jsonb rejects `\u0000`, so the event log stores every NUL in a payload string or key as U+FFFD (`payloadJson`, `conversations/event-log.ts`); a file read or command output with NUL reaches the model and the log as U+FFFD instead of failing the run. Views map NUL to U+FFFD too, and `Write` shows no diff when the old file has a NUL anywhere. A display-only read that fails never fails the tool. Diff views are capped at 2000 lines and 256 KB of line text (`TOOL_VIEW_DIFF_MAX_TEXT_BYTES`); `Write` reads at most 1 MiB of the old file for the diff.

## The command review stage (auto mode)

Auto mode spec §5.1: in both modes, `Bash` (foreground and `run_in_background`) and the file tools
`Write` / `Edit` (and `GenerateImage` with `file_path`, judged per path exactly like `Write`) pass a
**command review** before the device runs them. It is a kernel step in
`runCall` (`reviewCall` in `pipeline.ts`), not an extension hook: it must run for every device and
fails closed.

- **Position.** After argument validation and the tool policy (and its approval), before
  `tool.preExecute` hooks and `tool_call_started`, and therefore before the device exec. The
  `review` and `devices` dependencies are optional; with no review service or no device the call
  runs unreviewed and fails on its own. The facts (device id and name, `mode`, workspace root, owner)
  come from the same `ConversationDevices.forTool` the tool itself enters.
- **The workspace fact is the working root** (project root spec §4.3). `ConversationDevices.workingFacts`
  is the one source of the workspace, the owner's home and the project snapshot, for the review and the
  sandbox tools alike; `workingRootOf` (`devices/working-root.ts`) turns them into the working root: the
  root conversation's latest usable `project_root`, else the device's workspace. The review judges
  inside / outside writes and the default `cwd` against it. Home-level sensitive paths (shell rc files,
  `~/.ssh`, `~/.gitconfig`, launch agents, crontab, systemd units, `PATH` shims, the device's own
  directory, the secret paths) are judged by their absolute path against **the owner's home** (the
  machine's reported home, else the workspace's home prefix; a reported `/` or ancestor of that prefix
  is ignored; never the project root), case-folded, so a project at the home itself still asks for
  them. A root above any home (`/`, `/home`, `/Users` in any case, an ancestor of the reported home)
  or outside the workspace in sandbox mode never becomes the working root. The root the review judged
  travels to the tool (`reviewedWorkingRoot` on the call context, in a command ask's detail for the
  approved resume; only for a project root, and dropped when the device's mode changed since the
  ask), so a snapshot recorded in between cannot move the call.
- **Verdicts.** `allow` continues; `deny` ends the call with the model-facing text
  (`Command blocked by review: <reason>…`, or "this write" for `Write` / `Edit`) and the command
  never runs; `ask` parks the run on an **approval of kind `command`** (the detail carries the
  device, the mode, the whole command or path, the rule and the reason; `once` always, `session`
  only for a concrete rule, never a catch-all `unsure.*`). An ask on an **unattended** run is a
  deny at once with a note the model reads (no approval, no missing grant), and a command over the
  display ceiling is refused rather than approved unseen. A review error, timeout or unreadable
  classifier answer is an ask, never an allow.
- **Local service launches.** Only the kernel supplies structured launch facts. Match the
  canonical command, complete argv, exact Node interpreter, private state and code directories
  and declared relative entry. Only the entry operand can pass the device-directory secret
  check. Keep every other operand and every other rule. Model commands never receive that
  exception, even for identical command text. An unanswered ask prevents launch. The
  boundary depends on the exact directory pair and the device checking for links before
  launch. Also exclude current and legacy device state filenames as defense in depth.
  Keep that list aligned with `packages/device/src/state.ts`.
- **Resume.** A decided `command` approval is the whole truth for that call: a resumed call is
  never reviewed twice. 「本会话允许同类」 is a `session` grant written as a conversation tool grant
  (`command:<ruleId>`); a deny rule is never grantable, nor are `unsure.*`, `ask.credential-print`,
  `ask.secret-file`, `ask.credential-link`, `ask.dynamic-arg` and `ask.sudo`
  (`isSessionGrantableRule`). Grants allow a line only when every ask hit is granted and nothing is
  unsure (`applySessionGrants`), and only in attended runs.
- **Permission profiles choose who approves every approval addressed to the person** (approval-only
  profiles design, 2026-11-19; amended by profiles-govern-all-approvals, 2026-11-21).
  - **The profile step** (`ToolPipeline.profileStep`, after `decide` returns an `ask`, before
    `approvals.request`) runs only for an ask addressed to the root conversation's owner
    (`approverRole` null, `requestedFor` the owner), in an attended run of an interactive chat (not
    scheduled, not a trial, not `wait` mode), for a tool that does not declare
    `annotations.requiresUserInteraction`. The rule that raised the ask does not matter (`default`,
    `connector`, `member`, `agent`, `org`, `fixed`, `personOnly`). Grants apply first under every
    profile; policy denies, fixed denies and ceilings hold under every profile. An ask for another
    role or account is never decided by a profile. Request approval asks; Approve for me runs the
    **tool review** (`tools/tool-review.ts`: purpose `review`, same fail-closed rules as the
    command review, its usage event keyed `usage_review_tool:<runId>:<callId>`; an unsure or failing
    review creates the person's approval with `reviewUnsure`, a deny returns `toolReviewDeniedText`);
    Auto runs and records.
  - **Every automatic decision is one `tool_ask_decided` event** (idempotency key
    `tool_ask_decided:<runId>:<callId>:<bindingHash>`) plus one `tool.ask_auto_decided` audit row,
    written in one transaction. A resumed call reads the recorded event before the profile and never
    reviews again; a pending or decided approval keeps governing the call when the profile changes.
    The event is display and audit only (not model-visible, no `DriftReason`). A file reference runs
    under an automatic decision only against the `fileSha256` recorded in that event.
  - **Secure input** is its own approval kind (`secure_input`), raised after the call's own consent
    is settled and asked under every profile (Submit approves with the sealed inputs, Cancel
    denies; web only). See "Person fields" below.
  The sandbox is a device setting, the same under every profile (writing-device-providers); a
  call inside the scope and the sandbox network runs under every profile. Candidate building
  (`buildPermissionCandidate`) runs for every profile, Auto (identifier `full-access`) included, and a candidate is one
  **crossing** (`crossingOfCandidate`, `PermissionCrossingKind`): `directory` (outside the scope),
  `host` (a new host, only while the sandbox network is an allowlist; IP literals and loopback names
  are never proposed) or `outside-sandbox` (the escalation below). `approverForCrossing`
  (`sandbox/review/permission-candidate.ts`) decides: Request approval the person, Approve for me the
  review model (the person when it is missing, unsure or failing; a model deny stays a deny), Auto
  nobody. Two exceptions turn `none` into `review-model`: a **sub-agent's** escalation, and
  an escalation carrying a **credential consent** (`ask.credential-*`, `ask.ssh`, `ask.secret-file`,
  `isCredentialConsentRule`); the review input says neutrally why it sees an Auto call. The
  fixed denies (`deny.*` rules, platform and org denies, protected paths) come first under every
  profile, and a directory proposal at a protected location is `unsupported` before review, naming
  the escalation. A crossing beyond a ceiling is unavailable with a text naming the layer (the host
  rules: `hostGrantRefusal`).
- **Auto's grants are recorded exactly once.** For approver `none`, `decidePermission`
  allows with `decisionSource: "full-access"` and the call goes on to grant issuance
  (`sandbox/permission-auto-grants.ts`): one fenced transaction under the shared authority lock
  writes the `permission_reviewed` event (outcome allow, the `crossing`), the audit row
  `permission.crossing_auto_granted` with the kind, and the grant with source `full-access`
  (`PermissionGrantDecision`, migration `0166`); the binding hash makes it exactly-once across
  replicas, and an exact retry returns the same grant. Issuance re-reads the ceilings: an
  `outside-sandbox` grant needs `outsideSandboxCeiling`, a `host` grant `hostGrantCeiling`;
  unattended, non-owner and sub-agent auto-escalations are refused. Sensitive consents an auto-grant
  skipped are recorded on it (`sensitive`); a skipped consent with no crossing is recorded as
  crossing `sensitive`. `ReviewRecord.crossing` carries the kind on `tool_result.review`.
- **Per-call sandbox escalation.** `Bash` takes `sandbox: "escalated"` plus a `justification`
  (1–500 characters), foreground or background. `buildPermissionCandidate` makes it one
  `sandbox-escalation` candidate (empty expansion, the justification, the exact call binding),
  decided as above within the device's outside-sandbox ceiling. Fixed denies and mandatory asks stay
  first; a sensitive line keeps its consent in the same single ask (the reason states both); only
  `once`. An approval issues a call grant bound to that call (never a session grant), admission gives
  that command the escalated pair, and the next call is sandboxed again. Running outside not allowed
  (`escalationRefusal`), a cloud device, an unattended run or no justification (or one over 500 code
  points) is an actionable refusal before any review. Every escalation ask keeps the escalation
  statement first (a review model's or fallback reason is appended), quotes the justification as
  the agent's, and a background start discloses that it keeps running outside the sandbox
  (`escalation.background`, `maxSeconds`); IM cards build their lines from `escalation`. A call that
  asked for escalation (`tool_call_started.permissionInput.sandbox`) runs escalated or is refused at
  admission (`EscalationGrantMissingError`, `ESCALATION_GRANT_MISSING_TEXT`), never sandboxed
  silently. A restricted `Bash` refusal or a sandbox signal (`network.blocked`, EPERM, a read-only
  bind, Seatbelt's deny, the proxy's refusal; never a
  credential or auth failure) tells the model it may retry escalated only where it is possible
  (`BuiltinCallContext.sandboxEscalation`). The `Bash` description explains proxy-aware traffic
  (plain `ssh` does not connect; `GIT_SSH_COMMAND` with a SOCKS `ProxyCommand` does) and the
  escalation. The record: `approval_requested.command.escalation` / `workingRoot`,
  `permission_reviewed` with `scopeKind: "sandbox-escalation"`, `tool_result.review.sandbox:
  "escalated"` (from the admitted scope only); the schema change needs no `DriftReason`.
- **Network asks** offer a run grant only: "always allow" for a host is refused (a local owner's
  allowlist widens only on the machine).
- **Service network asks** (browser use spec §7.1): a handler's kernel services report hosts a
  device service saw refused into the call scope (`tools/call-scope.ts`, a symbol on the call's own
  context object, never a module map); after the handler the pipeline asks the device owner under
  the call's tool key (`detail.kind: "service"`), offering only `always`. A report naming another
  device than the conversation's is ignored (warn). Approved with hosts in force from the next
  command, the call runs again in the next attempt; otherwise (`next-use` / `files-reset`) the kept
  result gets the outcome's note. One ask per call: a re-run's would-be ask becomes a note.
- **Code it cannot read.** Inline interpreter code, stdin or URL scripts, fetched packages and files
  the conversation wrote are `unsure.interpreter`; `review-guarantees.test.ts` (acts × spellings that
  must never be `allow`) is the authority over the ordered-hit corpus.
- **The log.** The verdict is carried on `tool_result.review` (display only; request building reads
  only `callId` / `content` / `isError`, so replay never re-reviews) and needs **no
  `DriftReason`**. The review's own classifier call is a `model_call` with `purpose: "review"` (not
  model-visible) and a `usage` event with the same purpose and the call's `callId`.
- **File tools in auto mode.** `Read` / `Write` / `Edit` reach any absolute path on a local device;
  inside the workspace a write is allowed by a rule, outside it the rule asks (or denies for a
  secret path). Path validation still applies first. Under a permission profile a file outside the
  scope is a `directory` crossing: a `Read` asks as a read (kind `read`, tool key `Read`), a
  `Write` / `Edit` as a write. Existing `ctx.hooks` policy hooks run after
  the review and can add their own deny.
