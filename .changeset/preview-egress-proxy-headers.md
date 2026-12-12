---
"@capybara-hq/kernel": patch
---

An agent's `connectors.preview` (the Platform tool) follows the agent's effective WebFetch policy:
when the org or the agent itself (`disabledTools`, `toolPolicies`) turns WebFetch off or has it
ask, the preview is refused with `connector.preview_web_fetch_off` before the connector sends
anything; a person's preview on the web is unchanged. `ctx.net` drops a plugin's `Forwarded` and
`X-Forwarded-*` headers on fetches, WebSocket and upgrade handshakes without a credential (fetches
from isolated children too); the credentialed paths keep refusing them.
