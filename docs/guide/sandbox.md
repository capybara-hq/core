# Devices and sandboxes

Agents run commands and produce files in a **device**: a sandbox with its own files that a person's conversations share. Each member gets a default personal device ("Personal" / 个人设备) in each org, created the first time they need one once a sandbox extension is enabled, and can create more under "设备" / "Devices" in the left navigation (at most `devices.maxPersonal` per org, default 10, the default one included). Devices are personal: only their owner sees and uses them.

- **A conversation works in one device.** It is bound when it is created: the device picked in the composer (before the model), else the person's default; it stays bound, and its sub-agents use the same device. Changing device means a new conversation. Conversations of one device see each other's files. A conversation may also bind one of the device's [projects](#projects).
- **Who may use a device is decided by the conversation's owner**, never by the agent: an org agent used by two people works in each person's own device. Access is checked again on every sandbox tool call; once the device is deleted, or its owner left the org, the conversation's sandbox tools fail (`device.not_found`) instead of switching to another device.
- **Instances are disposable, files are not.** A device's instance is suspended after `sandbox.limits.suspendAfterIdleMinutes` (10) with no command from any of its conversations (files are kept; processes end, so a long-running server does not survive), resumed by the next command, and destroyed after `sandbox.limits.destroyAfterInactiveDays` (7) of disuse; its files stay until the device is deleted, and the next use starts a new instance on them. Deleting a device destroys the instance and the files (in a background job).
- **Lost files** (the provider lost them): the device page offers "Rebuild files" (重建文件), which empties them (`POST /api/v1/orgs/:orgId/devices/:id/files/reset`, done by a background job); the next use starts with an empty workspace.
- **IM conversations** (Slack, Lark) use the person's IM default device: `/device` in a direct message to the bot lists the devices, `/device <name>` picks the one for the next new conversation (after `/new`). Without a choice it is their default device. Anonymous IM guests have no device, so sandbox tools are unavailable to them.
- **Paths in a shared file system**: attachments are placed in the workspace's `attachments/<conversation>/` (the first 12 hex digits of the root conversation's id), and skill files in `skills/<name>@<digest>/`, so conversations and skill versions don't overwrite each other. A device with an owner reports its three roots in its hello; every kernel tool builds paths from them.

The API is `/api/v1/orgs/:orgId/devices` (list, create, rename, delete, reset files; `agents.use`, human users only) and `POST /api/v1/orgs/:orgId/conversations` takes a `deviceId`. Device providers (`device-provider@2`, several side by side): Docker, E2B, or the `device-local` plugin for computers connected with `capybara-device`. Each device records its provider; after the super admin switches provider, the old provider's devices show as unavailable until it is back (their files are not migrated).

