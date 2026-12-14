---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
---

Report a confirmed background command timeout with `timedOut: true` on an exited status
with a null exit code. The kernel records `timed_out` with task code 124. A command that
exits with 124 on its own still counts as a failure.
