# Extension permissions and execution

**Status:** Draft for design review. Records the maintainer decisions of 2026-12-04,
including the removal of runtime plugin consent prompts.
[Rework issue](https://github.com/capybara-hq/core/issues/1367)

## Purpose and boundary

The rollout targets private, self-hosted enterprise deployments. Every plugin, including
official packages and bootstrap pins, declares the kernel capabilities it uses and the purpose
of each permission. An admin approves the declarations in the existing import or upgrade review.
The kernel owns the protected resource, supplies its verified context and enforces the reviewed
grant. A plugin implements the behavior behind that boundary.

Use the Linux supervisor whenever the kernel has an isolated contract for the declared server
capabilities. Run an unsupported capability in the applicable privileged realm only after
explicit, audited full-access approval for the exact revision. Preserve the capability while its
isolated contract is built. On hosts configured without isolation, including affected production,
macOS development and Compose deployments, the kernel adds the forcing key `host.no-isolation`.
An in-process revision there requires a full-access grant that covers this reason. A supervisor
that is configured but fails readiness or becomes unavailable fails closed. A publisher or
import source confers no execution authority.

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
| All server declarations have isolated contracts and the supervisor is available | Supervised process with dedicated DB identity, brokered egress and scoped invocations. |
| Host configured without isolation | In-process server only with a revision grant covering the kernel-generated `host.no-isolation` reason. |
| Supervisor configured but failing | Isolation unavailable. Keep required policy fail-closed and reject in-process fallback. |
| One or more server declarations have no isolated contract | In-process server only after a separate full-access approval for that revision. Show every declaration that forces it. |
| Client declares `client.realm: isolated` and uses the remote-rendering contract | Isolated client realm with a typed bridge to host-rendered components. |
| Client declares `client.realm: inPage` for same-origin page access | In-page client only after explicit full-access approval for that realm and revision. Keep its server in the sandbox when the server contract fits. |
| A declared service needs to run outside a device sandbox | Explicit full-access approval for that revision and the device realm. The kernel brokers device ownership and the control path. |
| Grant missing, artifact changed, or required boundary unavailable | Pending review or isolation unavailable, with the exact reason on the status row. Enforce required policy fail-closed. |

Full access deliberately entrusts code with the privileges of its approved realm. Show the limits
of enforcement in that choice. Kernel-managed APIs still check declarations, grants and scope.
Code in the kernel process can bypass those APIs and reach process memory, environment, credentials,
database and network with the kernel's privileges. Code in the app origin can read or manipulate
the page and act with the viewer's browser session. Org enablement controls where the kernel
invokes the plugin. It does not confine full access, which can reach other orgs through ambient
realm privileges. The review says this explicitly. Server, browser and device privilege have
separate approval scopes. An isolatable custodian still receives its declared resource in isolation.

When the supervisor becomes available, fence and drain an in-process generation that relied on
`host.no-isolation`, start the isolated generation and retire the grant based on that reason.
If another forcing key still applies, remove the host reason and keep only the reviewed exception
needed for that capability. A later loss of isolation does not restore a retired approval.

### Every plugin isolated (maintainer decision 2026-12-08)

The maintainer confirmed two goals on 2026-12-08: every plugin eventually runs isolated, and the
architecture serves high concurrency on multiple replicas. No server capability is reserved for
the in-process realm by design. Full access remains only as the reviewed exception for a host
without isolation (`host.no-isolation`) and for a capability whose isolated contract has not
landed yet.

This includes policy hooks and model providers. Phase 1 admitted them only in process under
server full access, because no isolated contract could deliver their fail-closed guarantees. An
isolated revision registers them once their codecs exist, and the codec guarantees fail closed:
- **Policy hooks** (plan 4.1c): a missing, revoked, late, malformed or oversized decision denies,
  as does a lane that cannot be admitted, a lease that cannot be confirmed or a child that exits
  mid-decision. The `permissions.hooks.policy` family moves to the isolated realm in the same
  change, and isolated admission stops refusing `policyHooks`.
- **Model providers** (plan 4.2a): a stream without a terminal status, a malformed or out-of-order
  delta, a missed deadline or a lost lane ends the call with a typed model error, never a partial
  success. Usage, price and currency, disabled-model refusal and replay stay in the kernel. The
  point still moves to isolation only through its mark task, on evidence (plan 4.4a).

The rule "only revisions in process under server full access register policy hooks or model
providers" (AGENTS.md **Extensions**, the writing-extensions skill) is changed by the PRs that land
4.1c (policy hooks) and 4.2a (model providers), not before: until then it describes the code.

## Future profile: SaaS

A future SaaS deployment would limit full access to exact revisions approved at platform scope
by the super admin. Org-provided and org-owned code would always require a working isolation
supervisor and dedicated per-org processes, including during registration and setup. Only
platform-approved code could be eligible for pooling. Keep approval scope and approver authority
on each revision grant so a future admission policy can distinguish platform authority from an
org grant.

## Permission vocabulary and purpose

Put a purpose inline on each permission declaration or its explicitly enumerated family as
`purpose: { zh, en }`. Require both nonempty strings. Lint and review use the same `permissionKeys`
expansion to derive stable canonical keys, including concrete scopes. A family purpose applies
to each derived row and cannot cover unrelated declarations. Reject duplicate or overlapping
purpose assignments. The kernel owns risk and reason codes, and displays escaped purpose text.
Declare an empty set for a package with no permissions. Cover capabilities currently implicit
in `ctx`, static manifests, registration, providers and migrations. The SDK exposes broker methods
only for known, reviewed keys. [Current permission expansion](../../../packages/kernel/src/extensions/permission-set.ts),
[current risk reasons](../../../packages/kernel/src/extensions/permission-view.ts)

| Risk | Meaning | Permission families and scope shown |
| --- | --- | --- |
| Informational | Narrow, bounded presentation or probes. Show and record them in the approval. | Named schema views, sanitized CSS and themes, read-only setup checks. Show the rendered slot or probe target and audience. |
| Standard | Scoped data or work. | Named tools and query/action IDs, own DB tables and migrations, namespaced KV/bus/queue/locks, storage prefixes and operations, durable inbox/trigger/outbox actions, `people.read`, agent and conversation metadata, purpose-scoped model calls. |
| Sensitive | Private data, external side effects or security decisions. Show a specific risk sentence. | Rich identity fields, conversation content, personal credential use, secret reference or raw reads, network origins and private endpoints, HTTP method/path/audience, embeds, policy mounts, observe mounts on `model.request`, `model.response`, `tool.preExecute` and `tool.postExecute`, device or site access, model usage with sensitive input, risky migration operations, silent tool invocation (`permissions.tools.silent:<name>`, [amendment](2026-12-07-tool-silent-invocation-permission-design.md)). |
| Custodian | The provider inherently sees or controls the resource it serves. | Provided point or `dialIn`, eligible orgs and the inherent data or authority listed below. Storage, model, channel, device, identity, directory and conversation providers can process sensitive records despite isolation. |
| Full access | Host privileges in a named realm. Separate affirmative confirmation. | Kernel-generated `execution.full-access` for the reviewed server, browser or device realm, with the forcing keys, purposes and exact revision. Include `host.no-isolation` when applicable. Examples include `client.inPage`, `fullAccess.rawEgress` and an unsupported provider contract. |

Expand broad families into concrete reviewed keys. For example, a network row names the
scheme, host and port and its purpose, a credential-use row names the credential class and
destination, and a route row binds method, normalized path, audience and request/response
contract. A route made public, a new endpoint, a broader org scope, a new operation, a change to
a security-relevant schema or migration warning digest, and a change to the execution realm all
affect the review. Kernel-owned default-deny gates check grants on registration and each call.
Assign exactly one risk to each permission family. Use separate canonical families for policy
mounts and the four Sensitive observe mounts. Enumerate the remaining observe mounts in the
risk catalog with Standard risk for bounded metadata. The same kernel safety policy and tenancy
ceilings apply to narrower grants.

## Review, updates and provenance

1. **Prepare.** Read the static artifact and migration manifest without running code. Verify the
   artifact digest. Derive the canonical permission surface, risk and inherent access, target
   org scope, and the execution decision from the versioned capability catalog. Bind `reviewHash`
   to the artifact identity, complete permission and purpose display, previous approval and diff,
   chosen org scope, required approver authority, risk contract version, provenance evidence
   and execution realms. If these inputs change before confirmation, generate a new review.
2. **Confirm.** Show package identity, version, digest, source and publisher evidence at the top.
   For isolated code explain the process, DB namespace and allowed destinations. For full access
   show a prominent warning before the permissions list and above the confirm action. Name the
   actual realm, what it can reach, why it is required and that org scope cannot confine its
   privileges. Use a separate unchecked full-access control for each affected realm. Group all
   rows by risk and display purpose, scope and the kernel-authored risk sentence. On upgrades,
   show additions and broadened grants first, then removals, purpose edits, publisher changes
   and transitions in isolation. The CLI mirrors
   prepare/confirm and requires an explicit full-access acknowledgement.
3. **Bind.** A super admin approves platform revisions and their maximum org scope, including
   full access. Org admins control enablement within that ceiling through the existing org
   workflow. Org uploads remain declarative-only. Bind package name, version and SHA-512 to
   the approval regardless of import source. The org page shows a read-only disclosure when
   an org admin enables an optional full-access plugin, with its realm, reason, approved revision
   and audit history. Enablement adds no confirmation. Register routes, callbacks and providers
   only after the committed revision grant is visible to the replica.
4. **Upgrade.** Re-consent for any new or broadened key, including informational rows, any
   changed purpose text in either language, or any widened org scope. The previous approved
   revision can serve while the candidate waits, subject to existing revocation and policy
   rules. Ordinary continuity requires the same verified publisher as the live prior approval
   and a subset of the approved scope and keys with identical purposes for the retained keys.
   Continuity carries forward the prior grant's approver authority and cannot widen its scope.
   Full access can continue under the ordinary continuity checks when the realm is unchanged
   and every forcing key was covered by the prior approval for that realm. Persist a new
   digest-bound grant for the candidate and record `extension.full_access_continued` when
   continuing full access. Pin-only, unverified or changed publisher identities require fresh
   approval. Compare the exact bilingual strings for retained keys, with no judgment about
   whether the purpose change is broader. When an isolated form becomes available, drain and
   replace the privileged generation and retire the unneeded full-access grant.
5. **Show evidence.** Verify the attestation subject matches the artifact and normalize the
   verified issuer, publishing identity, repository and workflow as applicable. Repositories and
   workflows can change only with a new review of the publisher identity. A missing, unverified,
   different or disputed identity requires review for a new revision. `pin-only` records valid
   integrity with no verified-publisher continuity. The same approved digest can load offline.
   An actual byte-integrity mismatch always refuses the artifact.

Publisher evidence can verify update continuity for a grant an admin already gave. Publisher
identity by itself confers no permission or execution authority. Outside production,
`extensionPermissions.autoApprove` may grant declared full access. Show a prominent startup
banner naming the approved revisions and realms, and audit each grant with source `auto`.
Refuse the setting in official images, identified by a build-time marker, and with
`NODE_ENV=production`. Changing the environment cannot remove an official image's restriction.

### Revision grants and enforcement cutover

Store approval and revocation in `extension_revision_grants` (migration 0235). Its key is
`(plugin, version, sha512, generation)`, where `sha512` is the lowercase hex digest of the
archive. Each review of a revision is a generation, and at most one generation per revision is
live (approved or partially revoked). A revoked or retired revision comes back only through a
fresh human review (`review`, or an explicit `operator_cli` approval), which opens the next
generation and keeps the old rows as history. A preseed, automatic approval or continuity never
revives it. Columns include `keys`, the per-key bilingual `purposes` and `purposes_digest`,
`realms`, `review_hash`, `state`, `approved_by`, `approved_at`, `approval_scope` (`named` orgs
in `extension_revision_grant_orgs`), `source` and `authority`. `source` says how the grant was
made (`review`, `operator_config`, `operator_cli`, `auto` or `continuity`); `authority` is the
authority exercised (`super_admin`, `operator` or `auto`), and a continuity grant carries its
source grant's authority. Persist the verified publisher identity and forcing keys for each
realm for continuity and audit. Canonically encode keys and retained strings for hashing. The
digest binds the reviewed display. The stored per-key rows support subset comparisons when a
revision removes keys. Grant states are approved, partially revoked, revoked and retired.
Partial revocation records disabled keys without changing the historical reviewed rows. Full
access for a realm is also the kernel-generated key `execution.full-access:<realm>`, so one
realm can be revoked on its own. Retiring a forcing key such as `host.no-isolation` records it
per realm, and the realm's key retires when its last forcing key does; the rest of the grant
stays live.

Continuity is checked in the store against the live source grant: the continued keys are a
subset of the keys the source still serves, with identical purpose rows, an org scope no wider
than the source's (`all` ⊇ `optional` ⊇ `named`, named orgs a subset), full access only for
forcing keys the source still covers, and the same verified publisher. Revoking a source grant
leaves its continuations live: each revision has its own grant, and revoking a later revision
is a separate decision.

On `extension_installs`, keep the approved revision (`approved_version`, `approved_sha512`,
`approved_generation`, a foreign key to its grant) and the candidate revision
(`candidate_version`, `candidate_sha512`). A candidate can exist without a grant.
`extension_packages.sha512` records each package's digest. `planApprovals` resolves each
revision against its own live grant and removes `isOlder`. Continuity creates a new grant
and audit event transactionally before promotion. On permitted rollback, recheck the selected
revision's own grant, enablement and current host boundary.

The enforcing migration marks legacy snapshot rows unusable. Archive their audit history
and remove them from the approval relation visible to old binaries. Fence the old write path
and old serving replicas before enforcing. An old binary cannot mint legacy approval or use
an older snapshot after the cutover. Rollback uses a grant-aware image or fails closed, including
old bootstrap and auto-approval paths. Test that a legacy reader and writer cannot restore
privileges, and that an exact live grant can be used by a grant-aware rollback.

### Bootstrap and offline installs

From the new image, run one-shot `capybara bootstrap review` and
`capybara bootstrap approve --review-hash <hash>` against shared PostgreSQL before rolling serving
replicas, in the same init stage as migrate. First start follows the same CLI init path. Stage
the revision-grant schema before preparing these reviews. The review reads the static artifacts,
so it works without an activated object store. It displays all required and optional pins,
each revision's purposes and forcing keys, the target host profile, and the installed revisions
that lack bilingual purposes. Such revisions are pending with **Republish with purposes**.
Inventory reports their installed source, digest and affected provider or policy.

Approval exchanges the exact batch review hash for the individual revision grants in one
transaction. The hash covers the exact ordered batch and per-revision review inputs,
including extra-manifest pins, host reasons, permission/purpose rows and realms. Reject stale
hashes. `capybara bootstrap review --print-review` prints the hash and a
`bootstrap.approvedReviews` entry an operator can explicitly preseed. Release notes publish
the hashes and config entries for the reviewed shipped batches and matching host profiles.
Recompute for a local deployment with differing inputs. Using a preseeded hash is audited as
**operator (config)** with the same per-revision decisions. A hash printed in release notes
only becomes consent after the operator records it in deployment config. A snapshot source of
`bootstrap` identifies the approval path and carries no built-in endorsement.

The start gate refuses a missing required approval before serving. Show the exact batch hash
and the command `capybara bootstrap approve --review-hash <hash>` from the new image. Optional
unapproved or failing revisions report health and stay out of service until cleared by the
existing retry path. Authoring tools and CI verify applicable npm provenance at pin creation.
Boot checks local SHA-512 and the committed grant offline. Bring up configuration, secrets,
database and required supervisor infrastructure before providers and consumers.

## Revocation, audit and people

Change authoritative revocation state and write audit in one transaction. Fence locally after
commit, then fan out hints to every replica and role. Preserve plugin data and delivery-time
authority checks for durable effects.

| Revoked key | Result |
| --- | --- |
| Registration key (route, tool, provider, hook, view, subscription or similar) | Withdraw that registration. Refuse new dispatch and abort affected calls and streams. Keep a required policy mount expected until the admin disables it. |
| Capability key (a `ctx` resource or operation) | Keep independent registrations. Refuse the affected `ctx` requests with `ExtensionPermissionError` and close handles or PG gates that relied on the permission. |
| `execution.full-access` for a realm | Unload that privileged generation. When the remaining grants fit the sandbox, start an isolated generation. Otherwise report pending approval. |

Show **Partially revoked** with the withdrawn keys and remaining serving surface when only part
of a revision's grant is revoked. Use an upper bound of **5 seconds after commit** for stale
kernel admission or broker access on any serving replica. Invalidation hints give the fast
path. Issue permission leases tied to the authoritative revision fence and expire or revalidate
them inside that bound. Failed revalidation closes the affected authority. Coalesce refreshes
without allowing expiry renewal on a stale read. Dual-replica tests block or drop the hint,
assert refusal by the bound on the sibling, and verify that unaffected permissions still serve.

A super admin can restore selected revoked keys of the currently installed revision from its
permission review (#1566). The session-only confirmation binds the exact revision, grant
generation and disabled keys. Restoring a full-access key requires a new acknowledgement for
that realm. Lock the install before updating the grant and audit only the keys restored in the
transaction. The normal grant epoch brings the restored keys back into service. A whole-grant
revocation requires a new review. Organization views expose no restore action.

For browser full access, emit a scoped, revision-bound kill switch on the existing client SSE
path. Bind the event to the plugin, revision digest and generation. Connected hosts invalidate
module admission and force a clean page reload. On reconnect
and navigation recheck the revision grant before loading its client code. A serving host that
cannot renew its grant must fence kernel bridge access within the same lease bound. Code that
already ran in a privileged realm may have retained data or altered the page. Process or page
disposal is needed to discard it. Report replicas or browser surfaces that still need eviction.
In an incident an operator can recycle replicas, invalidate affected sessions and rotate exposed
credentials.

Audit approvals, continuity, revocation and execution changes. Include actor, scope, old and
new digests, affected keys, reasons and publisher evidence or absence. Write full-access events
to the deployment audit and surface the events in each affected org's audit view, including
enablement and browser kill. Keep secret values, session material and customer payloads out.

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
rate limits and request/response limits. Key rate limits by plugin, canonical route and verified
account. Use the kernel's verified client IP for public callers. An embed uses the verified account
bound to its ticket when present and otherwise uses the public rate identity. Defaults come from
kernel config, and the manifest may choose a lower ceiling. Review and admission reject higher
ceilings, ambiguous patterns, path escapes, undeclared registrations, privileged headers and
unsupported upgrades. Preserve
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
- Platform parity covers the new **kernel** review, approve, revoke and inventory routes.
  Inventory and revocation use their shared schemas and authorization. Review operations
  return a handoff link card for the human confirmation page. Approval, including full-access
  confirmation, gets an explicit `human security consent` exclusion and is refused unattended.
  Plugin-defined routes are outside Platform operations. The plugin's reviewed namespace grants
  no generic Platform route-invocation operation.

## Egress, configuration and secret custody

Broker fetch, WebSocket and HTTP upgrades through `ctx.net` with destination checks at DNS and
connection time and byte/concurrency caps. The upgrade handshake follows same-origin redirects
only (on request, at most 3, each hop authorized and checked); a cross-origin redirect is refused.
Fetch returns or refuses 3xx, and a plugin following a redirect makes a new fetch that is
authorized and checked again. A broker plan is the
kernel-resolved combination of approved destination or endpoint, allowed operations, credential
use and transfer ceilings attached to an invocation. Cap each plan, each invocation and each
extension across concurrent plans. Configure named private endpoints in platform-only kernel
`net.privateEndpoints`, adjacent to `net.allowPrivateHosts`. Operators define endpoint aliases,
fixed target identities and allowed operations. Plugins declare aliases and need an approved
grant plus the destination policy. A named broker for a device
provider's engine serves its device operations, with no access to the isolation supervisor's
Engine or arbitrary private hosts. Raw sockets, processes and equivalent unbrokered behavior
require disclosed full access.

Kernel startup configuration comes from the kernel
file, environment and built-in Nacos source. Secret custody and namespace enforcement belong to
the kernel. PostgreSQL envelope encryption remains the default. A future Vault or KMS integration
is a configurable kernel backend with a kernel-managed bootstrap credential, rotation and audit.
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

### Reviewed socket profiles for long connections (4.4b, coordinator ruling 2026-12-19)

A vendor long connection whose endpoint discovery needs a credential runs that discovery in the
kernel, never in the plugin: secret custody comes first, so the child never holds the credential
the discovery request carries. Slack Socket Mode (`slack-socket`, `SLACK_SOCKET_PROFILE`) is the
first such profile. Lark's long connection (`lark-socket`) is the second and mirrors it. A child
that would discover the endpoint itself and have the kernel check the URL at dial time was
rejected (it needs a body placement of the secret, and the response can echo it).

A socket profile is a fixed, versioned SDK constant that a channel credential placement names. It
fixes, with no field a plugin, connection or config chooses:
- **Discovery.** One kernel operation: method, origin and path. Slack: `POST
  https://slack.com/api/apps.connections.open` with the brokered app-level token. Lark: `POST
  <region root>/callback/ws/endpoint`, where the region root is exactly `https://open.feishu.cn` or
  `https://open.larksuite.com`, and the body is built only from the brokered `lark-tenant`
  credential (`AppID`, `AppSecret`). No plugin-chosen URL, body, header or query. The fake vendor
  origin is admitted only under the isolation test seam's channel fixture, never by config.
- **Response.** Parsed strictly against a closed schema (Lark: `code`, `msg`, `data.URL`,
  `data.ClientConfig` with its four numeric fields), bounded in size; any other shape, a non-zero
  vendor code or an oversized body refuses the connect.
- **Destination policy.** The discovered URL must match the profile's exact host pattern for the
  region, scheme `wss:`, port 443 (explicit or default) and the profile's optional path prefix.
  Refused: userinfo, a fragment, an IP literal host, any other scheme, port or host, and a
  resolution to a private, loopback or link-local address (`ctx.net`'s checks at DNS and connect
  time; the resolved address is pinned for the dial). The handshake treats any redirect as an
  error. Slack: `^wss-(?:primary|backup|[0-9]+)\.slack\.com$` (unchanged). Lark:
  `^msg(?:[0-9]+)?-frontier\.feishu\.cn$` for the Feishu region and
  `^msg(?:[0-9]+)?-frontier\.larksuite\.com$` for the Lark region, path prefix `/ws/`.
  Lark publishes no exact long-connection host. Its firewall guidance allows the whole vendor
  domain (`*.feishu.cn`, [Feishu help center: firewall domain and IP allowlist](https://www.feishu.cn/hc/zh-CN/articles/360044683233)),
  and the official SDK dials whatever discovery returns (`@larksuiteoapi/node-sdk` `WSClient`).
  The profile narrows that to the observed `msg-frontier` hosts inside the documented domains. A
  host Lark adds outside the pattern refuses the connect (fail closed) until a new profile version
  admits it.
- **Transport.** Slack receives a sanitized socket with kernel-owned native ping/pong. The
  gateway owns Lark's pbbp2 framing, bounded fragment reassembly, application heartbeat and
  reconnect pacing. Invalid, oversized or expired fragments close the connection. The gateway
  counts and ignores up to 32 unknown data or control types per socket, then reconnects. It
  continues servicing pongs during ordered delivery. The ping interval must stay below the
  network guard's idle limit. Loss of authority closes the socket without acknowledgement.
  Discovery authenticates WSS, so plaintext is accepted even with a webhook key. Encrypted
  events use the brokered key. A webhook configured with a key still requires encryption.
  Both transports share credential stripping and durable deduplication keys. Delivery returns
  200 only after acceptance, or 500 on failure.
- **Refused events.** Invalid JSON or event shape, failed decryption and echoes of the connection's
  secrets never reach the child. Before acknowledging these events with 200 the gateway persists
  a body-free receipt (message ID, fixed reason, time). Each connection retains its latest 32
  receipts, cumulative count and last-seen time. One refusal since the latest successful
  delivery marks it degraded. A successful delivery clears degradation without losing the count.
  The three Lark credentials are case-sensitive, compared after NFKC normalization and trimming.
  Discovery credentials are also screened. Unrelated token-shaped text passes.

**The discovered URL is a credential.** Its query carries a ticket, device id or access key. The
kernel never logs, audits, meters by, returns or puts it in an error. Slack's socket reports only
the origin. The Lark child receives only sanitized events, never a socket, heartbeat parameters,
the discovered URL or the discovery response. Refusals carry fixed reason codes. An unknown
vendor host reports `socket_host_unrecognized` in connection status and channel metrics.

**Grant binding and review.** The placement, with its profile, is part of the revision's
permission keys, so it is bound in the revision grant and shown on the review page through the
placement's purpose. It replaces `permissions.fullAccess.rawEgress` for Lark: the same change that
adds `lark-socket` removes Lark's raw egress declaration (no compatibility path).

**Reconnects.** Every reconnect reruns the kernel discovery under the current grant (the 5 s grant
epoch). A revoked or narrowed grant closes the open socket and refuses the rediscovery.

**Credential-free vendors.** A generic policy where a manifest declares WSS host suffixes and the
plugin dials a URL it discovered itself is reserved for vendors whose discovery carries no
credential. Nothing needs it now and it is not implemented.

**Tests (red-first).** Each refusal above has a test that fails without its guard, including a
discovery response pointing off policy (host, scheme, port, path, userinfo, fragment, IP literal,
private resolution, redirect), an unknown response shape, an oversized response, a revoked grant
on reconnect, and the discovered URL asserted absent from logs, audit rows and error messages.

### Brokered credential placement and push delivery

The first secret reference contract (plan 2.2d) covers one shape: an org lane, a secret the plugin
names in its own namespace, and a Bearer header for one reviewed HTTPS origin. Push delivery needs
three things that shape does not cover:
- It runs on the deployment worker lane, with no org.
- The value to place is a kernel-held device registration token, not a plugin secret. APNs puts
  it in the request path (`/3/device/<token>`); FCM and JPush put it in the JSON body.
- Provider credentials are protocol credentials held in platform-only secret config fields:
  - APNs signs an ES256 provider JWT with a `.p8` key and reuses it for about 40 minutes;
  - FCM signs an RS256 assertion and exchanges it for an OAuth access token;
  - JPush uses HTTP Basic with `appKey:masterSecret`.

Until a broker covers these, the isolated `push-provider@1` send path stays fail closed (plan 2.3b)
and the point is not marked isolatable.

**Recommended design: a kernel-executed delivery template.** The isolated provider keeps the
provider-specific message format. The kernel keeps every secret value and performs the request.

1. **Reviewed declaration.** The manifest declares each delivery endpoint, reviewed as one
   sensitive key per endpoint:
   - the canonical HTTPS origin;
   - the method;
   - where the registration token goes: one path segment of a fixed path template, or one JSON
     Pointer in the body;
   - the auth scheme and the secret config fields it uses.

   Changing the origin, the placement or the scheme requires a new review, as with 2.2d keys.
   Optional review-time variants, such as the APNs sandbox origin, are separate declarations.
2. **Invocation.** The kernel delivery job calls `send` with what 2.3b already passes: a
   registration handle (an opaque, invocation-bound ID), the app ID, the message and public config.
   The provider returns a **delivery template**: the declaration it uses, a path that contains the
   placeholder exactly once at the declared segment, non-auth headers (for example `apns-topic`,
   `apns-push-type`), and a JSON body that contains the placeholder exactly once at the declared
   pointer.
3. **Kernel execution.** The kernel validates the template against the reviewed declaration:
   - the origin is the declared origin exactly, with no userinfo;
   - the placeholder appears exactly once, in the declared place;
   - there are no auth, cookie, host or forwarding headers;
   - the size caps are respected.

   The kernel then substitutes the device token, with the path segment percent-encoded, and attaches
   the scheme's credential. It sends the request on its own egress path: redirects refused, DNS and
   connection checks applied, HTTP/2 where the provider requires it (APNs).
4. **Response.** The kernel strips authentication and cookie headers. It removes the device token
   and the credential from the response headers and body (the bodies are small JSON errors). It
   returns the sanitized status, headers and body to the provider, which classifies the result
   with the existing `PushResult` rules. The child never sees the token or any credential.
5. **Credential schemes, executed in the kernel.** This is a closed set, extended only by spec
   change:
   - `bearer`: one secret field as the token;
   - `basic`: a public field or secret field as the user and a secret field as the password;
   - `apns-provider-token`: the kernel signs the ES256 JWT (`iss` team ID, `kid` key ID, `iat`) from
     the `.p8` field, and caches it per revision and config fingerprint for at most 40 minutes;
   - `google-service-account`: the kernel signs the RS256 JWT-bearer assertion for the declared
     scope, exchanges it at the declared token endpoint (itself a reviewed origin), and caches the
     access token until shortly before expiry.

   Caches are sealed kernel state keyed by revision and config fingerprint, and they are dropped on
   config change or revocation.

**Why this design over the alternatives.**
- **One-time references for the credential only, with the provider building the request through
  `ctx.net`:** this still needs the token placement rules and kernel signing (a raw `.p8` or
  service-account key cannot be a Bearer reference), so it is the same work with a larger child
  surface.
- **Provider-specific push code in the kernel:** moves vendor formats into the kernel and breaks
  the extension model.
- **A raw-read grant for the keys and tokens:** contradicts the `push-provider@1` exposure row
  ("device tokens and provider credentials go to the reviewed push endpoint through the broker").

The template keeps vendor formats in the plugin, keeps the kernel's part protocol-generic (four
schemes and two placements), and the same placement and scheme machinery serves the other points
below.

**Rulings (coordinator decision 2026-12-08, under the maintainer's authorization to follow the
recommendation):**
1. **Closed scheme set.**
   - Credential schemes: `bearer`, `basic`, `apns-provider-token`, `google-service-account`, and
     `credential-exchange`. The exchange scheme covers client credentials sent in a body to a
     reviewed exchange endpoint for a bearer token, as Lark's `tenant_access_token` does; the
     exchange endpoint is itself a reviewed origin.
   - Placements: path segment, JSON body pointer, `named-header` and `body-field`.
   - Each scheme has its own catalog key prefix. The keys are sensitive and revocable one by one.
   - New schemes or placements require a spec change.
2. **Kernel token caches.**
   - Signed provider tokens and exchanged access tokens are cached in the kernel, keyed by revision
     and config fingerprint.
   - APNs tokens live at most 40 minutes. Google and exchange tokens live for their `expires_in`
     minus a margin.
   - A cache is cleared on config change, on revocation and when the revision is retired.
   - Caches are in-process and per replica. They hold derived values, not shared state; a lost
     entry is signed or exchanged again.
3. **HTTP/2 and connection reuse.**
   - The broker holds one pinned, reusable HTTP/2 client per revision and origin.
   - It repeats the connection checks when DNS changes, closes the client when idle, and closes it
     immediately on revocation.
4. **Tokens or credentials in responses.** The kernel rewrites them out of the headers and body
   and does not refuse the response. Each rewrite is counted in a metric and logged without the
   value.

**Destination rule for platform secrets (same decision).** A request carrying a platform secret,
whether a secret config field or a provider credential, may go only to a manifest-reviewed origin
or to a URL taken from a **platform-only** config field. A URL from an org-overridable field never
receives a platform secret; an org could point it at a server it controls. A secret from an
org's own overridable config may go to that org's own overridable URL, under the org's network
allowances and the declared scheme.

**Coverage of other points.** The 2.2d Bearer reference covers plugin-named namespace secrets at a
fixed origin. Against today's official providers:

| Point and provider | Credential | Covered by 2.2d? | Gap |
| --- | --- | --- | --- |
| `directory@1` Slack | `xoxb` bot token in an org-overridable secret config field; Bearer to the Slack Web API (`apiUrl` is platform-only) | No | Secret **config fields** as a reference source (2.2d covers `ctx.secrets` only) |
| `directory@1` Lark | `appId` and `appSecret` (org config) exchanged at `tenant_access_token/internal`, with the secret in the JSON body, for a Bearer token | No | A **credential exchange** scheme (client credentials in the body, token cached) as well as config fields |
| `web-search@1` Jina | `apiKey` secret config field; Bearer to `searchUrl` (default `https://s.jina.ai`, configurable) | Partly | Config-field source, plus a **destination from operator config** instead of a manifest origin (only a platform-only URL may carry a platform secret; an org-overridable URL must not) |
| `web-search@1` typical third parties (not official today) | API key in a named header (`X-Subscription-Token`, `Ocp-Apim-Subscription-Key`), in a query parameter, or in the JSON body | No | **Header-name** and **body-field** placements (the same placement machinery as push); query-string placement is discouraged because it leaks into logs |

So `directory@1` and `web-search@1` also need config-field references and the placement and scheme
machinery before their providers can run isolated without raw reads (plan 2.3g).

## Isolated extension points and what they see

Every point is kernel-brokered. `requires` is for lifecycle ordering only and conveys
no invocation authority. Kernel services resolve point implementations and supply the scoped
envelope. State each provider's inherent access in the review even in isolation.

The method tables use the current names to identify the affected contracts. Move synchronous
capability methods and metadata accessors to async adapters or static reviewed registration.
Replace live session objects, callbacks, iterators and direct objects across the boundary with
scoped handles, callback IDs and credit streams. Update the SDK and plugins together under
the Before 0.1.0 rule. Reject old shapes directly and omit readers, jobs, CLI commands and
upgrade notes for the replaced formats.

The method deadlines and caps below are proposed protocol limits. Existing stricter caller
deadlines, provider idle caps, and data/product quotas still apply. **Control** means up to
256 KiB per RPC control frame. **Credit** means up to 64 KiB per transport chunk, with credit
on each direction and a separate total operation budget. Metadata registration is bounded
by the supervisor's registration deadline. Use streaming or a handle for existing valid
payloads beyond a unary cap. Callback IDs and handles are scoped to the invocation, lane,
role, revision and deadline. Live leases for longer operations follow their enclosing
contract and do not extend product or operation deadlines.

### `model-provider@2`

Model selection, enabled-org checks, quotas, usage, replay and cancellation stay in the kernel.
Vendor SDK traffic uses `ctx.net` to declared vendor origins, API keys are injected by
reference, and stream deltas arrive under credit with order, usage and terminal status.
An isolated revision registers a model provider through this codec once the point is marked; a
missing terminal status, a malformed delta, a missed deadline or a lost lane is a typed model
error ("Every plugin isolated", decision 2026-12-08).

**Review exposure.** Prompts, supplied history, attachments, tool definitions and results for
calls routed to the provider. The vendor receives the request.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `listModels` | Unary request, credit-paged response | Org lane or deployment lane for catalog listing, caller role | Effective config for the selected scope; vendor credential by reference | `models.listTimeoutMs` | Control envelope per page, model declarations validated before caching |
| `stream` | Stream with credit; file media via kernel handles | Org lane, caller role | Effective org config; vendor API key by reference | Parent deadline and per-model `streamIdleTimeoutMs` or `runtime.streamIdleMs` | Model token ceilings, `MEDIA_LIMITS` per item and existing aggregate request-media cap; Credit for deltas and media |
| `embed` | Unary control, credit-framed request/result vectors when large | Org lane, caller role | Effective org config; vendor API key by reference | `models.embedTimeoutMs` per batch and parent deadline | Model `maxBatch`, `maxInputTokens` and declared dimensions; Credit for large payloads |
| `generateImage` | Unary control with credit-streamed media result or expiring kernel media handle | Org lane, caller role | Effective org config; vendor API key by reference | `models.imageTimeoutMs` and parent deadline | Model's declared image sizes and format, `MEDIA_LIMITS.imageBytes` each; Credit for bytes |

#### Regional vendor origins and brokered request signing (4.4, rulings 2026-12-20)

Some vendors derive their origin from a region instead of a URL field, and one needs a signed
control-plane call. Both stay inside reviewed, kernel-owned profiles; no URL, signature or raw
credential comes from config, the plugin or the child.

- **Vendor-region destinations.** A credential placement may name `{ kind: "vendor-region",
  profile }` instead of a config URL. The profile is a frozen, versioned SDK constant listing each
  region's origin and base path with vendor citations (`ark-v1`: `region` → `ark.{region}.volces.com`,
  `/api/v3`; `bailian-v1`: region and optional workspace label → the DashScope or Model Studio
  origin, `/api/v1`). A workspace label is a single lowercase DNS label (`xn--` refused). The review
  page shows the profile's full origin set. Route paths and declared path prefixes are relative to
  the profile's base path, as for config-URL bindings.
- **Closed request shape per operation.** Each model route row fixes method, path and a closed query
  schema (one decode, no double encoding, no empty, duplicate or unknown keys); vendor headers pass
  only by an exact name and value allowlist; an `Authorization`, `Cookie` or `X-Api-Key` set by the
  child refuses the request. Credential-free result downloads (image URLs) stay under `ctx.net`'s
  public-only checks and never carry a placement.
- **Brokered signing (Ark endpoint discovery, maintainer ruling 4C).** Ark's endpoint discovery
  needs a Volcengine control-plane call signed with an access key pair (AK/SK). The kernel signs it;
  the pair is a secret field of the provider config that only the kernel reads. Neither the isolated
  child nor an in-process revision receives it, and both use the same broker (no direct-signing
  fallback). The `ark-v1` profile gains one signed operation:
  - **Allowlist:** `ListEndpoints` only (`POST /?Action=ListEndpoints&Version=2024-01-01` on
    `ark.{region}.volcengineapi.com`, body `{ PageNumber, PageSize }` with bounded integers). The
    data-plane `/models` listing covers foundation models, so discovery needs nothing else.
  - **Signing:** the kernel builds the canonical request and signs it (Volcengine signature V4,
    HMAC-SHA256, service `ark`, region from the placement, `X-Date` from the kernel clock).
  - **Refusals:** another action, version, host or region; extra or unknown query or body keys; any
    caller-supplied `Authorization`, `X-Date`, `X-Content-Sha256`, signature or credential field.
  - **Response:** size-bounded and parsed against a closed schema of the fields discovery reads
    (endpoint id, name, status, foundation model name and version); vendor errors map to fixed
    reasons carrying no request, signature or key material. No retries in the extension.
  - **Why:** a raw AK/SK grants the whole account's read access (and more if mis-scoped), so it must
    not sit in a child the kernel cannot inspect; an allowlisted, kernel-signed request limits the
    plugin to the one read-only call the feature needs, and the grant check runs before each call
    (a stale or revoked grant refuses mid-discovery).

### `channel@1`

Kernel owns gateway role, connection identity, inbound dispatch, dedupe and acknowledgement
after successful dispatch. Use brokered long connections and webhook endpoints, typed
message/card callbacks and scoped connection credentials. A long connection whose discovery needs
a credential is opened through a reviewed socket profile ("Reviewed socket profiles for long
connections"): the kernel discovers and dials, the child gets only the socket.

**Review exposure.** Messages, sender and destination identities, conversation/thread IDs and
attachments delivered by its connected tenant. Can send in that connection's name.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `connectionSchema`, `features` | Static registration metadata | Registration lane on each serving role | Declarative schema and values of feature flags | Registration deadline | Control |
| `verify` | Unary | Org lane / API | Proposed connection's validated fields and credential references; explicitly granted raw verification fields only | 15 s | Control |
| `connect`, `onEvent` | Credit-backed connection stream with kernel callback ID for inbound events | Org lane / gateway holding the connection lease | Only this connection's config, approved credentials and tenant binding | Connection lease and cancellation; 10 s proposed per event admission | Control per event, Credit for approved media handles; bounded admission queue |
| `webhook.handle` | Unary control and credit body stream | Org lane / gateway selected from validated connection | That connection's config and scoped verification secret or verification reference; no ambient session credential | Existing 10 s whole-request watchdog including delivery admission | `channels.webhookMaxBodyBytes` for input; Credit for body bytes, Control for headers |
| `send`, `update` | Unary | Org lane / active delivery role, including worker delivery jobs | That connection's config and scoped vendor credential references | 15 s | Control plus existing provider message/card ceilings |
| `sendFile` | Unary control and one credit stream | Org lane / active delivery role | Same connection grant | 120 s | Smaller of the kernel send budget and `features.files.maxBytes`; `imageMaxBytes` additionally applies to the image form |

Only acknowledge inbound events after the kernel callback resolves durable admission. A copied
callback ID does not authorize a second connection.

### `device-provider@1`

Kernel owns device identity, owner, operation review, sandbox/network policy, leases and
cleanup. Forward bounded exec and filesystem requests and streams under credit. Use a brokered
engine endpoint and bind dial-in to the gateway.

**Review exposure.** Commands, visible files, environment allowed for the job, output and device
connection metadata for the devices it serves. It controls the device runtime.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `concurrentExec`, `networkAllowlist`, `sessionIsolation`, `limitsApplyAt` | Static registration metadata | Registration lane on each serving role | No secret values | Registration deadline | Control |
| `report`, `permissionSupport`, `appliedNetwork` | Unary | Org lane / role holding the device grant | Effective provider config, bound device and engine endpoint reference | `DEVICE_REPORT_TIMEOUT_MS` (10 s) for report, existing 30 s for permission and applied-network checks | Control and provider report schema limits |
| `createFileSystem`, `destroyFileSystem`, `destroyFileSystemByName`, `create`, `resume`, `suspend`, `destroy`, `destroyByName`, `update` | Unary with typed file-system and instance handles | Org lane / role holding the lifecycle lease | Effective provider config and approved engine endpoint or vendor credential reference | Lifecycle lease and existing operation budget, including 120 s sweep operations | Control |
| `operation`, `prepare`, `browse`, `revokeOperation` | Unary, returning a kernel-scoped facade handle where applicable | Org lane / role holding the exact operation, preparation or browsing grant | Effective provider config and immutable roots, actor, tag, generation and admission deadline for that grant | Parent deadline and grant cutoff | Control |
| `exec`, including `operation.exec` | Unary control and stream with credit for output | Org lane / operation's caller role | Effective provider config, approved command scope and permitted environment; engine/vendor credentials by reference | Caller deadline and operation `timeoutMs`, with the in-device kill timer retained | `maxOutputBytes` for combined stdout/stderr; Credit for transport |
| `readFile`, `writeFile`, `operation.readFile`, `operation.writeFile`, `prepare.readFile`, `prepare.writeFile` | Unary control and credit body stream | Org lane / caller role bound to the appropriate roots | Effective provider config and the exact file grant; opaque engine credential references | Parent file/staging deadline and cancellation | Requested `maxBytes` for reads and caller file/staging quota for writes; Credit |
| `stat`, `list`, `scan`, scoped variants on `operation`, `prepare` and `browse` | Unary, credit-paged when needed | Org lane / caller role bound to the appropriate roots | Effective provider config and the exact metadata grant | Parent deadline, with existing metadata work budget | Control per page; `MAX_DEVICE_LIST_ENTRIES`, `MAX_DEVICE_SCAN_RESULTS` and `MAX_DEVICE_SCAN_DIRS` |
| `killAll`, `killTagged` | Unary | Org lane / role holding the appropriate lease or command tags | Effective provider config and exact instance/command authority | Parent cancellation budget or bounded lifecycle cleanup | Control |
| `background.start`, `background.status`, `background.stop`, `background.tail`, `background.readOutput` | Unary with exact execution handle; credit-framed byte results | Org lane / role holding the operation or retained execution grant | Effective provider config and generation-bound task identity | Operation deadline for start, caller budget for reads and explicit `graceMs` for stop | Control except tail/output, each at most 65,536 bytes |
| `ensureService`, `stopService`, `serviceStatus` | Unary with optional credit stream for reviewed service files | Org lane / role holding the service and device grant | Effective provider config, reviewed code and scoped service/loopback access | Parent deadline; retain the 30 s post-apply ensure budget | Control plus reviewed service-file size and `LOOPBACK_MAX_PORTS_PER_SERVICE` |
| `serviceRequest`, `openStream` | Unary control and bidirectional stream with credit | Org lane / caller role for provider-local services; holding gateway for dial-in | Effective provider config and service handle; no unrelated host access | Parent and request `timeoutMs` or opening watchdog; close after stream revocation or lease loss | Credit and service body limits; negotiated machine limit when dial-in applies |
| `dialIn.onHello`, `dialIn.onFrame`, `dialIn.onClose` | Kernel callback IDs with credit-framed payloads | Org lane / gateway holding the authenticated socket | Effective provider config and verified org, machine and connection IDs; no machine credential | Existing 10 s hello budget; connection lease and bounded dispatch for later callbacks | Control for close and identity fields, negotiated `devices.dialIn.maxFrameBytes` for machine frames, fragmented under Credit |
| `DeviceStream.send`, `messages`, `close`, `closed` | Kernel stream handle with bidirectional credit, plus close acknowledgement | Same lane and role as stream open | Bound stream grant only | Stream lease and cancellation; `close` becomes async | Credit and bound service/machine message cap |
| `ctx.dialIn.request`, `online`, `capacity`, `stop`, `openStream`; `ctx.devices.reportChanged`, `serviceEvent` | Kernel handle for the bound device; unary controls or credit stream | Org lane / caller role for controls; holding gateway for socket streams | Verified provider/device binding and per-invocation or connection reference; no machine credential | Existing reconnect/request deadline or 15 s dial-in stream open watchdog; lease/cancellation thereafter | Control or negotiated machine frame cap, with Credit for payloads |

Scoped facades and execution references cross as opaque handles, never as JavaScript objects
with method closures. Make completion of `dialIn.onClose` observable as an async callback and preserve provider-side cancellation and exact operation identity.

### `connector@1`

Kernel owns connector instance, reviewed tool specification, OAuth/session lifecycle, credential
binding and tool authorization. Provide typed open, catalog, execute and close callbacks. Egress
and personal token use are audited and destination-bound.

**Destination binding (#1519).** A connector extension declares no `permissions.network` host:
its destinations are the endpoint an administrator configured. The broker lets a session's calls
(each invocation carrying the session call scope, and an `inspect`) reach the exact origins of
the endpoint's URL fields: the credential-origin fields and the other `format: "uri"` fields
(`connectorEndpointOrigins` over the registered endpoint JSON Schema, on the endpoint the kernel
opened the session with, never a value from the child). Outside a live call of that session, and
for every other origin, the request is refused as before (declared hosts and org trusted origins
still apply), logged once per invocation with the plugin, org and host only, and the call fails
with an actionable `ToolError` naming the endpoint field to set. This decides only the
destination: `ctx.net`'s rules (private and loopback addresses, metadata, DNS pinning, schemes,
redirects, org ceilings) still decide each request, so an internal endpoint still needs the org's
private-host allowance. An OpenAPI document's `servers` are no destination: without `baseUrl` an
isolated call to them is refused and asks to set `baseUrl`. Because the endpoint decides the
destinations, writing one widens the org's egress: an API token or the Platform tool may not create
a custom connector or move an endpoint to another destination (`connector.destination_widening_not_allowed`);
a person does it on the web. A `format: "uri"` inside a union branch names no destination.

**Review exposure.** Endpoint and requested operations, tool inputs and external results. May
act with the approved service or linked person's credential.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `kind`, `endpointSchema` | Static registration metadata | Registration lane on each serving role | Declarative schema; no secret values | Registration deadline | Control |
| `inspect` | Unary request, credit-paged response when needed | Org lane / API | Approved endpoint and org access policy, without credentials | Caller deadline, bounded by connector inspection budget | Control per page and existing operation-list cap |
| `open`, `close` | Unary with an invocation-bound connector-session handle | Org lane / role that owns the parent operation | Validated endpoint, effective config, account/connection credential reference and callback IDs | Parent operation deadline; bounded close on cancellation | Control |
| `ConnectorOpenArgs.auth`, `onUnauthorized`, `onToolsChanged`, `onElicit` | Session-bound kernel callback IDs. `auth` returns a broker reference and `onToolsChanged` becomes async. | Same session lane and role | Approved account and connection, endpoint-bound credential reference and scoped elicitation or drift context. The broker injects the header or query parameter. | Parent deadline and abort, one unauthorized refresh, and existing elicitation release and resume on person input | Control, elicitation request and answer schemas, and kernel secure-input limits |
| `listTools`, `listResources`, `listPrompts` | Unary request, credit-paged response | Same session lane and role | Session grant only, with reviewed endpoint and credential audience | Parent tool timeout or narrower connector-list deadline | Control per page and existing connector catalog limits |
| `callTool`, `readResource`, `getPrompt` | Unary control, credit stream or scoped handles for result content | Same session lane and role | Session grant and reviewed tool spec where applicable; credential through broker | Parent tool deadline and connector attachment/read budgets | Existing connector/tool result and media limits plus Credit |

The SDK replaces raw `AuthInjection` values with references used only on approved requests.
The async session facade and kernel callback IDs replace the live returned extension object.
A provider needing a raw credential for non-brokerable signing uses the separately reviewed
raw-secret capability.

### `identity-source@1`

The confirmation page discloses the external tenant, public authorization settings, one-time authorization
material and the identity claims the provider can observe. The kernel creates, binds and consumes the
OAuth transaction, including state, nonce and PKCE. It sends only the public redirect values to
`authorizeUrl`. During `callback` the plugin performs the exchange through `ctx.net`, using the client
secret and PKCE verifier by reference. The broker substitutes the references only in the bound exchange
at the reviewed token endpoint. It retains tokens and returns reviewed claim fields and an evidence
handle. The kernel verifies the transaction, issuer, audience, subject, nonce and required verification
claims before linking an identity or creating a session. For a provider without an ID token it validates
the authenticated profile response from the approved provider endpoint against the reviewed field mapping
and the same exchange. It never links from arbitrary claims supplied by the plugin. The plugin cannot mint
a session. Existing account-linking and credential acquisition still apply.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `label`, `tenant` | Unary registration metadata | Deployment / registration | Reviewed provider label and tenant descriptors | Registration deadline | Control |
| `authorizeUrl` (sync → async) | Unary | Deployment / API before identity or org selection | Public deployment config, redirect URI, public state and nonce, PKCE challenge | 2 s | Control, authorization URL ≤ 8 KiB |
| `callback` | Unary with exchange and evidence handles | Deployment / API before identity or org selection | Deployment config, bounded OAuth parameters, client-secret and verifier references | `SSO_CALLBACK_TIMEOUT_MS` (15 s) | Control, ≤ 64 KiB of claim evidence, tokens stay in the broker |

### `directory@1`

The provider can read directory entry IDs, tenant, email, verification, display name and active status.
The kernel owns reconciliation, role assignment and offboarding. It applies absence-based removals only
after a complete successful scan. A provider paginates at the transport limit and retains its cursor.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `configured?` (sync → async) | Unary | Org / invoking API, gateway or worker | Effective config and credential-presence flags, no egress | 2 s | Control, boolean response |
| `listMembers` | Unary paged | Org / worker | Effective config and directory credential references | `DIRECTORY_PAGE_TIMEOUT_MS` (60 s) per page | Control per page, `DIRECTORY_MAX_PAGES` (10,000) per sync |

### `push-provider@1`

The provider can see the destination app, registration metadata and bounded notification text. It sees
a conversation title only when `push.previews` permits it. Message and tool text stay in the kernel.
Device tokens and provider credentials go to the reviewed push endpoint through the broker. The kernel
owns registration authorization, retry and deletion.
The broker is the delivery template described under "Brokered credential placement and push
delivery".

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `apps` (sync → async) | Unary | Deployment / registration or invoking API and worker | Public deployment config and credential-presence flags | 2 s | Control, `PUSH_LIMITS.appIdChars` per app ID |
| `send` | Unary with registration and credential handles | Deployment / worker with kernel-bound delivery | Deployment config and references for one registration and its provider credentials | `PUSH_LIMITS.sendTimeoutMs` (15 s default) | One registration per job, `PUSH_LIMITS` for token, app ID and message, Control |

### `trigger-source@1`

The provider sees the event subject and candidate account IDs in the org. The kernel owns cause, chain depth,
recipient validation and acceptance. It intersects the provider's answer with the authenticated candidate set
and checks any returned link against the plugin's path namespace.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `events` | Unary registration metadata, declared event types only | Deployment / registration | Reviewed declarations only | Registration deadline | Control |
| `visible` | Unary batched | Org / worker for dispatch or API for acceptance | Effective config and approved secret references | Remaining `tools.timeoutMs` for the full check, including batches | Control per batch, returned IDs must be a subset |
| `subjectLink?` | Unary | Org / invoking API or worker | Scoped subject, no credential | 2 s | Control, link ≤ 2 KiB |

### `object-store@1`

Kernel owns object keys, authorization, attachment metadata, integrity, staging and URL issuance
policy. Broker streaming puts/gets and range/list operations; validate byte and TTL bounds.
Start it before consumers.

**Review exposure.** Deployment-wide bytes and object keys it is selected to store, including
artifacts and personal files as applicable. It can read or alter stored bytes.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `put`, `get` | Unary control and credit stream for object bytes | Deployment custodian lane / caller role | Provider deployment config and credential reference for its approved storage backend; kernel-generated keys/ranges | Parent signal and storage transport time budget | `MAX_STORAGE_KEY_BYTES`, caller's authorized object/range ceiling and Credit |
| `head`, `delete`, `deletePrefix`, `list` | Unary, credit-paged list when needed | Deployment custodian lane / caller role, worker for purge | Same provider scope; validated keys, prefixes and cursors | Parent deadline or bounded storage call, with worker cleanup time budget for prefix purge | `MAX_STORAGE_KEY_BYTES` and provider page limit, Control per page |
| `presignGet`, `presignPut` | Unary request with returned signed-instruction handle validated by the kernel | Deployment custodian lane / caller role | Storage signing reference bound to the approved key, operation, endpoint and TTL. Explicit raw signing grant only if indispensable. | Parent deadline and bounded storage call | Control, `MAX_PRESIGN_TTL_SECONDS`, and store-enforced upload `maxSize` |
| `uri?` | Optional unary method, becomes async | Deployment custodian lane / caller role | Validated key and public store naming config. Returns a canonical unsigned URI. | Parent deadline or bounded metadata call | `MAX_STORAGE_KEY_BYTES` and Control |

`uri` becomes async and its kernel callers await the result. File flows requiring signed
instructions keep their existing semantics. The kernel validates the returned instruction and
only exposes it to the already-authorized consumer.

### `file-preview@1`

The previewer sees the name, MIME type, size and bytes of the selected file, plus the identity fields
present for its source. For public shares the kernel resolves the approved source and owning org without
disclosing a viewer session. The file handle grants access only during the authorized read. Embed
previewers run through the browser bridge with a file-scoped ticket.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `previewers` | Unary registration metadata for accepted types, `maxBytes` and the choice of `render` callback or `embed` ID | Deployment / registration | Reviewed declarations only | Registration deadline | Control |
| `render`, including `args.read` | Unary `UiView` result with kernel read handle over Credit stream | Org / API | Effective config and one selected file handle | `FILE_PREVIEW_TIMEOUT_MS` (10 s) | Declared `maxBytes` ≤ `FILE_PREVIEW_MAX_BYTES` (20 MiB), Control and `UI_LIMITS` for the view |
| `embed` file delivery | Kernel handle and Credit stream | Org / API to isolated browser client | File-scoped ticket and metadata, no server config or credential | File transfer within 10 s of authorized start and before ticket expiry | Same previewer file cap |

### `web-search@1`

The provider sees search terms, domain hints and the requested count. Those terms may contain user text.
The kernel selects the provider and filters and bounds its results before they reach the model.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `configured?` (sync → async) | Unary | Org / invoking role | Effective config and credential-presence flags, no egress | 2 s | Control, boolean response |
| `search` | Unary | Org / worker for runs or API for tests | Effective config, query, domain hints and provider credential references | Remaining `tools.timeoutMs` and caller abort | Control, existing query and domain limits and at most the kernel-requested number of accepted results |

### `web-fetch@1`

The provider sees the requested URL and retrieved page content. The broker checks origin and DNS for every
request and redirect it performs. The kernel checks returned URL and content limits and owns the final
answer and caching.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `configured?` (sync → async) | Unary | Org / invoking role | Effective config and credential-presence flags, no egress | 2 s | Control, boolean response |
| `fetch` | Unary metadata with Credit stream for page markdown | Org / worker for runs or API for tests | Effective config, URL and reviewed provider credential references | Remaining `web.fetch.timeoutMs`, including provider and answer phases | Control, `MAX_FETCH_URL_CHARS` (2,000) for URLs, stream limited to `web.fetch.maxPageChars` |

The fetch stream lease uses the enclosing WebFetch deadline, which can exceed the existing generic
60 s unary RPC ceiling. The broker still enforces per-frame limits and cancellation.

### `context@1`

The provider sees run and source metadata, account and agent information, the conversation owner identity
and the available tool keys in `ContextRequest`. It does not receive conversation messages. The kernel
validates and records returned text before including it in the model's context and replay log.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `provide` | Unary | Org / worker at run start | Effective config and approved credential references | `CONTEXT_LIMITS.timeoutMs` (2 s) | Control, `CONTEXT_LIMITS.maxBytes` (32 KiB) of returned text |

### `counter@1`

The SDK's `CounterProvider` defines the point: at least one of `readUsageCounters` and `report`, and
an optional `configured` (`COUNTER_PROVIDER_METHODS`). `readUsageCounters` feeds the admin overview's
usage counters. `report` receives the same billing metadata as `usage.report`: provider, model,
usage, purpose, opaque account and run identifiers where applicable, and occurrence time. The kernel
remains the usage ledger and excludes prompts, outputs and credentials. `report` uses the existing
durable `usage.report` delivery and retries; for a revision that registers both adapters, the
kernel selects one delivery per usage event.

A counter@1 provider object may carry only these three functions, its prototype chain included;
helper functions live outside the object. The kernel cannot tell a helper from a custom method (one
another extension would call), so on the isolated tier any other function fails the registration
with the closed code `contract_refused` when the revision activates; the method's name stays in the
child, and the code itself is the child's report (diagnostic only, it grants nothing). There is no
in-process fallback: from catalog 11 a counter runs isolated on a host with isolation, and once its
full access is retired it cannot run in process again without a new revision. Cross-extension
custom methods are not part of the isolated contract. The overview drops a source whose reply is
invalid or whose call fails, with a warning (the error's class and code only); the report stands.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `readUsageCounters({ orgId, tz, days })` | Unary | Org / API | Effective config, bound by the host | The overview's per-source deadline (2.5 s) | Control, `USAGE_COUNTER_MAX_OBSERVATIONS` (128) validated observations |
| `configured(config)` | Unary provider probe | Org / API or worker | Public fields only; secret fields as presence flags | 2 s | Control, a boolean |
| `report(UsageReportPayload)` | Unary with `eventId` for idempotent consumption | Org / worker | Effective config and approved credential references | `hooks.timeoutMs` | Control, one usage event per delivery |

### `conversation-target@1`

Kernel owns conversation/owner binding, device grants, lifecycle, event ordering and mirror.
Exchange bounded event streams and tool actions over scoped callbacks.

**Review exposure.** Conversation messages, runtime events, attached files and selected personal
device activity for conversations delegated to it.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `targets` | Unary request, credit-paged response if needed, with account-bound kernel device handle | Org lane / API | Effective org config and verified account scope; use an authorized device handle, with no machine or person token exposed by default | Parent deadline and `tools.timeoutMs` | Control per page and validated target/device option limits |
| `start`, `send`, `answer`, `stop`, `deleted` | Unary control with invocation-bound device handle, credit for supplied bytes | Org lane / worker delivering the recorded operation | Effective org config and person handle bound to the conversation device; no unrelated credentials | Outer delivery deadline and `tools.timeoutMs` | Control and `EXTERNAL_EVENT_LIMITS` for text and events; Credit for referenced bytes |
| `ctx.conversations.appendExternal`, `setExternalState`, `streamExternalText` | Kernel handle for the bound conversation, unary event acknowledgement or credit-framed event bytes | Org lane / role receiving the target's scoped event | Verified conversation and target binding; no separate token | Parent dispatch deadline and bounded durable admission | `EXTERNAL_EVENT_LIMITS` per event and Control/Credit transport limits |

The kernel keeps delivery order, existing idempotency IDs and mirrored event authority.
`streamExternalText` becomes an async, bounded live-display hint. Durable text still arrives
through `appendExternal`.

### Observe and policy hooks

Register each approved mount with its bounded payload. Observers retain existing bounded
drop behavior. Policies observe or deny without rewriting. Missing, revoked, unavailable,
late or malformed policy decisions fail closed. Use the same `hooks.timeoutMs` end-to-end
deadline in both realms. Measure the no-op chain at the target load against 5 ms added p95.
Consider warm policy lanes, grant invalidation and generation-bound config. Preserve the
advisory unary budgets and the separate model-stream qualification in the isolation design.
An isolated revision registers policy hooks through this codec; it does not need server full
access ("Every plugin isolated", decision 2026-12-08).

**Review exposure.** Tool input, model input or the decision target specified by each mount
for eligible orgs. Policy hooks can block that action.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `ctx.hooks.on` | Static mount and callback ID registration | Registration lane on serving roles | Reviewed mount and mode only | Registration deadline | Control |
| Observe delivery | Unary or scoped payload handle | Caller role for live hooks, worker for durable mounts | Effective config for the mount scope and approved references | Existing observation budget and bounded queue | Control, Credit for larger allowed inputs |
| Policy decision | Unary decision and scoped input handle where needed | Org or deployment lane / protected action's role | Effective mount config and approved credential references | `hooks.timeoutMs`, parent cancellation and bounded admission | Control, with a handle for inputs over the proposed 16 KiB inline policy ceiling |

### UI, themes and embeds

The kernel owns slots, component/action/query IDs, user scope and safe rendering. Schema
views and sanitized CSS have narrow data and asset access. Require `client.realm: isolated | inPage` whenever a client entry exists. Run isolated client code in an opaque-origin
sandbox or a Worker with an equivalent isolated origin and no ambient app session. Mediate
network access through the approved broker. Pass validated design-component trees and typed
events through a bounded, revision-bound bridge. Embed tickets are scoped to their surface
and carry no kernel API authority. Raw DOM and ambient same-origin access require the full-access
browser approval described above.

**Review exposure.** Approved view/query results and viewer context in isolation. Same-origin
code has access to the page and the viewer's session as described in the full-access review.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `ctx.ui.view`, `action`, `query` | Register callback IDs, unary calls/results with asset handles | Org or deployment lane / API | Effective config and verified viewer context for the authorized surface, no raw session | Existing view, action or query deadline | Control and `UI_LIMITS` |
| `ctx.ui.invalidate` | Unary scoped invalidation | Invocation lane / caller role | Only the admitted scope and target IDs | Parent deadline | Control |
| Embed/client asset load | Kernel ticket or asset handle, Credit for bytes | Authorized API and isolated browser realm | Reviewed revision and slot/ticket facts, no server config or session material | Ticket and view lifetime, transport deadline for bytes | Credit and existing package, asset and embed size ceilings |

#### Plugin-client hooks and remote rendering bridge

In the isolated client realm the kernel serves approved client assets in a separate origin. The web host
creates a bridge for each loaded revision and view. It binds a MessagePort to that instance, restricts
operations to the approved view and verifies account, org and resource scope through kernel routes.
The client receives no ambient kernel session, cookie or token. It emits declarative display nodes
from the approved catalog. Host-owned React content is projected as opaque slots and handlers are
callback IDs. Client-side types cannot authorize actions. Revocation tears down the port, subscriptions
and view at the host.

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
|---|---|---|---|---|---|
| `useView` | Kernel view handle and pushed schema snapshots | View / web host and API | Approved view state and resource-bound display data | UI view deadline on refresh, view lifetime for push | `UI_LIMITS`, Control |
| `useAction` | Unary action ID and validated arguments | View / web host and API | Approved action input under the kernel's viewer scope | UI action deadline and caller abort | `UI_LIMITS`, Control |
| `usePluginQuery` | Unary reviewed query name, parameters and cache response | View / web host and API | Scope and revision bind cache entries, no session material | UI query deadline and caller abort | `UI_LIMITS`, Control |
| `useCapybaraEvents`, `defineClientExtension.events` | Callback IDs with filtered event delivery | View / web host | Approved events for the authorized conversation, no session material | View lifetime, cancel on unmount or revoke | Control per event, bounded subscriber backlog |
| `useAccess`, `useLocale`, `useRunState`, `usePrefersReducedMotion`, `useTheme`, `useSizeClass`, `useViewportSegments`, `usePageParams`, `useSignIn` | Initial unary snapshot and pushed updates | View / web host | Approved presentation state and scoped opaque sign-in ID, no credentials | View lifetime | Control |
| `useClientStorage` | Unary scoped get and set | View / web host | Per-plugin and viewer local or session storage, no server secrets | 2 s | Control per call, bounded storage quota |
| `useAssetUrl` | Kernel asset handle resolved from the reviewed client asset manifest | View / web host | Pin-bound plugin asset paths, no kernel API URL | View lifetime | Control, one bounded path per lookup |
| `useNavigate` | Unary checked navigation intent | View / web host | Reviewed plugin page or authorized conversation and bounded parameters | 2 s | Control |

React hooks still render local snapshots synchronously. Requests behind view, action, query and navigation
hooks cross the bridge. `ClientStorage.get` and `set` become asynchronous, and `useNavigate` returns
an asynchronous acknowledgement. `useAssetUrl` resolves from the immutable boot manifest. The event
`ClientApi` reuses the same locale, reduced-motion, storage, asset and sign-in operations. Any richer
identity or use of a personal credential occurs on a separately reviewed kernel-brokered API. No extra
runtime permission prompt is added.

The callback, paged, streamed and handle forms above replace the prerelease interfaces in place. The
public API reports, SDK and client changesets, and official plugin releases ship those contract changes
in the same train.

### Tools, jobs, storage and durable effects

Tools see their verified call context and inputs. A tool runs without asking the person only
under a granted `permissions.tools.silent:<name>` key, in both tiers; otherwise its default is
`ask` ([silent tool invocation](2026-12-07-tool-silent-invocation-permission-design.md)). Workers
see jobs for their declared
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

| Method | Frame | Lane / role | Config and secrets | Deadline | Size cap |
| --- | --- | --- | --- | --- | --- |
| `ensureService`, `ensureHostService`, `stopHostService`, `personalDevices`, `reportBlockedHosts`, `addNetworkHosts` | Unary controls with device/service handles | Org lane / verified caller role | Caller-bound owner and device; no machine credential | Parent operation and existing service limits | Control, with Credit for reviewed service files |
| `request`, `hostRequest`, `streamTicket` | Unary control and Credit for response bytes, short-lived stream ticket | Org lane / caller or gateway holding the stream | Bound service and device grant | Parent request deadline and ticket or stream lifetime | Control, Credit and existing body and tunnel ceilings |
| `onServiceEvent` | Callback ID | Org lane / serving role that owns the subscription | Scoped service events and effective config | Subscription lifetime and per-event deadline | Control, bounded subscriber queue |
| `grantLoopbackPort`, `revokeLoopbackPort`, `loopbackPorts`, `requestSiteAccess`, `siteGrants`, `revokeSiteGrant`, `answerHandoff` | Unary or kernel action handle | Org lane / caller's role with owner or action authority | Exact service, port or site grant, no person or device credential | Parent deadline and existing grant expiry and consent flows | Control and existing grant count limits |

The current synchronous `requestSiteAccess` becomes an async kernel action. Preserve the existing
handoff and approval behavior across that contract change.

## Roadmap and official plugin migration

This is dependency order for design review. Implementation planning follows approval.

| Order | Deliverable | First migration and evidence |
| --- | --- | --- |
| 1 | Common permission vocabulary, review and grant enforcement, bootstrap approvals, provenance continuity, and removal of the two unused points. Fold in Google extra-manifest and pin-only admission. | Inventory each released official revision and required pin. Stage approvals from static diffs before switching admission. Explicit full-access review preserves providers awaiting a codec. |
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
  Derive canonical keys from inline declarations and their bilingual purposes. Fail missing
  purposes, mismatched runtime registration, unsupported or unknown scopes, and unreviewed
  full-access declarations. Print the isolated fit and forcing declarations. Core exhaustively
  tests that every `permissionKeys` family maps to exactly one risk row and checks all registered
  points and checked-in fixtures against that catalog.
- **Egress lint.** Report direct global fetch, direct socket/HTTP/upgrade libraries, child-process
  egress and vendor SDK default transports in server code and bundled dependencies. Core's shipped
  workspace plugins must pass the check. In plugin repositories, report warnings until the
  enforcing cutover (plan 1.5a), then report errors. The exception requires a validated inline
  `permissions.fullAccess.rawEgress` declaration with a bilingual purpose. The runtime accepts
  that full-access permission in plan 1.3b. Static analysis catches mistakes. Sandbox egress
  controls remain the runtime boundary for obfuscated or dynamic code.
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

The standalone workstreams for the [rc.159 migrate preflight](https://github.com/capybara-hq/core/issues/1369),
[relay log noise](https://github.com/capybara-hq/core/issues/1370) and
[rc.166 break note](https://github.com/capybara-hq/core/issues/1372) proceed separately from this
roadmap.

## AGENTS.md rules touched

- **Terms**, describe extension code as executing in its reviewed realm.
- **Extensions**, replace source-based execution and the former “approval is governance, not a
  sandbox” rule with purpose-backed revision enforcement. Require isolation or a reviewed
  full-access realm and reason. Replace builtin trust inherited from core with an explicit
  bootstrap grant, and state the required/builtin and optional failure rules. Keep reviewed
  migration contracts, dedicated DB boundaries and fail-closed policy. Replace "only in-process
  revisions register policy hooks or model providers" with registration from isolation, the
  codecs failing closed: the policy-hook half in plan 4.1c's PR, the model-provider half in 4.2a's
  PR (decision 2026-12-08). The line budget only goes down, so the replacement is no longer.
- **Multi-replica discipline**, require post-commit local fencing, replica notification and a
  five-second bound for stale kernel authority with a missed notification.
- **Config**, keep invalid extension values in config health and require static declarative schemas
  for isolated admission. Keep configuration and credential custody as kernel responsibilities.
- **Plugins and the catalog**, bind import/upgrade review to canonical purposes, provenance, scope
  and execution. Record approval scope and approver authority on revision grants. Keep org
  uploads declarative-only.
- **Platform tool**, apply parity to new kernel inventory, review, approval and revocation routes.
  Return the review handoff card and record the human security consent exclusion for approval.
  Plugin-defined routes are outside this parity surface.
- **Model providers**, add isolated vendor egress, secret-by-reference and streamed RPC. Keep
  usage, deadlines, media limits and replay rules.
- **Channels, login, directory**, keep gateway ownership and acknowledgement after dispatch.
  Add brokered streams, kernel-held login state and scoped directory feeds.
- **Push**, keep kernel-owned delivery and audit while brokering the provider callback and credential use.
- **Connectors**, replace raw `AuthInjection` values with scoped references. The `auth` callback
  returns a broker reference and `onToolsChanged` becomes async.
- **Object storage**, make the optional `uri` method async and return kernel-validated handles
  from presign methods. Keep kernel key prefixes and store-enforced upload limits.
- **Device access**, **Sandboxes**, and **Extension UI**, retain existing person-provided credential
  and device flows and extend the reviewed broker and remote client surface.
- **Tests** and **When a rule can be checked automatically**, add the manifest and egress guards,
  checked-in fixture coverage and isolated plugins CI. Exercise forbidden fixtures and multi-replica
  revocation.
- **Public API reports**, regenerate SDK/schema reports and include changesets during implementation.
- **Before 0.1.0**, apply the direct removal rule to the two unused extension points.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
