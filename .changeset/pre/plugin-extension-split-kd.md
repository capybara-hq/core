---
"@capybara-hq/capybara": patch
---

A plugin's setup guide that names its capability (`setupGuides[].capability`) is no longer
dropped by the kernel, and the rendered guide carries `capability` (the admin guides route and
`extensions.platform-guides`). Kernel and Platform tool texts point at the extension's page. A
detail page stacks its form sections at every count (each section's title above its card), so
extension pages look the same whatever their number of sections.
