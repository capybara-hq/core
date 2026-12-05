---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Full-access audit in the affected orgs (plan task 1.4c). A full-access approval, continuity,
revocation, retirement or browser kill is written once to the deployment audit and copied, in the
same transaction, into each org it reaches: the grant's named orgs for a named scope, otherwise the
orgs where the plugin is on. An org enabling an optional plugin with full access records
`extension.full_access_enabled` in that org and in the deployment audit. An org's copy carries an
allowlisted detail only, so no reason text, hash, publisher identity, secret, session or payload.
