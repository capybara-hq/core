---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/device": patch
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
"@capybara-hq/design": patch
---

Remove release-candidate sandbox retirement, cloud snapshots, and device retirement proof.
Keep managed task recovery on exact operation references and confirmed instance destruction.

Treat `device_instance_destructions` rows created before migration 0206 as unconfirmed. The 0207
confirmation migration also leaves every existing row unconfirmed. Revocations supported only
by those rows stay unverified and cannot settle until exact provider evidence is available.

Stop automatic managed revocation retries after the delivery budget is exhausted. A dead letter
preserves the exact revocation for operators, and affected tasks show an unknown end status with
a prompt to check the device directly.
