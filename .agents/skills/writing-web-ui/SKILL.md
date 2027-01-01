---
name: writing-web-ui
description: 'Use when adding or changing UI under apps/web or packages/design: page templates, design components, TanStack Query cache (defineQuery, usePageQuery, useAppMutation), ListPage/FormPage skeletons, check:web-ui forbidden rules, client extensions (ClientHost, ReplaceableSlot), adding components or templates, and /dev/ui visual tests.'
---

# Writing UI

Spec: `docs/design/spec.md` (the only spec). Implementation: `packages/design` (`@capybara-hq/design`); `apps/web` only consumes it.
The visual source is the **reference set** in `docs/design/reference/` (one PNG per component state, dark and light, drawn in `docs/design/reference/src/` from `docs/design/tokens.json`, the real fonts and `@capybara-hq/design/fixtures`; signed off 2026-10-26). New work is accepted against it (spec §9). The `/dev/ui` catalog and the committed screenshot baselines (`apps/web/visual/`) then guard against breakage.

Tokens: `docs/design/tokens.json` is the source; `pnpm gen:tokens` writes `tokens.css` / `tokens.ts` (never edit them), `pnpm check:tokens` checks them. Sizes are steps of the spec §2.5 scales; a container picks the density step (`density="dense" | "default" | "prominent"`, or `DensityContext`), pages never pick sizes.

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Web UI:** page = template + design components; apps/web writes no styles; every read is a
  TanStack Query `defineQuery`, every write `useAppMutation`; thin server `page.tsx` + client
  `view.tsx`; pages never read the size class (`web-ui-size-branch`); a structure that differs per
  class lives in a design template or component through `ClassForms`; one box is enough: never a
  box inside a box (`web-ui-box-in-box` and the jsdom guard `findNestedBoxes`, both in
  [tools/checks/README.md](../../../tools/checks/README.md)); a page or tab draws one section kind,
  never a `ContentSection` among `FormSection`s (jsdom guard `findMixedSections`); form sections stand in two columns only
  when the page has three or more, which the template decides from its count (no page prop;
  sections are siblings, `assertSectionGroups` throws in dev and tests otherwise)
  (`pnpm check:web-ui`); a DataTable that reads more than one page passes `paging` (Pagination
  from 600 up, infinite scroll below), never load-more, and its page and filters live in the URL;
  object lists and feeds keep load-more (`web-ui-load-more`, `web-ui-table-load-more`); inbox,
  request and capability queries also refresh from the account invalidation stream
  (`useInvalidationStream`, one per browser per org); they stay `live` as the fallback; the new
  conversation is the workspace home at `/` (the setup layout while the org is not ready; `/chat`
  redirects there permanently with its query, maintainer decision 2026-11-07), a conversation is
  `/chat/<id>`. Members read scoped packages and extensions under `/plugins/**` and file preview
  settings at `/capabilities/file-previews`. Org admins manage them. Apply matching role gates in
  the view and prefetch. Members can read those pages on touch. Org admins manage them on desktop.
  Extension pages hold run state and config. Plugin pages hold packages, permissions, versions and
  scope. Platform admin views under `/admin/**` require the super admin role in both layers.
- **Mobile and shells:** layout follows size classes by window width only (compact < 600, medium
  600–840, expanded ≥ 841), adapted in design templates and the shell, never in pages
  (`design-breakpoint`); control sizes follow the pointer independently of width. Use larger targets
  on a touch device at any width (one `MOBILE_SIZE_QUERY` in the design tokens, no separate mobile
  components); a control with text pads wider than it is tall; native shells are detected only
  through `window.capybaraShell` capabilities, never the user agent (`web-shell-access`);
  dangerous shell capabilities are confirmed by the shell in UI the page cannot draw or click
  (desktop: a shell-owned window); pages never call `useNative()`; overlays are design
  primitives (`web-ui-overlay-primitive`).
  [mobile layout](../../../docs/superpowers/specs/2026-11-19-mobile-layout-design.md)

## References

| Reference | Read when working on |
|---|---|
| [references/templates.md](references/templates.md) | Choosing a page template (spec §5), web order contexts and frames, admin/eval/catalog templates, the conversation page, and setup guides |
| [references/query-cache.md](references/query-cache.md) | Thin `page.tsx` + client `view.tsx`, TanStack Query keys, freshness classes, `defineQuery`, route-table prefetch, `usePageQuery`, `useWorkspace` / `useAdmin`, `useAppMutation`, and cache test helpers |
| [references/skeletons-and-components.md](references/skeletons-and-components.md) | `ListPage` + `DataTable` and `FormPage` + `FormSection` + `ActionRow` skeletons, shared `ConfigForm` for extension config, and the 5-step flow for adding a component or template |
| [references/forbidden-rules.md](references/forbidden-rules.md) | Exact rules enforced by `pnpm check:web-ui` (styles, tokens, low-level UI packages, box-in-box, size classes, overlays, pagination) |
| [references/client-extensions.md](references/client-extensions.md) | Web host for client extensions (`apps/web/src/components/client-ext/`): `ClientHost`, `ReplaceableSlot`, `data-cap-part` literal rule, CSS layers, CSP nonce, and safe mode |

