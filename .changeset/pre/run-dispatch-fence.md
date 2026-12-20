---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Recheck the active execution claim at tool and model dispatch and require transactional writes under a run fence. A replaced worker cannot archive tool results. Sandbox cleanup stays under its lease, and OAuth refresh results are committed only if the original credential is still current.

Record reviewed sandbox service launches before dispatch and retain confirmed starts across run takeover while the sandbox lease and generation remain current.

Keep member credentials when the OAuth client is misconfigured and prevent a late client grant from restoring a disconnected connector.
