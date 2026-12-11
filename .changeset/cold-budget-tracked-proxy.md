---
"@capybara-hq/kernel": patch
---

The cold lane start budget now reaches the callers of an isolated provider again: the in-flight
tracker's Proxy, which callers get from the extension registry, keeps the isolated mark of the
implementation it wraps. Before, a sign-in start, context provider, push, usage counter, directory or
file preview call to an isolated provider whose lane was starting got only the plain timeout (a
sign-in answered `sso.unavailable` after about 2 s).
