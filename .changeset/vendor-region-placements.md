---
"@capybara-hq/plugin-sdk": minor
---

Add the `vendor-region` credential placement destination for model operations: a fixed, versioned
profile (`ark-v1`, `bailian-v1`) derives the origin and base prefix from the region (and workspace)
fields of the same effective config, never from a URL. `vendorRegionBase`, `vendorRegionOrigins`
and `vendorRegionFields` expose the frozen profile tables (`ARK_REGION_PROFILE`,
`BAILIAN_REGION_PROFILE`).
