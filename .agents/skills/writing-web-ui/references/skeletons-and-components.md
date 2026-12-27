# writing-web-ui: Skeleton Examples, Config Forms, and Adding Components

Part of [SKILL.md](../SKILL.md).

## Skeleton examples

List (`apps/web/src/app/(app)/agents/page.tsx` + `view.tsx` are a real example; the page, the gate
and the reads are shown under "Pages and the query cache" above):

```tsx
// view.tsx
"use client";

import { ListPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";

function Agents({ orgId }: { orgId: string }) {
  const scope = usePagePath("org");
  const t = useTranslations("agents");
  const list = usePageQuery(agentsQuery(orgId));
  const header = {
    path: [...scope, { label: "agents" }],
    title: t("title"),
    actions: [{ label: t("new"), variant: "primary" as const, href: "/agents/new" }],
  };
  if (list.kind === "notFound") return <NotFound />;
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  if (list.kind === "loading") return <ListPage header={header} variant="objects" loading />;
  const agents = list.data.agents;
  return (
    <ListPage
      header={header}
      variant="objects"
      listLabel={t("title")}
      {...(agents.length === 0 ? { empty: { text: t("empty") } } : {})}
    >
      {agents.map((a) => (
        <AgentRow key={a.id} agent={a} />
      ))}
    </ListPage>
  );
}
```

Form (real examples: `agents/new/page.tsx`, `components/AgentForm.tsx`):

```tsx
import { Field, FormPage, FormSection, Input, Select } from "@capybara-hq/design";

<FormPage
  header={{
    path: [...scope, { label: "agents", href: "/agents" }, { label: "new" }], // scope = usePagePath("org")
    title: t("agents.form.title"),
  }}
  actionRow={{
    unsaved: dirtyCount,
    errors: errorCount,
    cancel: { label: t("common.cancel"), onSelect: back },
    primary: { label: t("agents.form.submit"), onSelect: submit, loading: pending, disabled: !canSubmit },
  }}
>
  <FormSection id="basic" title={t("agents.form.basic")} description={t("agents.form.basicHint")}>
    <Field label={t("agents.form.nameLabel")} required error={nameError}>
      <Input value={name} onChange={(e) => setName(e.target.value)} />
    </Field>
  </FormSection>
</FormPage>
```

