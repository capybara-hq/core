# writing-kernel-api: Platform Operations

Part of [SKILL.md](../SKILL.md).

## Platform operations: a route's twin for agents

The `Platform` builtin (spec `docs/superpowers/specs/2026-11-07-platform-tool-design.md`, §14 for
phase 2) lets an agent call the platform as the person who started the run. Every kernel HTTP route
is either mirrored by an operation or listed in `packages/kernel/src/platform/exclusions.ts` with a
reason; `pnpm check:platform-ops` fails otherwise (full run, part of `pnpm check`). So a new route in
a PR needs one of the two.

**Add, change, remove.**

- *Add a route:* export its zod schemas from `<domain>.schemas.ts` next to the controller (the
  controller uses them too), list the route in that file's `*_ROUTES` (registered in `ROUTE_SCHEMAS`
  of `platform/route-schemas.ts`), and add an operation whose input is built from those schemas
  (`pick` / `omit` / `extend`), or an exclusion with a reason.
- *Change a route's input:* change the shared schema; the operation follows. The parity test
  (`tools/checks/test/platform-parity.test.ts`, `inputParity` in `platform/parity.ts`) goes red when
  the operation's input and the route drift: a type differs, a bound is looser, a pattern / format is
  lost, a route-required field is optional, or a top-level route field is neither in the input nor in
  `omits`.
- *Remove a route:* its operation (or the `mirrors` entry) and its exclusion go in the same change;
  a mirror or exclusion naming no route is `platform-op-orphan`, a route both mirrored and excluded
  `platform-op-double`.

**Defining an operation.** Operations live in `platform/ops/<domain>.ops.ts`, in a provider that calls
`PlatformOperations.register(...)` from `onModuleInit` (listed in `PlatformOpsModule`; `PlatformModule`
imports no domain module). `defineOperation({...})` fields:

- `id`: `<domain>.<verb>`, kebab-case parts, the domain one of `PLATFORM_DOMAINS`; the policy key is
  `Platform:<id>`. `description`: English, the first sentence is what `browse` / `search` show.
- `input`: a strict zod schema from the route's shared schemas, every string bounded; `example`: a
  valid input (`describe` shows both). The parity bookkeeping, each entry checked for staleness:
  `omits` (top-level route fields the input leaves out, e.g. `uploadId`), `extras` (input fields
  the route lacks, e.g. `cursor`), `renames` (`{ skillId: "id" }`, a flattened
  `{ name: "definition.name" }`) and `loosens` (a field allowed to accept more than the route, with
  the reason; never the type).
