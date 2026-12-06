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

A page running the build fences its calls, stops the plugin and reloads once. The shell reads list
the killed builds (`killed`), and every client set read compares the document's builds with the set.
That covers the stream's open and reconnects, a back-forward cache restore, a refused bridge call
and the 30 s freshness.
- A killed build stops the same way: a missed frame, a superseded tab, a guest without a stream.
- A build that is only no longer served (an upgrade, a switch-off) gets one "a plugin was updated"
  notice with a reload action. It is never forced, because composer drafts and unsaved forms are not
  kept across a reload.

In shadow mode a kill is only logged. Code with browser full access shares the page and the
session, so the server fence covers component calls only.
