---
"@capybara-hq/testing": patch
---

The isolation harness (`startIsolatedTestKernel`, `startIsolatedDualReplica`) takes a `storage`
option: a real object store (the `fake-object-store` fixture on SeaweedFS) in the kernel process
beside the isolated plugins, so an isolated test kernel has a file library. `uploadLibraryFile`
uploads a library file through the kernel's upload routes and returns its `fileId`.
