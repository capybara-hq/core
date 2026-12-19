---
"@capybara-hq/kernel": patch
---

Command review: a `cd` outside the write roots now moves the reviewed working directory, so a line
that only reads there (`cd ~/Desktop && find . | head; du -sh .`) runs without an approval or a
write-directory request; a line that may write after such a `cd` is reviewed as before.
