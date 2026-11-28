# Start a conversation with library files implementation plan

Spec: [Start a conversation with library files](../specs/2026-11-29-new-conversation-library-files-design.md).
The web app uses its current file details query, attachment strip, and first-message API.

## Review focus

- A file with no source conversation still offers the action for its own ID.
- A denied ID alongside a valid ID cannot contribute a draft file or block sending permanently.
- A slow response from a former URL cannot change the current draft.
- The same ID selected with `@` remains an inline token and counts only once.
- A removed seed stays removed when a failed first message remounts the composer. A new URL seed
  received while sending goes into the restored editable draft.

### Task 1: Link and seed ready drafts

- [x] Add regression coverage to `apps/web/test/files-page.test.tsx` and
  `apps/web/test/new-conversation-page.test.tsx` for the detail menu link, route seeds, scoped
  reads, and reference-only sends. Observe the tests fail with the feature absent.
- [x] Add `libraryDraftFileIds(values: string | string[] | undefined): string[]` and
  `fileConversationPath(fileId: string): string` in `apps/web/src/lib/routes.ts`. Pass the parsed
  IDs through the home page and prefetch their existing detail queries on a document load of
  a ready workspace.
- [x] Add localized detail menu copy and link in the Files page. Use the same detail action for
  uploads and delivered or generated files.
- [x] Observe the current file detail queries from the new conversation, hold send until the seed
  settles, then call `ComposerControl.addLibraryFiles(files)` once per active batch. Share the
  current attachment cap with inline file tokens. Keep regular picker behavior, promoting a
  strip reference to the inline token if a person picks the same file.
- [x] Verify the changed web tests and existing composer menus tests, check the diff, add a
  capybara patch changeset, and commit the verified change for independent review.
