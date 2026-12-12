---
"@capybara-hq/kernel": patch
---

An agent's `connectors.preview` (the Platform tool) follows the org's WebFetch policy: when the org
turns WebFetch off for agents or has it ask, the preview is refused with
`connector.preview_web_fetch_off` before the connector sends anything; a person's preview on the
web is unchanged. `ctx.net.fetch` drops a plugin's `Forwarded` and `X-Forwarded-*` headers on
requests without a credential (in process and from isolated children); the credentialed paths
keep refusing them.