A computer running `capybara-device` connects to `<http.publicUrl>/device/connect`, which a replica with the `gateway` role serves (the web app forwards the WebSocket upgrade there when roles are split, `CAPYBARA_WEB_GATEWAY_URL`). See [Connected devices](../deploy/README.md#connected-devices) for the route, the proxy and the certificate.

## The sandbox and permission profiles

A permission profile decides who can approve work. Commands start inside the sandbox.
On a connected computer the following rules apply.

- **Scope**: the project root (or the workspace), scratch and the detected tool directories. Writes
  stay inside the scope; protected paths (`~/.ssh`, `~/.aws`, cloud CLI configs, `.netrc`, `.npmrc`,
  browser profiles, Keychains, the device's own state, shell startup files, `.git/hooks`, launch
  agents, systemd user units, autostart and the crontab spool) stay closed even inside it.
- **Network.** The public internet and localhost are open. Private hosts require individual
  approval. Link-local, metadata and Unix sockets stay closed. The sandbox proxy checks the
  resolved address before connecting.
  HTTP(S)- and SOCKS-aware tools work on any port; a tool that ignores proxy variables (plain
  `ssh`) does not connect (`GIT_SSH_COMMAND` with a SOCKS `ProxyCommand` does). Behind a router
  that answers every name with a fake `198.18.0.0/15` address (fake-IP mode), the proxy looks the
  name up over DNS-over-HTTPS (Cloudflare, then Google, at IP addresses) and refuses the connection
  when that fails.
- **Environment**: a minimal one (`PATH`, `LANG`, `HOME` set to the working root, a private temp
  directory, the tool homes, the proxy variables). Commands never see the device program's
  environment or its tokens.
- **Running outside the sandbox.** A `Bash` call with `sandbox: "escalated"` and a
  justification requests permission to run as you. Review the exact command, device and
  working directory. The server switch alone authorizes no command.

New conversations on a connected computer start in **Request approval**. In the composer,
confirm the device, scope and expiry before switching to **Approve for me** or **Auto**
(Full access). Private hosts are excluded by default. Check whether the grant includes
running outside the sandbox. The table applies within the granted scope. Outside it,
the owner must decide in a signed-in session. An IM card links to that review.

| Request | Request approval | Approve for me | Auto |
|---|---|---|---|
| Device work inside the scope and the network | Runs | Runs | Runs |
| Running a call outside the sandbox or a sensitive command (`sudo`, credential reads, force pushes, ...) | Asks you | Review model | Approved automatically within the device's ceilings, recorded; the review model when the command touches credentials, or when a sub-agent asks |
| A tool call that asks (a platform operation, a connector or extension tool) and is addressed to you | Asks you | Review model | Runs, recorded |
| An approval addressed to another role or account (an org admin, a super admin) | That role or account | Same | Same |
| Secure input (secret fields only you can enter) | Secure input request | Same | Same |
| A result shown once to you (an initial password, an invitation link) | Runs after approval; the result shows it | Review model, then the result shows it | Runs; the result shows it |
| A fixed deny (deny rules, platform and org denies, protected paths), beyond a ceiling | Denied | Denied | Denied |

Automatic approval keeps the sandbox and command review in place. When the review model is
unsure or unavailable, it asks you. The tool row records how the request was approved.
The kernel audits automatic device and tool decisions. Actions that require a person always need that person.
Conversation grants last up to 24 hours. Automations require a separate grant per task for
up to 30 days. An unattended run blocks if it needs an approval it lacks.

Review and renew before expiry. A continuous renewal covering the same work keeps that work
running. Narrowing, revoking or letting a grant expire stops only work that depends on the
lost access. Offline machines enforce the last deadline they received. A pending renewal
may arrive too late, in which case you must start the work again.

**Secure input.** When a tool needs a secret (an API key, a password), the agent asks for it in a
secure input request on the web instead of in the chat: you type the values and submit (or cancel),
and the agent only learns that it was submitted. It is asked under every profile, never decided by
the review model, and never shown in chat apps (they link to the web).

Upgrade the provider and kernel together. A provider using the old contract cannot load.
See the [release sequence](../deploy/release.md#device-provider-and-protocol-cutover).

**Devices without an owner** (Docker, E2B and other provider-run devices): the container or microVM is the sandbox. Its whole file system is the scope and
its network, which the sandbox extension enforces, is the sandbox network. There are no directory
crossings and nothing runs outside it; the profiles differ only in who approves. Only providers that declare private host support can offer an individual host approval.

Who controls access depends on whether the device has an owner.

- **Super admin** sets the public network policy for devices without an owner. The
  [network settings](#sandbox-networks-org-settings) start with no public hosts allowed.
- **Org admin** can restrict that policy for the organization. Removing an organization
  restriction requires interactive confirmation in the web app.
- **Device owner.** At `capybara-device login`, choose whether this deployment may run
  outside-sandbox commands and whether it may start host services. Both default to off.
  Each allows native code to run as you. Connect only to a server you trust. You can turn
  off server permissions on the device page or lower the machine's maximum there. Only
  local action can raise the maximum again. Offline reductions stay pending until delivery.
  After login, confirmations happen in your signed-in session without system dialogs.
  Approve a platform plugin's named host service and exact files digest separately from
  calls to it. Every local-agents daemon update requires fresh approval on each device.
  The super admin's deployment-wide revision review (#1940) cannot supply that consent.
  Connected computers allow reads outside the deny list and writes in the workspace,
  project and temporary directory. Extra writable directories last one conversation.
- **Device without an owner** follows the effective organization policy. On the device
  page, compare the target with the network confirmed on the instance. The next use reconciles pending
  changes. Replacing an instance for a network change preserves its files. If the
  provider cannot apply the policy, keep the instance isolated. Missing confirmation
  or an unavailable provider does not establish access. Rebuilding lost files is a
  separate action that starts with an empty workspace.

A crossing beyond a ceiling is unavailable under every profile, with an error naming who can
change it (the device owner on the computer, an org admin, or the super admin). If the device
cannot enforce its sandbox (no OS sandbox on a connected computer), every profile refuses every command
with a clear reason instead of running unsandboxed.

## Private hosts and the browser

Approve the exact host for the current run or explicitly remember it for this device in
this org. Revoke remembered hosts on the device page. A site action and permission to
connect to the host are separate decisions. Neither requires running outside the sandbox.

For [#1427](https://github.com/capybara-hq/core/issues/1427), the browser uses a separate
private context and proxy per conversation on the connected computer. Shared tabs and other
conversations cannot use its cookies or route. Loopback ports require separate, expiring
grants. Revocation or loss of coverage closes affected access. After 30 minutes without a
private tool call or verified interactive viewer input, the private session closes even for a remembered
host. Watching the panel, waiting for a handoff and automatic refreshes do not extend it.
The next authorized use opens a fresh context and may require another sign-in.

## Command review

Under every profile, every `Bash` command (foreground and background launches) and every kernel
file-tool write outside the workspace passes a **command review** before it reaches the device. It
is a kernel step, not an extension hook, so it runs for every device, and it fails closed: a
review error, timeout or unreadable answer is a question, never an allow.

- **Stage 1, the rules**: a pure function over the parsed command (shell words, pipes,
  redirections, `&&` / `;` chains, `bash -c` / `sh -c` / `eval` unwrapped one level) and the
  run's facts (working directory, workspace root, attended or not). Each rule answers allow,
  ask, deny or unsure; the strictest wins. Deleting outside the workspace, sending a secret away,
  force-pushing a protected branch and similar are deny or ask.
- **Stage 2, the classifier**: a model call (purpose `review`, `sandbox.review.*`) decides what the
  rules cannot. The model sees the command and the last person messages only, bounded by
  `sandbox.review.messageTokens`.
- **Outcomes**: **deny** does not run the command and tells the model why and to do the work another
  way; **ask** shows a card (run once, or allow this kind for the conversation) and resumes the run
  with the person's decision; **allow** runs it. 「本会话允许同类」 remembers the rule that hit for
  the conversation, not the exact command text, and allows a later line only when everything it
  asks about was granted; a deny rule is never grantable, credential prints, links to secrets,
  dynamic paths and `sudo` are asked every time, and a classifier-decided ask has no rule to
  remember, so its card offers once only. Inline interpreter code (`python -c`), fetched packages
  (`npx some-tool`) and scripts the agent itself wrote are reviewed as code the rules cannot read. An unattended run
  (an automation's run) never waits: an ask is refused with a note the model reads, and the run
  continues. Existing `ctx.hooks` policy hooks run after the review, so an org's policy extension
  can add rules.

The decision is recorded on the tool result (`review`) for the conversation page. It is display
only: request building and replays read the recorded tool result and never review again.

## Projects

A **project** is a name and a directory on a device: a repository checkout, or any directory the
agent should work in. A conversation may bind one project; the agent then reads the project's
`AGENTS.md` and its `.agents/skills/` at the start of every run and works inside the project's
directory. A conversation without a project is in **free mode** (自由模式), exactly as before.

- **Where they are kept**: the kernel keeps a device's projects (table `device_projects`, at most
  100 per device), the same for every device. Only the device's owner sees and
  changes them.
- **Adding one**: on the device page's 设置 view, the 项目 section (the 概览 view lists them
  read-only). The form takes the directory **relative to the device's base**, shown as a fixed
  prefix, and an optional name (default: the directory's name; 1-64 characters, not `.` or `..`, no
  `/` or control characters, no leading or trailing spaces, unique on the device). The base is the
  owner's home directory for a device with an owner (reported by `capybara-device` when it
  connects), else the device's workspace (a Docker or E2B device). The
  device is asked whether the directory exists and can be read before it is saved, so a typo fails
  at the form, and an inaccessible directory is refused with the device's reason. The
  directory need not hold `.git` or `AGENTS.md` yet. A directory that holds the owner's home (`/`,
  `/home`, `/Users` in any case, an ancestor of the home) is refused as too broad, and so is the home
  itself on a device with an owner: pick a directory below the home. Removing a project only drops it from the list: its files stay, and conversations bound to
  it continue in free mode.
- **Suggestions**: the add dialog lists candidates from one scan on the device: the base and the
  directories up to two levels below it that hold `.git` or `AGENTS.md` (hidden directories,
  `node_modules` and symbolic links skipped; at most 50, at most 500 directories read).
- **Confirmation.** On a connected computer, review the exact absolute path in your
  signed-in session when adding or changing a project. A token or Platform operation
  cannot confirm it. Approval lasts until removal. The device checks access again on use.
  On a provider-run device, choose a directory within the workspace.

**Binding.** The project is picked in the composer when the conversation is created (see
[the conversation page](conversation-ui.md)) and never changes: switching projects means a new
conversation. Only the device's owner binds a project of it. Sub-agents and scheduled runs of the
conversation use its project.

**What the agent reads.** At the start of every run, before the first model call, the kernel reads
the project's `AGENTS.md` (up to 64 KiB, cut with a marker beyond) and the name and description of
each skill under `.agents/skills/` (at most 100), and records them in the conversation log; skill
bodies are read only when used. A run records a new snapshot only when something changed, so an
edited `AGENTS.md` reaches the next run. The project's instructions come after the agent's own,
which win on a direct conflict; its skills are listed as `project:<name>` (see [Skills](skills.md)).
A bound conversation starts its device at run start, since the files must be read before the model
answers. A project that was removed, whose directory is gone
or cannot be read, or whose device does not support projects never fails a run: the conversation
continues in free mode and its header says why.

**The working directory.** In a bound conversation the project's root is the working directory:
`Bash` runs there (a background command too), `Glob` and `Grep` search there by default, and a
relative `Read` / `Write` / `Edit` path resolves against it. In free mode, or when the project
cannot be used, the working directory is the device's workspace. A root above the owner's home cannot become a project.

**How the review treats a project.** For the command review the project root takes the place of the
workspace: a write inside the project is an ordinary write, a write outside it asks as a write outside
the workspace would. Home-level sensitive paths are judged by where they really are, against the
owner's home (the home the machine reported, else the one the device's workspace lies under; never
the project root) and in any letter case: shell rc files, `~/.ssh`, `~/.gitconfig`, launch agents,
`crontab`, systemd units, `PATH` shim directories such as `~/.local/bin`, the device's own directory
and the secret paths ask (or deny) even when the project is the home directory itself. A path the
review judged is resolved against the working root it was reviewed with, and the approval card shows
it that way.

