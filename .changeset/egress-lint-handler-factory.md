---
"@capybara-hq/plugin-tools": patch
---

The egress lint follows an AWS SDK `requestHandler` built by a function the plugin defines (a
declaration, a const arrow or an import from the plugin's own modules) when that function returns
an object literal: the object is judged like an inline handler (it needs a `handle` method the
plugin defines). object-store-s3's `s3RequestHandler(ctx.net)` is no longer reported as "cannot
tell"; a factory that returns something else is reported as such.
