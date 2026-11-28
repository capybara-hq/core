# Organization file library storage usage plan

The [design](../specs/2026-11-29-org-file-usage-design.md) defines the scope of issue #1005.

## Review focus

- Equal-size blobs and duplicate references must produce different contributions.
- Retained deleted files and revoked shares still count. Blobs with no reference do not.
- Blob ownership and reference ownership each constrain the total.
- An org admin service token and an ordinary member cannot read the aggregate.
- The web line handles an empty library and stays visible after a settings save.

## Kernel settings read

- Add regressions in `packages/kernel/test/platform/ops-channels-settings.test.ts` through the
  settings endpoint and its mirrored Platform operation. Cover zero, multiple accounts, file and
  share overlap, same-size distinct blobs, retained references, non-ready blobs, unreferenced
  blobs, another org, member and service-token access. Run the file before implementation.
- Add `OrgSettingsService.view(orgId: string, role: OrgRole | null): Promise<OrgSettingsResponse>`
  in `packages/kernel/src/orgs/settings.service.ts`. Return the existing response with optional
  `fileLibraryBytes: number` for the `org.update` role threshold. Sum each ready org blob that
  matches either a same-org file reference or a same-org share reference. Share the existing
  blob sweep predicate through `packages/kernel/src/files/blob-references.ts`. An empty sum
  produces zero. Re-run the blob sweep tests to verify that extraction.
- Use the view from `packages/kernel/src/orgs/settings.controller.ts`, passing the role only for
  a user principal. Use the view from `packages/kernel/src/platform/ops/org-settings.ops.ts`,
  with the trigger account's org role from the existing membership helper. Update the operation
  description and run the integration file.

## Web storage line

- Add regressions in `apps/web/test/org-settings.test.tsx` for an admin's formatted storage,
  member visibility, zero bytes and a settings save. Run the file before implementation.
- Add the optional response field in `apps/web/src/lib/org-settings.ts`. Render one read-only
  design section in the existing organization settings view when the caller can manage settings
  and the amount is present. Format bytes using the design helper and add the English and Chinese
  labels. Use the existing settings query and cache merge.
- Run the web regression, Platform parity check and repository verification. Add a kernel and web
  changeset and commit.
