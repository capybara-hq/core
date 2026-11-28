# Start a conversation with library files

Issue [#1004](https://github.com/capybara-hq/core/issues/1004) completes the Files detail actions in
the [file library design](2026-11-27-file-library-design.md). “Use in a new conversation”
(在新对话中使用) opens `/?files=<id>` for the selected version. The detail menu uses a link so it
works as a navigation action in every size class.

The home route accepts comma-separated or repeated `files` values. It trims empty values, keeps
unique IDs in URL order, and bounds the input to the library API's 100-character IDs and the
kernel's maximum of 100 attachments per message. The existing org-scoped file detail query resolves
the URLs with the current person's credentials. The kernel owns the authorization check. A failed
read reports the error in the existing toast and successful reads still seed the composer.

The composer adds each resolved file to the existing ready attachment strip. These files send by
their existing IDs, count against the same file limits as uploads and inline library file tokens,
and stay in the library when removed. Selecting the same file with `@` still inserts its normal
inline token and replaces its strip entry. An inline selection that already exists takes
precedence when a URL file resolves. An existing text draft, manual attachment, or inline token
stays in place during resolution.

Only the current URL can add lookup results. Once that URL's seeds are applied, removal stays
removed and a failed first send restores the sent draft through the existing recovery flow.
Changing the file IDs starts a new seed batch and leaves files already attached in the draft.
Changing the active org starts a new composer in that org.

## AGENTS.md rules touched

- **Web UI.** The home server page passes route input to the client. The route table and composer
  use the existing TanStack Query file details definition. The Files page uses the design
  template's action menu, and both locales include the action label.
- **Files.** The owner-only file details API resolves IDs in the active org. The existing first
  message flow attaches a file reference. Removal from the draft leaves the underlying file alone.
- **Tests.** Web regression tests cover navigation, first-message payloads, deduplication and
  stale reads. The existing composer menus suite covers manually selected files.
