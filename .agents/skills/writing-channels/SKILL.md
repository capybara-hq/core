---
name: writing-channels
description: 'Use when changing the kernel side of channel@1, identity-source@1, or directory@1 (packages/kernel/src/channels, SSO login, directory sync) or their SDK contracts: identity key, inbound/webhook rules, gateway leases, durable queues, cards, sendFile, directory guards, and fake-im tests. Plugin authoring is in capybara-hq/plugins.'
---

# Channels, login and directory: the kernel side

This skill covers what core owns: the three contracts as the kernel relies on them, the gateway role, leader election and sharing, durable inbound / outbound queues, dedupe and card re-authorization, the webhook route, the identity-source login flow and the directory sync guards, plus the fake platforms (`startFakeSlack`, `startFakeLark`, `startFakeTelegram`, `startFakeChannelServer`) and the `fake-im` extension in `@capybara-hq/testing` that test them. **Writing a channel, login or directory extension** (reconnection loops, native rich text and escaping, button encoding, platform-specific rules, README, its tests and the checklist) is in [writing-channels in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-channels).

An IM platform is usually provided by one extension offering all three extension points, and the three share **the same identity key**:

| Extension point | Contract | Config level | Enabled per org |
|---|---|---|---|
| `channel@1` (bot) | `packages/plugin-sdk/src/channel.ts`, cards in `cards.ts` | one per **channel connection** (`connectionSchema`, created by an org admin under "Channels" in the web app) | yes (`orgScoped`) |
| `identity-source@1` (web login) | `identity.ts` | **deployment-level** (`config.deployment`, turned on in the kernel setting `loginSources`) | no (Ruling P1) |
| `directory@1` (directory sync) | `directory.ts` | **effective config** (org copy of overridable fields) | yes (`orgScoped`) |

For the extension host (manifest, two-level config, the multi-replica prohibitions, permission approval) see `.agents/skills/writing-extensions`.

Implementations:

