---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Drop the obsolete device grant timing columns (migration 0295): grant and directory expiry,
the reminder revision, work deadlines and acknowledged revisions, and dependency expiry. The
migration refuses to run while a timed grant or directory is still live. Remove the dated
withdrawal sweep and jobs, the owner list's `requiresConfirmation` flag and the one-shot
`capybara devices withdraw-dated-directories` command.
