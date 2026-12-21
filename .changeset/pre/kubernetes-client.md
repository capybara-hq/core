---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": minor
---

Add an in-house in-cluster Kubernetes API client to the kernel (pods, leases, PVCs, NetworkPolicies, resource quotas, TokenReview, SelfSubjectAccessReview, watch and `v5.channel.k8s.io` exec) with a pinned cluster CA, token rotation, strict parsing and bounded responses, and `startFakeKubernetes` in `@capybara-hq/testing`.
