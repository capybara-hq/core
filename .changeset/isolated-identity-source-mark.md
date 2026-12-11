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
isolated sign-in slice (a reviewed identity policy, network access and setup checks only; one that
also provides another point, declares kv, storage or ui, or has no identity policy) gets the
kernel's forcing key `execution.identity.unsupported` and stays in process under a server
full-access grant, which the retirement leaves in place. In process nothing changes. The
isolated test harness no longer needs `identitySourceFixture` (still accepted, it changes nothing).
