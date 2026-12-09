---
"@capybara-hq/kernel": patch
---

An isolated identity source may also declare reviewed outbound hosts (`permissions.network`) and
setup checks (`permissions.setupChecks`) beside its identity policy. Its setup checks receive only
the policy's projection of the deployment config (the client ID and the reviewed public fields),
never a secret field, so the client secret stays with the kernel. Outside an organization its
requests reach only the hosts it declares. Every other capability is still refused.