## Core rules

**Page = template + design components.** `apps/web` writes no styles: no `className`, `style`, `.css` or color literals; lay out with `Stack` / `Grid` / `Card` / `Text`, and colors come only from design tokens. When a component is missing, add it to the design package first (see "Adding a component or template" below); don't improvise one in a page.

**Type, figures and details** (spec §2.2, §6.5, §6.17, §6.18). A sentence is prose: `Text variant="prose"` for hints, notes, descriptions and dialog bodies (field help, object descriptions, callouts and empty states already are); mono stays for ids, paths, numbers, versions and dates. A date is `<DateTime value={iso} />` (`YYYY-MM-DD HH:mm`, the relative age on hover) or `formatDateTime(iso, form, useTimeZone())` inside a string; never `toLocaleString`. Anything that reads the clock or the zone in render takes `useNow()` / `useTimeZone()` (`formatRelative(iso, locale, useNow())`, `untitledLabel(d, locale, useTimeZone())`, a running time `useNow(1000)`), never `Date.now()` / `new Date()`: they hydrate with the server render's clock (`DesignProvider` `clock`, set by the root layout) and switch to the browser's after, so a server-rendered time never fails hydration. A version is `versionLabel(v)` ("v0.1.0"), but request bodies keep the bare version. An `ObjectRow` mark is `{ text: <display name> }` (drawn as its upper-cased initial), never an icon for an object; a thing a plugin brings (a channel, an extension, a model provider) adds its plugin's icon, `image: <kernel icon URL>` (`mark.image`, `ObjectCard avatar={{ image }}`, `CellTitle image`, `ItemList` row `mark`, `Sheet mark`, `ObjectMark`), which falls back to the initial (spec §6.17, maintainer decision 2026-11-08). Plain metadata (visibility) is meta or muted text, never a badge; internal ids such as model purpose ids are never shown. `EmptyState` has three styles, chosen by the space it fills (spec §6.18 "Where"): `page` (the capybara) for a page or settings content area with nothing to show, `panel` (a small capybara, centered) for an empty region inside a box (a card, a form card, a Sheet, a Dialog, a right panel, a properties section; an `ItemList`'s `empty` draws it), `compact` (words only) only for the DataTable's one-line area. Never a bare `Text` sentence as an empty state.

**People are drawn as people** (account profile spec §5.5, §7). A person is never bare name text or a raw account id: use `Person` (`components/Person.tsx`: a `PersonRef` or null → 已离开的成员 / Former member, the viewer → 你 / You) or design `PersonName` (16 in lines, cells and options; 24 in rows that lead with the person), whose avatar is a circle; agents keep the square `Avatar`. Id-only surfaces read the person from their own response (`decidedByPerson`, `people`, …), not the members list, so guests and super admins outside the org see them too.

**One box is enough** (spec §1 principle 7, §2.5; acceptance item AB). Inside a box (a `Card`, a
`FormSection`'s card, a `Sheet`, a `Dialog`, an `InlineCard`, a `PropertySection`) group with
headings, hairlines and space, never a second `Card`, `FormSection`, `ObjectList` or `StatCards`:

| Inside a box you want | Use |
|---|---|
| A list of things, each with lines or fields (quick actions, inline sub-agents, permission groups) | `<FormSection flush>` + `<ItemList label inset="flush">` of `<ItemListItem title code? marks? actions? meta?>{fields}</ItemListItem>` (`inset="card"`, the default, inside a padded box) |
| The providers of a capability (models, web tools, channels, devices, context, file previews) | `<FormSection flush>` + `<ProviderList label rows empty?>`: one line per provider (mark, name, meta facts, a state word only when the switch cannot say it, at most two actions, the switch), compact folds the actions into a menu; loading is `FormSection loading={{ providers: n }}` (spec §6.33a) |
| A nested group of fields (a config object, an advanced group) | `<Subsection title description?>` (h3, help, fields under the 1px guide) |
| Several tables in one card | `<FormSection flush>` + one `<Subsection variant="flush" title>` per table, each holding a `DataTable` (unframed by itself) |
| A list beside the open item's fields | `<Grid columns="list-detail" divided>`, the open item's name as `<Text variant="h3">` over its fields, no Card |
| A notice about the section | the `Callout` above the section card; a `Callout` inside a box (a Dialog, a Sheet, a panel shared by a page and a Sheet) draws the warn / fail line with its icon by itself |
| A choice of sources in a Dialog | `RadioGroup variant="card"` and the one `FilePicker` straight in the body, no Card |

`DataTable`, `CodeBlock`, `EmbedFrame`, `Repeater` and `Callout` draw their unboxed form inside a
box by themselves (unframed, borderless, divided rows, a warn / fail line); don't pass `framed`
there. Option cards, form
controls, the FilePicker in a Dialog and a `RightPanel` are the exceptions. `pnpm check:web-ui`
(`web-ui-box-in-box`) enforces it on apps/web's JSX (components, consts, helpers, hook render
functions and slot props are followed; `BOX_PENDING` in `tools/checks/src/box-in-box.ts` is empty
and new code adds no entry); `findNestedBoxes` (`@capybara-hq/design/reference`) checks the
rendered DOM in tests.

