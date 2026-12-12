---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/plugin-tools": patch
"@capybara-hq/testing": minor
"@capybara-hq/capybara": patch
---

Isolated providers no longer receive secret config values (plan task 3.3a, prerequisites (a)–(c)).

- **Breaking for isolated extensions:** every config version and projection an isolated child
  receives has its secret fields removed. An isolated tool can no longer read a secret from its
  config; it needs a credential placement (`permissions.credentialPlacements` with
  `ctx.secrets.configReference`). No official isolated plugin reads one.
- A revision whose secret deployment field no reviewed broker names (a credential placement, a
  push delivery endpoint or an identity policy) no longer runs isolated: the execution decision
  forces server full access with the new kernel key `execution.config.secret-unbrokered:<field>`
  (only when nothing else forces it, so revisions already in full access keep their review), and
  the isolated admission refuses it.
  - Third-party or private isolated plugins with a secret field no broker names now need a review
    for server full access after the upgrade (until now their children received the secret).
  - The key can also surface later: when another forcing reason of a revision is retired (for
    example a point becoming isolatable), an unbrokered secret then forces full access by itself,
    and the revision waits for a review instead of running isolated.
  - A deployment field marked secret in only one of the manifest and its compiled config schema
    is refused isolation with the field named (the kernel acts on the schema's marks, the review
    on the manifest's); `capybara-plugin check` reports it as `perm-secret-mark`.
- SDK: credential placements accept the operation `web-fetch.fetch` (`CREDENTIAL_OPERATIONS`,
  `CredentialOperationName`); `WebFetchProvider.fetch` and `configured` take an optional
  `credentialPresent`, as `WebSearchProvider` does; a catalog row for the new kernel key.
- Kernel: an isolated `web-fetch.fetch` gets the org's public config and `credentialPresent` in its
  request, like `web-search.search`; its key reaches a request only through its placement.
- A config reference is still claimed within 30 s of issue, once; the credentialed request then
  runs for its operation's budget (30 s for directory and search, 600 s for web fetch), never past
  the invocation's deadline.
- `@capybara-hq/testing`: the `isolation-web-fetch` fixture has an optional secret `apiKey`, placed
  through a `web-fetch.fetch` placement, one reference per request.
