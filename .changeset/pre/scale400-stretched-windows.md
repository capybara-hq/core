---
"@capybara-hq/testing": patch
---

The scale400 admission derives each step's expected windows and cold bursts from capacity's
`stepPlan`, the plan `runCapacity` runs, so reports with #2217's lengthened windows are admitted.
It also checks the fixed-demand heavy stream (#2187) and requires passed round gates. The
diagnostic's deadline follows the 400 step's planned windows instead of a fixed 45 minutes.
