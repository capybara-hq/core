# Confirm a computer restart to release stranded local work

For #2410, restart the original computer and confirm once in Capybara. Skip the
restart if it already happened. Reuse [restart decisions and delivery](../plans/2026-12-30-restart-protocol.md).
Replace [manual preparation and sealed replacement](2026-12-29-same-enrollment-restart.md)
with evidence from the original installation.

A missing tree receipt can block dispatch on reconnect and later probes of the
same service (`dial-in/machines/queries.ts`). Keep both checks. Use #3081 exit
receipts and proven unsent reservations first. Leave ordinary install retries,
service status and mode selection after reauthorization to #3083.

## Eligibility

| Situation | Decision |
| --- | --- |
| Personal `device-local`, original active enrollment, `local-agents.agents` | One exact old placement, 1–4096 unresolved conversation trees. No minimum reservation count, seal, successor plan or active execution grant. |
| Host permission, file approval or personal mode withdrawn | Allow proof and cleanup even with the local host switch off. Match historical grants and revisions. Never require reauthorization first. |
| Ready, sealed, installing or start refused | A refusal or install state alone proves nothing. Recover only work tied to the actual old placement. A pending install on a different generation cannot identify its predecessor. |
| No old trees | Use ordinary service stop, rotation or #3083. An interrupted install with no dispatch can be retried there. An unknown install outcome still needs ordinary reconciliation. |
| Program updated, restarted or reconnected | Version and run ID may change. Keep the original identity, state directory and evidence. A program restart alone never qualifies. |
| Original boot missing or unverifiable | Stay blocked even after a reboot. No retroactive preparation, inferred boot or owner override. |
| Device logged in again | A replacement machine, changed epoch, revoked login, pending handoff or enrollment debt excludes this path. Keep `devices/debt-settlement.ts` for covered original debt. A new login cannot sign for the old one. |
| Other work | Exclude delegated work, commands, sandboxes, other services and ambiguous legacy rows. Keep the [command stop rules](2026-12-31-command-stop-evidence.md). |

The reported case (149 missing receipts, ready, 353 reservations, permission revoked)
qualifies only if the original boot, pinned key and all launch records survive.

## Evidence and trust decision

**Decision requested.** Accept the original private placement's boot UUID even when
normal cleanup removed the launcher before any preparation. A signature made today
authenticates the reporter but cannot date a file or detect all tampering. Without
this trust extension, previously unprepared cases remain blocked.

- At installation, before launch, `services/placements.ts` writes machine ID, placement ID,
  generation, digest, entry and `bootId`. Its reuse check rejects a different boot.
  Accept existing records only where that invariant is established for every possible
  writer. For new launches the kernel also saves the authenticated boot at reservation,
  requires the same boot at dispatch and compares it at recovery. A pending ID alone
  can come from a stop request.
- On connection the trusted program reads the OS boot via `boot-id.ts`. Use only
  macOS `kern.bootsessionuuid` or Linux `/proc/sys/kernel/random/boot_id` from the host.
  Normalize v4 UUIDs. Refuse unknown sources, container substitutes and malformed IDs.
  Compare the live hello with a fresh local reading. Require old and current IDs to differ.
  Sleep, wake, process replacement and clock changes supply no evidence. Never use
  uptime, wall time, PID, hostname, `kern.boottime` or the mutable `device_machines.boot_id`
  as the original boot. Clock skew can invalidate a challenge and require a retry.
- Bind both boots to org, active owner, device, authenticated machine, consent epoch and
  first-connection Ed25519 verifier (`debt_commitment`). Require the original credential
  and pinned key, no sticky `debt_key_unavailable`, no competing enrollment and no
  conflicting prior observation. Never infer a missing old UUID from a later hello.
- Under state, service and sweep serialization, validate private ownership, modes, links,
  bounded canonical bytes and mutation. For a live launcher record, preserve the matching
  token, entry, boot and identity locally before normal sweep. Check macOS process-group
  or Linux group/cgroup records with their own validators. Persist only the expected exit
  transition. Reject token conflicts, unexpected replacements, new occupants or starts.
  For an already exited placement require `launch=exited`, no launcher and an unchanged
  private record. Lost, contradictory or incomplete sweep evidence must stay disqualifying
  after cleanup. Persist that failure before discarding evidence. Exit alone proves no tree stop.
- Require the owner's explicit declaration of a full restart on the original installation.
  Reject known copies, snapshot restores, reinstalls and rollbacks. A resumed VM may keep
  its boot ID. A clone or restored key and disk followed by a fresh boot could pass the
  software checks while the original still runs. There is no hardware attestation.
  If unsure, the owner must decline. Reinstalling or restoring a backup is never advice.

## From reconnect to one decision

1. Add an optional `localRestartV2` offer and explicit ready echo on protocol 10.
   Reserve it in staged observation. Only authenticated device-local peers negotiate it.
   Allow these closed control frames while ordinary dispatch is draining or consent is
   withdrawn. Keep login, provider, lease and shutdown checks. No plugin frames, service
   execution, installation, commands, process inspection for individual trees or new sends.
