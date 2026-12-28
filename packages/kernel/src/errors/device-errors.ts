/**
 * Sandbox, device, automation, skill, eval, model, and push API error codes.
 */
export const DEVICE_ERROR_CODES = {
  "sandbox.unavailable": 503,
  /** Provisioning is paused for every device provider admitted in the org. */
  "sandbox.provider_paused": 503,
  "sandbox.busy": 409,
  /** A cloud sandbox provider refused an instance with the open public network. */
  "sandbox.open_network_refused": 409,
  /** A cloud sandbox provider failed to create a device's sandbox for another reason. */
  "sandbox.create_failed": 502,
  /** A sandbox file path the kernel reads is not absolute or not under the sandbox roots. */
  "sandbox.file_invalid_path": 422,
  /** No file at the sandbox path the kernel reads. */
  "sandbox.file_not_found": 422,
  /** The sandbox path the kernel reads is a directory, not one file. */
  "sandbox.file_is_directory": 422,
  /** The sandbox file the kernel reads is over the caller's size limit. */
  "sandbox.file_too_large": 422,
  /** The device is missing, deleted, or not the caller's (never 403, so ids cannot be probed). */
  "device.not_found": 404,
  delegation_required: 409,
  outside_grant_conflict: 409,
  /** The cloud device's file system is gone at the provider; reset its files to start empty. */
  "device.files_lost": 409,
  /**
   * The cloud engine key that created the device no longer works (an E2B-format 401, or a super
   * admin retired it as dead): delete the device. Its work and creates are refused.
   */
  "device.engine_unauthorized": 409,
  /** No retained cloud credential version has this id. */
  "device.credential_not_found": 404,
  /**
   * The retained cloud credential version is still pinned by live devices, create requests or
   * erasure work, and its key was not proven dead: delete those devices first, or revoke the key
   * at the vendor and retire again with its endpoint.
   */
  "device.credential_in_use": 409,
  /** The caller may see the device but not use it (shared devices, later phases). */
  "device.forbidden": 403,
  /** The device's provider is off in its org or not loaded, or it has none. */
  "device.unavailable": 503,
  "device.provider_no_allowlist": 503,
  /**
   * A new device names no provider and its org has no default device provider serving it; the
   * message lists the providers on in the org.
   */
  "device.provider_required": 400,
  /**
   * A new device is created on a dial-in provider (or the default is one): its devices are made
   * by the machine signing in, following the provider's guide in the new-device dialog.
   */
  "device.provider_dial_in": 409,
  /** The person already has a live device with this name (case-insensitive). */
  "device.name_taken": 409,
  /**
   * A pending replacement decision of a device being retired cannot be tied to its owner
   * (corrupt row): the retirement or offboarding is refused whole until it is reconciled.
   */
  "device.relogin_unverifiable": 409,
  /** The person already has `devices.maxPersonal` live personal devices. */
  "device.limit_reached": 409,
  /**
   * The device's provider offers no file reset (its report's `reset` is false): its files are
   * kept where the provider keeps them; the message carries the provider's description.
   */
  "device.files_on_device": 409,
  /** A dial-in device's machine is not connected now (no replica holds its lease). */
  "device.offline": 503,
  /** The device's machine speaks another dial-in protocol than its provider declares. */
  "device.program_outdated": 426,
  /**
   * A machine connected for a device whose provider is off in the org, not loaded, or serves no
   * dial-in channel (`GET /device/connect`).
   */
  "device.provider_unavailable": 403,
  /**
   * B1: a cloud device's snapshot found applied limits it could not establish exactly; no operation
   * is admitted until a lifecycle action (a file reset) establishes them.
   */
  /** A cloud device's earlier instance may run legacy work no evidence can cover (8.5). */
  /**
   * A cloud device's network above its org's or the platform's ceiling, a host outside its org's
   * list, or a widening through an API token or the Platform tool (narrow only); any network
   * change on a device with an owner, which has no network setting.
   */
  "device.network_not_allowed": 400,
  /**
   * A setting the device does not have: keep awake on a device without an owner (only a computer
   * connected with capybara-device keeps itself awake).
   */
  "device.setting_not_allowed": 400,
  /** The device remembers no live private host with this id (never remembered, or revoked). */
  "device.private_host_not_found": 404,
  /** Running outside the sandbox where the device, its org, the platform or its provider forbids it. */
  "device.outside_sandbox_not_allowed": 409,
  /** The device offers no projects (project root §4.1): its provider has no `list` / `scan`. */
  "device.projects_unsupported": 409,
  /** The pending device work has no safe owner retirement snapshot. */
  "device.retirement_unsupported": 409,
  /** The device could not be asked about its directories now; the message says why. */
  "device.projects_unavailable": 503,
  /**
   * An owner browse found the device's instance not running (it stopped after being started for
   * the owner, or could not be started): retrying starts it first.
   */
  "device.not_running": 409,
  /** Not a valid project name (1-64 characters, no `/`, no control characters, not `.` / `..`). */
  "device.project_name_invalid": 422,
  /** The device already has a project with this name. */
  "device.project_name_taken": 409,
  /** The device already has the most projects allowed (100). */
  "device.project_limit_reached": 409,
  /** The device has no project with this name. */
  "device.project_not_found": 404,
  /**
   * The project's path is outside what the device lets a project reach: its browse scope refused
   * it (no reason given), or the resolved path is not one a device can hold.
   */
  "device.project_outside_mode": 422,
  /**
   * The project's path lies above the owner's home (`/`, `/home`, `/Users`, an ancestor of the
   * reported home): too broad to be a project.
   */
  "device.project_path_too_broad": 422,
  /** The project's directory does not exist on the device. */
  "device.project_path_missing": 422,
  /** The project's path is a file or a directory the device cannot read. */
  "device.project_path_unreadable": 422,
  /** The device provider refused the project's directory (its reason is the message and details). */
  "device.project_refused": 422,
  /**
   * A path relative to a device project that leaves it (composer menus §5): absolute, `..` above
   * the root, a backslash or a control character; `details: [{ path }]`.
   */
  "device.path_outside_project": 422,
  /** The device's provider cannot list its directories for its owner (no `list` / owner browse). */
  "device.list_unsupported": 409,
  /** Device sign-in (RFC 8628 style): the person has not approved the code yet; keep polling. */
  "device_sign_in.authorization_pending": 400,
  /** Device sign-in: the program polls faster than the interval; add 5 seconds and keep polling. */
  "device_sign_in.slow_down": 400,
  /** Device sign-in: the code expired before it was approved; start over. */
  "device_sign_in.expired": 400,
  /** Device sign-in: the person denied the code. */
  "device_sign_in.denied": 400,
  /** Device sign-in: no pending code matches the one given. */
  "device_sign_in.code_invalid": 404,
  /** Device sign-in: the confirmation could not hand the credential to the program; start over. */
  "device_sign_in.unavailable": 503,
  /** The machine credential is unknown or revoked. */
  "device.credential_invalid": 401,
  /** A device stream hop from another gateway replica without a valid MAC (or replayed). */
  "device.stream_hop_refused": 401,
  /** The automation is missing, deleted, in another org or not the caller's to see. */
  "automation.not_found": 404,
  /** Not a 5-field cron expression (no seconds field). */
  "automation.invalid_cron": 400,
  /** Not an IANA time zone. */
  "automation.invalid_time_zone": 400,
  /** A `once` time that is not a local date-time `YYYY-MM-DDTHH:mm[:ss]`. */
  "automation.invalid_once_time": 400,
  /** A `once` time that is not in the future. */
  "automation.once_in_past": 400,
  /** Two fire times closer than the org's `minIntervalMinutes`. */
  "automation.interval_too_short": 400,
  /** The creator or the org has as many active and paused tasks as the org allows. */
  "automation.limit_reached": 409,
  /** The org turned automations off. */
  "automation.disabled": 409,
  /** Where the task runs is inconsistent or not the creator's to use (conversation, chat, device). */
  "automation.target_invalid": 400,
  /** A tool the creator cannot pre-approve for the task (spec §7). */
  "automation.grant_not_allowed": 400,
  /** An event trigger names a source that is not an enabled trigger source of the org. */
  "automation.event_source_unavailable": 400,
  /** An event trigger names an event type its source does not declare (or a directed one). */
  "automation.event_type_unknown": 400,
  /** An event trigger's filter names a missing or unfilterable fact, or mistypes a value. */
  "automation.filter_invalid": 400,
  /** An org admin may pause, resume and delete another person's task, never edit it. */
  "automation.forbidden": 403,
  /** "Run now" and trial runs: an event automation runs only on its events (no run now, no trial). */
  "automation.run_now_unsupported": 409,
  /** An acceptance automation's trigger, agent and target are the kernel's (collaboration §4.4). */
  "automation.acceptance_fixed": 400,
  /** A work offer that is not the caller's, or does not exist. */
  "automation.offer_not_found": 404,
  /** A work offer already accepted, declined or expired. */
  "automation.offer_closed": 409,
  /**
   * A work offer that cannot be accepted now: the source no longer serves the org or shows the
   * item, the agent cannot be used, automations are off, or the acceptance automation is paused.
   */
  "automation.offer_unavailable": 409,
  /** No such automation template, or its plugin is not usable in the org. */
  "automation.template_not_found": 404,
  /** The template or its agent changed since the activation preview. */
  "automation.template_preview_stale": 409,
  /** The member already has a live automation from the template (details: `automationId`). */
  "automation.template_active": 409,
  /** A template update was offered for another hash than the template's current one. */
  "automation.template_update_stale": 409,
  "skill.not_found": 404,
  /** The skill's file routes: no such version of the skill, or no such path in that version. */
  "skill.file_not_found": 404,
  /** A skill file's stored object is missing or no longer matches its manifest (size, sha256). */
  "skill.file_changed": 409,
  /** Also a skill neither the model nor a person could use (phase D: both invocation flags off). */
  "skill.invalid_package": 400,
  /** An agent already has `AGENT_SKILLS_MAX` own skills. */
  "skill.agent_cap": 409,
  /** Sharing this agent skill with the org is already waiting for an org admin. */
  "skill.share_pending": 409,
  /** Another conversation's proposed version of this shared skill is waiting for an org admin. */
  "skill.proposal_pending_elsewhere": 409,
  /** A sub-agent conversation tried to register a skill on its agent (only the root registers). */
  "skill.subagent_register": 403,
  /**
   * A person invoked a skill (`/name`, phase D) that is not one of the agent's effective skills
   * (`details: [{ reason: "not_found" }]`) or is hidden from the menu (`not_user_invocable`).
   */
  "skill.not_invocable": 400,
  /**
   * A person's `/project:<name>`: the conversation's project lists the skill but it cannot be used
   * now (project root spec §4.6, §4.7). `details: [{ reason }]`: `gone` (the project or its
   * SKILL.md is no longer on the device), `outside_mode` (the device's current mode cannot read
   * it), `unreadable` (the read failed), `unparsable` (not a valid SKILL.md), `unsupported` (the
   * device offers no projects). Never sent as text instead: the person is told.
   */
  "skill.project_unavailable": 422,
  /**
   * Uploading or sharing a skill: an org-level skill with this name already exists in the org
   * (P3-24, F18).
   */
  "skill.name_exists": 409,
  "skill_change.not_found": 404,
  "skill_change.already_decided": 409,
  "trajectory.not_found": 404,
  "eval.run_not_finished": 409,
  "eval.case_too_large": 413,
  "eval.call_not_found": 404,
  "eval.set_not_found": 404,
  "eval.case_not_found": 404,
  "eval.case_exists": 409,
  "eval.too_many_cases": 409,
  "eval.agent_mismatch": 409,
  "eval.compact_not_replayable": 422,
  /**
   * The case snapshot holds a recorded record replay cannot read (a permission context with an
   * unsupported version or invalid payload, an invalid tool-result review, model calls out of
   * step / attempt order): the case cannot be replayed, and the failure is the snapshot's, never
   * the provider's.
   */
  "eval.snapshot_invalid": 422,
  "eval.run_not_found": 404,
  "eval.token_cap_invalid": 400,
  "eval.run_finished": 409,
  "eval.nothing_to_replay": 409,
  "eval.candidate_invalid": 400,
  "model.unconfigured": 409,
  "model.purpose_unknown": 404,
  "model.provider_not_found": 404,
  /** No such model the org sees (unknown, not listed by its provider, or disabled by the platform). */
  "model.not_found": 404,
  /** An extension's `ctx.models.embed` call was denied by a `model.request` policy hook. */
  "model.hook_denied": 403,
  "model.budget_exceeded": 429,
  "model.budget_currency_mismatch": 409,
  "model.budget_unavailable": 503,
  "eval.result_not_found": 404,
  /**
   * A push registration names a provider that is not loaded or whose credentials do not cover
   * its app id (mobile app spec §9.2).
   */
  "push.provider_unavailable": 422,
  /** No push registration of that id belongs to the caller. */
  "push.registration_not_found": 404,
} as const satisfies Record<string, number>;
