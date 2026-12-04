---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Official marketplace installs imported before the kernel recorded publisher proofs are no longer
refused for good after upgrading across rc.165: a worker job verifies the npm publish and workflow
attestations of the installed revision against the bundled trust root and recorded integrity and
records the proof, so the revision is admitted to the trusted tier on the next convergence. A
revision that cannot be verified stays refused with "Publisher proof missing for this revision;
upgrade it from the official marketplace".
