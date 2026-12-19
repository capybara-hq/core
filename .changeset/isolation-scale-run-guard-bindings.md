---
"@capybara-hq/testing": patch
---

A reference-host scale run on host 1 allows its two services' exact bindings on the private
address in the run-level guard too, as the service start already did; any other binding beyond
loopback is still refused.