2. On ready or failed cleanup, send a bounded hint with placement, original boot and
   pending set digest. The kernel derives the work list. Challenge the device to sign
   the full match. On the same boot only advise restart for a verified, exited, blocked
   service. No page read contacts the computer. A hint has no authority.
3. Match pending trees in both directions against bindings, instances, conversations,
   original dispatched message decisions, accepted local launches and the three historical
   dependencies (host, service, personal mode). Bind IDs, revisions, digest, entry, generation,
   full tree identities and every existing stop obligation and timestamp. Include a prior
   `tree_ended` or recorded resume state without treating it as a receipt. Reject uncertain
   initial launches, missing or extra members, duplicated claims and concurrent handoffs.
   Scope equality to this placement. Never combine unrelated services to make a match.
4. After a boot change durably fence exact local pending IDs before signing. Exclude
   proven unsent items. For accepted launches still marked running, verify the signed
   match under lock and call `stopBinding` before allocating the final snapshot. This
   closes requests and owes stops. It settles nothing. Re-read after triggers and normal
   receipts. Require identical pending and stopping sets and a signed final observation.
5. Reuse the restart cursor, writer visibility barrier, ordered work, private journal,
   review and decision records. Start V2 observation from the surviving placement, without
   inventing a V1 prepare proof. Bind protocol, phase, scope, sequence, both boots, pin,
   connection, nonce, expiry and review or decision ID in each applicable proof. Check the
   negotiated byte limit and 512 KiB ceiling before offering recovery. Never truncate.
6. Render the existing review content inline on the owner device page. When the owner
   opens this page, bind the verified snapshot to that browser session through the existing
   review POST. No confirmation on mount, refresh, Enter by default or navigation.
   Show computer name and ID, service, affected chats and the copy warning before one
   explicit button. Remove the extra dialog, checkbox and preparation steps for V2.
   Only the interactive owner with `approvals.decide` can POST the opaque review ID.
   Consume it once and challenge the live device again. Exclude tokens, CLI and agents.

## Settlement, races and messages

- Under org, membership, account, owner, device, authority and enrollment locks, recheck
  the exact projection, generation, live lease, session and database clock after waits.
  Use the existing 24-hour attempt, five-minute review and single-use 15-second challenges.
  A change away and back, ordinary receipt, expiry or disconnect before commit invalidates
  stale proof. Reobserve surviving evidence, never demand another reboot just for expiry.
- Commit one audited `device.local_agent.restart_decision` with source `owner_os_restart`,
  owner, decision, review and snapshot references. Persist both boots and exact work in
  restricted history. Owe delivery in the same transaction. Return saved progress on
  duplicate clicks. Two gateways share PostgreSQL uniqueness, locks and nonce consumption.
- After commit, resume only that decision under a fresh lease on the same enrollment and
  observed boot. Revalidate immutable work independently of later permission withdrawal.
  Serialize late receipts against the decision. Keep work fenced across partial replies,
  crashes and deterministic outbox retries. After every row is durable, finish via
  atomic placement rewrite with `restartDecision`, empty pending/stopping sets and a
  durable tombstone. Never add ordinary stopped IDs or write daemon receipt files.
  A changed identity, second boot or irreconcilable journal during delivery stays blocked.
- Only a verified finish lets `settleRestartWork` stop exact binding revisions, settle their
  provider tree obligations and remove matching dependencies atomically. Check row counts.
  Keep launch outcome, `death_reported`, `stop_acknowledged` and resume evidence intact.
  Project finished restart work separately in process and turn reads. Never invent success.
  Avoid cursor-to-source lock inversion with ordered NOWAIT and full transaction retry.
- Fence delivery and reclaim from reconnect through settlement. Under conversation
  locks, record `external_send_result: uncertain` once per possibly dispatched start
  or follow-up without a definitive outcome, keyed by message ID. Preserve completed
  turns and known failures. Close pending answers without replay. Never auto-resend those
  inputs, retry approvals or infer that side effects were undone. A distinct later input
  proven unsent retains its own queue, deadline, cancellation and authorization checks.
  Gate hello, ready and stop wakes for affected chats until this outbox work completes.
- Retire the exact old placement through `service.stopHost` and `stopOriginTx`, including
  an ordinary ready placement with no previous stop request. At finish owe that stop
  transactionally if absent for ordinary placements. Check the exact acknowledgment and mark.
  Leave sealed rotation to its existing worker, subject to independent replacement approval.
  Recheck all gateway blockers, including other services, before announcing availability.
  Allow fresh work on a new generation under still-valid grants. No grant, mode, digest
  approval or launch follows from the click. Route revoked owners to reauthorize, then
  #3083 setup and explicit mode selection where required.

## Existing screens only

Give recovery priority over retirement-only diagnostics and generic service warnings.
Use one contextual action. Before reboot the action is the owner's OS restart, never
a remote restart button. Conversation and first-send notices link to this device.

