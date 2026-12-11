---
"@capybara-hq/kernel": patch
---

The cold lane start budget now reaches the callers of an isolated push provider again: the
in-flight tracker's Proxy, which callers of a tracked extension point (push provider, among
others) get from the extension registry, keeps the isolated mark of the implementation it wraps.
Before, a device registration's coverage check or a push delivery to an isolated provider whose
lane was starting got only the plain timeout. Untracked points (sign-in, context, usage counters,
directory sync, file previews) get the isolated implementation itself and were not affected.
