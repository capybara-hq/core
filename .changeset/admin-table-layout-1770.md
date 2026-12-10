---
"@capybara-hq/web": patch
---

The permission inventory opens a revision's details (source and SHA-512) in a Sheet instead of inside its row, so the table's columns no longer change width as rows open and close. The admin Extensions table fits its name column to the longest name, so display and package names are shown in full (#1770).
