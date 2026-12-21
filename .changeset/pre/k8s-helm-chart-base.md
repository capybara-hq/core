---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Add the reference Helm chart base (`docker/helm/capybara`): the api, worker, gateway and web Deployments with probes, a pre-install / pre-upgrade migrations Job, a ConfigMap for the kernel config, secrets read only from existing Secrets mounted as files, NetworkPolicies, optional HPAs and Ingresses, and images pinned by digest. The kernel now reads `CAPYBARA_GATEWAY__*` variables (such as `CAPYBARA_GATEWAY__INTERNAL_URL`) as config; before, the `CAPYBARA_GATEWAY_` prefix was ignored wholesale and only the Compose variables `CAPYBARA_GATEWAY_PORT` and `CAPYBARA_GATEWAY_TRUST_PROXY` should have been.
