---
"@capybara-hq/web": patch
---

Every address write without a navigation (view tabs and params, the automations view, list-detail
items, the right panel, the OAuth result cleanup, the plugin import review) now passes a null
history state, so Next's router follows it and `useSearchParams` sees the new address on every
page. A check rule keeps History API writes in `lib/address.ts`.
