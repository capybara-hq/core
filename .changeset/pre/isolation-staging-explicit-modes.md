---
"@capybara-hq/capybara": patch
---

Files and directories staged for isolated extensions get their modes set explicitly, so a host
with umask 077 no longer narrows them: the kernel's package archive stays 0640 for the guard, and
the guard's vault directories (0755), unpacked package files (0644) and vault class file (0444)
stay readable to the sandbox user (#1519).
