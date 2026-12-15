---
"@capybara-hq/kernel": patch
---

Require the official API image's native `CAPYBARA_ROLES=api` for the one-shot
directory cutover. Verify the pin release digest independently and replace the
default `start` command with `devices withdraw-dated-directories`.
