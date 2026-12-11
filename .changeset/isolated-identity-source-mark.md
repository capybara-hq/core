---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Permission catalog 11 also marks `identity-source@1` isolatable: a sign-in provider runs on the
isolated tier through the kernel's identity broker, with no full-access grant. A sign-in provider
approved before, including an extra-manifest pin admitted in process under its full-access grant,
keeps serving: its provider forcing key, and with it the server full access, is retired once every
live replica runs catalog 11, and the pin then runs isolated. An identity source outside the
isolated sign-in slice (a reviewed identity policy, network access and setup checks only) that
nothing else forces into the server realm (for example one that also declares kv, storage or ui, or
has no identity policy) gets the kernel's forcing key `execution.identity.unsupported` and stays in
process under a server full-access grant. **Such a revision approved before catalog 11 goes back to
review after the upgrade, and so does one on a host that turns isolation on later (as for host
services): a super admin approves the new key.** A channel that also signs people in
and syncs the directory (Lark, Slack) is unaffected: its channel key already forces the server, its
existing grant still covers it, and the retirement removes only the identity and directory keys. In
process nothing changes. The
isolated test harness no longer needs `identitySourceFixture` (still accepted, it changes nothing).
