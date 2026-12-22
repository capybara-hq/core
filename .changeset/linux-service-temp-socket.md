---
"@capybara-hq/device": patch
---

Use a short private name for a Linux sandbox service's temporary directory when its nested Chromium socket would exceed the Unix socket path limit. The temporary files stay in the service's own state directory.
