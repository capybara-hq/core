---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An in-process push provider with reviewed push endpoints no longer receives their credentials in
any config the kernel hands it: `ctx.config`, setup checks, org and platform effective configs
(tools, hooks, views, actions, routes, providers, previewers, directory sync) and lifecycle hooks
omit the secret fields the endpoints take credentials from. Requires push plugins that no longer
read raw credentials: push-apns 0.1.0-rc.7, push-fcm 0.1.0-rc.7, push-jpush 0.1.0-rc.6 or later;
an older trusted release cannot read its credential when it runs in-process.
