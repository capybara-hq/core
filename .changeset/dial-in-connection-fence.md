---
"@capybara-hq/plugin-sdk": minor
---

Pass the connection UUID from `onHello` as `expectedConnectionId` to restrict
`DialInChannel.request` or `openStream` to that connection. The check refuses delivery
after replacement and never selects a connection.
