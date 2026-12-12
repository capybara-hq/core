---
"@capybara-hq/testing": patch
---

`startIsolatedTestKernel` takes a `storage` option: a real object store (the `fake-object-store`
fixture on SeaweedFS, installed as an approved bootstrap pin) in the kernel process beside the
isolated plugins, so an isolated test kernel has a file library. `uploadLibraryFile`
uploads a library file through the kernel's upload routes and returns its `fileId`.
