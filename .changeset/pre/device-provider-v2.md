---
"@capybara-hq/plugin-sdk": minor
---

Replace `device-provider@1` with `device-provider@2`. Plugins must declare `owner`,
`outsideSandbox`, `privateHosts`, `egressAllowlist` and `hostServices`. The SDK checks them with
`assertDeviceProviderDeclarations`. Both `outsideSandbox` and `hostServices` require `owner`.

Pass `OperationRules` on `create`, `resume`, `ensureService`, `exec`, `startBackground`, `readFile`,
`writeFile` and `stat`. Keep `outsideSandbox` off file and lifecycle calls.
On owner devices, enforce both boolean local maxima in `MachineConsent`. Implement
`lowerCeiling` to persist reductions and stop the affected work. Host starts require the
local maximum and a server decision for the exact service and its files.

Carry grant-bound `deadline` separately from the rules. Implement `refreshDeadline` and
`stopTree` for the applicable owner providers. Require the kernel transport bound, enforce
the earliest deadline, and acknowledge stops only after the tree and queue are settled.
Pass `ServiceAdmission` in the first message on the service socket. Keep admission and
controls separate from plugin bytes.

Conversation targets use `TargetOption.launch` and `TargetOption.answer`. Bind each
`external_request` to its `treeId` and `turnId`. Use `localAgentModePolicy` for defaults
and authority requirements. A mode change requires a fresh launch after a confirmed stop.

Report terminal trees with `tree_ended`. Keep stops owed until an exact `stopTree` receipt.
`ConversationTarget.send` and `answer` return void on acceptance or `{ code: "tree_gone" }`
for definite rejection before acceptance. Use `parseConversationTargetResult` at the boundary.
Never replay accepted or uncertain turns. Supply the trusted `DEVICE_SERVICE_PLACEMENT_ENV`
at daemon startup. Seal placements at `LOCAL_AGENT_PLACEMENT_TREE_LIMIT` (4,096) distinct
IDs and retain tombstones until verified retirement and replacement.

Pass the kernel's `opts.placement` on host starts only. Use `parseServicePlacement` on
the flat `service.ensure` placement and persist its generation across restarts.
`PersonalDeviceView.restartingHostServices` lists bare names during automatic rotation.
Handle `host_service_restarting` before dispatch by refreshing status without replaying work.

Use tags with `backgroundStatus`, `backgroundTail` and `kill`. Use `ExecActor`,
`parseExecRequest` and `parseExecResult` for command attribution and validation.
Generate each new command tag with `deviceExecTag(Date.now(), randomUUID())`.
Providers must reject non-UUIDv7 tags at start and can read the timestamp with
`deviceExecTagTime`. A command outside retained history has status `too_old`.
Treat that outcome as uncertain and never run the command again. It cannot confirm a stop.
Return both `killed` and `stopped` from `kill`. Report live kills in `killed` and durable
cancellation in `stopped`. Persist cancellation even for unseen tags, and acknowledge the
same stops on retry. Check both lists against the requested tags for the same instance.
On a gone instance, `kill` throws `SandboxGoneError` except when E2B confirms destruction of
the entire file system and VM. Then return an empty `killed` and all requested tags in
`stopped` on every attempt, including after provider restart.
A claimed legacy snapshot that requires replacement on the same files must fail destruction
with `DeviceReplacementRequiredError`. Use `isDeviceReplacementRequired` to recognize it across
SDK copies. Only an exclusive replacement workflow may proceed to an authorized create.
Keep pending stops until separately confirmed.
Managed background launches carry their task id, output path and retention deadline.

Remove the operation-scoped APIs, permission support reports, instance network limits and
updates, broad kills, service loopback grants on provider calls, `DeviceReport.changeHint`,
the staged sandbox runtime sources and the Python write policy. The SDK keeps the TypeScript
deny tables, consent and refusal helpers.

Update dial-in machines and providers together to `capybara-device/9`. Use `parseDeviceFrame`
for request bodies and `parseOpResult` for typed results. Before `ready`, affected machines
must handle the kernel's `settle` challenge and return a `settled` receipt. Report success
only after verifying all pre-upgrade work and host services have stopped. Both settlement
frames reject repeated fields, including escaped names. Supply dense arrays for external
events and request options. The parser rejects missing entries and indexed accessors.

The wire uses operation rules and tagged commands. It retains consent, keep-awake settings
and write-merge reports. Remove signed operations, keys, key revisions, signature refusals,
approval fields and service verification frames. Remove scoped operations, instance binding
and the hello's permission support and runtime identity fields. Remove prompt controls and
`service.consent`. Older protocols are refused.
