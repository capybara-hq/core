---
"@capybara-hq/device": minor
---

Run host device services: a service spec with `host: true` starts outside the device sandbox as
the machine's user, with the owner's login environment, only after the owner allowed the digest
of its files on the machine (`capybara-device services list | allow | revoke`). Host services
outlive suspensions, machine stops and new instances and a lost network connection, and stop on
a revoke or when the program ends: on every terminal end of its connection (the device deleted or
disconnected, a refused credential, replaced, a new login, stop, drain, SIGTERM / SIGINT) the
program stops every host service before it exits. `service.ensure` answers `consent_needed` and the new `service.consent` op reports the
consent; the hello announces the `hostServices` feature on macOS host devices. Host services
also need the owner's `outsideSandbox` ceiling: turning it off stops them and refuses new starts.
A host service may send events through the unix socket named by `CAPYBARA_SERVICE_EVENT_SOCKET`:
the device numbers them per service (from 1), keeps each on disk until the deployment
acknowledges it (`service.event` / `service.event.ack`), and resends what is kept on every
connection.
