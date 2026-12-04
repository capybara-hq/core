---
"@capybara-hq/design": patch
"@capybara-hq/web": patch
---

A page head without tabs no longer draws a tab row that holds only the search. From 600 the search
leads the filter row above the content, 240 wide, followed by the filters and the clear button, all
start-aligned and wrapping: on a ListPage without tabs and without a scope (the platform audit log,
the orgs and accounts tables) and on a SettingsPage without section tabs (the org audit log,
members). A page with a search and no filters gets a row of the search alone. Pages with tabs or a
scope, and every page below 600, are unchanged.
