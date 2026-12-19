---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

The device-engine guard reports `allowMissingSourceForTests` in every attest answer and warns at
startup while `DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS` is on. The kernel's Docker route
refuses such a guard (`test_source_flag`) unless its own test seam accepts it, `capybara
device-engine enroll` refuses it, and `capybara doctor isolation` shows it through an attest from a
kernel container and checks the host Docker socket the guard holds (a gid-0 socket is refused).
