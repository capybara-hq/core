# Pre-release cleanup

Upgrade existing 0.1.0 release-candidate deployments in place through migration 0211. Use a
maintenance window in production and in local dev. Keep the existing PostgreSQL database, Redis
and object storage, and back them up using the deployment's normal procedures. The migration chain
preserves accounts, organizations, files, collaboration data and conversation history outside the
deletion set below. Fresh installations use the normal install procedure and need no history export.

Pull the target images in advance. Keep the new API, worker, gateway and web replicas stopped
during preparation. Any new kernel startup can apply pending migrations. This includes Compose
`init` (also started by `docker compose up`), the Kubernetes migrate Job and
`capybara admin-create`.

## Conversation event backfill stop

When upgrading through 0219 with conversation events that still need an organization, run
**0.1.0-rc.159** first. After the older writers drain, keep its worker running until
`SELECT count(*) FROM capybara.conversation_events WHERE org_id IS NULL;` returns zero in a session
that can see every event. See the [0219 upgrade steps](../deploy/upgrade.md#conversation-event-backfill-before-0219).

## Prepare the permission settings

Review the deployment's effective config and environment before starting the new build.
[PR #1190](https://github.com/capybara-hq/core/pull/1190) found none of the retired keys
`devices.autoMode`, `devices.fullAccess`, `CAPYBARA_DEVICES__AUTO_MODE` or
`CAPYBARA_DEVICES__FULL_ACCESS` in production's rendered Compose configuration under
`/opt/capybara`, the local dev kernel YAML or selected `.env`, or either deployment's effective
service environments. The check included whole-section `CAPYBARA_DEVICES` JSON. Neither checked
deployment referenced an active Nacos document. Nacos reads returned HTTP 403 in both environments,
so have an authorized operator verify any Nacos source selected for this rollout.

Remove any retired keys found in the effective sources and express the intended restrictions with
the current settings. Use `devices.outsideSandbox` for the platform's outside-sandbox setting,
`devices.network.default` for its network default and `devices.network.ceiling: allowlist` where
the platform must require an allowlist. Check the org's `outsideSandbox` and `deviceNetwork`
settings and the applicable host lists. Review the
[sandbox settings](../guide/sandbox.md) and follow the
[permission configuration rollout](../deploy/upgrade.md#permission-configuration-rollout) for
changes that require startup activation.

The read-only inventory in #1190 found no rows with the retired org settings `autoMode`,
`fullAccess` or `cloudNetwork`, the retired deployment settings `devicesAutoMode` or
`devicesFullAccess`, or inherited device allowlists awaiting conversion. Each environment had
one v3 permission publication and no v1 or v2 publications. If the rollout finds affected rows,
let affected device work finish or confirm it has stopped while the old replicas and device clients
are still running. Migration `0208_convert_stored_permission_settings.sql` carries stored settings
and inherited allowlists forward with the narrower restrictions and leaves unreadable allowlists
closed. The new kernel requires permission publication v3.

## Conversation history cutover (0210)

Use this sequence in each environment for the first release that applies
`0210_normalize_conversation_history.sql`, including a standalone history release before 0211.
If 0210 is already applied, use its existing verified exports and skip the preview, conversation
cleanup and final export. Stop writers and take a fresh full dump before applying 0211.

0210 deletes conversations containing any unmarked `device_paths` event, incompatible
`permission_context`, `permission_reviewed`, `approval_requested` or marked `device_paths` payloads
after normalization, or depth-zero sub-agent histories for which the recorded ancestry cannot
establish a depth that preserves the former request. It includes all descendants of each match. The
[reviewed inventory](https://github.com/capybara-hq/core/pull/1180) found 36 direct matches in
production and 24 in local dev, all with unmarked device paths. Those counts precede the addition
of descendants. The cutover converts retained histories for the current reader.

1. **Preview the export.** From the target checkout, prepare the pinned reader in a separate
   worktree. Set `CAPYBARA_DB__URL` to a read-only connection to the existing deployment database
   that can see every org. Set `preview_dir` to a new absolute path in a private directory
   outside the repository. Preview writes transcripts and a manifest for inspection and leaves
   the database untouched.

   ```bash
   git worktree add --detach /tmp/capybara-0210-reader 7f9219a073776ac42cf142fb6e11200065a2c7ad
   pnpm --dir /tmp/capybara-0210-reader install --frozen-lockfile
   pnpm exec tsx --conditions=@capybara-hq/source packages/kernel/scripts/export-0210-history.ts \
     /tmp/capybara-0210-reader "$preview_dir" --preview
   ```

2. **Settle work and drain device notices.** Block regular traffic and keep the old API, workers,
   gateway and relevant device clients reachable for cleanup. Use the existing run abort and
   permission revocation paths for selected conversations and their descendants. Have the owner
   soft-delete each eligible chat through the web UI or
   `DELETE /api/v1/orgs/{orgId}/conversations/{id}`. This owes a `conversation_deleted` notice to
   the bound device. The root's notice also clears its descendants' state. Keep devices reachable
   and confirm delivery before notice expiry. Wait for those notices to drain from
   `capybara.device_conversation_notices` and for sandbox operation revocations and their
   acknowledgments, background task cleanup and share revocations to finish.

   Check each transcript's `deviceIds` in the preview manifest for devices that will receive
   no notice, including devices attached to a selected child of a retained chat. The list includes
   device bindings on the candidate and its ancestors and devices from the candidate's sandbox
   operations. Preserve the retained chat. Close the selected conversations' tabs and clear their
   saved per-conversation state on those devices. If the service cannot clear that state separately,
   stop the service that owns the tabs, set aside its restore state so it cannot reload, and start
   it with a fresh service session. Use the provider's equivalent service reset for a managed
   device. Keep the device's pairing, workspace and backing storage. Confirm the old tabs and
   per-conversation state cannot be restored before proceeding.

3. **Stop writers and take a full database dump.** Let any remaining legacy device work finish
   or confirm it stopped on the old installation. Stop all old kernel replicas, the web,
   device clients and any other writers. Keep them stopped through migration. Take a full
   PostgreSQL dump before the final export or any migration. With the libpq service
   `capybara` configured for this deployment and `dump_path` set to a private backup path, run
   the following commands.

   ```bash
   PGSERVICE=capybara pg_dump --format=custom --file="$dump_path"
   pg_restore --list "$dump_path"
   ```

   Record the previous image versions and keep the original configuration available for rollback.

4. **Write and verify the final export.** Use the same database in `CAPYBARA_DB__URL` with the
   migration role, which must see all orgs and be able to create or update the receipt table in
   `capybara`. Set `export_dir` to a new private location outside the repository. Use
   `/var/backups/capybara/0210-history` on production and
   `${HOME}/Library/Application Support/Capybara/ops-backups/0210-history` on local dev.

   ```bash
   pnpm exec tsx --conditions=@capybara-hq/source packages/kernel/scripts/export-0210-history.ts \
     /tmp/capybara-0210-reader "$export_dir"
   ```

   The transcript queries run in a read-only snapshot. After verifying the transcript counts and
   hashes and writing the operator-only `manifest.json`, the exporter records the absolute manifest
   path and exact conversation IDs in `capybara._history_export_0210`. Compare the final IDs with
   the prepared set and the direct count and reasons with the approved inventory. Verify operators
   can retrieve the exports and record the actual export paths in the release notes. Keep transcript
   contents and identifiers private. Have the maintainer approve any change of scope before
   migrating. A failed export records no new receipt. Use a new directory for a retry.

## Migrate and verify

1. Run the new build's `capybara migrate` against the existing database with writers stopped.
   The migration chain runs 0208, 0210 and `0211_pre_release_cleanup.sql` if pending. 0210 rejects
   a missing receipt for a nonempty deletion set, any mismatch between the recorded and SQL-selected
   IDs, unsettled sandbox operations and pending device notices. Resolve the reported condition and
   repeat the applicable preparation, dump and export. 0211 removes retired release-candidate rows
   and schema after 0210, including the database receipt. Keep the verified manifests and
   transcripts in their operator backup locations. If 0211 reports an uncopied live
   attachment or share, keep the previous images and the full dump. Reconcile only the
   affected library rows or share blobs before retrying. Running the former copy over
   the entire database can change already-migrated share references.
2. Run `capybara bootstrap` against the existing PostgreSQL and Redis to install or upgrade the
   pinned plugins. Start the new API, worker, gateway and web, then confirm the intended providers
   are available in the affected orgs. Keep regular use paused while checking the cutover.
3. **Resume existing devices.** Migrations 0208, 0210 and 0211 preserve device IDs, provider
   bindings, current device instances and local pairing credentials. 0208 carries inherited
   allowlists into the current network settings. 0210 removes selected conversations and their
   state, so devices whose tabs were cleared in step 2 of the history cutover can still serve
   other conversations. 0211 drops obsolete permission snapshots and retirement records. Devices
   on available providers keep working with their existing settings and credentials, subject to
   the current permission limits.

   - Check and resave platform and org permissions under the current keys. On the Devices page,
     check **Network access** against the intended settings. Review each local connection's owner
     ceiling and project reach. Upgrade stopped local clients in place and start them with their
     saved connections.
   - If a local device stays **Offline**, check `capybara-device status` and the client or service
     logs. Start the client if it is stopped and resolve any connection or version errors. If
     the saved credential is missing or the client reports revocation, run
     `capybara-device login --url <deployment-url>`, select the same device if it still exists,
     then restart the client or its installed service. See
     [Connected devices](../deploy/README.md#connected-devices) and the
     [device CLI](../../packages/device/README.md).
   - If a device is **Unavailable**, check whether its original provider is installed and on in
     the org. Bring that provider back if possible. Use **New device** only if the old device was
     deleted or its provider is permanently gone. For example, any device still bound to
     `@local` was already made unavailable by the provider removal in 0177. An operator with
     read access across orgs can identify those records with this query.

     ```sql
     SELECT org_id, id, name
     FROM capybara.devices
     WHERE deleted_at IS NULL AND provider = '@local'
     ORDER BY org_id, id;
     ```

4. **Verify in production and local dev before resuming normal use.** Confirm a sandboxed workspace
   read from a conversation on one existing managed device and one existing connected local
   device. If you replaced or re-paired any devices, check a workspace read on those devices too.
   Open and continue a retained conversation and check its replay.

## Rollback

To roll back after a migration commits, stop the new writers, restore the full pre-migration
PostgreSQL dump into the original deployment, and restart the previous images with their original
configuration. The transcript export contains selected histories for retrieval. Restoring it alone
would miss 0210's rewrites of retained history and 0211's schema changes. Keep Redis and object
storage in place and use the deployment's coordinated backup procedure if they also need restoration.
