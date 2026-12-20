---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Bind the model registration of any isolated revision that provides `model-provider@2`, keyed by
the reviewed archive sha512 its grant is bound to, with embedding inputs counted by the kernel's
token estimator against the host-resolved listing. The point stays unmarked: until 4.4a a model
provider runs isolated only under the isolation test seam, whose `modelProviderFixture` is now an
admission flag per plugin instead of an archive pin.
