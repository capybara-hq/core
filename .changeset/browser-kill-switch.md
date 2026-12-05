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
- the component's kernel bridge (views, actions, queries) refuses within 5 s. The serving
  instance's permission lease is checked on the grant epoch, failing closed. When it differs, the
  page's own build is checked too: the web host sends it as `x-capybara-client-build`.

A page running the build fences its calls, stops the plugin and reloads once. Every client set read
(the stream's open and reconnects, a back-forward cache restore, the 30 s freshness) compares the
document's builds with the set. A build whose code ran and that is no longer served stops the same
way: a missed frame, an upgrade or a withdrawal reloads the page. In shadow mode a kill is only
logged. Code with browser full access shares the page and the session, so the server fence covers
component calls only.
