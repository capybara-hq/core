# Phase two of #2368

Depends on the [phase one](2026-12-22-loop-detection.md) resolution and settings contracts.
Keep the optional check disabled by default.

| Wave | Owner and risk | Files and contract | Proof |
| --- | --- | --- | --- |
| 1 | Model, high | kernel runtime/loop-check.ts and models, completed step fingerprints to bounded classifier input and verdict | Capture exact input, no user data, disabled model, timeout, invalid reply |
| 1 | Settings, normal | identity/settings.ts and web settings, effective model and interval | Default off, org selection and reset |
| 2 | Coordinator, high | runtime/langgraph-loop.ts, step-log and usage, durable intent to one verdict | Takeover, cancellation, cooldown, priced usage and zero replay calls |

Review the model boundary and takeover independently. Run reconstruction before and after,
targeted usage and container tests, verify --fast and both required PR checks. On a test
deployment enable a scripted classifier for one org. Confirm one priced call and a visible
decision, zero calls for another org and unchanged main requests. Hand the changeset and
acceptance evidence to the release owner. No production upgrade.