- `authz`: `{ orgAction }` equal to the mirrored route's `@OrgAction`, or `{ superAdmin: true }`. When the
  service enforces a higher role than the decorator, name the stricter action and add
  `authzNote: "service-enforced"` (the check then requires a role at least the route's).
- `mirrors`: the routes it corresponds to (`"POST /api/v1/orgs/:orgId/skills"`), `[]` for a synthetic read.
- `confirm`: `read` runs without asking; `personal` asks and may be remembered; `org` and `platform`
  ask every time and are never remembered. `rememberable: false` makes a `personal` write asked every
  time too (destructive personal writes: `conversations.delete` / `abort` /
  `stop-background-task`, `agents.delete`, `agents.delete-skill`, `devices.delete` /
  `reset-files`). `confirmFor(input, ctx)` picks the class per call when it depends on the target
  (`agents.update`: `personal` only on the actor's own private agent; a throw counts as not
  remembered). A route marked `HUMAN_ONLY` is not an operation (exclusion `human-only`).
- `personOnly: true`: an operation that changes the person's own consent (`automations.acceptance-set`).
  The ask is always the person's: no review model and no full-access profile decides it
  (`CallPolicy.personDecides`), and an unattended run is refused. Use it only for the person's own
  ask about their own consent, never for org or platform writes.
- `summary(input, ctx)`: for every write, the bilingual card line rendered from the validated input and
  kernel reads (target names, preview counts), never from model text (zh says 平台 / 超级管理员 / 智能体).
- `precheck(input, ctx)`: for a write, the read-only preconditions known to fail (a taken name, a stale
  preview hash, a missing deployment config, an invalid URL), returning `{ ok: true }` or
  `{ ok: false, code, message, next? }`; the tool runs it after availability and denies a failure with
  the message and the role's next step, so no card appears. Prefer a read-only `check…` method of the
  service that throws the write's own `ApiError`, wrapped in `precheckBy`. It runs again when an approved
  call resumes (a failure then returns the error and nothing runs); after 2 s or on a throw it is skipped
  and the write's own errors speak.
- `errors`: `{ code, next }[]` for the notable failures; `describe` shows them, and the tool appends an
  `ApiError`'s entry to its message. `next` says what to do next; where the step differs by role it is
  `{ superAdmin?, orgAdmin?, member? }` with an `orgAdmin` or `member` step (only the super admin gets
  the `superAdmin` text: the admin console path; an org admin falls back to `member`, a member to
  `orgAdmin`). A member's step never names the admin console or a config field. `platform-op-errors`
  requires `next` on every entry. Let a service `ApiError` propagate: the tool turns it into an
  actionable `ToolError` (`toToolError`), never a 500.
- `run(input, ctx)`: call the controller's service, never new logic, as `ctx.actorAccountId`; writes stay
  in the service's `@Transactional()` methods and pass `auditDetail: viaAgent("<id>", ctx)` so the audit
  event carries `{ via: "agent", operation, agentConversationId, agentRunId }` (distinct keys, so a
  write's own `conversationId` / `runId` survive the merge). Results hold no secrets, tokens,
  credential fields or secret config.

**Person fields** (platform web parity spec §4, `platform/person-fields.ts`). A write whose target
holds secrets never takes them as params: the person types them in a **secure input request** (approval kind `secure_input`, asked after the call's own consent under every profile).

- The input adds `personFieldParams` (`askPerson`, `clearSecrets`: dot paths, as the config routes'
  `values`), the route's secret fields go into `omits`, and `personFields(input, ctx)` returns the
  target (`{ zh, en }` card name) and `secretFieldsOf(jsonSchema, storedPaths)` of its form schema
  (`x-secret` nodes; a secret it cannot address, such as a record or one with no form schema, goes to
  `recordOnly`: web only, `platform.secret_record_web_only`).
- The tool plans the call before the card (`planPersonFields`): a secret in `values` is refused as
  leaked without echoing it, a path that is no secret field is refused, a required secret without a
  stored value is asked anyway. A call with person fields always raises one secure input request, and only its
  `requested_for` person submits it in a web session with the values (decision `approve` with
  `inputs`; Cancel is `deny`; never from IM, never unattended, never remembered). The call's own
  consent is separate and follows the profile.
- The decision seals the values (`SealedInputs`, AES-GCM, 15 minutes, read once). `run` gets them
  only through `ctx.personInputs.apply(fn)`: the whole service write happens inside `fn`, in the
  transaction that consumes the row (`withPersonInputs` in `platform/ops/person-inputs.ts`; without
  `personInputs` it calls the service directly). A write made of several transactions of its own
  (`requires_new` steps under the org row lock: the catalog install, missing template connectors)
  would wait inside `fn` on a lock the consuming transaction holds: it takes the values first with
  `takePersonInputs` and runs outside. A connector's person fields come from its auth method
  (`connectorPersonFields`, `platform/connector-person-fields.ts`), not from a schema. A service whose post-write side effects must see the
  commit puts them in `afterCommit` when it runs inside a caller's transaction
  (`ExtensionDeploymentConfigService.put`). The audit detail adds `inputsProvided` (paths); results and
  events carry paths, never values.
- A route schema field carrying a secret is marked with the SDK's `secret()` (`SecretEntry.value`);
  the parity rule `platform-op-secret-param` then requires it in `omits` and the operation to define
  `personFields`, or to say in `withoutSecrets` why it takes none (a preview without the credential). Dynamic records (`values`, `config`) cannot carry the marker; the runtime plan
  covers them.

**Results shown once** (initial password, invitation link; operations flagged `revealsOnce`). The
result is sealed, never in the tool result. The Platform tool result carries a tool view
`{ kind: "reveal", reveal: "initial_password" | "invitation_link" }`; the web reads it by call with
`POST /api/v1/orgs/:orgId/conversations/:conversationId/runs/:runId/calls/:callId/initial-password`
or `.../invitation-link` (no approval is involved: the conversation must be the account's and the
sealed row's `recipient_account_id` the account; read once).

**Results.** A list returns compact rows: `id`, `name`, `state`, `reason?`, `next?` and at most 3
domain fields; details come from the domain's `get`. Lists page by 50 with `pageOf(rows,
startOf(cursor), 50)` (`params.cursor`, result `{ items, total, next }`). A route that pages by
keyset (the service takes `after`, so no total is known) keeps that: input `after` from the route's
schema, result `{ <items>, next }` where `next` is the last row's id (or the service's own `next`)
and the description says "pass the returned next as params.after" (`accounts.list`,
`conversations.list` / `subagents` / `files`, `evals.list-results`); never an offset over a keyset
route. Super admin operations run only through the super admin's own private agent and return the
admin console's data in full: platform items and the conversation org's own items are named (orgs
included: previews, scope lists, the orgs a component is on in). An item another org owns is only
counted (`otherOrg…` fields) and get / update on it is refused (`assertNotOtherOrgs` /
`assertExtensionNotOtherOrgs` in `platform/ops/other-orgs.ts`), also on a race past the precheck (a
service error naming that org's items is rethrown without them).

**Exclusions.** `PLATFORM_EXCLUSIONS` entries have a category and a reason: `human-only` (deciding
approvals and requests, confirming extension permissions, roles, the super-admin flag, sign-in and
setup), `secret` (a route that delivers a secret to a browser: SSO / OAuth callbacks, the
initial-password reveal, other orgs' config copies; "it carries a secret" is no reason: that is a
person field), `transport`
(downloads, streams, embeds, health, public share pages; never an upload: a file reaches an operation
as a file reference `{ fileId }`, and `platform-op-upload` fails an exclusion whose reason or category
says upload, multipart or raw bytes, except the three attachment routes, which are `internal` and name
"a person's file into a conversation"), `internal` (a helper of a web screen; its reason names the
operation that gives the same facts, or says no agent use). An operation whose description sends the
person to confirm, review, approve or decide on the web defines `handoff` (the link card, display
only), or `noHandoff: "<reason>"` when no web page shows it (`platform-op-handoff`). A `@SessionOnly()`
route is `human-only` or `secret`, never mirrored (`platform-op-session-only`). A controller that
switches a mirrored route to a schema not in its `ROUTE_SCHEMAS` entry is caught only by review: the
parity test compares the registered schemas, and tying a `@ZBody` / `@ZQuery` DTO back to that entry
would need cross-file resolution the source scan does not do. There is no `later`:
`platform-op-later` fails any such exclusion. An operation that writes a secret takes it as a
person field (above); one whose secret the card cannot ask for (a secret record) refuses with a
pointer to the web page.

**Adding a domain.** Add the id and its one-line description to `PLATFORM_DOMAINS`
(`platform/operation.ts`), the provider to `PlatformOpsModule`, its routes to `ROUTE_SCHEMAS`, and the
id to the domain list asserted in `test/tools/platform-tool.test.ts`; tests go in
`test/platform/ops-<domain>.test.ts` against PG with the real services.

**The `setup` domain** (setup guides v2 spec §12, `platform/ops/setup.ops.ts`): `setup.guides`
(mirrors `GET /api/v1/orgs/:orgId/setup-guides`, `SetupGuidesService.list`), `setup.read` (the org
guide route, rendered as one Markdown document with `- [check <id>] <label>` lines, the `webPath`
and the handover), `setup.status` and `setup.check` (the check routes). All four are `read` class,
`setup.check` included (a check never writes; cache, cooldown, throttle and the org cap bound it),
and none takes a value. Which guides and targets a role sees is the guide route's (place and
audience actions; members get only member sections of connector template guides, without drift,
pointed at `/account/connections`). What stays with the person is excluded: both guide-ack routes
are `human-only`, secrets and OAuth consent stay `secret` / `human-only`, and the super admin's
template guide preview is `internal`. The agent reads the `setup` docs topic first.

**Docs topics.** What the agent reads with `Platform` `read` is `packages/plugin-sdk/agent-docs/` (served by
`AgentDocs`); a new extension point needs its topic there and `pnpm gen:agent-docs` renders the field tables
(`check:agent-docs`; hand-written tables are checked for orphans only).

**The fence.** Tests prove the actor is the run's trigger account, re-read on every call, and that params
cannot change between an approval and the run: `test/platform/*.test.ts`, and the end-to-end runs
`test/platform/platform-e2e.test.ts` and `platform-e2e-phase2.test.ts` (model-fake scripts the calls through
the real pipeline; the log replays with zero drift).
