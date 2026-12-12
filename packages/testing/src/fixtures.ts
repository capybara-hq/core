import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Fake extensions, one or more per extension point, that core tests load instead of the official
 * plugins (they live in `fixtures/extensions/<name>` of this package, in the pack layout:
 * `package.json`, `.capybara-plugin/plugin.json`, `src/index.ts`, plus `migrations/`, `skills/`,
 * `connectors/` where they have them). Each imports only `@capybara-hq/plugin-sdk`, zod and
 * third-party packages this package depends on.
 *
 * | name | provides / covers |
 * |---|---|
 * | `fake-connector` | `connector@1` kind `fake`: an MCP client for `startFakeMcpServer` (a fresh `auth()` reference passed to `ctx.net.fetch` per request, `url` its credential origin, one 401 retry, connectorData routes from `_meta["fake/route"]`, tool `fake_fetch` sends one GET to any URL, onToolsChanged, onElicit incl. `-32042`, resources, prompts, inspect); endpoint `{ url, headers?, notesText?, apiUrl? }`; template `fake-demo`; requests go through `ctx.net.fetch` (test kernels set `net.allowInsecureLoopback`; `testKernelConfig` and `runConfig` do); deployment config `inspectAuth` (`bearer` / `api_key`), `kind` (default `fake`; `mcp` lets clients that know only the official kinds drive it) |
 * | `fake-openapi` | `connector@1` kind `openapi` (the web wizard's OpenAPI flow): reads a small JSON document (`securitySchemes` as auth hints, `operations` as tools) from the endpoint's `specUrl`, calls operations over HTTP with a fresh `auth()` reference each (credentials only to `baseUrl`, its credential origin, never `specUrl`); endpoint `{ specUrl, baseUrl?, operations? }`; requests go through `ctx.net.fetch`, no deployment config |
 * | `fake-object-store` | `object-store@1` on the `startTestS3()` container (deployment config as `TestS3` gives it; POST-policy presign) |
 * | `fake-tools-ui` | tools `write` and `web-only` (`sources` web and channel_dm; returns its call context), view `tasks`, a migration, skill `fake-notes`, template `fake-notes` (for fake-connector); no storage |
 * | `fake-storage-user` | tools `note` / `read_note` through `ctx.storage` (`permissions.storage`) |
 * | `fake-lifecycle` | observes `org.member_removed`, `agent.deleted` and `org.deleted`; a migration with tables `calls` (every call) and `deliveries` (every call that succeeded), each row the mount and the payload; deployment config `failTimes` (default 0): the first `failTimes` calls of each (mount, payload) throw, and `label` (optional, at most 10 characters, overridable per org: an invalid org copy) |
 * | `fake-run-lifecycle` | observes `run.lifecycle`; every payload is recorded in order on `globalThis.__fakeRunLifecycle.calls` (`fakeRunLifecycleProbe`); probe `failTimes`: the first N calls throw after being recorded |
 * | `fake-embed` | embeds `panel` (page) and `panel-conv` (conversation), static `/ui/panel.js`, token-checked routes, SSE over `ctx.bus` |
 * | `fake-bootstrap-a` | `model-provider@2` with a required secret `apiKey` (pending configuration until set) |
 * | `fake-bootstrap-b` | `object-store@1` kept in its own PG table; `bucket` + secret `secretKey` |
 * | `fake-dep-provider` / `fake-dep-requirer` | a dependency pair on `counter@1` (the requirer's plugin.json depends on the provider) |
 * | `fake-im` | a whole IM platform for `startFakeChannelServer`: `channel@1` (cards, edits, threads, files via `sendFile`, webhook inbound), `identity-source@1`, `directory@1` (the org-overridable deployment field `directoryUrl` of a directory book, fetched through `configUrlFetch`; unset = not configured) and tool `post_announcement` (default policy ask, posts to the platform); platform-only deployment config `platformUrl`, `tenant`, `clientId`, secret `clientSecret`. Its `src/index.ts` also exports `makeFakeImChannel`, `fakeImIdentitySource`, `makeFakeImDirectory` for test extensions that need one part |
 * | `fake-web` / `fake-web-2` | `web-search@1` and `web-fetch@1`, scripted by a prefix of the query or of the fetched URL's path (`error:<kind>`, `throw:`, `hang:`, `redirect:<url>`, `junk:`, `empty:`, `big:<n>`; see `makeFakeWeb`); results name the provider; deployment config: a required, org-overridable secret `token` the platform may leave empty, `configured()` iff it is set and not `unconfigured` (throws for `throw:configured`); calls recorded on `globalThis.__fakeWeb` (`fakeWebProbe`) |
 * | `fake-context` | `context@1` scripted by its deployment config (`text`, default "fake context"; `mode` `ok` / `null` / `throw` / `hang`); calls recorded on `globalThis.__fakeContext` (`fakeContextProbe`); tool `note` (`sources` web and channel_dm) |
 * | `fake-client` | client extension (`permissions.client`, no extension point): components `hud` (`conversation.properties.section`, server view with `data`), `brand` (`shell.brand`, renders `builtin` in `data-testid="fake-client-brand"`), `empty` (`conversation.empty`), `frame` (`conversation.composer.frame`) and `fx` (`shell.overlay`); `client/styles/fake.css` (outline-color on `button.primary` and the composer's buttons, `--cx-fake-client-run` while `run=running`); an `events` listener storing the last event type; theme `fake`; `suggestedAppearance` = theme `fake` + `shell.brand` -> `brand` |
 * | `fake-watch` | tool `wait` (input `{ key, deadlineMs? }`): a watched input wait whose watcher reads kv `fake-watch:<key>` (`go` settles, `fail` throws, `hang` never answers, else pending), counts its polls in kv `fake-watch:<key>:polls` and writes the identity it got to kv `fake-watch:<key>:ctx`; the resumed call returns `{ outcome, answer, signal }` as JSON; tool `nowatch` asks for a watched wait without a watcher |
 * | `fake-client-page` | a full page (plugin full pages spec §3-§4): `org.page` component `board` (`frame: "page"`, `nav: "primary"`, client entry using `usePluginQuery("items")`) with queries `items` (items, params and caller), `slow` (rejects only when its signal aborts; counted in `fakeClientPageProbe().aborted`), `boom` (throws) and `huge` (over `UI_LIMITS.componentQueryBytes`); action `move` (any payload, calls `ctx.ui.invalidate` for `board`, answers `invalidate: ["items"]`); `org.page` view `summary` with action `go` |
 * | `fake-client-broken` | client code that throws: component `boom` (render), a `run.started` events listener, and a `conversation.empty` replacement (render) |
 * | `fake-push` | `push-provider@1` scripted by the token prefix (`dead:`, `auth:`, `rate:`, `flaky:<n>:`, `throw:`, `net:`, `hang:`; else delivered); deployment config `apps` (default `["com.example.app"]`), optional secret `key`; every send is a row of `plugin_fake_push.sends` and an entry of `fakePushProbe().sends`; `makeFakePush()` is the same provider without a kernel |
 * | `fake-trigger-source` | `trigger-source@1`: declares `item.created`, `item.updated`, `item.assigned` (directed) in `permissions.triggers.emit`, facts `status` / `priority` / `labels` / `projectKey` (all filterable); tool `emit_item_event` emits its input through `ctx.triggers.emit` with `cause: { call }` and returns `{ eventId, duplicate }` (or `{ error: <code> }`); `visible()` admits `globalThis.__fakeTriggerSource.visible` (every account when unset); the probe (`fakeTriggerSourceProbe`) also carries the extension's `ctx.triggers.emit` and `ctx.inbox` (`permissions.inbox`); `org.page` view `requests` whose UI action records `{ actionId, accountId, role, payload }` on the probe's `actions` (action `fail` throws); observes `run.lifecycle` into the probe's `lifecycle` |
 * | `fake-conversation-target` | `conversation-target@1`: one target `echo` on the devices `setFakeTargetDevices` sets (none by default); `start` and `send` set the conversation `running`, append an `external_message` `echo: <text>` and an `external_turn` `ended`, then set it `idle`; `answer` appends `answered <optionId>`; every call is recorded (`fakeTargetCalls()`; `setFakeTargetOnCall`, `setFakeTargetFail`, `fakeTargetConversations` for tests) |
 * | `fake-config-form` | display name 表单样例 / Form sample; no extension point: an openai-compatible-shaped deployment config (endpoints with a preset menu, an API key per endpoint in the secret record `apiKeys`, model rows, advanced fields, localized custom issues) carrying the config form hints of the extension config forms spec §6, for the web form e2e |
 * | `isolation-load-counter` / `isolation-load-legacy-counter` | `counter@1` reporting with org-configurable observations, and a counter with only a custom method (`get()`), which the isolated tier refuses (catalog 11) |
 * | `isolation-load-model` / `isolation-load-channel` / `isolation-load-connector` | the isolation-load harness's workloads (`src/isolation-load`), each one tool whose I/O has the shape of a model provider (`stream`: paced server-sent deltas from `startFakeModelServer`), a channel (`relay`: a card and its updates on `startFakeChannelServer`) or a connector (`lookup`: `ctx.kv`, a counter table through `ctx.db` and one `tools/call` to `startFakeMcpServer`), all through `ctx.net`; each returns its wall-clock timings as JSON text |
 * | `isolation-trigger-source` | a small isolatable extension (`trigger-source@1` declaring `ping.sent`, every account visible) whose `org.page` view `notify` has a UI action posting an inbox item `ping` to the clicker (title `payload.title`, default `Ping`; one per `payload.nonce`); no tools, tables or hooks; for `@capybara-hq/testing/isolation` |
 * | `isolation-context` | a `context@1` provider (isolatable since catalog 10) whose text is `context for <agentName> in <runId> from process <pid>`; no permissions; for `@capybara-hq/testing/isolation` |
 * | `isolation-directory` | a `directory@1` provider (isolatable since catalog 10): one page, one active member of tenant `points` per org (`member-<orgId>`, display name `Member from process <pid>`); no config or permissions; for `@capybara-hq/testing/isolation` |
 * | `isolation-web-search` | a `web-search@1` provider (isolatable since catalog 10): for a query, a result on `https://points.example/search?q=<query>` titled `<query> from process <pid>` and one on `https://blocked.example/`; no config or permissions; for `@capybara-hq/testing/isolation` |
 * | `isolation-file-preview` | a `file-preview@1` provider (isolatable since catalog 10): view previewer `text` for `text/plain` up to 1 KiB, reading the file through its grant and rendering one text block `<file text> from process <pid>`; no config or permissions; for `@capybara-hq/testing/isolation` |
 * | `isolation-counter` | a `counter@1` provider (isolatable since catalog 11): `readUsageCounters` answers one observation for the first requested day, metric `process-<pid>`, unit `count`, count 1; `configured` always true; no other method, config or permissions; for `@capybara-hq/testing/isolation` |
 * | `isolation-http` | declared HTTP routes (plan task 3.2a; isolated only under the test seam's `httpRoutesFixture`): `GET /pid` answers the process id with a `set-cookie` the kernel strips, `POST /echo/:id` (schema-checked) echoes the validated input, path and origin, `GET /away` redirects outside the extension, `GET /events` streams, `GET /live` echoes on a WebSocket; member routes `GET /bus/events` (an SSE stream of topic `board`'s events through a request subscription, #1519 P3.2), `POST /bus/publish` (publishes its body on `board`) and `GET /bus/many?n=N` (subscribes N topics in one call: the per-call limit); for `@capybara-hq/testing/isolation` |
 * | `isolation-embed` | a UI embed (P3.2; isolated only under the test seam's `embedsFixture` with `httpRoutesFixture`): embed `board` on an org page at `/ui/board`, a `public` GET page naming the answering process, and `GET /ui/claims`, an `embed` route of surface `board` answering the caller the kernel resolved from the ticket and the process id; for `@capybara-hq/testing/isolation` |
 * | `isolation-web-fetch` | a `web-fetch@1` provider (plan task 3.2e; isolated only under the test seam's `webFetchFixture`): fetches the URL through `ctx.net`, following up to 20 redirects by hand (`redirect: "manual"`), and answers the final body as markdown titled `page from process <pid>`; a refused hop or a non-2xx status is `unavailable`; network permission `fetch.isolation.test` only; optional secret deployment field `apiKey`, sent as a bearer to that origin's `/keyed/` pages only (isolated: one `web-fetch.fetch` credential placement reference, `page`, per request; the child never sees the key; redirecting pages get no key, since a credentialed request is never answered with a redirect); for `@capybara-hq/testing/isolation` |
 * | `isolation-identity` | an `identity-source@1` provider (isolatable since catalog 11): an OpenID Connect policy at `https://identity.isolation.test` (authorize `/authorize`, PKCE); `authorizeUrl` builds that redirect from the platform-only deployment config's `clientId` (secret `clientSecret` stays with the kernel); `callback` returns the kernel's exchange evidence; for `@capybara-hq/testing/isolation` |
 * | `isolation-push` | a brokered `push-provider@1` (isolatable since catalog 10): one reviewed bearer endpoint `deliver` (`https://push.isolation.test/send/<token>`); for a message whose title or body contains `undeclared` the template names the undeclared origin `https://undeclared.isolation.test`, which the broker refuses, credential from the secret deployment field `credential`, `apps` default `["com.example.app"]`; 200 is delivered, else transient |
 * | `isolation-undeclared` | declares no `kv`, `lock`, `bus` or `queue` and calls each from an org member route `GET /probe/<capability>` (in `probe.ts`, outside the file of `setup`, so only the kernel's runtime check sees it), answering `{ ok: true }` or the refusal's `{ ok: false, name, message }` (#1519); loaded in process by the kernel's tests and isolated (under the test seam's `httpRoutesFixture`) for `@capybara-hq/testing/isolation` |
 */
export const FAKE_EXTENSIONS = [
  "fake-connector",
  "fake-openapi",
  "fake-object-store",
  "fake-tools-ui",
  "fake-storage-user",
  "fake-lifecycle",
  "fake-run-lifecycle",
  "fake-embed",
  "fake-bootstrap-a",
  "fake-bootstrap-b",
  "fake-dep-provider",
  "fake-dep-requirer",
  "fake-im",
  "fake-web",
  "fake-web-2",
  "fake-context",
  "fake-config-form",
  "fake-push",
  "fake-client",
  "fake-client-broken",
  "fake-client-page",
  "fake-watch",
  "fake-trigger-source",
  "fake-conversation-target",
  "isolation-load-model",
  "isolation-load-channel",
  "isolation-load-connector",
  "isolation-load-counter",
  "isolation-load-legacy-counter",
  "isolation-trigger-source",
  "isolation-push",
  "isolation-context",
  "isolation-directory",
  "isolation-web-search",
  "isolation-file-preview",
  "isolation-counter",
  "isolation-http",
  "isolation-identity",
  "isolation-web-fetch",
  "isolation-embed",
  "isolation-undeclared",
] as const;

/**
 * Fake plugins without an extension (declarative: they live in `fixtures/plugins/<name>`, same
 * pack layout).
 *
 * | name | provides / covers |
 * |---|---|
 * | `fake-theme` | themes `neon-grid` (dark only, wordmark, font `FakeSans`, logo) and `paper` (light and dark), and `brand-kit` (dark and light, every brand asset: logo, illustration, app icons, avatars `bot` and `cat`; `brand/unnamed.svg` is in the directory but named by no theme); passes `capybara-plugin check` |
 */
export const FAKE_PLUGINS = ["fake-theme"] as const;

/** The name of a fake plugin. */
export type FakePluginName = (typeof FAKE_PLUGINS)[number];

/** The name of a fake extension (also its plugin and extension name). */
export type FakeExtensionName = (typeof FAKE_EXTENSIONS)[number];

/** `fixtures/extensions/` of this package (same path from `src/` and from `dist/`). */
const FIXTURES_DIR = fileURLToPath(new URL("../fixtures/extensions/", import.meta.url));

/** `fixtures/plugins/` of this package. */
const PLUGINS_DIR = fileURLToPath(new URL("../fixtures/plugins/", import.meta.url));

/** The plugin directory of a fake (pack layout), for `packFixture` or a packer of your own. */
export function fakeExtensionDir(name: FakeExtensionName | FakePluginName): string {
  return join(
    (FAKE_PLUGINS as readonly string[]).includes(name) ? PLUGINS_DIR : FIXTURES_DIR,
    name,
  );
}

/**
 * The extension entry `src/index.ts` of a fake, for kernel configs that load extensions by path
 * (`extensions: [fakeExtensionEntry("fake-connector")]`). `createDualReplicaHarness` loads it in
 * its replicas wherever this package is installed (they run under tsx for TypeScript entries). An
 * in-process kernel under vitest loads it when vitest transforms the kernel (in this repository, or
 * with the core packages inlined: `server.deps.inline`); elsewhere, pack the fake with
 * {@link packFixture} (Node does not strip types under node_modules).
 */
export function fakeExtensionEntry(name: FakeExtensionName): string {
  return join(FIXTURES_DIR, name, "src/index.ts");
}

/** The result of {@link packFixture}. */
export interface PackedFixture {
  /** Path of the tgz in `outDir`. */
  file: string;
  bytes: Uint8Array;
  /** Hex sha256 of the tgz. */
  sha256: string;
}

/** The packer's interface as used here (`packPlugin` of the plugin packer). */
type Packer = (dir: string, outDir: string) => Promise<{ file: string; sha256: string }>;

/**
 * The plugin packer of `@capybara-hq/plugin-tools` (an optional peer dependency of this package:
 * install it to use {@link packFixture}), imported lazily so only callers of {@link packFixture}
 * need it. It is a peer, not a dependency, because plugin-tools depends on the kernel, which tests
 * with this package; the specifier is a variable so TypeScript does not pull the packer into this
 * package's build.
 */
const PACKER_MODULE = "@capybara-hq/plugin-tools/pack";

async function packer(): Promise<Packer> {
  let mod: { packPlugin?: Packer };
  try {
    mod = (await import(PACKER_MODULE)) as { packPlugin?: Packer };
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown };
    const missing =
      err.code === "ERR_MODULE_NOT_FOUND" &&
      String(err.message).includes("@capybara-hq/plugin-tools");
    if (!missing) throw e;
    throw new Error(
      "packFixture and packPluginArchive need the plugin packer: install @capybara-hq/plugin-tools (a devDependency)",
    );
  }
  if (typeof mod.packPlugin !== "function") {
    throw new Error(`${PACKER_MODULE} has no packPlugin export`);
  }
  return mod.packPlugin;
}

/**
 * Packs a fake extension into a plugin tgz with the plugin packer (the same bytes `pnpm
 * pack-plugin` would produce: single-file ESM bundle, static manifest in plugin.json, migrations,
 * skills and templates), writes it to `outDir` and returns its path, bytes and sha256. Packing
 * leaves no files in the fixture directory.
 */
export async function packFixture(
  name: FakeExtensionName | FakePluginName,
  outDir: string,
): Promise<PackedFixture> {
  const known =
    (FAKE_EXTENSIONS as readonly string[]).includes(name) ||
    (FAKE_PLUGINS as readonly string[]).includes(name);
  if (!known) throw new Error(`unknown fake extension or plugin ${String(name)}`);
  return packPluginArchive(fakeExtensionDir(name), outDir);
}

/**
 * Packs a plugin source directory (the plugin under test, in the pack layout) into a plugin tgz
 * with the plugin packer, the same bytes `capybara-plugin pack` produces, and writes it to
 * `outDir`. Needs the optional peer `@capybara-hq/plugin-tools`.
 */
export async function packPluginArchive(dir: string, outDir: string): Promise<PackedFixture> {
  const pack = await packer();
  const r = await pack(dir, outDir);
  return { file: r.file, bytes: new Uint8Array(await readFile(r.file)), sha256: r.sha256 };
}
