# Writing tools: Sandbox and Skill builtin tools

Part of [SKILL.md](../SKILL.md).

## Kernel builtin tools: sandbox and skills

Builtin tools (`BuiltinTool`) have three optional extras over extension tools: `timeoutMs(input)` overrides `tools.timeoutMs` per input (an extension tool declares a fixed `ToolSpec.timeoutMs` instead, cut to `tools.maxTimeoutMs`; a builtin's is not cut); `spillChars` gives a spill threshold lower than
`tools.outputSpillChars` (the smaller of the two is taken); `unavailable()` returns the English reason it is unavailable in this deployment (the registry reports
unavailable accordingly). The name of a new builtin tool must be added to `BUILTIN_TOOL_NAMES`. When a builtin tool writes its own events, use `ctx.runId` and a unique idempotency key, and commit them in
the same transaction as the business rows.

**Sandbox tools** (Ruling M12: keys contain no dots): `Bash`, `Read`, `Write`, `Edit`,
`Glob`, `Grep`, `Deliver`, `FetchAttachment`.

- They exist only when the agent definition references them explicitly (`DEFAULT_AGENT_TOOLS` does not include them); when the deployment has no sandbox extension they are reported unavailable (`unavailable()`).
- All run in the conversation's **device** (spec `docs/superpowers/specs/2026-11-07-environments-design.md` §4.1, §4.2 items 8, 9, 12): `inToolSandbox`
  first calls `ConversationDevices.forTool(orgId, rootConversationId)`, which binds a still unbound root conversation once (an IM thread to the
  owner's still usable IM default, else the owner's default device; `UPDATE … WHERE device_id IS NULL`) and checks
  `DeviceAccess.usable` for the conversation's **owner** on every call, so a conversation never reaches another person's device; an
  anonymous IM sender's conversation has no device (`sandbox.unavailable`, an anonymous-specific tool error). Then
  `SandboxService.withOperations({ orgId, deviceId, holderConversationId, actor }, invocation, …)` (the managed
  operation route, the only one: `inToolSandbox`; every provider call admitted and claimed under the run's
  execution claim, the marked `device_paths` recorded first by the required managed writer; instance created lazily, see
  `.agents/skills/writing-device-providers`), passing the lock-linked signal to every provider call; path leases (`withPathLease(deps, session, …)`)
  are on the device. `mapSandboxError` turns `device.not_found` / `forbidden` / `unavailable` / `files_lost` into actionable tool errors,
  and a provider that can't be reached (`SandboxProviderUnreachableError`, see writing-device-providers) into `SANDBOX_UNREACHABLE_TEXT` (never connected: nothing ran,
  retrying won't help) or `SANDBOX_CONNECTION_DROPPED_TEXT` (broke mid-call: check before retrying), `kind: "unavailable"`, the raw error warned
  as `sandbox provider unreachable`.
  Paths go through `checkToolPath`, never the device's tier or its outside-sandbox setting: the
  operation's admitted scope bounds every path, as for `Bash` (project roots plus directory grants,
  protected paths excluded; the device enforces it per native request, the review proposes a
  crossing for a path outside it), so the kernel checks only the shape. `Deliver` and project skill
  reads use the same check, and `write` / `edit` reject the skills root (`checkToolWritable`).
  **The working root** (`SandboxSession.workingRoot`: the one the held device context evidence
  names, which admission's `workingRootFor` decides with `workingRootOf`, and a reviewed call's
  root must equal it): `Bash` runs there (a background command `cd`s into it while its
  task files stay in the workspace), `Glob` / `Grep` default under it, and a **relative** `file_path`
  (`checkFilePathShape`: no `~`, no `..`, no empty segments) resolves against it (`resolveToolPath`)
  before `checkToolPath`, which the working root never widens. The first-use notice names it when it
  is a project's root. A conversation is bound at create (`POST /conversations`
  `deviceId`, checked with `usable`; without it the owner's default) and its device is read at `GET …/conversations/:id/device`.
- Timeout: `Bash` = `min(timeout ?? 120000, sandbox.limits.maxCommandSeconds * 1000)` milliseconds plus a margin (margin =
  `tools.timeoutMs` + `sandbox.lockWaitSeconds`, covering lock waiting and creation / resume); a `timeout` above the limit is lowered to it and the result says so.
  The other sandbox tools use only the margin (deliver twice). The provider's command time limit arrives first, the model gets `timedOut`, and the sandbox remains usable as usual.
