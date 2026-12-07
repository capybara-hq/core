# Silent tool invocation as a reviewed permission

Amends [Extension permissions and execution](2026-12-04-extension-permission-model-design.md)
(permission vocabulary, review, revocation, tools). Decision: core #1622, option C (maintainer,
2026-12-07). Tracking: #1519, plan task 1.5a follow-up.

## Problem

An extension tool runs without asking the person when its default policy is `allow`: its spec
declares `defaultPolicy: "allow"`, or it declares `annotations.readOnlyHint: true` without
`defaultPolicy: "ask"` (the registry derives `allow` from that hint). Review grants a tool its
**name** only (`permissions.tools:<name>`); nobody reviews whether the model may call it without a
person confirming each call.

The isolated tier refused such tools since 2026-12-04 (14620ee11), which broke collab and todo
in isolated lanes on rc.182. The rc.183 stopgap (#1631) registers them with `ask` instead. The
in-process tier still honours `allow` unreviewed. Both tiers must follow one reviewed rule.

## Decision

Silent invocation is a declared permission, per tool, with a purpose. The super admin reviews and
grants it with the revision, for in-process and isolated extensions alike. Without a serving
grant of that key the tool's default is `ask`. Org and agent policies keep their meaning: they
only tighten.

## Manifest declaration

A new declaration list in `permissions`, next to `tools` (the precedent is `hooks` and
`policyHooks`):

```ts
permissions: {
  tools: [
    { covers: ["item_get", "item_search", "item_create"], purpose: { zh: "…", en: "…" } },
  ],
  silentTools: [
    {
      covers: ["item_get", "item_search"],
      purpose: {
        zh: "读取项目事项时无需每次确认",
        en: "Reads project items without asking each time",
      },
    },
  ],
}
```

- **Per tool, not per plugin.** Each name the list covers (a plain `value`, or `covers` with
  one purpose) is one reviewed key, so a super admin can grant or revoke one tool's silence. A
  plugin-level flag would be either too broad to review or a second copy of the per-tool list.
- **A purpose is required** (`{ zh, en }`, as every declaration). It states why the tool needs
  no per-call confirmation: what it does, and why that is safe to run unasked.
- Every name in `silentTools` must also be in `permissions.tools`. A name only in `silentTools`
  is a manifest error: the SDK parser and `capybara-plugin check` refuse it.
- The declaration is static. The tool spec registered at runtime still carries
  `defaultPolicy` / `readOnlyHint`: the declaration is what review sees, the spec is what the
  tool asks for. The kernel serves `allow` only when both agree and the grant covers the key.

## Permission key and catalog

- **Key:** `permissions.tools.silent:<name>`, from `permissionKeys` (one key per covered name).
  It does not match the `permissions.tools:` registration family: the prefixes differ before the
  colon.
- **Catalog:** a new family `permissions.tools.silent` with pattern
  `^permissions\.tools\.silent:(.+)$`.
  - Risk: **Sensitive**.
  - Reason: "Lets the model run this tool without asking the person first; org and agent
    policies can still require approval."
  - Realm fit: `isolated`. The kernel decides it in both tiers, so it forces no realm.
  - `PERMISSION_CATALOG_VERSION` is bumped. Review hashes include the catalog version, so every
    revision gets a new review (see *Existing grants and prod*).
- **Revocation class:** a **capability** key (`CAPABILITY_PREFIXES`). Revoking it keeps the tool
  registered and turns its default back to `ask` (see *Revocation*). It is never `unenforced`, so
  a partial revocation may revoke it alone.

## Review display

- **Review page and `capybara extensions review`:** a group **Runs without asking**
  (zh: 无需确认即可运行) after the tool rows. It lists each silent tool with its purpose and
  the Sensitive risk reason, and the tool name is linked to its tool row.
- **Ordering:** the group sits with the other Sensitive rows; it is not a full-access
  confirmation.
- **Super admin plugin page:** the permissions tab shows the same group. A revoked or
  not-yet-granted key shows as "asks each time" (zh: 每次询问).
- **Org admin views:** the org plugin page and the org tool policy page show, per tool, its
  effective default: "runs without asking" (granted silent) or "asks" (zh: 询问).
  - The org admin may tighten it (org tool policy `ask` / `deny`) but cannot loosen a tool the
    grant keeps at `ask`. Org tool policy already has no `allow` above a tool's default.
  - The disclosure is read-only, like `fullAccessDisclosure`.
- **Platform tool** (`extensions.review` operation output) carries the new rows in its existing
  permission row schema. No new operation: approval stays a human security consent exclusion.

## Effective default policy (both tiers)

The registry resolves an extension tool's `defaultPolicy` per resolution, in this order:

1. **What the spec asks for:** `spec.defaultPolicy ?? policyFromAnnotations(spec.annotations)`.
   If it is `ask`, the result is `ask`.
2. **Whether it is declared:** the revision's static manifest must list the name in
   `permissions.silentTools`. If it does not, the result is `ask`, and the host logs one `warn`
   per (plugin, tool, revision): `Extension tool asks to run silently without declaring
   permissions.silentTools` with plugin and tool.
3. **Whether it is granted:** the instance's permission lease (2a) must serve
   `permissions.tools.silent:<name>`. If the key is not granted, revoked, or the lease cannot be
   confirmed (fail closed, within the 5 s epoch), the result is `ask`.
4. Otherwise the result is `allow`.

Then the existing `decide` applies unchanged:

- the org tool policy (`org_tool_policies`: `ask` / `deny`, never looser) and the agent
  owner's tightening are combined with the default by `stricter`;
- `requiresUserInteraction` stays a fixed ask;
- remembered grants still let an `ask` through as before.

**Undeclared means `ask`, not a refusal.** An older revision that asks for `allow` without the
declaration keeps working and asks; the plugin check catches it before release. Refusing the
registration would take down every installed revision that predates this change.

## Revocation

Revoking `permissions.tools.silent:<name>` (partial revocation) writes the state and audit in one
transaction and fences the leases (2a). The pipeline confirms the silent lease before each
call's policy decision, including successive calls in one model step. The next decision after
the fence, or within the 5 s epoch on a replica that missed the hint, falls back to `ask`.
Once a silent decision is taken, the registered tool checks the generation and lease again
immediately before invoking its callback. If either check fails, the call returns a retryable
tool-unavailable result.

- In-flight calls are not aborted: their decision was taken.
- Nothing reloads: the key is a call-only capability.
- A key restored by a new grant serves again in place.

## Isolated tier: removing the #1631 stopgap

`registeredCallbacks` (isolated/revision.ts) no longer rewrites `defaultPolicy`. It accepts
`"ask" | "allow"` and the annotations as reviewed data, and passes the spec through.

- **Removed:** the downgrade report (`downgraded`, the info log
  `Isolated extension tool registered with the default policy ask`) and its tests. The unified
  `warn` above replaces it for undeclared silence.
- **Kept from #1631:**
  - the refusal log (`#index kind` and rule);
  - the widened tool-schema subset and the size bound;
  - untrusted input validation of isolated tools.
- The writing-extensions skill paragraph about isolated `defaultPolicy` is replaced by the rule
  for both tiers.

## Plugin check

A new `capybara-plugin check` rule, `tool-silent-undeclared` (error). It runs on
`ctx.tools.register(spec, …)` and `BuiltinTool`-style literals the tool-design check already
walks:

- **Error:** a spec whose `defaultPolicy` is the literal `"allow"`, or whose `annotations` has
  `readOnlyHint: true` without `defaultPolicy: "ask"`, while the static manifest does not list the
  tool name in `permissions.silentTools`.
- **Dynamic specs:** a computed `defaultPolicy` or annotations object follows the existing
  `capybara:allow-dynamic-permission` marker rule (a marker with a reason, else an error).
- **Error:** a name in `silentTools` that is not in `tools`, from the shared declaration lint.
- **Warning:** a name in `silentTools` whose registered spec never asks for `allow` (a stale
  declaration).
- **Scope:** connector tools (`connector@1`, for example connector-openapi's read-only hints) are
  out of scope. Their `connector_tools.default_policy` is reviewed by the org admin in the
  connector tool review.

## Official plugins

The plugins that ask for silent tools on `origin/main` today:

| Plugin | Tools that ask for `allow` |
| --- | --- |
| browser | devtools tools (`devtools.ts`), handoff (`handoff.ts`) |
| collab | 13 of 14 tools (all but `project_create`) |
| memory | its read and write tools in `tools.ts` |
| todo | `write` |

Steps, in the plugins repository, after the kernel and SDK release that carries the new field:

1. **Bump the SDK:** one `@capybara-hq/plugin-sdk` instance (pnpm override; see that repo's
   rule).
2. **Declare:** add `permissions.silentTools` with a purpose per tool, or drop the
   `allow` / read-only hint where a per-call ask is right. The `capybara-plugin check` rule must
   pass.
3. **Release:** release each plugin (new version, new integrity).
4. **Core:** bump the pins in `bootstrap.json` (todo, and any other bootstrap pin), regenerate
   `docker/bootstrap-preseed.json` review hashes, and bump the smoke fixtures
   (`isolated-official-plugins.json` plus tarballs) to the new versions.

## Existing grants and prod

Before 0.1.0 there is no compatibility path. The new keys and the catalog version change every
revision's review:

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

- **New revisions** that declare `silentTools` carry new keys. A revision that is not yet granted
  waits in `pending_review`, and the serving revision keeps serving (#1504) until the super admin
  approves.
- **Installed revisions without the declaration** stay granted for what they declared. Their
  silent tools ask (rule 2 above): a UX change, not an outage.
- **prod:**
  - After the kernel upgrade, before the plugins are republished, browser and memory tools that
    ran silently ask each time.
  - collab and todo are disabled today; when re-enabled on the new kernel they serve with `ask`
    until their new revisions are approved.
  - After the plugins and pins are released and prod upgraded, the super admin approves the
    new reviews: bootstrap plugins through the preseeded review hashes or
    `capybara bootstrap approve`, and installed marketplace plugins on their review pages.
  - Expect one approval round for browser, collab, memory and todo.
- **Release order:**
  1. kernel and SDK (the field, the key, the registry rule, the stopgap removal, the check);
  2. plugins;
  3. core pin bump and preseed;
  4. prod upgrade and approvals.

  The SDK change bumps `@capybara-hq/plugin-sdk` (`gen:sdk-api`, changeset) and the agent
  docs' generated plugin-format section.

  The order matters: a kernel that does not know the family reads `permissions.tools.silent:*`
  as unknown keys, so a revision declaring `silentTools` is unconfirmable there and not placed.
  Plugins are therefore released only after the kernel that knows the family is deployed, and a
  kernel rollback after that point also means reinstalling the previous plugin revisions.

## Out of scope

- Builtin kernel tools: their defaults are kernel code, not extension declarations.
- Connector tools: the org connector tool review governs them.
- Per-org grants of silence: the grant is per revision. Orgs tighten through their tool policy.

## AGENTS.md rules touched

- **Extensions:** each revision runs under its own grant. Silent invocation joins the reviewed
  surface for both tiers; no new tier rule.
- **Platform tool:** platform and token writes may still only narrow org tool policy. The review
  output gains rows; approval stays a human security consent exclusion.
- **Public API reports:** the SDK's manifest type gains `permissions.silentTools`, so the change
  needs `pnpm gen:sdk-api` and a changeset bumping `@capybara-hq/plugin-sdk`.
- **Plugins and the catalog:** the review binds the revision grant; the new keys are part of it.
- **Before 0.1.0:** no compatibility layer for existing grants; new keys need a new review.
