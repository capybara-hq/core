# Extension permissions and execution

**Status:** Draft for design review. Records the maintainer decisions of 2026-12-04,
including the removal of runtime plugin consent prompts.
[Rework issue](https://github.com/capybara-hq/core/issues/1367)

## Purpose and boundary

Every plugin, including official packages and bootstrap pins, declares the kernel capabilities
it uses and the purpose of each permission. An admin approves the declarations in the existing
import or upgrade review. The kernel owns the protected resource, supplies its verified context
and enforces the reviewed grant. A plugin implements the behavior behind that boundary.

Use the Linux supervisor whenever the kernel has an isolated contract for the declared server
capabilities. Run an unsupported capability in the applicable privileged realm only after
explicit, audited full-access approval for the exact revision. Preserve the capability while its
isolated contract is built, and keep the full-access path for capabilities that inherently need
host privileges. Missing supervisor infrastructure, startup failures and runtime saturation leave
isolation-compatible code unavailable until the safeguard recovers. Publisher, import source
and a previous full-access approval cannot select a less confined execution path.

Current admission uses the source and publisher evidence, and the current isolated allowlist
covers only part of the extension surface. The staged target in this spec supersedes that
admission rule. The [isolation design](2026-12-03-extension-isolation-design.md) retains the process,
database, private RPC and durable-effect mechanics. The comparison baseline is core
[`2bdcb7567`](https://github.com/capybara-hq/core/tree/2bdcb7567) and plugins
[`85a7fde5`](https://github.com/capybara-hq/plugins/tree/85a7fde5).
[Current tier selector](../../../packages/kernel/src/extensions/isolated/tier.ts),
[current isolated admission](../../../packages/kernel/src/extensions/isolated/admission.ts)

| Reviewed capability and artifact | Execution |
| --- | --- |
| Declarative assets only | Kernel parsers and rendering contracts. No extension process. |
| All server declarations have isolated contracts | Supervised process with dedicated DB identity, brokered egress and scoped invocations. |
| One or more server declarations have no isolated contract | In-process server only after a separate full-access approval for that revision. Show every declaration that forces it. |
| Client code can use the remote-rendering contract | Isolated client realm with a typed bridge to host-rendered components. |
| Client code needs same-origin page access | In-page client only after explicit full-access approval for that realm and revision. Keep its server in the sandbox when the server contract fits. |
| A declared service needs to run outside a device sandbox | Explicit full-access approval for that revision and the device realm. The kernel brokers device ownership and the control path. |
| Grant missing, artifact changed, or required boundary unavailable | Pending review or isolation unavailable, with the exact reason on the status row. Enforce required policy fail-closed. |

Full access deliberately entrusts code with the privileges of its approved realm. Show the limits
of enforcement in that choice. Kernel-managed APIs still check declarations, grants and scope.
Code in the kernel process can bypass those APIs and reach process memory, environment, credentials,
database and network with the kernel's privileges. Code in the app origin can read or manipulate
the page and act with the viewer's browser session. Server, browser and device full access have separate approval scopes. Neither display nor treat provider custodianship as full access
when the provider itself can be isolated.

## Permission vocabulary and purpose

Generate one canonical permission row for each concrete capability and scope. Extend
`permissionKeys` and the SDK manifest vocabulary together. Use `permissions.purposes` keyed by
canonical permission key. Require English purpose text for every row, with an optional localized
translation. The kernel owns the risk classification and reason, and displays purpose as escaped
plugin-supplied text. Declare an empty set for a package with no permissions. Cover capabilities
currently implicit in `ctx`, static manifests, resources, providers and migrations. A missing purpose,
scope or definition is a review error. The SDK must expose no broker method without a known
reviewed key and serving rule. [Existing permission expansion](../../../packages/kernel/src/extensions/permission-set.ts),
[existing review reasons](../../../packages/kernel/src/extensions/permission-view.ts)

| Risk | Meaning | Permission families and scope shown |
| --- | --- | --- |
| Informational | Narrow, bounded presentation or probes. Show and record them in the approval. | Named schema views, sanitized CSS and themes, read-only setup checks. Show the rendered slot or probe target and audience. |
| Standard | Scoped data or work. | Named tools and query/action IDs, own DB tables and migrations, namespaced KV/bus/queue/locks, storage prefixes and operations, durable inbox/trigger/outbox actions, consumed points, agent and conversation metadata, purpose-scoped model calls. |
| Sensitive | Private data, external side effects or security decisions. Show a specific risk sentence. | Rich identity fields, conversation content, personal credential use, secret reference or raw reads, network origins and private endpoints, HTTP method/path/audience, embeds, policy mounts, device or site access, model usage with sensitive input, risky migration operations. |
| Custodian | The provider inherently sees or controls the resource it serves. | Provided point, eligible orgs and the inherent data or authority listed below. Storage, model, channel, device, identity, directory and conversation providers can process sensitive records despite isolation. |
| Full access | Host privileges in a named realm. Separate affirmative confirmation. | Kernel-generated `execution.full-access` for the reviewed server, browser or device realm, with the forcing keys, purposes and exact revision. Examples include `client.inPage`, `fullAccess.rawEgress` and an unsupported provider contract. |

Expand broad families into concrete reviewed keys. For example, a network row names the
scheme, host and port and its purpose, a credential-use row names the credential class and
destination, and a route row binds method, normalized path, audience and request/response
contract. A route made public, a new endpoint, a broader org scope, a new operation, a change to
a security-relevant schema or migration warning digest, and a change to the execution realm all
affect the review. Kernel-owned default-deny gates check grants on registration and each call.
A declaration alone grants no reach. Existing kernel safety policy and tenancy ceilings still
apply when a plugin requests narrower access.

## Review, updates and provenance

1. **Prepare.** Read the static artifact and migration manifest without running code. Verify the
   artifact digest. Derive the canonical permission surface, risk and inherent access, target
   org scope, and the execution decision from the versioned capability catalog. Bind `reviewHash`
   to the artifact identity, complete permission and purpose display, previous approval and diff,
   chosen org scope, risk contract version, provenance evidence and execution realms. If these
   inputs change before confirmation, generate a new review.
2. **Confirm.** Show package identity, version, digest, source and publisher evidence at the top.
   For isolated code explain the process, DB namespace and allowed destinations. For full access
   show a prominent warning before the permissions list and above the confirm action. Name the
   actual realm, what it can reach and why it is required. Use a separate unchecked full-access
   control for each affected realm. Group all rows by risk and display purpose, scope and the
   kernel-authored risk sentence. Show additions and broadened grants first on upgrades, followed
   by removals, purpose edits, publisher changes and any transition in isolation. The CLI mirrors
   prepare/confirm and requires an explicit full-access acknowledgement.
3. **Bind.** A super admin approves platform revisions and their maximum org scope, including
   full access. Org admins control enablement within that ceiling through the existing org
   workflow. Org uploads remain declarative-only. Bind package name, version and SHA-512 to
   the approval regardless of import source. Store the confirmed identity, permission rows,
   purposes, org ceiling, execution, actor, timestamp, and normalized verified publisher identity
   when available. Register routes, callbacks and providers only after the committed revision
   grant is visible to the replica.
4. **Upgrade.** Re-consent for any new or broadened key, including informational rows. The previous
   approved revision can serve while the candidate waits, subject to existing revocation and
   policy rules. Ordinary grants can carry forward to a new artifact with the same verified
   publisher if the new surface is a subset, the approved purpose and org scope still apply and
   the retained approval is live. Record a new digest-bound snapshot with the continuation
   audit. Present purpose edits for review. A wider purpose requires consent. Full access has its
   own explicit confirmation for every new artifact, even when ordinary grants carry forward.
   Once the server or client contract fits isolation, drain and replace the privileged generation
   with the isolated one. Retire the unused full-access grant and record the transition.
5. **Show evidence.** Verify the attestation subject matches the artifact and normalize the
   verified issuer, publishing identity, repository and workflow as applicable. Repositories and
   workflows can change only with a new review of the publisher identity. A missing, unverified,
   different or disputed identity requires review for a new revision. `pin-only` records valid
   integrity with no verified-publisher continuity. The same approved digest can load offline.
   An actual byte-integrity mismatch always refuses the artifact.

Publisher evidence can verify update continuity for a grant an admin already gave. It carries
no permission, execution privilege, org enablement or exemption of its own. `autoApprove` may
serve development fixtures with an explicit test seam. It never supplies full access or a
production approval.

### Bootstrap and offline installs

Shipped and distribution manifests carry exact digest pins, the proposed permission sets and the
review inputs. The operator approves them with the same review rules before serving code, with a
batch confirmation for the bundle that enumerates each revision and its full-access controls.
An unattended initializer consumes a previously confirmed, deployment-bound record for the same
review hashes. A distribution's pinned bytes or published review metadata carry no consent on
their own. Persist and audit the approvals just as for ordinary imports.

Authoring tools and CI verify applicable npm provenance when creating the pin. Boot verifies
local bytes against the reviewed pin and evaluates the stored approval offline. Prepare the
review from static metadata and archives, without needing an activated object store. Initialize
kernel configuration, secrets, the database and the supervisor before required providers, then
load their dependents. Have the required provider grant and runtime ready before moving traffic.
Required services retain their existing startup semantics. Optional failures surface in health
and retry. Extra-manifest, direct npm, git and local archives use the same rules.

## Revocation, audit and people

Revoke a grant or full-access decision in the same transaction as the authoritative state
change and audit. Use post-commit local fencing and replica hints, with cached grant expiry and
periodic reconciliation as recovery. At dispatch recheck revision, permission, org and resource
scope. Abort affected invocations, close the scoped PG gate and readers, withdraw registrations
on every serving role, and leave durable effects to their delivery-time authority check. Revoking
one permission disables a handler that needs it. Revoking full access withdraws the privileged
realm. An isolated form can take over if its remaining grants cover it. Preserve plugin data and
pending effect history.

Stopping kernel dispatch to privileged code is immediate on the replica that observes revocation.
Process or page disposal is needed to discard state already held by privileged code. Show affected
replicas or browser surfaces still needing eviction. In an incident an operator can recycle those
replicas, invalidate affected sessions and rotate exposed credentials. Required policy remains
expected until the administrator explicitly turns it off in the relevant scope.

Audit approvals, retained-grant decisions on upgrade, revocation, and execution changes. Include
actor and scope, old/new revision digests, affected keys, reason and provenance identity or absence.
Give super admins a deployment view and org admins the relevant org events. Keep secret values,
session material and customer payloads out of audit metadata.

Plugin permission consent occurs in admin review. This includes access to identity fields beyond
an opaque account ID and actions with the person's token. The kernel enforces the approved fields,
org scope, credential audience and acting account. Audit the delegated use without exposing the
credential. Existing connector/OAuth account linking, secure input requests, and browser and
device-access consents are unchanged. Those flows obtain or authorize use of a person's credential
or device. Existing resource ownership and action-specific safety policies still apply. The
extension runtime adds no separate permission prompt.

## Kernel-owned resources and declared HTTP

Use one pattern for a route, slot, subscription, provider or callback. The kernel registers the
static declaration, owns the resource and authoritative context, and issues a short-lived
invocation to a revision-bound handler. Match the child registration to the reviewed manifest.
Select the replica role and lane in the kernel. Validate frames, schemas, caller role, scope,
permissions, deadlines and response size at the boundary. Handles expire with the invocation
or a narrower lifetime. A child-supplied account, org, bearer token or capability name does not
establish authority.

For HTTP, declare the exact method, relative path or parameter pattern, access mode, schema and
purpose. The SDK's `registerRouter`-style API binds handler IDs to those declarations. The kernel
owns the table under `/plugins/<name>/…`, selects the callback and applies default-deny auth,
rate limits and request/response limits. Reject ambiguous patterns, path escapes, undeclared
registrations, privileged headers and unsupported upgrades at review or admission. Preserve
existing route matching and access semantics. [Existing route contract](../../../.agents/skills/writing-extensions/SKILL.md#extension-route-matching-semantics-ctxhttproute)

- Member and admin calls carry verified account, org, role and session-derived identity as
  structured fields. They use the appropriate org lane and effective config. Forward only
  declared, allowed headers and fields. Cookies and bearer credentials stay with the kernel.
- Public callers carry explicitly unauthenticated context. Webhooks can carry the exact body
  needed for signature verification. Claims in the body carry no kernel authority. Embed calls
  use the kernel's verified narrow ticket. An arbitrary path parameter cannot select an org lane.
- Send unary bodies under explicit byte limits. For streaming HTTP or WebSocket upgrades, the
  kernel owns the connection, credits both directions, and enforces cancellation, deadlines and
  backpressure. Strip host cookies and enforce kernel CSP and frame policies for plugin responses.
  Plugin handlers cannot mint session cookies or redirect with kernel credentials.
- Each new route has Platform parity using its reviewed schemas and server-side authorization,
  or a documented, tested exclusion for a case such as public transport or an embed response.
  There is no generic operation for arbitrary plugin paths or credentials.

## Egress, configuration and secret custody

Broker fetch, WebSocket and HTTP upgrades through `ctx.net` with destination checks at DNS and
connection time, per-plan byte/concurrency caps, and validated redirects. Private endpoints are
operator-managed, narrowly typed targets with explicit grants. A named broker for a device
provider's engine serves its device operations, with no access to the isolation supervisor's
Engine or arbitrary private hosts. Raw sockets, processes and equivalent unbrokered behavior
require disclosed full access.

Remove `config-source@1` and `secret-store@1` from the SDK, registry, schemas, tooling and
documentation. Neither has a kernel consumer. Kernel startup configuration comes from the kernel
file, environment and built-in Nacos source. Secret custody and namespace enforcement belong to
the kernel. PostgreSQL envelope encryption remains the default. A future Vault or KMS integration
is a configurable kernel backend with a kernel-managed bootstrap credential, rotation and audit.
Remove the unused declarations directly before 0.1.0 and keep applied migrations immutable.
[Point registry](../../../packages/plugin-sdk/src/extension-point.ts),
[configuration sources](../../../packages/kernel/src/config/sources.ts),
[kernel secret custody](../../../packages/kernel/src/ctx/secrets.ts)

Use opaque secret references for vendor requests. Bind each reference to revision, invocation,
namespace, org, destination and approved use. The broker injects the credential just before
egress and prevents use across a redirect to another origin. Strip reflected authentication
headers, redact telemetry and document that a vendor can disclose data it receives. Provide
brokered signing for supported protocols. A protocol that inherently needs raw secret material
can declare a separate sensitive raw-read permission with names and scope. Keep the same scoped
kernel custody, no enumeration and no cross-org reads or writes. Send decrypted config only
when declared, current and needed by the invocation.

## Isolated extension points and what they see

Every row describes a target contract. Required authority comes from the kernel envelope and
registration. State the inherent access in the confirmation page even when the execution is
isolated. These points use their existing versions until the reviewed implementation chooses
the SDK versioning changes.

### `model-provider@2`

Model selection, enabled-org checks, quotas, usage, replay and cancellation stay in the kernel.
Vendor SDK traffic uses `ctx.net` to declared vendor origins, API keys are injected by
reference, and stream deltas arrive under credit with order, usage and terminal status.

**Review exposure.** Prompts, supplied history, attachments, tool definitions and results for
calls routed to the provider. The vendor receives the request.

### `channel@1`

Kernel owns gateway role, connection identity, inbound dispatch, dedupe and acknowledgement
after successful dispatch. Use brokered long connections and webhook endpoints, typed
message/card callbacks and scoped connection credentials.

**Review exposure.** Messages, sender and destination identities, conversation/thread IDs and
attachments delivered by its connected tenant. Can send in that connection's name.

### `device-provider@1`

Kernel owns device identity, owner, operation review, sandbox/network policy, leases and
cleanup. Forward bounded exec and filesystem requests and streams under credit. Use a brokered
engine endpoint and bind dial-in to the gateway.

**Review exposure.** Commands, visible files, environment allowed for the job, output and device
connection metadata for the devices it serves. It controls the device runtime.

### `connector@1`

Kernel owns connector instance, reviewed tool specification, OAuth/session lifecycle, credential
binding and tool authorization. Provide typed open, catalog, execute and close callbacks. Egress
and personal token use are audited and destination-bound.

**Review exposure.** Endpoint and requested operations, tool inputs and external results. May
act with the approved service or linked person's credential.

### `identity-source@1`

Kernel owns login session, nonce/state, callback route, token exchange or audience-checked
credential broker and account mapping. Versioned callbacks return validated identity claims.

**Review exposure.** IdP claims for sign-ins it handles, including external subject and approved
profile fields. Its assertions can determine the account a person signs into.

### `directory@1`

Kernel owns org, cursor, jobs and account reconciliation. Fetch paginated directory snapshots or
deltas under brokered egress; validate identities and memberships before applying.

**Review exposure.** External people, groups, membership and identifiers in the scoped
directory. Can influence provisioning and membership.

### `push-provider@1`

Kernel owns registrations, preferences, sealed tokens, delivery outbox and retries. Relay a
bounded send with a broker-injected destination token where supported. Raw destinations require
an explicit sensitive grant when indispensable.

**Review exposure.** Delivery destination and permitted notification metadata. Preview ceilings
bound content.

### `trigger-source@1`

Kernel owns event definitions, org, cause, depth, durable delivery, visibility enforcement and
personal acceptance rules. Pass only bounded subject and account candidates to the approved
resolver.

**Review exposure.** Its event subjects, relevant event fields and candidate opaque recipients.
Can propose visibility and links for its own subjects.

### `object-store@1`

Kernel owns object keys, authorization, attachment metadata, integrity, staging and URL issuance
policy. Broker streaming puts/gets and range/list operations; validate byte and TTL bounds.
Start it before consumers.

**Review exposure.** Deployment-wide bytes and object keys it is selected to store, including
artifacts and personal files as applicable. It can read or alter stored bytes.

### `file-preview@1`

Kernel owns file access, source stream, output type, distribution and sandboxed preview policy.
Send only the selected file and return bounded preview bytes or metadata.

**Review exposure.** The selected file bytes, name and media metadata.

### `web-search@1`

Kernel owns org/provider selection, query policy and quotas. Dispatch query and filters through
a typed callback with declared egress. Validate result shape and links.

**Review exposure.** Search text that can include user content, and geographic or language
filters.

### `web-fetch@1`

Kernel owns URL policy, credentials and response bounds. Pass an approved URL or a fetched
stream with structured extraction inputs. Recheck redirects at egress.

**Review exposure.** Requested URLs, allowed headers/authenticated access and fetched content
handled by the provider.

### `context@1`

Kernel owns run scope, provenance, token budget and replay logging. Pass the declared context
inputs and accept bounded attributed additions.

**Review exposure.** The supplied run and conversation context. Can influence model input for
those runs.

### `counter@1`

Kernel owns usage facts, run scope and selected subscribers. Send bounded usage metadata through
typed report callbacks.

**Review exposure.** Scoped usage, provider and timing facts delivered for reporting or quotas.

### `conversation-target@1`

Kernel owns conversation/owner binding, device grants, lifecycle, event ordering and mirror.
Exchange bounded event streams and tool actions over scoped callbacks.

**Review exposure.** Conversation messages, runtime events, attached files and selected personal
device activity for conversations delegated to it.

### Observe and policy hooks

Register each approved mount with its bounded payload. Observers retain existing bounded
drop behavior. Policies observe or deny without rewriting. Missing, revoked, unavailable,
late or malformed policy decisions fail closed. Use the same `hooks.timeoutMs` end-to-end
deadline in both realms. Measure the no-op chain at the target load against 5 ms added p95.
Consider warm policy lanes, grant invalidation and generation-bound config. Preserve the
advisory unary budgets and the separate model-stream qualification in the isolation design.

**Review exposure.** Tool input, model input or the decision target specified by each mount
for eligible orgs. Policy hooks can block that action.

### UI, themes and embeds

The kernel owns slots, component/action/query IDs, user scope and safe rendering. Schema
views and sanitized CSS have narrow data and asset access. Run client code in an opaque-origin
sandbox or a Worker with an equivalent isolated origin and no ambient app session. Mediate
network access through the approved broker. Pass validated design-component trees and typed
events through a bounded, revision-bound bridge. Embed tickets are scoped to their surface
and carry no kernel API authority. Raw DOM and ambient same-origin access require the full-access
browser approval described above.

**Review exposure.** Approved view/query results and viewer context in isolation. Same-origin
code has access to the page and the viewer's session as described in the full-access review.

### Tools, jobs, storage and durable effects

Tools see their verified call context and inputs. Workers see jobs for their declared
namespace. Setup checks receive approved read-only probe data without member tokens or
database writes. `ctx.storage` uses scoped prefixes. The kernel owns trigger and inbox identity
and idempotency, and the delivery-time review still applies. Extensions never join a kernel
transaction.

### Device access and dial-in

The kernel owns the owner/device binding, connection tickets, and command, loopback and
remote-site safety rules. RPC carries approved controls, tunnel streams and scoped service
events. The control path can be brokered even when a service intentionally runs outside the
device sandbox. Treat that service as full access in the device realm and show that it can
read host-accessible files or run programs as the device user. The existing flows that grant
access to the person's device still apply.

## Roadmap and official plugin migration

This is dependency order for design review. Implementation planning follows approval.

| Order | Deliverable | First migration and evidence |
| --- | --- | --- |
| 1 | Common permission vocabulary, review and grant enforcement, bootstrap approvals, provenance continuity, and removal of the two unused points. Fold in all five tracked defects. | Inventory each released official revision and required pin. Stage approvals from static diffs before switching admission. Explicit full-access review preserves providers awaiting a codec. |
| 2 | Scoped secrets, CSS-only clients and request/response codecs, starting with identity. | Exercise todo, Google, CSS-only themes and push fixtures in isolation. Verify sign-in before moving official identity sources; move other single-response points as their codecs pass. |
| 3 | Brokered egress upgrades and secret references, declared HTTP routes and embeds. | Validate long-lived Slack/Lark connections with gateway ownership. Move HTTP and embed surfaces in Browser, board/counter and file preview. Move connector MCP/OpenAPI and search providers as their egress paths qualify. |
| 4 | Device controls and dial-in, fail-closed policy RPC, model and channel streams. | Move Device Local controls and channel gateways, migrate model SDK transports off global fetch including platform endpoints, and compare matched deadlines, first delta, throughput and cancellation. |
| 5 | Remote client rendering, full device-provider streams and storage provider startup. | Move Collab, Memory and Local Agents client bundles where the bridge fits, then Docker/E2B engine operations. Move Object Store S3 with a startup and recovery proof before switching the required pin. |
| Parallel | Supervisor availability and release gates. | Use the released runtime and restricted Engine proxy, improve supported host coverage, and keep unsupported deployments and affected providers visible in rollout inventory. [Host coverage](https://github.com/capybara-hq/core/issues/1347) |

Make the vocabulary, generated schemas and guards available from core's SDK and tooling first.
Update the official manifests and test adapters in the plugins repository, release revisions
with provenance, then update the core pins. Keep the enforcing kernel rollout behind the
availability of reviewed plugin revisions and required pins, including when the SDK and a
kernel image ship together. Inventory each plugin's data, destinations, provider contracts
and browser realm from its shipped archive. The same isolation fit and reviewed purposes apply
to Google, Collab, the required storage provider, models and any other publisher. Verify each
migration under the actual supervisor and transport, with a known-good configuration and no
full-access grant for the isolated test. Keep current revisions serving until replacements have
approved grants and readiness. Stage required and optional pins together with release metadata,
then verify startup and fail-closed required policy on multiple replicas. Preserve the selected
revision and exact grants on rollback. Never infer full access from an older official install,
provenance, source or a rollback image.

### Review guards

- **Manifest lint.** The SDK and `capybara-plugin check` share a permission catalog with the kernel.
  Fail missing purposes, mismatched runtime registration, unsupported or unknown scopes, and
  unreviewed full-access declarations. Print the isolated fit and forcing declarations. Core
  checks all registered points and checked-in fixtures against the review catalog.
- **Egress lint.** Fail direct global fetch, direct socket/HTTP/upgrade libraries, child-process
  egress or vendor SDK default transports outside approved broker adapters. Check server code and
  bundled dependency paths, and treat a justified exception as a reviewed full-access declaration.
  Static analysis catches mistakes. Sandbox egress controls remain the runtime boundary for
  obfuscated or dynamic code.
- **Plugins CI.** Build and run migratable packages with the real isolated tier, dedicated PG
  identity and denied direct egress. Fail the isolated job if the fixture receives full access.
  Verify registration, org/role fencing, streams, timeout/cancellation, permission-denied cases,
  repeated migration, and revocation on two replicas for shared authority paths. Keep separately
  reviewed full-access fixtures until their isolated contracts land, and exercise the refusal
  paths for missing or stale approvals. Core fixture tests include violating manifest and egress
  cases. Run guard validation at publication and during bootstrap pin review.

### Defects included in the rework

| Defect | Acceptance |
| --- | --- |
| [Google in extraManifest](https://github.com/capybara-hq/core/issues/1371) | The reviewed Google revision follows the same activation path from extraManifest and marketplace. Verify provenance at pin authoring, and test offline approval plus isolated sign-in or explicit full access as applicable. |
| [Official pin-only refusal](https://github.com/capybara-hq/core/issues/1368) | A digest-valid revision with no publisher proof reaches the same review and execution decision. It receives no verified-publisher continuity. |
| [Missing rc.166 changelog break note](https://github.com/capybara-hq/core/issues/1372) | Publish a Capybara changeset stating affected sources, the introduced supervisor dependency and the approval inventory and upgrade steps. |
| [Relay fault for never-activated extensions](https://github.com/capybara-hq/core/issues/1370) | Log an actionable admission refusal once per revision. Distinguish a never-provisioned handoff from an expected table that is missing, deduplicate genuine faults, and continue draining handoffs after unload. |
| [Undocumented rc.159 stop](https://github.com/capybara-hq/core/issues/1369) | Document the stop and add a migration preflight with the recovery path for pending 0219. Keep applied migration SQL immutable. |

## AGENTS.md rules touched

- **Terms**, describe extension code as executing in its reviewed realm.
- **Extensions**, replace the opening full-trust clause with purpose-backed permissions for every
  plugin and isolation whenever the declared surface fits. Name explicit full-access approval and
  required-policy fail-closed. Keep expand-only extension migrations and dedicated DB boundaries.
- **Bootstrap plugins** in **Extensions**, revise the required/builtin load and optional failure
  clauses so an artifact pin is paired with an offline, operator-approved revision grant.
- **Config**, keep invalid extension values in config health and require static declarative schemas
  for isolated admission. Keep configuration and credential custody as kernel responsibilities.
- **Plugins and the catalog**, bind import/upgrade review to canonical purposes, provenance, scope
  and execution. Keep org uploads declarative-only.
- **Platform tool**, pair any new route with operations from reviewed schemas or explicit tested
  exclusions. Keep existing secure-input and human-only rules.
- **Model providers**, add isolated vendor egress, secret-by-reference and streamed RPC. Keep
  usage, deadlines, media limits and replay rules.
- **Device access**, **Sandboxes**, and **Extension UI**, retain existing person-provided credential
  and device flows and extend the reviewed broker and remote client surface.
- **Tests** and **When a rule can be checked automatically**, add the manifest and egress guards,
  checked-in fixture coverage and isolated plugins CI. Exercise forbidden fixtures and multi-replica
  revocation.
- **Public API reports**, regenerate SDK/schema reports and include changesets during implementation.
- **Before 0.1.0**, apply the direct removal rule to the two unused extension points.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
