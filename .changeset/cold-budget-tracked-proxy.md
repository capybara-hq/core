---
"@capybara-hq/kernel": patch
---

The cold lane start budget now reaches the callers of an isolated push provider again: the
in-flight tracker's Proxy, which callers of a tracked extension point (push provider, among
others) get from the extension registry, keeps the isolated mark of the implementation it wraps.
Before, a device registration's coverage check or a push delivery to an isolated provider whose
lane was starting got only the plain timeout.

The same applies to what `ctx.provide` serves, which every caller of an isolated provider gets
(sign-in, context, usage counters, directory sync, file previews and the tracked points alike):
the provides gate (`gateProvider`, an `Object.create` shell of the implementation) and the push
broker keep the implementation's isolated mark. Since #1824 the shell had none, so no caller of
an isolated provider got the cold lane start budget.
