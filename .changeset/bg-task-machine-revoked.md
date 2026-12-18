---
"@capybara-hq/capybara": patch
---

A background task on a device machine that is logged out, signed out, deleted or replaced by a new login, or whose account is signed out everywhere, now ends as lost with an unknown outcome instead of showing as running forever; TaskOutput reports its status even when the device cannot be read.