- `packages/testing/fixtures/extensions/fake-im`: the minimal shape of all three points plus a tool (connects to `startFakeChannelServer`); core's kernel tests run on it and on the small fixtures `packages/kernel/test/fixtures/plugins/chan-*` / `dir-*`.
- The official [`slack`](https://github.com/capybara-hq/plugins/tree/main/plugins/slack) (Socket Mode, Block Kit, Sign in with Slack, `users.list` directory) and [`lark`](https://github.com/capybara-hq/plugins/tree/main/plugins/lark) (the Lark long connection, JSON 2.0 cards, OAuth + PKCE, a directory traversed by department) plugins in capybara-hq/plugins. A kernel change that alters what an extension receives or must answer needs their tests run there too.

## References

| Reference | When to open |
|---|---|
| [references/channel-inbound-and-webhooks.md](references/channel-inbound-and-webhooks.md) | Channel setup guides/checks/drift, `InboundEvent` conventions, `connect`/ack semantics, `Channel.webhook` inbound, and reconnection |
| [references/channel-outbound-and-cards.md](references/channel-outbound-and-cards.md) | `send`/`update`, `sendFile`, `ChannelSendError`, chat automations, sub-agent channel cards, and the `cards.ts` spec |
| [references/kernel-runtime.md](references/kernel-runtime.md) | What the kernel owns: gateway leader election and fair sharing, isolated gateway terms/grant fences, durable queues/outbox, dedupe, and card callback checks |
| [references/identity-and-directory.md](references/identity-and-directory.md) | `identity-source@1` SSO login flow/checks and `directory@1` sync pagination, guards, and error semantics |
| [references/testing.md](references/testing.md) | Kernel tests with `fake-im`, fake platform servers (`startFakeChannelServer`, `startFakeSlack`, `startFakeLark`, `startFakeOAuthServer`, `startFakeTelegram`), and dual-replica harness |

## Identity key (look at this first)

- `identities.source` = `"<plugin name>:<tenant id>"`, `external_id` = the platform user id. Login, channel inbound and directory must all derive **the same** key, so one person maps to exactly one identity row and one account (Slack: `slack:<team id>` + `U…`; Lark: `lark:<tenant_key>` + `open_id`).
- The tenant definition must be consistent in all three places: the `tenantId` returned by `verify`, the inbound `sender.tenantId`, `ExternalIdentity.tenantId`, `DirectoryMember.tenantId`. Slack uses the team id (under Enterprise Grid it is the workspace team, **not** the enterprise `E…`, otherwise the same person is split into two rows); Lark uses `tenant_key`.
- For platforms whose user ids differ per app (Lark's `open_id`): login, bot and directory must be the same app, and the extension should check this automatically as far as possible (see the `lark` plugin's README).

## `channel@1`

```ts
interface Channel {
  connectionSchema: ZodTypeAny;            // use secret() for secret fields
  features: { cards: boolean; edit: boolean; threads: boolean; progress?: boolean; minEditIntervalMs?: number };
  verify(args): Promise<{ botUserId; botName; tenantId }>;
  connect(args: ChannelConnectArgs): Promise<void>;   // long connection loop
  send(args: ChannelSendArgs): Promise<{ messageId: string }>;
  update(args: ChannelSendArgs & { messageId: string }): Promise<void>;
  sendFile?(args: ChannelSendFileArgs): Promise<{ messageId?: string }>;   // optional, see below
}
```

`features` also carries `files?: { maxBytes; imageMaxBytes? }`, present iff `sendFile` is implemented.
`features.progress`: the plugin renders the `progress` card natively; without it the kernel sends
the progress card as `renderCardAsText` text and edits that text in place (`progressCardMessage`
in `features.ts`), so a plugin without a `progress` branch never receives the card.

See [references/channel-inbound-and-webhooks.md](references/channel-inbound-and-webhooks.md) for setup guides, inbound conventions, `connect`/ack, webhooks, and reconnection, and [references/channel-outbound-and-cards.md](references/channel-outbound-and-cards.md) for `send`/`update`, `sendFile`, `ChannelSendError`, chat automations, sub-agent cards, and `cards.ts`.

## Process display (`process_display`)

A per-connection setting, `processDisplayOf` in `features.ts`: `detailed` | `brief` | `off`; stored NULL means the default by chat type (direct chats `detailed`, group chats `brief`; the web's Default option saves NULL). `brief` sends only the finished summary line, pending actions and the answer; `off` sends no progress card and keeps the pre-progress delivery exactly (streaming draft and narration messages), as the escape hatch.

## Security rules every channel extension follows

The kernel hands model-controllable text to extensions and relies on them for these (the platform-specific escaping is in the plugins repository's skill):

- **Model text must not @ everyone or anyone**: the extension escapes the platform's control sequences (`<!channel>`, `<at id=all>` and the like) in the body and in every card field.
- **Link allowlist**: only `http(s)://` (and, where the platform has it, `mailto:`) become links; a card's link buttons use only http(s) addresses.
- **Credentials stay out of logs and errors** (`last_error` included). The kernel registers deployment-level `secret()` fields and a channel connection's secret fields for redaction, but redaction is only a backstop.
- All credentials are passed in by the kernel from config, so a channel extension **doesn't need `permissions.secrets`**.

## Who manages connections (`channels.manage` / `channels.connect`)

Org admins (`channels.manage`) manage every connection of the org. Members (`channels.connect`,
workspace nav spec §4.1) list every connection, but one they did not make comes back projected by
`viewsFor` / `memberView` (no `config`, `secrets`, `webhookUrl`, `botUserId`, `tenantId`,
`guideAck`, guide state or `lastError` text, only `hasError`; `agentId` null unless they see the
agent under `visibleTo`). They connect only an agent they own (`agents.owner_account_id`), and act
only on connections whose `created_by` is theirs (`channel.not_owner`): removing one or only
disabling it (`{ status: "disabled" }`) always works; any other edit and guide-ack also need the
connection's current agent to be theirs (`channel.not_owner`) and the org switch on. They never set
`unboundPolicy`, turn webhook inbound on or leave it (`channel.admin_only_field`). The org switch
`channelsMemberConnect` (absent = on; an API token or the Platform tool may only turn it off)
refuses new member connections and those edits (`channel.member_connect_off`); existing member
connections keep running until an admin or their maker disables or removes them. The controller checks first; every
transactional write re-checks the role and the rules under the org lock (`assertCanCreate`,
`assertCanChange`), and the Platform operations call the same checks. Tests:
`packages/kernel/test/channels/member-connections.http.test.ts` (also the switch and the
members' plugin reads).
