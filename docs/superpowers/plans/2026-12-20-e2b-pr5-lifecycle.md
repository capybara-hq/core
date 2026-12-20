# E2B lifecycle and work (#2312 PR 5)

Stack on #2364. Follow the E2B production transport design §§3–6 and the shared
Docker image contract v2. Keep registration fixture gated. Services, erasure and the
production stop resolver belong to later PRs.

1. Exercise the private endpoint with two DNS answers, a revoked decision, wrong API
   origin, path and method restrictions and a forbidden address. Derive one exact
   destination only inside the kernel sender after validating the route digest.
2. Test the v2 request and response codec against the supervisor contract. Bound the
   canonical frame before dispatch. Put optional command input in the frame, including
   an empty pipe, and reject malformed base64. Refuse missing or inconsistent replies.
3. Resolve the instance through the org/device ledger and pinned credential. Cover
   missing records and definite 404 on destroyByName, stale generations and bad markers.
   Create the file system once. Connect without memory. On create and every resume, keep the
   network closed through root-only `settle`, `harden` and `version`. Refuse work on a failed
   incarnation. Close before pause and delete only on file system destruction.
4. Persist network ordering and stop obligations under RLS. Test competing writers on
   two replicas, kill on both sides of narrowing and refuse stale tickets. Review the
   erasure rules and regenerate the catalog fingerprint.
5. Exercise commands, background tasks and files with the fake. Keep results on the
   host and require the child to echo the broker receipt. Run conformance. Run live
   tests only with the configured test key and record any unverified assumptions.

For each guard first run its failing test, then implement and rerun the changed file.
Run suites serially with two workers and reserve fast verification for the draft.