| State | 中文 | English |
| --- | --- | --- |
| Device, same boot | 请重启这台电脑，回来后点一次确认。 | Restart this computer, then come back to confirm. |
| Device, changed boot | 只有亲自重启了原电脑，且没有复制、还原或重装系统，才能确认。 **我已重启原电脑** | Confirm only if you restarted the original computer without copying, restoring or reinstalling the system. **I restarted this computer** |
| Warning next to the action | 系统无法识别所有副本，旧消息不会重发。 | We can’t detect every copy, and we won’t resend old messages. |
| Chat | 这台电脑上还有旧任务需要确认。 **查看电脑** | Earlier tasks on this computer need your attention. **View computer** |
| Offline | 请让原电脑重新上线。 **刷新** | Bring the original computer online. **Refresh** |
| Checking or finishing | 正在确认旧任务是否已停止，请保持电脑在线。 | Keep this computer online while we check earlier tasks. |
| Unknown outcome | 任务可能已执行，请先检查结果。 **查看消息** | This task may have run. **Review message** |
| Cleared | 旧任务已停止。 **返回会话** | Earlier tasks have stopped. **Return to chat** |
| Cleared, permission off | 旧任务已停止，权限仍关闭。 **查看权限** | Earlier tasks stopped and access remains off. **Review access** |
| Unsupported program | 请在原电脑上更新设备程序。 **查看更新说明** | Update the device program on the original computer. **View instructions** |
| Insufficient evidence | 无法确认旧任务已停止，这台电脑仍暂停使用。 **查看原因** | We can’t verify that earlier tasks stopped. **See why this computer is blocked** |

For a stale review refresh the evidence and ask again. Explain the specific missing
record or other stop. Try the original connection and ordinary receipts. When evidence
is gone, further restarts cannot recreate it. Offer eligible owner retirement only for
a genuinely unavailable machine. It archives uncertainty. A separate device can take
new work without clearing the original obligation. No manual status edits.

## Rollout and PRs

Estimates include tests. Paths below are relative to each package's `src`.
Add a numbered migration for the attempt variant, launch boot and candidate challenge.
Extend 0317–0323 guards with a V2-only path from collecting to observation, checking
cardinality and proof. Preserve V1 and separate post-commit cleanup from grant changes.
Never backfill boots. Finish outstanding V1 work exclusively through V1. Deploy schema
and all kernel roles before activation, then devices. Old/old and either mixed pair keep
existing negotiated behavior. Never send unknown ready fields or downgrade a V2 attempt.
Only new/new offers this path. Enable each OS after its real reboot test passes.

1. **Contract and storage, 700–1,000 lines, independent.** SDK `local-restart.ts`, `dial-in.ts`, API report, kernel `migrations/`, `db/kernel-schema.ts`. Test four version pairs, forged offers, cross-phase replay, frame limits, RLS, upgrade, erasure and invalid transitions.
2. **Device, 800–1,200 lines, after 1 and #3081.** `staged-{device,session,restart,observation}.ts`, `restart-responder.ts`, `services/{placements,restart-*,supervisor/restart,host-launcher/sweep}.ts`. Isolated file fixtures for both OSes, exited and token cases, revoked access, missing boot, same boot, clock jumps, file substitution, concurrent launch, real receipt precedence and crashes at each write.
3. **Kernel proof, 900–1,400 lines, after 1.** `device-access/{local-launches,local-admission-actions,restart/*}.ts`, `devices/grant-lifecycle.ts`, `dial-in/gateway/{handshake,restart-*}.ts`. Test 1, 149 and 4096 trees, same-count swaps, running plus stopping, withdrawn modes, lost keys, relogin, commands and two replicas racing revocation, receipts, leases and expiry.
4. **Settlement, 650–950 lines, after 2, 3 and #3083.** `device-access/{restart/{delivery,settle,retry},host-services/stops}.ts`, `dial-in/machines/lifecycle.ts`, `conversations/external/{local-*,service/*}`. Test lost finish, duplicate clicks, lock inversion, late events, queued sends, separate host and second-service blockers. Assert zero replay and one fresh authorized send.
5. **Owner UI and activation, 400–650 lines, after 4.** Kernel `devices/local-restart.*`, `restart/status.ts`, `service/targets.ts`. Web `OwnerSections`, `OwnerRestart`, `RestartPreparation`, `RestartReviewDialog`, #3083 `LocalServiceNotice`, owner queries and both catalogs. Test both languages, narrow and wide screens, keyboard, stale tabs, no passive confirmation and no repeated restart advice.

Only real boots validate OS UUID transitions, disk survival across upgrade and power cycles,
startup sweep ordering, stale process isolation and successful fresh work. With separate
permission use a spare Mac mini and a disposable full Linux VM without snapshot restore,
synthetic work and isolated accounts. Compare sleep and program-only restart. Never use
the user's current computer or run `packages/device/test/host-services.test.ts` locally.

This omits same-boot process discovery, PID-based termination, daemon data decoders,
a second recovery ledger and plugin changes. It cannot clear same-boot work without proof.

## AGENTS.md rules touched

- Owner-only interactive control, local execution ceilings and Platform exclusions.
- Org-scoped transactions, forced RLS, immutable migrations, outbox, retention and erasure.
- SDK report and changesets, design components, bilingual copy and isolated replica tests.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
