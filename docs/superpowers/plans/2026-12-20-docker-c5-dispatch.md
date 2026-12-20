# Docker C5 dispatch plan

C5 connects the reviewed device-docker revision to the C4 transport. Follow
[#2312](https://github.com/capybara-hq/core/issues/2312) and the [transport
design](../specs/2026-12-19-docker-production-transport-design.md). Keep production dispatch closed
until C4 lands and the stack pins the merged P2 contract.

Write a failing test for each refusal first. Assert which boundary stayed untouched, including
credential reads, Engine requests and plugin callbacks.

1. **Review config in the kernel.** Follow `reviewedE2bConfig` for both placements. Isolated JSON
   Schema admission skips plugin refinements. Accept the shared network only if it matches
   `^cap-[a-z0-9][a-z0-9_.-]{0,62}$` and excludes the reserved `cap-device-` prefix. Default to
   `cap-sandbox`. Use the reviewed archive image or a bounded platform override pinned by SHA-256
   digest. Reject tags, overlong references, device overrides and the global sandbox image override.
   Parse every denied IPv4/IPv6 CIDR including prefix bounds. Validate the volume driver and
   open-network policy. Default to runsc and require it in isolation. Only device-only placement can
   explicitly choose runc.
2. **Resolve isolated work.** Add `"device-docker": dockerRow(cloud.docker)` to `deviceEngineRows`
   behind the fixture override, with dependencies from `options.deviceEngines.docker`. Gate the seam
   on device-docker. Match the bound provider and allocation, reject missing dependencies and
   require paired attest. Cross-check `input.bound.deviceId` with the profile identity. Pass that
   UUID and `profile.egress.network` as the route’s `deviceId` and `egressNetwork`, including
   cleanup. Keep the host result for settlement and give the child only an acknowledgement. Set
   `skillsSync` solely from trusted skills preparation after checking its roots. Test that ordinary
   writes and attachments cannot opt in through a path or child field.
3. **Bind cleanup credentials.** In `device-provider-credentials.ts`, use the workspace role and
   `profile.fileSystem.allocationId` for Docker `createFileSystem`, `destroyFileSystem` and
   `destroyFileSystemByName`. Check a reserved row with no resource on create and the bound
   filesystem name on destruction. Keep instance IDs for instance methods and preserve E2B’s
   mapping. Reject mismatched org, device, generation, fence, engine, deployment or retained
   credential version before opening secrets. Prove both destroy methods require no registry secret.
4. **Dispatch in process.** On a host configured without isolation, require a live
   `host.no-isolation` grant and device-only attest on each call. Route SandboxService work through
   the same host transport without invoking plugin methods. A configured supervisor outage yields
   `isolation_unavailable`. Test grant loss, generation drain, same-tag audited promotion to paired
   with unchanged engine identity, wrong-tag refusal and refusal of automatic downgrade.
5. **Rebase and verify.** Keep the `revision.ts` changes small. Rebase around #1519’s #2350 and 4.4
   changes and the E2B resolver work (#2364 and #2365). Preserve PR 4’s device-local-only `io`
   requirement at both admission and execution, including the separate ceiling receipt check. Run
   focused resolver, credential, broker and placement tests after each rebase, including local and
   E2B regressions. Check the final pins and the #2312 landing order before activation.
