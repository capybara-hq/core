---
"@capybara-hq/kernel": patch
---

A caller waiting for a fresh grant epoch is answered by the fence deadline (4 s after the last
successful read) instead of the read timeout, so a hung epoch read never holds an isolated
admission's refusal at the 5 s revocation bound; past the deadline it is refused at once while the
read it starts lets the next caller recover.
