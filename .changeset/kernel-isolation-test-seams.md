---
"@capybara-hq/kernel": patch
---

Add `KERNEL_ISOLATION_TEST_SEAMS`, a `KernelAppOptions` symbol for the isolated plugin test harness
only (like `KERNEL_FIXTURE_TRUST`: no config, environment or CLI form, never set by the kernel, and
refused together with fixture trust). It can admit named config-declared archives to the isolated
tier as fixtures (`push-provider@1`, `identity-source@1`, an in-page client beside an isolated
server), which the execution decision then places isolated, never with wider access; and map
reviewed hostnames to local fakes with a test CA for `ctx.net`, the identity broker and push
egress, leaving every other destination to the ordinary checks. A kernel started without it
decides, reviews and admits exactly as before.
