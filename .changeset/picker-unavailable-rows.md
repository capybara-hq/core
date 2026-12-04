---
"@capybara-hq/design": patch
---

`Picker` takes `unavailable` rows (a name, a status and at most one action, never choosable) and an
`onOpen` callback; the menu draws a row with a button-styled action label (`ConvMenuItem.trail`),
the phone sheet a row with a real button.
