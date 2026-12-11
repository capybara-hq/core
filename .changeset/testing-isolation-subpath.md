---
"@capybara-hq/testing": patch
---

Add the `@capybara-hq/testing/isolation` subpath: run packed plugins on the real isolated extension
tier from published packages only. `startIsolationStack` starts the Engine guard from the release's
runtime image (`ISOLATION_RUNTIME_IMAGE`, synced at release), HAProxy with a shipped copy of the
Engine API policy and a PostgreSQL with a host socket; `startIsolatedTestKernel` starts a kernel
without fixture trust on a split-role, RLS-enforced database with the isolation test seams
(`admission`, `net`); `expectIsolated` / `executionTierOf` read where a plugin really runs;
`packPluginArchive` packs a plugin directory. The host setup (a dedicated user-namespaced dockerd)
is in `isolation/README.md`.
