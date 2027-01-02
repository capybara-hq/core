---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Allow the owner to retry an interrupted local agent setup after restoring computer access.
Explain pending stops and starts, link to setup, and reject unavailable first sends before creating a conversation.
Retry an unconfirmed local installation on the same approved placement and ignore late replies from earlier attempts.
Recover a changed installation plan after a proven first refusal or a verified stop. Report unresolved stops to plugins as `host_service_stop_unconfirmed` and distinguish tool readiness from missing computer permissions.
Protect local agent recovery during rolling upgrades. Close stale reviews with a conflict and stop retrying expired start permissions.
