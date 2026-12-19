---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

The isolation load harness applies the 4.3a gate-round rulings (#1519). A pin overshoot or a
post-run `path` drift voids a run only when a verdict flips under the pinned or post-run values.
A lane-count rise of pressure lanes reaped in time is no leak. Every step checks each observed
idle reap against its 10 s grace: one at or over it makes the step invalid, which the ramp runs
once more and stops at when it is invalid again. Lane start rows use the raw start samples. A
negative model first delta passes. Fairness runs at its fixed demand without a sustainable step,
and `capacity` runs a two-replica revocation step whose skip fails a formal round. `T_c` and the
tail attribution come from one traced sub-window per step, both arms traced alike, while the
verdict windows run untraced; the `net` handler's `T_c` is its own work, with the upstream's time
it excludes reported as its own external stage. The harness's diagnostics subscribers never
throw: they record their errors, which make the run's calibration unusable.

For the harness only, the kernel stamps a traced call's frame coding, its multiplexer borrows'
own work and its config fingerprint on the stage channel, traces a model stream under a
diagnostic call id the harness enters, and publishes each idle reap's tick and container stop.
The isolated child (the lane image) stamps its own side of a traced call's frames and reports
them on the call's terminal frame (`frameCoding`), which the kernel publishes on a new child frame
coding channel. Nothing is stamped or published, and no clock is read, without a subscriber.
