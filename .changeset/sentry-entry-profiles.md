---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Add explicit gVisor entry profiles for Engine and Kubernetes extension sandboxes. Verify the sandbox kernel and worker resource limits before loading extension code.

Report bounded sandbox kernel, process limit and network interface diagnostics on startup failure.
