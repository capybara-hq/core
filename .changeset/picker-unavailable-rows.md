---
"@capybara-hq/design": patch
---

A `Picker` group takes `unavailable` rows (a name, a status and at most one action, never
choosable) that follow its choices under its label and that both searches filter, and the picker
takes an `onOpen` callback. The menu draws each row with a button-styled action label
(`ConvMenuItem.trail`, named through `accessibleName`), the phone sheet a row with a real button.
`ComposerOptions` takes `referenceSheet` and `Picker` takes `referenceSide` for the reference set.