**One section kind** (spec §5.2, maintainer decision 2026-12-05): a page, or the tab's panel on
show, draws `FormSection`s or `ContentSection`s, never both. Facts on a page of FormSections are a
`FormSection` with a KeyValue (`ExtensionDetailsFacts`); a list of rows inside a padded section is
an `ItemList` (replicas, UI left out, client code files and reports), and a table needs a `flush`
section of its own (各组织的同步). `findMixedSections` (same module) checks it in the tab tests.

**Columns by count** (spec §5.3, maintainer decision 2026-11-23): one or two `FormSection`s in a
page (or the tab's panel) stack, head above card; three or more stand in the 240 title column
beside the cards. The template counts (a CSS `:has()` rule on sibling sections), never the page:
`FormSection` takes only `layout="stacked"` (an editor in a page of many), no columns option.
Render a page's sections as siblings (a fragment or one wrapper); three or more split across
wrappers throw in development and tests (`assertSectionGroups` in the template frame). A loading
page passes the loaded page's section list, so the count and the layout do not change on load.
A SettingsPage is always stacked. Tests read the layout with `formSectionLayout(template)`.

**API types are checked against the kernel.** The types in `apps/web/src/lib/*.ts` are written by
hand (the web never imports the kernel), and `pnpm check:web-api-parity` compares each
`apiFetch<T>(path, init)` with the kernel route it reaches: a field the route does not return, a
type it does not match, an enum value on one side only, a body field the route refuses. Type the
call with what that route answers (a shared type's route-only field is optional; a response that
differs per route gets its own `Pick` / `Omit`), call through `apiFetch` with a path built from
constants and one-expression helpers so the check can resolve it, and tag a field the web fills
itself `/** @clientOnly … */`. Details: [tools/checks/README.md](../../../tools/checks/README.md).

**Icons are components.** Use `<Icon name="search" size={14} />` (or an `IconButton` with an `Icon` and an `aria-label`) from `@capybara-hq/design`; never a character as an icon (`▾ ✓ ✕ ⋯ ⠿ ▤ ●`…; rule `design-char-icon`) and never an icon library in `apps/web`. A missing icon is added to `packages/design/scripts/gen-icons.mjs` (`pnpm --filter @capybara-hq/design gen:icons`).

## How to run

```bash
pnpm vitest run --project design          # component tests of the design package
pnpm check:web-ui                         # UI rule check (already part of pnpm check)
pnpm --filter @capybara-hq/web dev        # development; /dev/ui is the component catalog page
CAPYBARA_DEV_UI=1 pnpm --filter @capybara-hq/web start   # enable /dev/ui in a production build (off by default)
pnpm --filter @capybara-hq/web visual     # screenshot regression (runs next build + start itself; local darwin differs from the baselines, for comparison only)
pnpm --filter @capybara-hq/web visual fidelity      # measuring + state coverage against the spec size tables
COMPARE=button,table pnpm --filter @capybara-hq/web compare   # side-by-side page in apps/web/compare-out/
pnpm --filter @capybara-hq/web reference:render     # render the reference set PNGs locally (look only; CI commits them)
pnpm --filter @capybara-hq/web e2e        # real-stack e2e (Testcontainers, needs Docker)
                                          # on a production build (next build each run);
                                          # CAPYBARA_E2E_WEB_BUILD=reuse keeps an existing
                                          # build, CAPYBARA_E2E_WEB=dev runs next dev
```

Visual specs import `test` from `apps/web/visual/test.ts` (lint enforces it): it loads every page on
2026-12-31, the fixtures' year, so baselines do not change with the calendar.

The `design` and `web` vitest projects run in the `vmForks` pool (part of `pnpm verify --fast`):
`window` is jsdom's real global, so `window.location` and `window.top` cannot be stubbed or spied.
A test that needs another URL or a frame uses `withPageUrl` / `insideFrame` from
`apps/web/test/support/page.ts` (design: `packages/design/test/support/page.ts`). Time-driven
behaviour (polls, throttles) runs on fake timers, never on real sleeps.

Before changing `apps/web`, read `node_modules/next/dist/docs` (see `apps/web/AGENTS.md`; Next 16 has breaking changes).
