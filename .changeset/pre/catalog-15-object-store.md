---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Permission catalog 15 marks `object-store@1` isolatable. On a host with isolation an object store
is placed isolated and must provide the brokered store; the host's S3 transport holds its
`accessKeyId` and `secretAccessKey`. The `objectStoreFixture` admission flag changes nothing now.
