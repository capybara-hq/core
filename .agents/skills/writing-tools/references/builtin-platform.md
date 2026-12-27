# Writing tools: The Platform builtin tool

Part of [SKILL.md](../SKILL.md).

## The `Platform` builtin tool

One tool, five actions: `browse` (domains, or one domain's operations), `search`, `describe` (input schema,
example, errors, availability), `call`, `read` (agent docs). The definition is fixed: the root's content is a
result, not part of the description. Operations are defined and checked as in the "Platform operations"
section of `.agents/skills/writing-kernel-api`; this section is about how the pipeline treats them.

- **Per-call policy.** `BuiltinTool.callPolicy(input, ctx)` (may be async) derives a policy key
  `Platform:<operation>` from the input; agent `toolPolicies`, grants and approvals use that key, the agent
  policy only tightens. Params that fail the operation's schema, an unknown operation, or an operation
  unavailable now are denied with an actionable text naming `describe` and never reach the person.
- **Classes.** `read` runs; `personal` asks and may be remembered; `org` / `platform` ask every time and are
  never remembered (`remember: false`; the approval stores `scopes: ["once"]`, anything else is
  `approval.scope_not_allowed`, on the web, in IM cards and over the API). A `personal` operation with
  `rememberable: false` (deleting a conversation, an agent, an agent's skill, a device) is asked every
  time too: `remember = class === "personal" && rememberable !== false`. A read never prompts; a read an
  agent tightened to `ask` (`toolPolicies` on `Platform:<operation>`) asks once-only and no grant applies.
  When the class depends on the target, the operation's `confirmFor(input, ctx)` decides per call
  (`agents.update`: `personal` only on the actor's own private agent, `org` otherwise; a throw counts as
  not remembered), so a grant never carries over to a shared target.
- **The card.** The kernel renders `summary(input, ctx)` (zh and en, may be async) from the params and kernel
  reads (target names, the hash-bound preview's counts), falling back to the operation id when it throws; the
  approval stores it with the exact input and runs only with that input (approvals bound to input: a re-call
  with other params asks again). A write whose params hold a `{"$output": id}` reference is denied (the card
  would show the reference, not the content): `CallPolicyContext.rawInput` carries the unresolved input.
- **Person fields** (platform web parity spec §4, profiles-govern-all-approvals): an operation with
  `personFields` names the target's secret fields; the model lists the ones to enter in `askPerson`
  (and `clearSecrets`), never their values. `callPolicy` plans them (`planPersonFields`: a secret in
  `values` is refused as leaked, a required unset secret is asked anyway) and returns
  `CallPolicy.personFields`. They no longer force the call's consent: the consent follows the call's
  own policy, grants and the profile. The pipeline then always raises a **secure input** request
  (approval kind `secure_input`, once per call, never a grant or a profile decision); an unattended
  run is refused, and an ask that would go to a role instead of the person is denied. The request is
  web only: the `requested_for` person submits in a web session with the values (IM cards show a
  link); Cancel returns `secureInputCancelledText`. The decision seals them (`SealedInputs`, 15 minutes, read once); the resumed
  call hands them to `run` only as `ctx.personInputs.apply(fn)`, and the result appends one line per
  entered path (`` `apiKey`: entered by the person ``), never a value. Values that expired return the
  "expired" text and nothing is applied.
- **The actor** is the run's trigger account; role, membership and super admin are re-read on every call,
  also right before `run`. No person present (an eval, the org's anonymous guest account) or the org setting
  `platformTool` = `read-only`: writes are unavailable with the reason; `off`: the tool is unavailable.
  `@SuperAdmin` operations run only through the super admin's own private agent (judged on the root
  conversation's agent).
- **Before the card.** After availability, a write's `precheck` runs (read only, 2 s bound; a timeout or a
  throw skips it): a known failure is a `deny` with its reason and the role's next step, and no approval
  is created. The policy is derived again when an approved call resumes, so a precheck failing by then
  returns its error and the tool never runs.
- **Errors** the model sees are English and say what to do next. An `ApiError` from `run` keeps its code
  and message and gets the operation's `errors[]` entry for the actor's role (`superAdmin` / `orgAdmin` /
  `member`, see `platform/errors.ts`), else the generic step; `describe` shows each entry resolved for the
  actor.
- **Results** are what the operation returns, as JSON: list rows are compact (`id`, `name`, `state`,
  `reason?`, `next?`, at most 3 domain fields; `get` has the details) and page by 50 (`params.cursor`).
  Super admin results carry the admin console's data in full; another org's own items are only
  counted. No secret, token, credential field, a call's input or a generated password ever appears
  (`accounts.create` returns a note: the approver reads the password once on the web).
- **Tests:** `packages/kernel/test/platform/platform-e2e.test.ts` and `platform-e2e-phase2.test.ts` script
  calls with model-fake (`tool:Platform:{"action":"call","operation":"skills.list","params":{}}`) through
  approvals and replay.

### Platform operations

How an operation is defined, kept in sync with its route and removed is in the "Platform operations"
section of `.agents/skills/writing-kernel-api`; the short list for a tool change:

- `defineOperation` fields: `id`, `description`, `input` (from the route's shared schemas, with `omits` /
  `extras` / `renames` / `loosens`), `example`, `authz` (+ `authzNote`), `mirrors`, `confirm`,
  `rememberable`, `confirmFor`, `precheck`, `personFields` (with `personFieldParams` in the input),
  `withoutSecrets`, `summary`, `errors` (role-keyed `next`), `run`.
- Checks: `check:platform-ops` (`platform-op-missing`, `-exclusion-reason`, `-later`, `-authz`, `-orphan`,
  `-double`, `-describe`, `-literal`, `-errors`, `-session-only`, `-upload`, `-handoff`; `noHandoff` is the reasoned opt-out) and the parity test
  `tools/checks/test/platform-parity.test.ts` (with `platform-op-secret-param`: a route field with
  `secret()` meta is in `omits` and the operation defines `personFields` or a `withoutSecrets` reason).
- Exclusion categories: `human-only`, `secret`, `transport`, `internal`; there is no `later`
  (`platform-op-later` fails it), and "upload" is no reason (`platform-op-upload`): a file is an
  input `{ fileId }`, delivered with Deliver first when it lives on a device. An operation that
  sends the person to confirm or review on the web defines `handoff` (`platform-op-handoff`).
- A new domain: `PLATFORM_DOMAINS`, `PlatformOpsModule`, `ROUTE_SCHEMAS`, and the domain list in
  `test/tools/platform-tool.test.ts`.
