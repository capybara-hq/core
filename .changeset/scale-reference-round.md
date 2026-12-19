---
"@capybara-hq/testing": patch
---

The 4.3b reference round (#1519): the `scale` agents run `normal` (N for 10 min) and `overload`
(2N for 10 min, then back to N on the same stack) steps, and `scale-reference-entry.ts` runs normal,
overload and fairness on two hosts and writes a plain markdown summary. A ramp step's burst may now
be below its steady offer.