- Parameters follow Claude Code: `file_path` (`Read`, `Write`, `Edit`, `Deliver`; `Read` and `Deliver` also take `file_id` instead), `old_string` / `new_string` / `replace_all` (`Edit`),
  `timeout` in milliseconds (`Bash`), and for `Grep` `-i`, `output_mode` (`files_with_matches` by default, `content`, `count`), `-n`, `-A` / `-B` / `-C`,
  `head_limit` and `offset`.
- `Grep` / `Glob` walk a directory with ripgrep when the device has it, else grep / find, chosen inside one shell
  command (`tools/builtins/sandbox/search-command.ts`, no extra round trip). Both skip `ALWAYS_SKIPPED_DIRS`
  (`.git`, `.hg`, `.svn`, `.jj`, `node_modules`) and include hidden files; ripgrep also skips what `.gitignore` /
  `.ignore` / `.rgignore` ignore and binary files, and sorts by path so `offset` pages a stable order. A path given
  explicitly is always searched (only directories met while walking are skipped), so the model reaches an ignored
  directory by passing it as `path`. A single-file `Grep` always uses `grep -I`. Both branches print the
  `grep -H --null` format, so one parser serves both.
- `Read` takes `file_path` xor `file_id` (an attachment or artifact id of this conversation or its root; no device needed), `offset` / `limit`, and `prompt`. Code `tools/builtins/sandbox/read.ts`; spec `docs/superpowers/specs/2026-11-19-vision-read-design.md`. An image (sniffed PNG, JPEG, GIF, WebP, at most 5 MiB) is stored as a `read` attachment copy (`read-images/<id>`, bound to the calling conversation, so a sub-agent's copy belongs to the child; `storeRead` is called outside any transaction) and the result carries `media`; a chat model with vision gets it shown in the next request, one without vision has the organization's `vision` purpose read it (the answer is the result's paragraph; `prompt` is the question) and the request shows `[Not shown to you: this model cannot view images.]`. The conversation's cap (`attachments.readMaxBytesPerConversation`) leaves the image not stored and not shown. A PDF returns a fixed text (its `%PDF-` head is recognised; Read does not parse it); text files keep numbered lines. `keyArgs` are `file_path` and `file_id`. Listed when a sandbox is usable, or when an object store is available (then only `file_id` works). Results of `file_id` reads record no file state, so they never feed the read-before-write guard.
- **Images in any tool's result** (spec `docs/superpowers/specs/2026-11-25-tool-result-images-design.md`, `tools/result-images.ts`): the pipeline stores each image block of a result (builtin, extension or connector) as a `read` copy of the calling conversation and appends it to `tool_result.media`; a tool never names an attachment. A block is stored when it is among the first 10 of the result and at most 5 MiB (checked before decoding), sniffs as PNG / JPEG / GIF / WebP, and decodes whole within 40 megapixels (`checkResultImage`); its line in the result is `[Image (<type>, <size>, W×H), file_id <id>]`, otherwise `[Image (…) not stored, so not shown: <reason>]`. The run's signal is checked before each image: once stopped, the rest read "not stored" and the tool's result is still written. The web shows the copies as thumbnails on the call's row (the download route serves `read` copies to whoever can open the conversation; they are never listed).
- `Deliver` takes `file_path` xor `file_id`: an attachment, `read` copy or artifact of the calling conversation, its root, or a sub-agent conversation below it (so a parent can deliver a child's screenshot), read from the object store with no device; source path `file_id/<id>`. Listed without a usable device when the object store and the file lookup exist.
- Read before write: `Write` on an existing file and `Edit` fail unless the conversation has `Read` the file (or wrote it itself) and it is unchanged since. The
  decision comes from the display-only `view.file` `{path, size, sha256}` each `Read` / `Write` / `Edit` result records, so every replica decides the same; `Write` reads up
  to 10 MB of the old file for the digest and fails when the old content cannot be read for a reason other than the file being gone.
- Old keys: the kernel reads only the current tool keys (no compatibility before 0.1.0). Migration 0063 rewrote the release-candidate keys in stored grants, pending
  approvals and questions, and 0139 those in agent versions and templates (and deleted the grants 0063 could not map); a call or a saved definition with an old key is
  an unknown tool. `terms-tool-key` keeps old keys out of the code (the migrations aside); replay has no frozen copies of the old texts.
- Spilling: `Bash`'s `spillChars` is 30000, and large output is read as usual through `ReadToolOutput` / `{"$output": id}`.
- Result prefix notices (English): on first use `Device started (first use in this conversation)…`, on a new instance
  `The device's instance was restarted; files are kept, running processes and /tmp are gone.` A sandbox call copies no attachment: `FetchAttachment` is
  the only way one enters the device, writing one file under the workspace's `attachments/<conversation>/` (the first 12 hex digits of the root
  conversation id) and returning the same path for the same file every call; the other tools' descriptions say so and name the tool.
- Default policy is allow; the device sandbox holds every call under every profile, and the
  **command review** above judges commands and writes before they run. The organization security
  table can deny a tool or require a fixed human approval under any profile. Read the current
  policy again at final admission. The file tools reach what the
  operation's admitted scope reaches (`checkToolPath`), under every profile and whatever the
  device's outside-sandbox setting.
- `Deliver` puts a file into object storage (`kernel/<orgId>/artifacts/<conversation>/<id>`, limit `sandbox.deliverMaxBytes`),
  appends an `artifact_created` event, and the web "Artifacts" tab is rebuilt from the log.
- Delivery scope: `storeArtifacts` delivers the same bytes once per run since the person last spoke (`user_message`, answered /
  skipped question); a repeat creates no artifact and returns the repeat text; version-aware by `sourcePath`. Spec
  `docs/superpowers/specs/2026-11-19-truthful-delivery-design.md` §2: `EventLog.readDeliveryScope`, pure `findRepeat`, `sha256` in
  `artifact_created`, idemKey `artifact:<runId>:<boundary>:<sha256>:<lastOfSource>` for parallel calls, and one cleanup rule (an
  upload whose returned event is not the one generated is deleted and becomes a repeat). No process state, no new lock.

**Background tasks** (spec `docs/superpowers/specs/2026-11-05-background-bash-design.md`; code `packages/kernel/src/background/*`,
`tools/builtins/sandbox/{bash,task-output,task-stop,task-list}.ts`):

- `Bash` `run_in_background: true` reserves a `capybara.background_tasks` row first (counted against `sandbox.background.maxTasks` under a
  per-root-conversation `XactLock`; the row records its `device_id`), writes the durable launch intent and starts the task through the
  managed route under the call's admitted operation scope (`background.start`, output in `<working root>/.capybara/tasks/<id>.out`),
  then records the exact `SandboxExecutionRef` it returns (`launch_state` `acknowledged`). The poll,
  `TaskOutput` and `TaskStop` act only by that ref (`background/managed.ts`). The call returns at once, and
  `timeout` is the task's own limit
  (default and cap `sandbox.background.maxSeconds`, itself at most `sandbox.limits.maxCommandSeconds`). A failed launch finishes the row `failed`; a full sandbox is refused with
  "N background tasks are already running; stop one with TaskStop or wait for one to finish, then retry".
- `TaskOutput {task_id, block?, timeout?}` (block default true, timeout 30 s, at most 600 s and the run's time left, checked every 2 s) returns
  the status and the output since this conversation's last read (`read_offset` in PG, spilled like any large result); `TaskStop {task_id}`
  claims the task (`stopping_at`) and calls `background.stop` on its exact ref (a grace, then a kill on the device). Both are `defaultPolicy: "allow"`, offered whenever
  `Bash` is (the registry adds them, `BASH_COMPANION_TOOLS`), given to sub-agents, and go through `SandboxService.ifRunning` (see
  `.agents/skills/writing-device-providers`). A conversation reads and stops only its own tasks.
- `TaskList {status?: "running" | "all"}` (no required input; default `all`) lists the calling conversation's own tasks (owner
  `conversation_id`, never a sub-agent's or another conversation's): running ones first (oldest first), then the
  `TASK_LIST_FINISHED_LIMIT` (20) most recently finished, each with id, description, status (`running`, `completed`, `failed`,
  `timed_out`, `stopped`, `lost`), elapsed time, exit code and output path; then a "Sub-agents" section with the sub-agents
  it dispatched itself (`readChildAgents` in `conversations/agent-tree.ts`: live children with a dispatch row, never
  grandchildren; agentId, description, latest run status, `aborted` shown as `stopped`), same cap. It reads PG only (statuses
  are the poller's or a tool's last ones), is `readOnlyHint` + `defaultPolicy: "allow"`, a Bash companion like
  `TaskOutput` / `TaskStop`, and `TaskOutput`'s not-found error points to it.
- A finish (poll, `TaskOutput`, `TaskStop`, or a person's stop from the panel) is one conditional update from `running` plus the
  model-visible `background_task_finished` event (idempotency key `background_task_finished:<taskId>`) in the same transaction. A finish a
  tool result already showed the model is `reported: true` (one short line, never wakes); a person's stop is `stoppedBy: "person"` (never
  wakes), the stop of a conversation being deleted `stoppedBy: "deletion"` (never wakes; the delete marks the conversation deleted first). The event is absorbed like an interjection (a mid-run message) and wakes an idle conversation by the rules of the background Bash spec §3; they live in `RunQueue.ensureRun` (`background/wake-rules.ts`), which applies them to a sub-agent's `subagent_delivery` too (agent map spec §5.3: `run_started.trigger: "subagent"`, the delivery's `triggerAccountId`, never for a stopped child's `aborted` finish; every run of a child that ends, a wake run included, delivers its finish) and to sub-agent conversations (woken by their own tasks and their own sub-agents' deliveries, with the queue and the trigger account's access read on the root; wake runs carry the root's budget window as `budget_run_id`). A background sub-agent keeps its running tasks when its run ends on its own (a stopped one has all of them stopped, a fork invocation's child those of its run, `stoppedBy: "subagent_end"`, `Waits.childFinished`); stopping a run leaves its tasks running.

**Skill tools**:

- `Skill {skill, args?}` (`args` renders the skill as a person's `/name args` does) is not in the agent definition and is added automatically by the registry: it appears when the conversation log has a skill catalog snapshot `skills_catalog` (resolved from the
  agent version at run start, written only when it differs from the previous one, Ruling M17; the agent's own skills, the org skills it shared and every skill on in the org that its `disabledSkills` leaves on: `agentSkills` in `skills/usable.ts`, skills default-on spec §3, §4). It resolves the name to a skill id, version and `source` (object prefix) from the **latest snapshot**,
  fetches files strictly by `source`, and checks size and sha256. A `source` of the form `platform:<object prefix>` is a platform skill version (plugin scope
  phase 2, ruling D2) read from the `deployment/` store (`skillFileStore`); any other source is an org prefix under `kernel/<orgId>/`. `findSkillVersion` accepts a
  platform version for the entry's own id or for the platform skill an org copy with that id links to (a linked copy keeps its id), and nothing once either is deleted. A skill with other files is copied into the device at `/skills/<name>@<digest>/` (the first 12 hex digits of the sha256 of the version's file manifest, so versions coexist; marker `/skills/.capybara/<name>@<digest>.json`; read-only, scripts have no executable bit,
  the result tells you to run them with `sh` / `python3`; files left by older versions are listed as ignorable, Ruling M18). Old version directories accumulate in the
  device, which its conversations share: nothing deletes them (no delete primitive; another conversation may still use that version) until the files are reset or
  the device is deleted. When the agent has no sandbox tools only the body is returned.
  The first catalog goes into the system cache segment, and later changes are rendered at their position as English reminders (append-only), so a change reaches the model only at **the start of the next run**.
- **Skill files for people** (skill file browser spec): the skill page reads a version's files through `SkillFiles` (`skills/skill-files.ts`), never through the Skill tool: `GET /api/v1/orgs/:orgId/skills/:id/files?version=` lists the manifest (Platform op `skills.list-files`), `GET …/files/content?version=&path=&limit=&inline=` serves one manifest path (nosniff, sandbox CSP, attachment unless `inline=1` for a raster image, never inline HTML / SVG, `x-content-truncated` when `limit` cut it; `as=url` answers `{ url }`, a short-lived presigned attachment URL of that object after the sha check, for a native shell's Download, 400 with `limit`), and `file-preview@1` previews them (`…/files/previewers`, `…/files/previews/:plugin/:previewerId`, embed tokens with `{ skillId, version?, path }`; writing-extension-ui "File previewers"). All read with `readSkillFile` (the Skill tool's reader): the whole object is hashed against the manifest on every read (409 `skill.file_changed`), `keepBytes` only bounds what is kept in memory; visibility is `GET /skills/:id`'s (`SkillsService.resolve`), so a platform skill switched off in the org is 404 on every route at once.
- **Catalog budget** (skills default-on spec §7): each catalog line is `- <name>: <description>` (description flattened, cut at 300
  code points), and the described lines of a snapshot may take `skills.catalogBudgetChars` characters (hot, default 16000). Run start
  ranks the entries (the agent's own and the org skills it shared, builtin, the org's own, then plugin skills; by name within each)
  and the ones past the budget
  are recorded with `nameOnly: true`; every listing renders them after the described lines under `More skills (names only; call Skill
  with the name to read one):` as names joined by `, `. `Skill` loads a name-only skill like any other. The cut is logged as
  `skills.catalog_over_budget` (info) at every run start while the catalog is over budget, whether or not a new snapshot is
  written; the 1000-entry cap (`SKILLS_CATALOG_MAX`) stays.
- **Qualified names** (phase B, spec §9.3): `Skill` also accepts `<plugin>:<name>` (Claude Code's namespace syntax, e.g. `superpowers:brainstorming`). An exact name wins; otherwise the prefix must equal the skill's `plugin` in the snapshot (the catalog item it was installed from), else the usual "not in the skills catalog" error listing the names. The catalog shown to the model keeps plain names, and the tool definition is unchanged (`maxLength: 64`, so a longer qualified name is refused by the schema while the plain one works). Skill bodies are never rewritten.
- **Project skills** (project root spec §4.5): `project:<name>` is reserved for the bound project (never a plugin's qualified name). `Skill` resolves it from the latest `project_root` of the calling conversation (a sub-agent's is the copy of its root's that its run start recorded, so what it was shown is what it can load), reads `<root>/.agents/skills/<name>/SKILL.md` through the device (`inToolSandbox` + `readFile`, 1 MiB), renders args and `${CLAUDE_SKILL_DIR}` as the skill's directory on the device, and copies nothing; no project, an unavailable one, an unlisted name, a path the recorded root makes unclean (the shape check's cause named, nothing read), a missing or invalid file or a device error is an actionable `ToolError`; a read outside the scope the device admits is the device's refusal (`SCOPE_DENIED_TOOL_TEXT`, managed-builtins.test.ts). A person's `/project:<name>` (`SkillInvoker`, `skills/invoke.ts`) reads no device at send time: it records a stub telling the agent to load the skill with `Skill` (an agent without `Skill` is refused with `skill.project_unavailable` `skill_tool_off`, and its `/` menu lists no project skill); entries come from the latest `project_root` (`GET …/invocable-skills?conversationId=`, `source: "project"`), an unavailable latest project is 422 `skill.project_unavailable` with `details: [{ reason }]` (its recorded reason), and an unlisted name stays `skill.not_invocable`.
- **Skills are on by default** (`docs/superpowers/specs/2026-11-12-skills-default-on-design.md`): a definition stores only what it turns off, `disabledSkills` (`{ kind: "plugin", plugin, skills: "all" | [names] }`, where `"all"` also covers skills the plugin gains later, or `{ kind: "skill", skillId }` for an org skill without a plugin; `canonicalDisabledSkills` / `skillDisabled` in `agents/definition.ts`). A save checks the entries it adds (`assertDisabledSkills`, 400 `validation_failed` at `disabledSkills.<i>`): builtin plugins and skills, the agent's own skills and the org skills it shared cannot be turned off. `skills` keeps only `writePolicy`; `skills.orgSkills` / `skills.pinned` are refused as unknown keys (migrations 0116 and 0140 removed them from stored definitions, logs and eval snapshots).
- **No pinning**: run start reads no skill bodies, `skills_catalog` has no `pinned` and request building renders no pinned skills (a release-candidate snapshot's `pinned` is ignored). When the snapshot has a `claude-code` skill it also carries the fixed English tool-name map (`toolMap`, `runtime/context/claude-tools.ts`: `Bash` -> `Bash`, `Skill` -> `Skill`, `Task` / `Agent` -> `agent` when the agent has it, else not available, …). See `.agents/skills/replay-evals` for the drift rules.
- **Manual skills and `/` invocations** (phase D, `docs/superpowers/specs/2026-10-27-phase-d-manual-skills-design.md`): a skill version records its invocation keys (`manifest.invocation`: `disable-model-invocation`, `user-invocable`, `context: fork`, `agent`, `argument-hint`, `arguments`). A **manual-only** version never enters the `skills_catalog` snapshot or its change reminders. A person invokes a skill of the conversation's agent with `/name args` (`POST …/messages` `skill: { name }`, a bare name or `<plugin>:<name>`, `skills/invoke.ts`; the `/` menu reads `GET …/agents/:id/invocable-skills`). The kernel resolves it at send time and renders it with the SDK's `renderSkillInvocation` (nothing executed; arguments ≤ 10 000 and the rendered result ≤ 200 000 characters), or refuses with 400 `skill.not_invocable` / `validation_failed` or 503 without writing anything. A `context: fork` invocation starts its own run that dispatches a sub-agent before any model call and waits for its report. The rendered text is the message's `content[0]`, the non-model-visible `user_message.skill` records what ran. `Skill` is offered once the log holds a catalog snapshot **or** any `user_message.skill`, so an agent whose skills are all manual-only can still copy an invoked skill's files (#904: an inline invocation renders `${CLAUDE_SKILL_DIR}` and its files line under the conversation device's skills root as last known, `knownSkillsRoot`: its instance's handle, else `/skills`; and while that invocation is in context, not covered by a summary, `Skill` with the same version and arguments copies the files and names their directory without repeating the instructions, `invokedInContext`); it loads an invoked manual-only skill by the version the message recorded (while the skill is still effective for the agent, else the "removed" text), and puts a line before a forked skill's body (run it through `agent` with its sub-agent type, or follow it yourself). Its spec (description, schema) is unchanged. A **forked** skill (`context: fork`) invoked by a person runs as a sub-agent (call id `skill-<seq>`, no `tool_call` in the parent's log; hooks and `usage.report` carry that `parent.callId`), and its report is the model-visible `skill_fork_result`.
- **Authoring skills** (spec `docs/superpowers/specs/2026-11-10-skill-authoring-via-platform-design.md`): there is no `SkillWrite` tool. An agent writes a skill directory in the sandbox, zips it and calls the Platform operation `agents.register-skill` with `{ filePath }` (code `platform/ops/agent-skills.ops.ts`; the package goes through the one reader `readSkillPackage`, `SKILL_PACKAGE_MAX_BYTES`, at most 50 skills per agent). Skills enter only as zip packages, with no text form.
  - Only the agent's current owner registers, deletes or shares its skills; a sub-agent conversation is refused. The operation is unavailable when the Platform tool is off or read-only, or no person is present.
  - Confirmation: a private agent the actor owns with `skills.writePolicy !== "ask"` is `personal` (confirmation card, rememberable) unless the actor is an org admin who maintains a live shared org skill (`mayApplyOrgVersions`: then `org`, because the package name is unknown before the card and the registration may apply a shared skill's version at once); a shared agent or `writePolicy: "ask"` is `org` (confirmed every time, remembered grants do not apply). `writePolicy` is read from the agent's **current version** at execution time (R5). Sharing (`agents.share-skill`) is `org` for an org admin and `personal` for a non-admin owner; org admin decisions are human only.
  - The same name is a complete new version. On success a catalog snapshot is appended in the same transaction, so the next step of the same run can `Skill` it (the first catalog mid-run adds `Skill` to the tool list and invalidates the prompt cache once).
  - Invocation keys: the frontmatter of `SKILL.md` is read from the package; a manual-only version never enters the catalog snapshot (see "Manual skills" above).
  - Shared skill = org skill (scope `org`) with `origin_agent_id` and `maintainer_account_id`, no fork; the original agent keeps it. A maintainer's registration of the same name applies the new version at once when the maintainer is an org admin (confirmed as `org`, every time, never remembered); another maintainer's becomes a version proposal for the org admins, tried only in the proposing conversation. `customSkills = deny` refuses sharing and new versions of shared skills, not registration.
