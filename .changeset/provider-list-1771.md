---
"@capybara-hq/design": patch
"@capybara-hq/web": patch
---

Capability pages draw their providers as one provider list (`ProviderList`): one line per provider with its facts, a state word only when the switch cannot say it, the actions and the switch in their own columns. The admin model services fold into one list, the admin web tools get a default provider select, and the org file preview page is organised by file format with the order only where formats overlap (#1771).
