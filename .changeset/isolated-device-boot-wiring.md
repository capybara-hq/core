---
"@capybara-hq/kernel": patch
---

The isolated device wiring is installed at boot on every replica, with no test seam: the relay's
isolated capture, the gateway's isolated serving, the device call facade and the device providers'
isolated entry (#1519, 5.3a M1). They are disposed at shutdown. Nothing is placed isolated yet:
every released device provider still carries its forcing key and runs in process until the 5.3a
marking. Defense in depth kept for that marking:

- the admission isolates a device provider only when every transport its keys declare is marked;
- the isolated broker refuses the Docker and E2B engines;
- an isolated device refuses work that widens device access before anything is sent: work
  outside the sandbox; a create, resume, service ensure or file-system create wider than the
  device's current authority; an exec or background start whose body is not exactly the
  kernel's own request; and any approval but a standing grant or a one-time approval, which runs
  bound to its op and command (admission MAC context, single-use marker). A spent approval tells
  the caller to ask the owner to approve the command again.
