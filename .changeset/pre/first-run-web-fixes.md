---
"@capybara-hq/capybara": patch
"@capybara-hq/web": patch
"@capybara-hq/kernel": patch
"@capybara-hq/design": patch
---

First-start fixes (#1226): the org settings open in the setup frame while the org is not ready
(automations stay disabled in the settings nav with the reason); joining from an invite no longer
reads the used invitation again (a 409 in the console); /channels/new says the platform has no
channel plugin yet and who adds one; the setup home's model step tells the org to add its own API
key unless the platform configured a connection (readiness reports `needsOrgConfig` per fixable
provider); plugins, components and extensions share one on-state vocabulary; a first visit follows
the system color scheme until the visitor picks one.