The API is `/api/v1/orgs/:orgId/devices/:id/projects` (list, add `{ path, name?, confirmedPath? }`, remove by name,
`/candidates`; owner only, with the Platform operations `devices.list-projects`,
`devices.add-project`, `devices.remove-project`, `devices.project-candidates`), and
`POST /api/v1/orgs/:orgId/conversations` takes `project` (a project name of the conversation's
device). For a connected computer, send the absolute `confirmedPath` as the owner in the
interactive session. A changed path needs fresh confirmation.

## Sandbox networks (org settings)

The super admin sets `devices.network.mode` to `open` or `allowlist` and configures
`devices.network.hosts` (up to 4,096 entries). The default is an empty allowlist.
Environment, file or Nacos values lock the corresponding controls in the admin console.
Open mode retains the list for later use.

In **Settings → Sandbox**, an organization follows the platform unless an org admin
sets `deviceNetwork.hosts` (up to 200 entries). The effective list contains only hosts
covered by both policies. For example, `*.example.org` covers `api.example.org` and
excludes `example.org`. An empty list blocks all public hosts. To follow the platform
again, an interactive administrator confirms the change, which sends `deviceNetwork: null`.
An API token or the Platform tool can only narrow access. Historical approvals and task
grants cannot extend this public list.

An open network allows public hosts.
An allowlist restricts access to the effective host list. The provider must support the required policy. The instance can reach its own loopback. Private hosts require provider support
and explicit authorization. Docker blocks metadata and link-local addresses.

