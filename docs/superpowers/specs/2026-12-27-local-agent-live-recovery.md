# Local agent live updates and quota freshness

Refs #2410. This first milestone covers the shared web host and the official local-agents
plugin. Navigation and chat capability changes have separate design gates.

## Evidence and intent

A local fake EventSource opened once, closed with a plain transport error and stayed at one
instance across online and visible returns. The local quota selector returned measured values
at ten minutes and an empty list one millisecond later, before the window reset. These are
independent reproductions. Neither identifies the exact cause of a particular production outage.

## Recover a mounted view

Keep a single live source per existing scope URL. Native CONNECTING retries belong to the browser.
An explicit server error frame, even malformed, remains terminal. Preserve the existing foreground
policy for supersession. A plain transport error with CLOSED permits bounded recovery for mounted
plugin views and their client host. Preserve ordinary terminal behavior for other subscribers.

Coordinator decision: try after 1, 2 and 4 seconds while visible and online. A genuine online or
visible return can resume or re-arm recovery immediately. Coalesce simultaneous triggers and
ignore old callbacks. After exhaustion retain a manual reload path. HTTP failures can be opaque
to EventSource, so avoid unbounded loops, including repeated brief opens. Dispose timers and
listeners on scope change or last unsubscribe. Never replay a write.

Signal interrupted live updates in the existing status surface. On successful recovery clear the
warning and revalidate affected queries even if a replacement source reports a first open.
ClientHost must continue to recheck the active client set on loss and return and honor kill frames
on the replacement source. Preserve existing access checks and terminal rechecks.

## Quota display

The maintainer chose a thirty-minute limit. Use only the current successful authorized response
for the online device and agent kind. Do not cache readings across queries or infer missing limits.
At age up to ten minutes keep the fresh meter, including measured zero. Above ten through thirty
minutes show the last reading explicitly as historical with its local measurement time, distinct
from a current meter. Above thirty minutes show only a pending-refresh indication for stale data.
Expire each window at reset even inside the historical interval. Reject invalid timestamps,
future measurements and invalid percentages. Never expose retained numbers on query failure,
offline devices, unsupported reports or removed rows. Keep unavailable and retry states intelligible
without leaking raw provider errors. Apply the rule to list and detail as time advances even if no
new events arrive. Preserve the existing refresh cadence and avoid extra device probes.

## AGENTS.md rules touched

Use design components, existing scoped queries, bilingual UI copy and deterministic tests.
No public SDK, wire, grant, storage, kernel or device changes. Ship web image and official plugin
changesets independently. User approves plugin installation and any host files.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
