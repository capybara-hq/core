---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Surface-scoped embed tickets with no kernel API authority (plan task 3.2c).

Breaking changes:

- An `access: "embed"` route must declare `surfaces`: the ids of the manifest's `kind: "embed"`
  contributions whose pages call it (1 to 16; another plugin's id, a view or an id that does not
  exist is refused at review and at load). A plugin built for an earlier SDK, whose embed routes
  lack `surfaces`, no longer loads: republish it with them. A ticket now works only on the routes
  of the surface it was minted for; another route answers 401 `auth.required`.
- Embed tokens are now tickets: `cap_emb_` + claims (`v: 1`) + MAC, under a new key derivation
  (`capybara-embed-ticket/1`). Every token issued before the upgrade stops working at once; embed
  pages get a new one at their next renewal (within 300 s).
- The kernel API, the git gateway and the device routes refuse a ticket by its type, valid or
  not, before any lookup: 401 `auth.embed_ticket`. The `/plugin-ui` proxy forwards only
  `Bearer cap_emb_…`.

- Upgrade the web app and the kernel together (the official images ship them together): an older
  web proxy does not forward tickets, and a newer one does not forward old tokens. An open embed
  page holding an old token asks for a new ticket on its first 401 (the bridge's new child message
  `token-expired`, below) instead of waiting for its scheduled renewal.

Also: the embed bridge gains the child message `token-expired` (`EMBED_EXPIRED_MIN_MS`): the host
mints a new ticket at once and sends it as `token`, and the page retries its request once.
`ctx.ui.verifyEmbedToken(token, { surfaces })` applies the same surface check for a ticket an
extension verifies itself. The permission review shows each route's access, surfaces, response
mode, extra request headers and limits beside it; these facts are bound to the revision and
enforced by the kernel but, unlike a route's access, need no approval of their own.
