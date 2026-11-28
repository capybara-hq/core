# Read hint for text attachment references

Issue #1147. A text attachment that the request builder renders as a reference is readable from
the conversation's object store through Read with `file_id`, even while the device is unavailable.

Record an optional `readByFileId: true` marker on document or file blocks for new message files
whose media type starts with `text/`. Keep it in the kernel's log schema. When request assembly
renders such a block as a reference, add one English sentence after the existing FetchAttachment
sentence, with the logged file ID and conditional on Read being available. Small inline text,
images, PDFs, binary files, and unavailable files keep their current renderings.

Replay uses the same stored marker and file ID. A block already in the event log has no marker
and renders its previous text, so no migration, provider SDK change or reconstruction difference
is needed. Test the live and replayed request, a binary reference, and an unchanged unmarked
reference.

## AGENTS.md rules touched

- Model-visible facts are logged and rendered deterministically through shared request assembly.
- Tool names and model-facing instructions remain in English.
- The kernel change includes a patch changeset and zero-drift verification.
