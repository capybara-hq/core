# Reference set

The component reference set is the baseline the original UI refresh is accepted against (UI refresh spec §7.1). It
replaces the design canvas as the source: the canvas was a draft with web substitute fonts and
off-scale sizes. The component pages use the real self-hosted fonts, generated tokens and shared
fixtures, and every size is a step of `docs/design/tokens.json`.

| Path | What it is |
|---|---|
| `src/*.html` | One page per component; one `<section data-ref-block="<component>-<state>">` per state |
| `src/reference.css` | Reference-only layout and component styles, written only with `var(--cb-*)` |
| `src/fill.js` | Fills `<template data-fixture>` from `@capybara-hq/design/fixtures` and `<i data-icon>` from the icon set; `?theme=dark\|light` |
| `src/conversation.js` | The conversation-page renderers (UI refresh B), loaded before `fill.js` on the B pages, which merges them into its table |
| `<block>-<theme>.png` | One image per block and theme, rendered at device scale factor 2 |
| `index.html` | The static review page: every block, dark and light side by side, grouped by project (A: shell, list and form pages; B: conversation page), plus the tokens |

## Interactive V2 pages

For the new appearance, [design spec §9.10](../spec.md#910-v2-whole-page-acceptance) takes
precedence over the component rules above. Run `node apps/web/reference/serve.mjs` from the
repository root and open [the conversation](http://127.0.0.1:3200/pages/page-chat-running.html)
or [the phone drawer](http://127.0.0.1:3200/pages/page-chat-narrow-drawer.html?theme=light).
Every HTML file in [src/pages](src/pages) is a separate entry point with its initial state in
`data-start`. Set `?theme=light` or `?theme=dark` to override it. Reload to reset interactions.
Use a 1440 × 900 window or 390 × 844 for states beginning with `narrow`.

For the first delivery of direct chat, check the 23 `page-direct-*` states first.
The original 27 pages, including `page-chat-*`, remain the approved target for the final
experience. Where the two cover the same state, each milestone uses its own reference.

The server builds `/pages/assets.js` in memory from `PAGE_FIXTURE` in
`@capybara-hq/design/fixtures`, the design avatar presets, logo bitmap and the design package’s
pinned Lucide source. The pages load generated tokens and crop the lake originals directly
except on the direct chat pages, which use the approved WebP crops in `src/pages/lake`.
The approved system font, measurements and reference-only colors stay local to this set.
All interactions are simulated and use no account or device service.

Run `pnpm --filter @capybara-hq/web visual page-alignment` for both themes. The visual job
starts its own reference server. Set `REFERENCE_PORT` to a free port if 3200 is in use.
The test compares live parts and viewport pixels in the same browser, without stored images.
Register the real component by full id in [whole-pages.ts](../../../apps/web/src/dev/catalog/whole-pages.ts).
For example, the drawer belongs at `/dev/ui/whole/page-chat-narrow-drawer`. The route supplies the
`<main>` background (`--cb-sidebar`), a transparent `<section data-ref-block>` spanning the
viewport and the `whole-page-ready` hydration marker. Register
only the page contents. Keep them out of component state lists. Mark transparent hit extensions
with `data-hit` (§9.10). Phone comparisons use a touch context. Desktop comparisons also exercise
hover actions. React pages must show keyboard focus when reached with Tab.
After the manual reference render, the side-by-side command is
`COMPARE=page-chat-narrow-drawer pnpm --filter @capybara-hq/web compare`.
The [acceptance list](../../../apps/web/visual/page-acceptance.ts) tracks each page separately.

## Rendering

```bash
pnpm --filter @capybara-hq/web reference:render
```

This starts `apps/web/reference/serve.mjs` (127.0.0.1:3200, read-only: `src/` at `/`, the design
package's `styles/` and `fonts/` at `/design/`), runs `apps/web/reference/render.spec.ts` (fails
if a real font did not load or a block id is duplicated or malformed) and rewrites `index.html`.

The committed PNGs come only from the `reference-update` workflow (manual, `workflow_dispatch`
with the branch), which renders in `mcr.microsoft.com/playwright:v1.64.1-noble` like the visual
job and commits the result. Local renders on other systems are for looking only; don't commit them.
The first committed set (UI refresh A) was rendered before the workflow reached `main`, so it
could not be dispatched: it was rendered with `docker run --platform linux/amd64` in that same
image (Node 24, `pnpm install --frozen-lockfile`, then `reference:render` on a clean export of the
branch), which gives the same output as the workflow. Later changes use the workflow.

Pseudo-states (hover, focus) are drawn with `data-state`, never with real hover, so the images are
deterministic.

The component set renders in a 1440 window, where the mobile sizes (design spec §2.5, `MOBILE_SIZE_QUERY`)
never match. A compact block that the product draws under them carries `data-mobile-sizes`, which
puts the `touch.size` overrides of `tokens.json` on the block (`reference.css`).

## UI refresh B (conversation page)

The B pages (`template-conversation`, `title-bar`, `composer`, … `file-preview`; the list is in
`apps/web/reference/render.spec.ts`) were drawn from the canvas conversation boards with the
fixtures in `packages/design/src/fixtures/conversation.ts`, snapped to the token scales, and are
waiting for the maintainer's sign-off (UI refresh B plan, sign-off gate). Until then they are not
part of the signed set below.

## Sign-off and use

The maintainer signed the set off on 2026-10-26, with every default of the UI refresh A plan's
decision list accepted (recorded in `docs/superpowers/specs/2026-10-22-ui-refresh-design.md` §7.1)
and one fix (the table empty state has `space-8` vertical padding). From then on, changing it goes
through the design spec's §10 change process: the spec's rule, state list and size table first,
then the page here.

The implementation is accepted against it in two ways (design spec §9):

- **Measuring**: `apps/web/visual/fidelity.spec.ts` checks `/dev/ui/reference/<component>` against
  the size tables in `docs/design/spec.md` (±1px, colors equal to the token). It measures against
  the tokens, never against these PNGs.
- **Side by side**: `COMPARE=<components> pnpm --filter @capybara-hq/web compare` puts each PNG
  next to a screenshot of the `/dev/ui` block with the same id, for review by eye.
