# Authoring: writing an extension

An extension is TypeScript code a plugin ships. It runs in the platform's process with full
trust: approval by the super admin is governance, not a sandbox. It sees only the SDK's `ctx`
(never kernel internals). Use an extension only when skills, templates and connectors cannot do
the job.

```ts
import { defineExtension } from "@capybara-hq/plugin-sdk";

export default defineExtension({
  name: "my-plugin",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],            // extension points it implements
  permissions: { tools: true },
  setup(ctx) {
    ctx.tools.register(/* ... */);
  },
});
```

The plugin's `name` equals the extension's `name`. Put code in `src/index.ts`; `capybara-plugin
pack` bundles it. Depend only on `@capybara-hq/plugin-sdk`, `zod` and third-party packages.

## Rules for multiple replicas

The platform runs several replicas, so:

- No timers (`setTimeout`, `setInterval`) and no module-level state (top-level `let`, `Map`,
  `Set`, arrays). Use `ctx.db` (durable), `ctx.kv` (every write has a TTL), `ctx.queue` (delayed
  and periodic work) and `ctx.bus`.
- Queue names and job ids contain no `:`.
- Migrations are plain SQL under `migrations/`, in the schema `plugin_<name>`, expand-only.
- Declare every capability you use (`ctx.secrets`, `ctx.storage`, `ctx.tools`, `ctx.ui`, hooks,
  `ctx.setup.check` ids in `permissions.setupChecks`) in `permissions`. `capybara-plugin check`
  verifies this.
- Hooks observe or deny; they never rewrite.

## Config

An extension declares one config schema, `config: { deployment: z.object({ ... }) }`. The super
admin sets it for the platform. Every top-level field is **overridable** by default: an org
follows the platform's value until an org admin saves the org's own copy. Mark a field the platform
alone sets, and orgs never see, with `platformOnly(...)`; `platformOnly(z.object({ ... }))` marks
the whole schema (for a plugin with no work done for an org). The mark goes on the root or on a
top-level field only; a nested field has its top-level key's level.

```ts
import { configUrlFetch, platformOnly, secret } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

config: {
  deployment: z.object({
    baseUrl: z.string().url().default("https://api.example.com"), // overridable
    apiKey: secret(z.string()),                                    // overridable secret
    adminKey: platformOnly(secret(z.string()).optional()),         // platform only
  }),
},

// In work done for an org (`config` is the call's effective config, `orgId` the org's id):
const client = new VendorClient({
  baseURL: config.baseUrl,
  apiKey: config.apiKey,
  fetch: configUrlFetch(ctx.net, {
    url: config.baseUrl,
    platform: (ctx.config as { baseUrl: string }).baseUrl, // read at call time
    orgId,
  }),
});
```

- Work done for an org reads the call's `config` (the effective config: platform config with the
  org's copy applied to the overridable fields), never `ctx.config` (the platform's values).
- An org that saves a copy brings its own value for every overridable secret. Platform-only
  secrets stay in the effective config; never send one to an endpoint taken from an overridable
  field, because an org could point that endpoint at a server it controls.
- Every URL under an overridable field reaches the network through `configUrlFetch(ctx.net, { url,
  platform, orgId })`: every request goes through the kernel's guarded `ctx.net.fetch`; the
  platform's own value (read from `ctx.config` each time) without `orgId`, so a
  `net.privateEndpoints` alias the super admin granted to the plugin can admit a private one, any
  other value (set by an org) with `orgId`, so only that org's allowed endpoints apply. Pass
  the result as the vendor SDK's `fetch` and use it. Declare such a field as a URL (`z.url()` or
  `.url()`); a URL that only the platform should set is marked `platformOnly` instead.
  `capybara-plugin check` fails an overridable URL no `configUrlFetch` call reads, and an
  overridable string named like a URL (`…Url`, `…Endpoint`, `…Host`) not declared as one
  (`plugin-org-url-net`).
- An extension that provides several points ties each top-level field to the capability that reads
  it with the `capability` UI hint: `ui(schema, { capability: "directory@1" })`, or a list such as
  `["channel@1", "directory@1"]` for a field several capabilities read. The extension page draws a
  field with one capability in that capability's section and a field with several or none under
  the shared settings. The hint is presentation only (no validation, no level), allowed only on
  top-level deployment fields, and each point must be one the extension `provides`
  (`capybara-plugin pack` and `check` refuse another; the kernel drops the hints).

## Setup checks

