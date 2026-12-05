---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Browser kill switch (extension permission model plan task 1.5b). Once revocation is enforced (plan
task 1.5a), a revocation that takes `execution.full-access:browser` from a revision stops its
client code:
- the revocation's transaction writes `extension.browser_killed` (deployment audit, copied into
  each affected org) and owes the `client-kill` outbox job;
- the job sends `event: client-kill` (`{ plugin, sha512, generation, builds }`) on the org UI
  streams of every org running the plugin and on the platform stream;
- the shell reads and the client delivery stop serving the killed build at once;
- the component's kernel bridge (views, actions, queries) is refused within 5 s through the
  instance's permission lease on the grant epoch, failing closed.

A page running the build fences its calls, stops the plugin and reloads, and the stream's open and
each reconnect re-read the client set. In shadow mode a kill is only logged.
