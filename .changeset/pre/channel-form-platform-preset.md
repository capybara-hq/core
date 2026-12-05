---
"@capybara-hq/web": patch
---

The new channel form accepts `?platform=<name>` and preselects that channel extension when it is
on in the org (an unknown or malformed name is ignored), so an extension page can link straight
to a new connection of its channel.
