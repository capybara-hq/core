---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": minor
---

The isolation test seam's `embedsFixture` (P3.2, prerequisite of 3.3a): a test kernel admits UI
embeds (`ui` entries of kind `embed`, `ui.embed:*` keys) beside an isolated server, so plugins with
embeds get isolated evidence before embeds are marked isolatable. Embed routes still need
`httpRoutesFixture`; the kernel resolves the embed ticket before a route reaches the child.
Production admission is unchanged: `ui.embed` stays server-only.

- `@capybara-hq/testing`: `startIsolatedTestKernel({ admission: { <plugin>: { embedsFixture: true,
  httpRoutesFixture: true } } })`, and the `isolation-embed` fixture.