A setup guide's `::check <id> <label>` line (see `plugin-format`) runs a check of the plugin's
extension:

```ts
ctx.setup.check("bot-token", {
  place: "channel-connection",
  run: async ({ target, config, mode, signal }) => {
    // one or two read calls, passing signal; return ok, failing (with reason and fix) or unknown
    return { status: "ok", reason: { en: "The platform accepted the token." } };
  },
});
```

- Register in `setup` and list each id in `permissions.setupChecks` (`^[a-z0-9][a-z0-9-]{0,47}$`).
- A check never writes (at the third party or in the platform), never retries, and never puts a
  secret in its `reason` or `fix` (plain text, `{ en, zh? }`, at most 300 / 500 characters).
- A channel connection target carries the connection config; a connector target carries ids and a
  manual OAuth client id, never the client secret or a member's token.
- The platform runs checks only when a person or an agent asks, caches results for five minutes,
  times a run out after 10 seconds and redacts known secrets from results.

## Inbox, people and run notices

- `ctx.inbox` (`permissions.inbox: true`) posts a personal item for one active member of an org that
  enabled the extension: a title, a short body, a link under `/p/<extension name>/` and up to three
  actions, each naming a UI action of the extension that the kernel calls as the person who clicked
  (actions must be idempotent). Pass a `dedupeKey` to keep one open item per subject; items expire
  (30 days by default, 90 at most) and the person's push settings apply. `ctx.inbox.resolve` closes
  an item the extension posted. Errors are `InboxError` (`invalid_item`, `org_disabled`, `not_found`).
- `ctx.agents.usableBy`, `ctx.conversations.bySubject` and `ctx.people.get` / `search` read org
  facts for pages (`permissions.agents`, `conversations`, `people`; each call names an `orgId`, and
  the extension must be enabled there). They return ids, names, titles and avatars, never emails or
  conversation content.
- The `run.lifecycle` hook (`permissions.hooks`) tells the extension each phase of a run of a
  conversation about its subject: `started`, `waiting` (on a person), `resumed` (that wait
  cleared), `finished`, `failed` or `aborted`; and that directed work was not run
  (`offer_declined`). The reason is `off`, `declined`, `paused`, `expired` or `undelivered`.
  Routing is refused as `undelivered` when automations are off in the org, the audience is
  unavailable, or the type is not directed. The event's `eventId` and your `dedupeKey` identify
  stale declines. The hook is delivered at least once, so make the handler idempotent. For events
  about your subjects see `trigger-source`.

## Extension points

An extension implements points listed in `provides`. The kernel resolves and invokes those
implementations. The `requires` and `optional` lists control dependency ordering. References such
as `channel@1` specify a point name and major version.

<!-- generated:extension-points -->
| Extension point | Providers | Per org | What it is |
|---|---|---|---|
| `device-provider` | multi | yes | Provides devices (an instance plus kept files) agents run commands in: containers, microVMs, connected machines. |
| `object-store` | single | no | Stores files and artifacts in S3-compatible object storage, with presigned uploads. |
| `channel` | multi | yes | Connects an instant-messaging platform (Slack, Lark): inbound events, replies and cards. |
| `model-provider` | multi | no | Calls a model vendor's API and streams the result back to the runtime. |
| `identity-source` | multi | no | Signs people in through an external identity provider (SSO). |
| `directory` | multi | yes | Syncs members and departments from an external company directory. |
| `counter` | multi | no | Counts usage so quotas and reports can be built on it. |
| `connector` | multi | no | Speaks one protocol (MCP, OpenAPI) to external systems and exposes their tools to agents. |
| `file-preview` | multi | yes | Renders previews of files of given types: conversation files, shared files and skill files. |
| `web-search` | multi | yes | Searches the web for the WebSearch tool; each org picks a default provider. |
| `context` | multi | yes | Adds text to the model's context at run start in conversations of orgs that enable it. |
| `trigger-source` | multi | yes | Declares the events an extension emits and which people may see their subjects. |
| `conversation-target` | multi | yes | Runs conversations on a person's own devices (a local coding agent) and mirrors them into Capybara. |
| `web-fetch` | multi | yes | Fetches and extracts web pages for the WebFetch tool; each org picks a default provider. |
| `push-provider` | multi | no | Delivers push notifications to people's mobile apps through one channel (APNs, FCM, an aggregator). |
<!-- /generated -->

Read `extension-points/<name>` for each one. Which points a deployment actually has loaded, and
which plugins are installed, come from `Platform` operations, not from these docs.
