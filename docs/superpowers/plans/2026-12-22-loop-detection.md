# Phase one of #2368

Follow [the design](../specs/2026-12-22-loop-detection-design.md). The coordinator owns
integration and changesets. Keep the device transport work in #2485 independent.

| Wave | Owner and risk | Files and contract | Proof |
| --- | --- | --- | --- |
| 1 | Runtime, normal | kernel runtime/loop-detection.ts, completed steps to reason | Unit boundaries, stable JSON, changing results, batches, reset |
| 1 | Settings, normal | kernel identity/settings.ts, orgs and web settings, effective thresholds | Invalid values, inheritance, reset, cross-org isolation |
| 1 | Waits, high | kernel runtime/waits.ts, run-resume, migrations and conversation routes, pending to decided | Unauthorized, timeout, early decision and replay races |
| 2 | Coordinator, high | runtime/langgraph-loop.ts and run-worker.ts consume above, context/run-outcome.ts | Fake model, unconsumed messages, replica replacement and zero drift |
| 2 | Presentation, normal | web conversation, channels/outbound.ts, automations/run-tracker.ts and subagents/child.ts consume reason | Both locales, draft and plain delivery, trial and parent outcomes |

Review each high-risk task independently and the integrated branch before opening the PR.
Run reconstruct before and after, focused tests, dual replicas and verify --fast in assigned
windows. Require ci-ok and issue-linked. On a test deployment use fake repeated calls to verify
continue, expiry and unattended failure, then verify an ordinary changing task completes.
