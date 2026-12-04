---
"@capybara-hq/plugin-tools": patch
---

The extension egress check judges the plugin's own server code and its routing instead of
reporting bundled vendor internals. A vendor SDK with a supported ctx.net route (the `fetch`
option of openai and Anthropic, an AWS client's `requestHandler`, the MCP HTTP transports' `fetch`,
lark's `httpInstance`, jose's `createRemoteJWKSet` `[customFetch]`) passes when the plugin constructs it with that option backed by ctx.net,
following options through subclasses and factories. Clients without a routed transport, other
dependencies that bundle raw egress (one finding at the import), and raw egress in the plugin's
own code are still reported. The `permissions.fullAccess.rawEgress` declaration is also read
through a top-level const exported as default, and an unreadable manifest is reported as such.
Importing only pure helpers of node's network modules (such as `isIP` from `node:net`) is no
longer reported.
The own-code scan also refuses aliases and non-literal members of the global object, eval,
`Function`, code-loading `process` members and builtins outside a safe list; a route counts only
when its value is visible (const or inline, ctx.net of the extension context, no later mutation),
AWS clients need a `handle`-bearing handler and explicit credentials, every configUrlFetch call is
checked, and SDKs are recognised by their installed package path.