E2B has a known limitation ([plugins#521](https://github.com/capybara-hq/plugins/issues/521)) —
metadata service reachable, returns 401 without a token; full isolation not claimed.

Once you add the builtin tools `Bash` / `Read` / `Write` / `Edit` / `Glob` / `Grep` / `Deliver` to
an agent, it can use the conversation's device (not included by default). A command can send readable data to any host it can reach.
Attachments, the files of the device's other conversations and any data the agent
can read may flow out. For orgs that handle sensitive data, admins should restrict the public host list
for devices without an owner and set fixed asks for tools such as
`Bash`, `Write`, `Edit` and `Deliver` under **Settings → Security**.
Delivered files appear in the "Artifacts" tab on the right of the conversation page. For the
lifetime and resource settings see `sandbox.*` and `devices.*` in `docs/config.md`; to write sandbox
extensions, see [.agents/skills/writing-device-providers](../../.agents/skills/writing-device-providers/SKILL.md).

## Docker

With catalog 19, isolated Docker work goes through a paired Engine with runsc and OCI
seccomp. The device-only runc example requires an explicit server grant for a host without
isolation. Failure of an isolated host never selects this mode.

The Docker implementation is `@capybara-hq/plugin-device-docker` (preinstalled from the bootstrap pins): one container per device (runc, or gVisor's runsc), its files on volumes, suspended when idle and destroyed after long disuse. The kernel Docker transport reaches Docker only through the socket proxy (`docker/sandbox-proxy`), whose only backend is the device-engine guard, the one container that mounts `docker.sock` (it refuses a gid-0 socket, so Docker Desktop cannot run it). Until its endpoint is set it stays pending configuration. Locally ([docs/development.md](../development.md#docker-devices)):

```bash
docker compose -p capybara-dev -f docker/compose.dev.yaml --profile sandbox up -d sandbox-proxy   # the socket proxy on 127.0.0.1:2375 (local development only)
# in .env, or in Admin → Plugins → device-docker → Extension:
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT=tcp://127.0.0.1:2375
CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__RUNTIME=runc   # Docker Desktop has no gVisor
```

Production deployment:

- **Images**: the sandbox image and the egress proxy image are published with each device-docker version (`ghcr.io/capybara-hq/capybara-sandbox` and `ghcr.io/capybara-hq/capybara-sandbox-egress`, amd64 and arm64, tagged with the plugin's version). The kernel setting `sandbox.image` has no default: unset, each extension uses the image published with its own version, and pulls it when it is missing. **Pre-pull the images on every Docker node** (a pull on first use may run past that tool call's time limit). For a deployment without registry access, build them from `capybara-hq/plugins` (`plugins/device-docker/image` and `plugins/device-docker/egress-proxy`, at the commit `marketplace.commit` of `packages/kernel/bootstrap.json` names), push them to your own registry, and set `sandbox.image` and the extension's `egressProxyImage`. To use gVisor, first register `runsc` in the daemon with `"runtimeArgs": ["--oci-seccomp"]` (without it gVisor ignores the device's seccomp profile and the guard reports runsc as missing; [docs/deploy](../deploy/README.md)) and add `"runtime":"runsc"` to the extension config.
- **Where the socket proxy lives**: anyone who can reach the proxy can talk to the device-engine guard behind it. `127.0.0.1:2375` is for local development only; in production, **never publish it on any host address (including 127.0.0.1)**; put it only on an internal network the kernel is on (set `endpoint` to `tcp://sandbox-proxy:2375`), and don't attach sandboxes to that network; for devices on another machine, see [Docker devices on a separate host](../deploy/README.md#docker-devices-on-a-separate-host).
- **Network.** The container has its own loopback. The egress proxy applies the public network
  rules, checks resolved addresses and requires authorization for each private host. Link-local
  and metadata addresses stay closed. Update the provider and kernel together for
  `device-provider@2`.
- **Long commands need a relaxed runtime limit**: a single command may run for at most `sandbox.limits.maxCommandSeconds` (default 7200 seconds), but a command is also stopped shortly before its run reaches `runtime.maxRunSeconds` (default 900 seconds) (the result tells the model it was due to the run time limit). When an agent needs to run long commands, raise `runtime.maxRunSeconds` to at least `maxCommandSeconds`; when this isn't satisfied, the kernel logs a warn at startup.

For config options, the socket proxy and the image, see [the device-docker README](https://github.com/capybara-hq/plugins/blob/main/plugins/device-docker/README.md).

## E2B

Catalog 19 requires the thin `device-e2b` registration on an isolated host. The kernel
holds the API key and checks the endpoint, agent and network state. A legacy provider,
an incompatible template or missing network evidence blocks work.

The other implementation is `@capybara-hq/plugin-device-e2b` (an alternative to Docker): one E2B sandbox per device (E2B cloud or self-hosted), whose files are kept by pausing it; suspension uses E2B's pause and resuming uses connect, pausing automatically on schedule instead of deleting. The template is built from the same [`image/Dockerfile` of device-docker](https://github.com/capybara-hq/plugins/blob/main/plugins/device-docker/image/Dockerfile):

```bash
pnpm capybara extensions install npm:@capybara-hq/plugin-device-e2b --yes   # then approve and enable it
export CAPYBARA_EXTENSION_CONFIG='{"device-e2b":{"apiKey":"e2b_…","apiUrl":"https://api.e2b.app","domain":"e2b.app","template":"capybara-sandbox"}}'
```

- **Template**: build it from the Dockerfile with E2B's Template SDK (`Template().fromDockerfile(...)`, with `cpuCount: 1` and `memoryMB: 2048` matching the kernel defaults), and put the template name into `template`; rebuild the template after changing the Dockerfile. E2B's CPU, memory and disk are determined by the template, so these three `sandbox.limits` settings have no effect on it, and the kernel config `sandbox.image` isn't used either.
- **Network is weaker than Docker**: E2B's domain allowlist only looks at the Host header on port 80 and the SNI on port 443, and doesn't check the destination IP. With the allowlist network it maps the hosts to its `allowOut` / `denyOut` (so a sandbox may still reach arbitrary addresses through an allowlisted domain), and also lets DNS to 8.8.8.8 through. With the open network the sandbox gets the public internet through E2B's network filter, which has the metadata limitation described above. Use Docker for deployments with strict network requirements.
- **Self-hosted E2B**: block internal-network and cloud-metadata addresses yourself at E2B's network layer; for versions that don't support domain allowlists, set `domainAllowlist: false` (an allowlist degrades to no network).
- On the Hobby plan, the sandbox timeout is at most 1 hour, so set `sandbox.limits.maxCommandSeconds` below 3480.
- The sandbox CPU / memory overrides a super admin sets for an org in the admin console have no effect on E2B (the spec is determined by the template) and apply only to the Docker implementation.

For template build steps, self-hosting (`apiUrl` / `domain`), and the limits of network and resource settings, see [the device-e2b README](https://github.com/capybara-hq/plugins/blob/main/plugins/device-e2b/README.md).
