---
"@capybara-hq/capybara": patch
---

Add the reference Helm chart base (`docker/helm/capybara`): the api, worker, gateway and web Deployments with probes, a pre-install / pre-upgrade migrations Job, a ConfigMap for the kernel config, secrets read only from existing Secrets mounted as files, NetworkPolicies, optional HPAs and Ingresses, and images pinned by digest.
