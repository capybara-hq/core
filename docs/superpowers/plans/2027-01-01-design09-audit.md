# Stage 09 audit and acceptance plan

Use the [acceptance contract](../specs/2027-01-01-design09-audit.md) for every batch.
Keep the ledger in the integration worktree under .superpowers/sdd/design09. Keep
screenshots private and exclude credentials, personal data and raw session storage.

1. A. Compare apps/web/src/app pages with lib/query/routes.ts, next.config.mjs and
   shell navigation. Resolve plugin index registrations, including mapped previewers.
   Seed from 112 page files and 30 scenarios at core e11ba6cf2 and plugins da5e7c8b.
   Record removals, additions and exclusions with reasons. Exercise public entry states.
2. B. Trace workspace navigation, search, conversations, approvals, agents, devices,
   inbox, connectors, files and account settings. Check #2410 density, truncation,
   indentation and risk labels. Reproduce rotation and touch focus on the integrated build.
3. C. Check org roles, member directory, model and resource configuration, audit,
   plugin management and settings. Verify filtering, selection, pagination and return.
4. D. Exercise the platform console, including each capability section, orgs, storage,
   marketplace, diagnostics and security. Compare direct links and denied navigation.
5. E. Verify actual plugin versions on an isolated host. Follow project and memory
   flows and each contribution in context. Publish author examples and validation steps
   with layout constraints for page, panel, embedded and WebView surfaces.
6. F. Compare typography, colors, spacing, icons and states across batches. Retest
   affected pages and opposite roles after shared changes. Collect macOS, physical
   phone and assistive technology results. Reserve Windows for final assisted checks.

For each defect, add a failing focused test where feasible, then check the change
with Vitest, package types, lint and the applicable UI checks. Run pnpm verify --fast
with the shared lock and obtain independent review before PR submission. Track required
CI, integration commit, published artifacts and authorized installation independently.
Reopen stale rows on build changes. Carry missing evidence forward explicitly.
