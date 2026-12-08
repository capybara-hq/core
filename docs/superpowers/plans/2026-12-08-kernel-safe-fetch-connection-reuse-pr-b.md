# 2.3h PR-B: delta note (catalog, packages, Git source, bootstrap, CLI)

Delta to the approved [connection reuse plan](2026-12-08-kernel-safe-fetch-connection-reuse.md),
rows "catalog", "packages", "Git source" and "CLI" only. PR-A (#1733: `ConnectorEgress`, serving
Git, Git identity, OAuth) stays as merged. Refs #1519.

## 1. Transport: `net/kernel-fetch-owner.ts`

- `KernelFetch` has `safeFetch`'s signature, `retry` included, so a call site changes from
  `safeFetch(...)` to `(o.fetch ?? safeFetch)(...)` and nothing else.
- `KernelFetchOwner` wraps one `PinnedClientPool` (idle 30 s, 4 connections per origin), its tenant
  set from the current scope (platform for everything in this PR). `close()` aborts its requests
  and retry waits and destroys its clients; a closed owner refuses new requests.
- Retries: `safeFetch`'s loop moves into an exported `retryTransient(attempt, signal, retry)`
  used by both the standalone path and the owner. Each attempt is one `fetchResponse`, so URL,
  scheme, DNS, private address, proxy and redirect checks run again before every checkout; a
  retryable response is cancelled (releasing its checkout) before the backoff; statuses, attempt
  count and backoff are unchanged. The owner's stop signal joins the request signal, so closing
  the owner ends a retry wait.
- `withFetchOwner(work, owners?)`: an operation owner, closed in `finally`. `FetchOwners`: a
  service's set of live operation owners plus an optional long-lived one, closed in the service's
  `onModuleDestroy` (the CLI's `app.close()` reaches it too).
- No credential partitions: every owner below has one credential context for its lifetime. The
  standalone library entries (`readGitTree`, `fetchNpmPackage`, `fetchOfficialPublisher` in
  `index.ts`) keep one dispatcher per request unless the caller passes `fetch`.

## 2. Threading

Optional `fetch?: KernelFetch` in `MarketplaceFetchOptions`, the archive and icon options,
`GitOptions` and `NpmFetchConfig` (which already flows through `npm.ts`, `provenance.ts` and
`official-publisher.ts`); `requireMarketplacePublisher(config, revision, signal, fetch?)`.

## 3. Owners

| Path | Owner | Credential context |
| --- | --- | --- |
| `MarketplacesService.refresh(id)` (manifest and mirrors, Git resolve and read, entry heads, icons) | one operation owner per refresh; `refreshAll` gets one per marketplace | that marketplace's token, origin-only forwarding unchanged |
| `CatalogService.readGit` (marketplace Git entry, direct Git import) | operation owner per read (resolve + read share it) | the selected marketplace or import token |
| `CatalogService` archive downloads and its publisher proof | service owner | none, or the deployment npm token |
| `ExtensionInstalls` packument, tarball, provenance and attestation evidence | service owner | the deployment npm token, still sent only to the registry origin; an off-origin tarball gets no token |
| `PublisherProofRecheckJob` publisher proofs | one operation owner per pass | deployment npm token |
| `PluginImport`, `PlatformPluginUpdater` publisher proof | none: one attestation request per operation, nothing to reuse | deployment npm token |
| `resolveBootstrapPackages` | one lazily created npm owner for the batch; one lazily created owner per marketplace for Git entries; all closed in `finally` | npm token; each marketplace's own token. Offline entries create no owner and make no request |
| `openCatalogCli` | its Nest services' owners close with `app.close()`; the object-store `ctx.net` uses `reuseConnections` with one stop signal per selected revision, aborted when setup fails or yields no store and on `close()` | the selected revision's reviewed alias |

Bootstrap's outer download retry budget (`BOOTSTRAP_DOWNLOAD_RETRY_DELAYS_MS`), Git's single
dispatch for `git-upload-pack`, integrity, provenance, ETag/304, host allowlist and size caps stay
as they are.

## 4. Disabled connector race

`Credentials`' OAuth `readClient` throws a new `ConnectorDisabled extends ApiError` (code
`validation_failed`, same message and details, so the HTTP response stays 400). The pipeline's
credential preflight and the session catch (an `onUnauthorized` refresh the connector rethrows)
return `{ kind: "error", message }` for it without touching the circuit breaker. Other API errors
keep their paths.

## 5. Tests (red first) and counts

- Race: a credentials stub in the pipeline fixture throws `ConnectorDisabled` at the initial read
  and from `onUnauthorized` after a 401: both are tool errors with the disabled message, the run
  is not `run.internal`, the breaker is untouched. An integration case disables the connector
  between the status check and `readClient` (paused by a deferred) through the real `Credentials`.
- Transport (`test/net/kernel-fetch-owner.test.ts`): reuse within an owner, none across owners,
  DNS rechecked on every attempt and on a warm route, retry count unchanged with the checkout
  returned before the next attempt, close during a body read and during a retry wait.
- Paths: one socket counter on the local fixtures for marketplace refresh (manifest + icons +
  heads), Git resolve + read, packument + tarball + attestations, an off-origin tarball without
  the token, 304, checksum refusal, bootstrap batch (and zero requests offline), and a
  multi-request CLI command plus a failed setup. The PR lists sockets by owner before and after.
- Local: these focused tests and `pnpm verify --fast`; CI (including isolation-load) is the gate.
  Kernel and image changesets.

## 6. As built

- An owner allows four HTTP/1.1 connections per origin. A request sent as the previous body ends
  can open the second one before undici returns the first to the pool, so a sequential operation
  uses at most two sockets per origin, however many requests it makes (measured below).
- `verifyPersonalDestination` also raises `ConnectorDisabled`: for a personal OAuth credential the
  disabled race surfaced there first, as `oauth.audience_mismatch`.

| Path (same local fixtures) | Requests | Sockets before | Sockets after |
| --- | --- | --- | --- |
| `ExtensionInstalls`: 2 packuments + 2 tarballs + 1 attestations | 5 | 5 | 2 |
| `CatalogService`: 3 archives on one origin | 3 | 3 | 2 |
| npm library: 2 x (packument + tarball + attestations) | 6 | 6 | 2 |
| Git source: resolve + read | 3 | 3 | 1 |
| Marketplace icons: 4 on one host | 4 | 4 | 2 |
| Bootstrap: 2 npm entries (packument + tarball each) | 4 | 4 | 2 |
| CLI object store: 4 probes | 4 | 4 | at most 2 |
