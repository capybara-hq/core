---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Add opt-in runsc isolation for extensions with `docker/compose.extension-runsc.yaml`. The dedicated userns Engine remains the default. The shared Engine requires runsc with exactly `--oci-seccomp` and no SELinux labelling. Paired device-docker refuses to run on this single Engine until shared pairing is supported.
