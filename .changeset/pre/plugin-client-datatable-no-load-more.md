---
"@capybara-hq/plugin-client": patch
---

`DataTableProps` no longer takes the load-more props (`onLoadMore`, `hasMore`, `loadingMore`,
`loadMoreError`): a table never loads more (table pagination spec §2.6). `ListMoreProps` stay on
`ItemList` and `CardGrid`.
