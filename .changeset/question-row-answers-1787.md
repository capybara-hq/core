---
"@capybara-hq/design": patch
"@capybara-hq/web": patch
---

The question tool's row ("Asked <header>") no longer repeats the question card as raw input JSON: while it waits for the answer it does not expand, and once answered or skipped its detail reads each question and its answer in plain text (the chosen options, the Other text, or Skipped / Not answered) (#1787).
