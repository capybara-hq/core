---
"@capybara-hq/plugin-client": minor
"@capybara-hq/design": minor
"@capybara-hq/web": minor
"@capybara-hq/capybara": minor
---

Plugins can draw project cards (maintainer decision 2026-11-29): ObjectCard takes a short code as
its mark (`avatar={{ text: "ACC" }}`), a `progress` line and `members` (a new AvatarStack: people
circles, agent squares with presets, `+N` past max), and its phone row keeps attention chips and
the whole state after the text column. Board columns share the board's width down to 240, so four
fit the content width. A compact detail title may take two lines. `@capybara-hq/plugin-client`
forwards ObjectCard, CardGrid, AvatarStack, Disclosure, Card, TextLink and StatusMark, and widens
Avatar and PrincipalPicker avatars to presets, Badge to `fail`, ListPage to `scope`, header
buttons to an icon and DetailPage's loading shapes.