`PageHeaderProps`: `{ path, title, description?, count?, status?, metrics?, actions?, tabs?, activeTab?, search? }` (`path` is required: `usePagePath("org" | "home" | "admin", ...segments)` from `components/shell/path.ts` gives the scope, then add the page and object segments; metrics become StatCards, drawn by the template; `tabs` with counts and the `search` field form the head's last row). Forms have no anchor navigation; the error count lives in the ActionRow. `ActionRowProps`: `{ unsaved?, errors?, cancel?, secondary?, primary }` (`unsaved: 0` reads "No unsaved changes"); button spec `{ label, onSelect, shortcut?, loading?, disabled? }`. For the exact props of the controls in the examples, `packages/design/src/controls` and `/dev/ui` are authoritative (`Field` passes the aria associations for label, help and error to its child control). There is no status bar (removed 2026-11-28, layered shell spec `docs/superpowers/specs/2026-11-28-layered-shell-design.md`): a page shows its status in the head's `count` / `status`. **The paper:** from 600 up the shell is a ground (sidebar, gutters) with the page lying on it as paper (inset `space.2`, `radius.md`, no border, no shadow, content pad `space.6`); a page never draws that box or a frame of its own around the whole page (one box is enough). **The path rule:** `path` stays required, but from 600 up the head draws no path row for a path of two segments or fewer (the title row carries the drag filler); only pages three segments deep show it. Use `useToast()` for toasts; in-app links go through the `DesignProvider` `link` (apps/web already passes next-intl's `Link`).

UI text goes through next-intl (`apps/web/messages/{zh,en}.json`); text inside design goes through design's own i18n. A message names the product with `{product}`, never the literal "Capybara" (`i18n-product-name`): `i18n/request.ts` fills it with `platform.name` from the public meta (the built-in name when unset or unreadable), so call sites pass nothing; a component that needs the name itself uses `useProductName()` (`lib/product-name.ts`). Program, package and format names (`capybara-device`, `.capybara-plugin`) stay as written.

## Extension config forms

Every extension config form (deployment config, org extension settings, channel connections, the
catalog install wizard, the plugin upgrade dialog) is drawn by one renderer, the config-form module
`apps/web/src/components/config-form` (`ConfigForm.tsx` draws a JSON Schema with its `x-ui` hints;
`model.ts` builds the field tree and reads a draft back; `deployment.ts`, `org.ts` and
`channel.ts` adapt each API's view and save body). Don't write another schema form. It is built
only from design pieces: `Repeater` (arrays of objects: item titles, presets, move / remove /
undo; inside the form card its items are divided rows by themselves), `Subsection` (a nested
object: its title as an h3, its help, its fields under the guide; never a `Card`), `FieldRow` /
`FieldRowGroup` (compact rows, e.g. an endpoint's models), `KeyValueEditor` (records,
`maskValues` for secret records). A missing piece is added to `packages/design` through
the steps below, never styled in `apps/web`.

## Adding a component or template

In order, don't skip steps (spec §10):

1. **Change the spec**: `docs/design/spec.md` (components in §6, templates in §5, tokens in §2), with the component's **state list** and **size table** in the spec §9.2 format (`<!-- states: x -->`, `<!-- size-table: x -->`; values are `tokens.json` paths); new tokens go into `docs/design/tokens.json` (then `pnpm gen:tokens`). Add a **reference block** per state to `docs/design/reference/src/` (`data-ref-block="<component>-<state>"`). Get the spec diff reviewed.
2. **Implement**: `packages/design/src/…`, exported from `src/index.ts` (or the `index.ts` of the matching subdirectory); write styles in `src/styles/*.css` with tokens for colors; add tests (`packages/design/test/`, jsdom) covering states, keyboard and aria. A new template must also be added to `PAGE_TEMPLATES` in `src/templates/names.ts` and `WEB_UI_TEMPLATES` in `tools/checks/src/web-ui.ts` (a test keeps the two consistent).
3. **Catalog page**: in `apps/web/src/dev/catalog`, add all states of the component / the full page of the template (fixed fake data from `@capybara-hq/design/fixtures`, light and dark), and a `RefBlock` per listed state with the **same id** as the reference block under `/dev/ui/reference/<component>`. Give the component's elements the `data-part` names the size table uses.
4. **Accept it**: `COMPARE=<component> pnpm --filter @capybara-hq/web compare` builds the reference | implementation side-by-side page (`apps/web/compare-out/index.html`, with `<id>-<theme>.ref.png` / `.impl.png` pairs). The pairs are then judged by a **blind image-reviewing subagent**, dispatched by the controller (the coordinating agent, not the implementer, who knows what changed): it gets only the PNG paths and the instruction "List every difference between each reference (left) and implementation (right) by severity: severe = different structure or layout, missing state, wrong color; moderate = size or spacing off; minor = rendering details. Cite the block id.", never a description of the change. Render the compare in the same Linux Playwright image as the references (`mcr.microsoft.com/playwright:v1.64.1-noble`, against a local `next start`): macOS glyph advances and anti-aliasing differ from Linux, so a macOS compare shows narrow mono text and CJK punctuation that are not real differences. Fix every severe and moderate difference and repeat; list the minor ones in the report. Then add the component to `ACCEPTED` in `apps/web/visual/accepted.ts` so `fidelity.spec.ts` measures it against the size table and checks state coverage (its completeness case fails while a component with a state list in the spec is not in `ACCEPTED`). A difference that is right in the implementation and wrong in the reference goes through the spec §10 change process, never a quiet mismatch.
5. **Update the screenshot baselines**: committed baselines contain only the Linux version, so trigger the GitHub Actions `visual-update` workflow on the PR branch (`workflow_dispatch`, with the branch name as the `branch` input); it generates and commits them inside the pinned Playwright Docker image. The PR attaches the diff images and merges after confirmation. Local darwin screenshots (`*-darwin.png`) are gitignored and only for local comparison; don't commit them.
