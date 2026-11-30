# Local device retirement proof

The [pre-release cleanup](https://github.com/capybara-hq/core/pull/1180) supersedes this design.
Operators recreate rc devices and pair local machines again. Current operation recovery uses
exact execution references and durable journal evidence. Rebinding still requires existing
work to be settled under the device's current admission rules.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Device lifecycle changes use an exclusive lease and keep provider generation checks.
