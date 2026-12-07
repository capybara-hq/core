---
"@capybara-hq/kernel": minor
---

Extension placement follows the execution decision (extension permission model plan task 1.5a,
part 2b) instead of the trust tier. A revision runs isolated when nothing forces full access, and
in the kernel process only under a grant covering every full-access realm the host forces; a live
grant that does not cover them leaves it pending review. A replica whose isolation supervisor
fails does not serve a revision that runs isolated (it reports it `isolation_unavailable`, logs an
error naming it and never loads it in the kernel process): a call that replica takes gets a clear
unavailable error (calls are not routed to the other replicas), while the replicas whose
supervisor is ready keep serving it. The admin console shows the extension as degraded.
The supervisor is probed before the first placement and once per reconcile period. Each replica
records where it placed each revision for the isolation status page. Trust admission (integrity
and publisher proof) still refuses as before.
