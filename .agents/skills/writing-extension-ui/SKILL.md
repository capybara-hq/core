---
name: writing-extension-ui
description: 'Use when changing kernel or web host extension UI (ctx.ui, packages/kernel/src/ui, ExtensionSlot, /plugin-ui proxy, embed bridge, file previewers, client code L2/L3): UI_SLOTS, views vs embeds, manifest ui and permissions, UiView blocks, ToolResult.display, embed tokens, replaceable slots, client CSS, and /api/v1/client delivery.'
---

# Extension UI: the kernel and web host side

This skill covers what core owns: the web host (`ExtensionSlot` and the slots it renders, the "Extensions" menu, the `/plugin-ui` proxy and CSP, the message bridge's host side), the kernel's `ctx.ui` registry and routes, embed token issuing and `verifyEmbedToken`, view validation and `UI_LIMITS`, file previewers, and the tests on the `fake-tools-ui` and `fake-embed` extensions of `@capybara-hq/testing`. **Adding UI to a plugin** (writing views and embed pages, its tests) is in [writing-extension-ui in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-extension-ui); the rules below are the contract both sides follow.

For the extension host (manifest, permission approval, ctx, multi-replica prohibitions, dual-replica tests) see `.agents/skills/writing-extensions`, and for tools themselves see `.agents/skills/writing-tools`. The design basis is `docs/superpowers/specs/2026-10-21-chat-panel-plugin-ui-design.md`. Implementations:

- Core fakes: `fake-tools-ui` (tool `write`, conversation view `tasks`) and `fake-embed` (embeds `panel` on an org page and `panel-conv` in a conversation, static `/ui/panel.js`, token-checked routes, SSE over `ctx.bus`; `apps/web/e2e/embed-panel.spec.ts`), plus the kernel fixtures `packages/kernel/test/fixtures/plugins/ui-*` and `preview-fake`.
- Tier 1 (rendered schema view) in the official [`todo`](https://github.com/capybara-hq/plugins/tree/main/plugins/todo) plugin (capybara-hq/plugins): views `tasks-panel` / `tasks-section` / `tasks-card`; `todo__write` returns `card` and calls `invalidate` after writing.
- Tier 2 (embed) in the official [`example-board`](https://github.com/capybara-hq/plugins/tree/main/plugins/example-board) plugin: org page `board` (slot `org.page`) and conversation panel `board-conv` (slot `conversation.panel`), icon `layout-grid`, with live SSE refresh.

## References

| Reference | Read when working on |
|---|---|
| [references/slots-and-previewers.md](references/slots-and-previewers.md) | `UI_SLOTS` catalog, `slot` / `after`, dropped slots, role/scope gates, icons, `ToolResult.card`, arrangement, compact screens, conversation slots, and `file-preview@1` previewers |
| [references/views-and-display.md](references/views-and-display.md) | Tier 1 `ctx.ui` (`view`, `action`, `invalidate`, `query`), `UiView` blocks, `UI_LIMITS`, and `ToolResult.display` |
| [references/embeds.md](references/embeds.md) | Tier 2 embeds: embed tokens (`cap_emb_`, `verifyEmbedToken`), `/plugin-ui` same-origin proxy & CSP, `capybara-embed/1` `postMessage` bridge, and SSE over `ctx.bus` |
| [references/client-code.md](references/client-code.md) | Client code (L2 / L3): `component` kind & permissions, `org.page` full pages, replaceable slots, `suggestedAppearance`, `UI_PARTS` & `data-cap-state`, client CSS rules, `/api/v1/client` delivery, browser kill switch, safe mode, and `ClientHost` |

## How to choose between the two tiers

| | Tier 1: rendered schema (`kind: "view"`) | Tier 2: embed (`kind: "embed"`) |
|---|---|---|
| What the extension provides | `render()` returns a `UiView` (a list of blocks), drawn by the web app with design system components | A full page of HTML / JS served by extension routes, placed in a sandboxed iframe |
| Styles and code | The extension cannot write styles or run code | The page is responsible for itself and can use the `--cb-*` design tokens sent by the outer page |
| Interaction | Buttons and forms call back into `ctx.ui.action` | Anything (drag and drop, multi-user collaboration, complex forms) |
| Refresh | `ctx.ui.invalidate` -> the web app re-fetches the view | The extension opens its own SSE / long polling |
| Approval | Reviewed as part of the revision grant | **Blocks loading**, needs approval, a sensitive item |

**Use tier 1 whenever you can**: lists, progress, key-values, tables, simple charts, a few buttons or one form are all covered, and there is no new security surface. Only things the blocks cannot draw (kanban drag and drop, real-time multi-user editing, workflow canvases) should use an embed.

Both tiers go in the same positions: the **slots** of the catalog below. A contribution appears only in **orgs where this extension is enabled** (a `platform.page` contribution only needs the extension running); kind view also requires that the extension actually registered a render with `ctx.ui.view`.

**Roles (Ruling A38, now per slot)**: every slot has a `minRole` and a scope rule (below). `org.page` is given only to org roles **member and above**, `org.settings.section` to admin and above, `platform.page` only to super admins. A caller below the slot's role does not see the contribution in the lists, and when they fetch its view, run its actions, mint an embed token or connect to the org-level refresh stream, the answer is always 404 `ui.not_found` (the same as if it did not exist). Conversation and agent slots go to any role that can read the conversation or the agent (a guest also uses shared agents). The extension can read `role` (`owner` / `admin` / `member` / `guest`, `superAdmin` on the platform scope) in `UiRenderArgs` / `UiActionArgs` / `EmbedClaims` and can tighten further on it (for example, only member and above may change data); but it does not need to block lower roles from a slot itself, the kernel already does.

## Manifest

The examples are the official `todo` and `example-board` plugins (a contribution declares `slot`; the old `place` key is gone and fails validation):

```ts
defineExtension({
  name: "todo",
  ui: [
    { id: "tasks-panel", title, slot: "conversation.panel", kind: "view", icon: "list-checks" },
    { id: "tasks-section", title, slot: "conversation.properties.section", after: "context", kind: "view", icon: "list-checks" },
    { id: "tasks-card", title, slot: "conversation.tool-result.card", kind: "view", icon: "list-checks" },
  ],
  permissions: {
    tools: ["write"],
    ui: { views: ["tasks-panel", "tasks-section", "tasks-card"] },
  },
  // ...
});

defineExtension({
  name: "example-board",
  ui: [
    { id: "board", title: { zh: "看板", en: "Board" }, slot: "org.page", kind: "embed", path: "/ui/board" },
    { id: "board-conv", title: { zh: "看板", en: "Board" }, slot: "conversation.panel", kind: "embed", path: "/ui/board-conv" },
  ],
  permissions: {
    http: [{ method: "GET", path: "/ui/board" }, { method: "GET", path: "/ui/board-conv" }, /* data routes are also under /ui/ */],
    ui: { embeds: ["board", "board-conv"] },
  },
});
```

- A contribution `id` matches `^[a-z][a-z0-9-]{0,39}$` and is unique within the extension; both the zh and en parts of `title` must be non-empty and <= 100 characters.
- `path` is allowed only on embeds: it starts with `/ui/` and is declared as `GET <path>` with `access: "public"` in `permissions.http`. All routes an embed uses (page, scripts, data, SSE) must be under `/ui/`; the web proxy forwards only there.
- **Two-way cross-check** (`defineExtension` -> `validateUiContributions`, which the kernel also runs when loading): the id of a kind view must be listed in `permissions.ui.views`, and that of a kind embed in `permissions.ui.embeds`; conversely every id in `permissions.ui` must have a contribution of the same kind. The same id cannot be listed on both sides.
- **Approval**: the permission keys are `ui.view:<id>` and `ui.embed:<id>`.
  - `ui.view:*` is a reviewed key in the revision grant. A schema view hands the extension's existing data to design components. The revision still needs a grant under the standard review and continuity rules.
  - `ui.embed:*` blocks loading like any other newly added permission, waits for `capybara extensions approve`, and is a **sensitive item**: `capybara extensions review` / `approve` mark it with `  (sensitive)` after it, and the `ui` group on the org enablement page is highlighted. There is only one definition of sensitive (`isSensitivePermissionKey` in `permission-view.ts`).
- **Static check `perm-ui`** (`pnpm check:extension-permissions`): the id of `ctx.ui.view(id)` / `ctx.ui.action(id)` must be in `permissions.ui.views` (action is also checked against views; embeds do not go through action). Write the id as a string literal or a same-file const; dynamic values and aliasing `ctx.ui` both report "Cannot statically confirm", and for ones truly only known at runtime use the exemption `// capybara:allow-dynamic-permission <reason>`; an outright undeclared id cannot be exempted. When passing `ctx.ui` to another function, pass a wrapper (`{ invalidate: (t) => ctx.ui.invalidate(t) }`) so the check can see the usage.
- **Setup guides are not extension UI** (spec `2026-11-09-setup-guides-v2-design.md` §7, §10): a plugin's setup guide is a Markdown document the kernel renders and the web draws with the design `GuideDocument` and `CheckRow` inside `SetupGuideSection` (channel and connector pages); no slot, view or embed is involved and the plugin ships no UI code for it. Its live rows come from `ctx.setup.check` (writing-extensions), declared in `permissions.setupChecks` and checked by `perm-setup-check`, the same scan, literal-id rule and `// capybara:allow-dynamic-permission <reason>` exemption as `perm-ui`; unlike an embed, a setup check never blocks loading.

## Writing tests

- **SDK**: `validateUiView`, `validateUiContributions`, `parseEmbedChildMessage` and the navigate vectors `tools/fixtures/embed-navigate-vectors.json` are tested in `packages/plugin-sdk/test`. Plugin-side tests (view functions, a fake `ui` in a tool handler) are in the plugins repository's skill.
- **Kernel API (one in-process kernel, `startKernel` of `test/helpers/runs.ts`)**: `packages/kernel/test/ui/views.http.test.ts` (success, 502, 504, invalid view, someone else's conversation 404, not enabled 404, service token 403) and `embed.http.test.ts` (signing 401 / 403 / 404 / 400, a token calling `/api` 401, another extension's token 401, cross-org / cross-conversation isolation, 401 after disabling). The test extension `test/fixtures/plugins/ui-probe` covers the various failures, and its route `POST /invalidate` can trigger a refresh from a chosen replica.
- **Permissions**: `packages/kernel/test/ui/permissions.test.ts` (`planApprovals`, host upgrades adding views / embeds, fixtures `ui-a` -> `ui-a-view` -> `ui-a-embed`); for the CLI's `(sensitive)` marker see `apps/capybara/test/plugins.test.ts`.
- **Dual-replica**: `packages/kernel/test/ui/ui-stream.dual.test.ts`, `embed.dual.test.ts` and the acceptance test `m4-segment3.dual.test.ts`. For SSE use `openSse(url, headers)` from `test/helpers/sse.ts` to connect straight to one replica's port (`replicaOf(res)` confirms where it landed), `until(pred)` to wait for frames, and `uiFrames(messages)` to extract the data of `event: ui`. For cross-replica refresh assertions open streams on **both** replicas (which replica a tool runs on is not certain); for unsubscription assert with Redis `PUBSUB CHANNELS` that no subscription is left over.
- **Slots**: `packages/plugin-sdk/test` (catalog, `parseSlotRef`, `resolveUiSlots`), the kernel fixtures `packages/kernel/test/fixtures/plugins/ui-*` (including `ui-todo-shape` for the todo plugin's manifest shape and the dropped-slot cases), `packages/kernel/test/ui/*` (the gate per slot and scope, platform routes, arrangement), and the web's `apps/web/test/ui-slot-*.test.tsx` (render, agent, org settings, platform, arrangement) and `plugin-page-hidden.test.tsx`.
- **Web**: `apps/web/test/chat-panel.test.tsx` (tabs, failure retry, the embed tab's sandbox / init / ignoring other windows), `embed-bridge.test.tsx`, `plugin-ui-proxy.test.ts`; end-to-end `e2e/embed-panel.spec.ts` (on the fake `fake-embed`).
- **Official plugins**: a change to the contract above (blocks, limits, bridge messages, token claims) must keep `todo` and `example-board` working; run their tests in capybara-hq/plugins.
