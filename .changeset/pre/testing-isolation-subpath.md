---
"@capybara-hq/testing": patch
---

Add the `@capybara-hq/testing/isolation` subpath: run packed plugins on the real isolated extension
tier from published packages only. `startIsolationStack` starts the Engine guard from the release's
runtime image (`ISOLATION_RUNTIME_IMAGE`, synced at release), HAProxy with a shipped copy of the
Engine API policy and a PostgreSQL with a host socket, the guard on an internal network only and
HAProxy published on 127.0.0.1 only, both hardened as in compose; `startIsolatedTestKernel` starts
a kernel without fixture trust or auto-approval on a split-role, RLS-enforced database with the
isolation test seams (`admission`, `net`), grants only isolated placement and fails unless every
archive runs isolated; `expectIsolated` / `executionTierOf` read where a plugin really runs;
`packPluginArchive` packs a plugin directory. The host setup (a dedicated user-namespaced dockerd)
is in `isolation/README.md`. `@capybara-hq/testing` now depends on `@capybara-hq/kernel` at the
exact version of its release.
