# Organization file library storage usage

Issue [#1005](https://github.com/capybara-hq/core/issues/1005) delivers the org total specified in
[file library usage](2026-11-27-file-library-design.md#8-usage).

Organization settings currently has no storage line or org storage endpoint. The General page is
the existing place for org-wide settings and read-only information. Add a read-only “File library
storage” line there. The existing settings read supplies the total in bytes as
`fileLibraryBytes`. Human org owners and admins receive the field, including zero for an empty
library. Members, guests and service tokens retain access to the general settings response with
the field omitted. The settings update continues returning the settings it wrote. The page
preserves the aggregate from its read when it merges an update response into the cache.

The settings read and its existing Platform mirror use the same service method. HTTP uses the role
from the org guard for a user principal. The Platform operation uses the trigger account's current
org membership. The personal Files page and its existing usage endpoint retain their owner scope.

Count the size on each ready blob row in the org if a file or share row from the same org still
references it. Several files or shares can reference the same blob. Different blobs of equal size
each contribute their size. Drafts, soft-deleted files and revoked or expired shares contribute
while their references remain because the bytes are still held for the org. File and share
cleanup frees these references according to the existing retention policy. Ready blobs without
references and non-ready blobs are excluded.

PostgreSQL computes the total from one statement using existing indexes. The read uses database
metadata and needs no object store access. It adds no storage quota, schema migration or
persistent aggregate.

## AGENTS.md rules touched

- Read tenant tables under the request or Platform call's org scope with explicit org predicates.
- Share the settings read between the Nest controller and its Platform operation.
- Render through the existing SettingsPage, design components and TanStack Query. Localize the
  label in English and Chinese.
- Verify with kernel integration and web tests and include changesets for the published packages.
