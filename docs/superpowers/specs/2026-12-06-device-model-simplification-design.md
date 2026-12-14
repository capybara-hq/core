# Device model simplification: every device works like Claude Code on your own machine

Status: design for maintainer review (2026-12-06). Repositories: capybara-hq/core,
capybara-hq/plugins, and capybara-hq/clients (the mobile app's signing key, §6.3). Written against
core `main` at `ad36548df` and plugins `origin/main` at `48e24a41`. Folds in core#1543 and the
acceptance item "the dialog error should offer the fix".

Decisions the maintainer made are marked **(decided)**. Calls made here are marked
**(designer's call)**.

## 1. Intent and why

Devices are too hard to use. A person who is not technical connects their own computer and runs
into limits they cannot lift, because lifting them takes commands such as
`capybara-device ceiling set --project-reach machine` or
`capybara-device policy add projectPaths <dir>`. Two real failures:

- **core#1543.** Under the default `paths` reach, the device page's 添加项目 dialog refuses every
  directory. The picker browses the home directory, and `paths` reach refuses the home before it
  looks at any listed path.
- **Local web development.** An agent working on a local Next.js project cannot reach
  `localhost:3000`. Loopback is a closed address class. The only way in is the per-port,
  per-conversation browser grant (2026-11-28), and that grant does not cover `curl`.

The cause is the number of concepts a person must learn before anything works:

- file permissions and network permissions;
- three reach tiers: `workspace`, `paths`, `machine`;
- two run modes: `os`, `docker`;
- three ceiling layers (platform, org, owner), intersected per item;
- a split into "local" and "cloud" devices.

On top of that, `device-provider@1` is too complex for an enterprise implementing its own device
provider. It ships Python launchers, operation records, a permission-support report, owner layers
and a background-execution surface.

**Target (decided):** using Capybara on any device should feel like developing with Claude Code on
your own machine. That covers a person's own computer, a `device-docker` or `device-e2b` device,
and an enterprise's own provider. Approvals happen in the conversation, never as configuration
commands on the device.

## 2. Goals, non-goals, anti-goals

**Goals**

- One concept, **device** (设备), and one rule set for every device. What differs comes only from
  the provider's declarations (§5.1).
- A person's own computer works for everyday development with no setting changed. It reads the
  machine, writes in the conversation's project (or `~/.capybara/workspace/<deviceId>` when there is no project),
  and reaches the internet and localhost.
- Every widening a person may need is an approval in the conversation, audited.
- A compromised deployment cannot widen what a person's computer does: widening approvals are
  signed by the person's own key, and the machine checks the signature (§5.4) **(decided)**.
- `device-provider@2` is small enough that an enterprise can write a provider in a few days: exec,
  files, services, and the network rules.
- Use Claude Code's sandbox (`@anthropic-ai/sandbox-runtime`) and stop maintaining our own.

**Non-goals**

- Native Windows. Only WSL2 is supported **(decided)**.
- A desktop-client UI for dialogs on the machine. The machine's own system dialog comes first.
- Changing permission profiles, the org tool policy (#1194), the command review, device services
  (`ensureService`, the service socket protocol), site access or the viewer, beyond what §6 states.

**Anti-goals**

- Any flow that requires a non-technical person to run a policy command on the machine.
- The web, a token, the Platform tool or a compromised server being able to widen past what the
  machine's owner consented to and signed.
- Per-item platform or org ceilings on a device with an owner.
- Classifying devices as "local" or "cloud" anywhere: in the UI, the docs or code concepts
  **(decided)**.
- Compatibility of any kind: no shims, no readers for old policy formats, no aliases. Nothing has
  been released. Applied SQL migrations stay immutable, so changes go into new migrations
  **(decided)**.

## 3. Constraints

- **Multi-replica (AGENTS.md).**
  - Remembered approvals live in PG tables with an org scope and an RLS policy shipped in the same
    migration.
  - A write that changes what a device may do runs in `@Transactional()`.
  - A change the device must apply is an outbox row in the same transaction. A narrowing stays owed
    until the device acknowledges it.
  - The full rule set travels with every operation, so a device that was offline catches up on its
    next call.
  - No process memory and no timers in `ctx`.
- **Audit.** Every approval, signature check, revocation, private-host access and host-service start
  gets an audit row (§6.9).
- **i18n.**
  - Every new UI text and every on-machine dialog exists in zh and en.
  - The zh UI says 智能体 and 超级管理员, never the Latin word `agent`.
  - Model-facing text is English and describes the mechanism only.
- **Replay.** New model-visible notes are logged with a `DriftReason`. Logs written by the new
  format replay with zero drift.
- **SDK.** `device-provider@2`, the protocol changes and the signed-approval types are public API.
  They need `pnpm gen:sdk-api` plus changesets for `@capybara-hq/plugin-sdk` and
  `@capybara-hq/device`.

## 4. Approaches

| | Approach | Verdict |
|---|---|---|
| A | Define the target model once and implement it in phases. Each phase deletes what it replaces. | **Chosen (decided)** |
| B | Change only the defaults and the UI: default `machine` reach, a better dialog error, copyable commands. | Rejected. It keeps every concept, and a person still meets ceilings and commands at the first unusual step. |
| C | Fix the UX on `@1` now and simplify the contract later. | Rejected. The UX fixes would land on layers we are about to delete, and the work would be done twice. |

A is affordable because nothing has been released. Every phase is a breaking change for rc
deployments, which recreate their devices and connect their machines again.

## 5. The model

### 5.1 One device concept; differences come from the provider's declarations

There is one concept: a **device** (设备). The UI names a device and its provider, for example
"MacBook · capybara-device" or "E2B", and never sorts devices into local and cloud **(decided)**.

Behaviour differs only through what the provider declares in `device-provider@2` (§6.4):

| Declaration | Meaning | Official providers |
|---|---|---|
| `owner` | A person owns the machine. They consent on it when connecting, and they hold the keys that sign widening approvals. | `device-local`: yes. `device-docker`, `device-e2b`: no. |
| `outsideSandbox` | The provider can run an approved call as the owner, outside its sandbox. Requires `owner`. | `device-local` only |
| `privateHosts` | The provider can admit single private hosts. | `device-local`, `device-docker`: yes. `device-e2b`: no (§6.5). |
| `egressAllowlist` | The provider can hold the public internet to an allowlist. Only meaningful without `owner`. | `device-docker`, `device-e2b` |
| `hostServices` | The provider can run a platform-trusted plugin's program as the owner. Requires `owner`. | `device-local` only |

The rest of this document says "a device with an owner" and "a device without an owner". These are
descriptions of the `owner` declaration, not two kinds of device.

### 5.2 One rule table

These rules apply to every device. The "how it changes" column is the only way each rule can move.
Rules marked *fixed* cannot be changed by the deployment at all.

| Rule | Device with an owner | Device without an owner | How it changes |
|---|---|---|---|
| **Who consents to this rule set** | **The machine's owner, on the machine, when connecting** | **The platform or the org, when it turns the provider plugin on** | — |
| Read files | The whole machine except the deny list | The whole instance | *Fixed* deny list |
| Deny list (read and write) | Secrets and credentials (`DEVICE_DENIED_SECRET_PATHS`), capybara-device's own state, every other connection's state and working directory | The provider's own secrets, if any | *Fixed* on the machine |
| Write files: a conversation with a project | The project directory, the workspace, temp | The whole instance **(decided)** | A directory approved in the conversation |
| Write files: a conversation without a project (free mode) | The device workspace `~/.capybara/workspace/<deviceId>` (created by the machine) and temp **(decided 2026-12-11; was the whole home)** | The whole instance | A directory approved in the conversation |
| Protected paths (never writable inside the sandbox) | Shell startup files (`~/.zshrc`, `~/.bashrc`, `~/.profile`, …), `~/.ssh`, git hooks and config, capybara-device's own state, the deny list, the rest of `sandbox-write-denies.ts` | — | *Fixed* |
| Extra writable directory | Asked in the conversation. Valid for **that conversation only**, like Claude Code's `/add-dir`. Never becomes a project and is never remembered on the device **(decided)**. Signed (§5.4). | Not needed | — |
| Public internet | Open, unrestricted, as in Claude Code **(decided)** | Open, or an allowlist: platform default, org may narrow **(decided)** | Allowlist hosts: the org admin |
| Localhost (TCP, UDP) | Open **(decided)**. Dev servers get `HOST=127.0.0.1` by default. On macOS a server that binds all interfaces is reachable on the LAN **(decided, §6.1)**. | The instance's own loopback, open | — |
| Unix-domain sockets (Docker socket, ssh-agent, capybara-device's control socket) | Closed **(decided)** | Closed | Run outside the sandbox, per call |
| Private ranges: 10/8, 172.16/12, 192.168/16, fc00::/7, and CGNAT 100.64/10 (designer's call; metadata addresses inside them stay closed) | The first access to a host asks in the conversation. A signed approval is remembered for the device. Every approval and access is audited. In v1 only proxy-aware clients reach approved private hosts **(decided)**. | Same where the provider declares `privateHosts`. Otherwise closed, with a clear refusal. | Revocable on the device page and on the machine |
| Cloud metadata: 169.254.0.0/16, fe80::/10, 100.100.100.200, fd00:ec2::254, 168.63.129.16, metadata host names | **Always closed. No ask, no switch.** | Same, for the whole instance | *Fixed* |
| Run outside the sandbox | Asked per call in the conversation and signed. In phase 1 the machine's first-use dialog turns it on (default off). | Not available | — |
| Host services | Off unless the owner said yes on the machine. The first start of each service shows a dialog on the machine. | Not available | Revocable on the machine |

The org's one control over devices with an owner is a single switch: whether members may connect
their own computers **(decided)**. That switch is the catalog scope of `device-local`, on or off
per org, so no new setting is needed **(designer's call)**. Switching it off makes those devices
unavailable, as any provider that is off does today.

### 5.3 Who approves, and what is remembered

The conversation's permission profile still decides who approves an ask in the conversation: the
person, the review model, or nobody under Full access.

On a device with an owner, a widening crossing must also carry a valid signature (§5.4), starting
in phase 2. The widening crossings are:

- running outside the sandbox;
- a private host;
- an extra writable directory;
- a host-service start.

So from phase 2:

- **The person's own approval** is signed on their client and admitted.
- **An automatic approval** (review model, Full access, an automation) is admitted only when it
  falls inside a **delegation** the person signed beforehand (§5.4). Otherwise it becomes a
  person's ask.
- **Only signed approvals are remembered on the device** **(decided)**. Today this applies only to
  private hosts: directories last for the conversation, and outside-sandbox calls last for the call.
  A crossing granted automatically under a delegation lasts for the run.

Automations (scheduled tasks and others) run on the person's device whenever it is online, under
the same rules as a conversation the person starts **(decided)**. Remembered private hosts apply
to automations too. An automation's widening steps are admitted under the delegation the person
signed for it. Any step beyond the delegation asks in the automation's conversation, and the person
is notified through the inbox and push. The org tool policy's unattended column still applies. An
automation never reuses another conversation's approvals.

On a device without an owner nothing is signed, because no one owns the machine. The profile's
approvals work as today.

### 5.4 Signed approvals (decided; details are designer's calls)

**Why.** Approvals made in the web can be forged by a compromised deployment or a malicious admin.
The machine-side consent therefore has to be the ceiling. A signature from a key the person holds
on their own client lets the machine tell the person's decision apart from the server's claim.

**Keys.** A person can hold several signing keys:

- a WebAuthn passkey per browser, with the relying party being the deployment's origin and user
  verification required;
- the mobile app's key: P-256 in the Secure Enclave or Android Keystore, unlocked by biometrics;
- later, the desktop client's key.

The private key never leaves the authenticator.

**Enrollment at connect.**

1. `capybara-device login` opens the device-link page as today.
2. On that page, the confirmation registers or selects the person's passkey, and offers to add the
   mobile app's key.
3. The machine receives the public keys with the link result and pins them in
   `connections/<deviceId>/keys.json`.
4. The machine prints each key's client name and a short fingerprint. The mobile app shows its own
   fingerprint computed locally, so the person can compare.

Enrollment is trust on first use. A deployment that is already compromised when the machine
connects can enroll a key of its own. The consent text says to connect only to a deployment you
trust, as for any first sign-in. Every later compromise is covered.

**Multiple clients.** A new browser or phone is added by a statement signed with an already
enrolled key ("add key K, named N"), approved on an existing client. The kernel relays the statement
and the machine verifies it before pinning K. The person can also re-enroll on the machine
(`capybara-device keys add`), which runs the link flow again.

**Key loss and recovery.**

- **One lost client.** Remove its key from another enrolled client with a signed removal, or on the
  machine with `capybara-device keys remove`.
- **All keys lost.** Run `capybara-device keys add` on the machine. Recovery needs the machine,
  because nothing else is trusted.
- **Removing a key** revokes the delegations it signed. Remembered approvals it signed stay until
  the person revokes them.

**What is signed.** A canonical JSON statement, hashed with SHA-256, with these fields:

```
{ v: 1, origin, orgId, deviceId, kind: "outside-sandbox" | "private-host" | "directory" |
  "host-service" | "host-call" | "machine-consent" | "machine-consent-remove" | "delegation" |
  "key-add" | "key-remove",
  subject,                 // the command, cwd and env digest | host | absolute path |
                           // files digest | scope digest | delegation body | key
  lifetime: "call" | "conversation" | "device",
  service?,                // "<extension>.<service>": host-service and host-call (§6.10)
  scope?,                  // the plugin's opaque claims: host-service and host-call (§6.10)
  text?,                   // { zh, en }: the plain-language text the signer was shown (§6.10)
  conversationId?, toolCallId?, issuedAt, expiresAt, nonce }
```

(Amended 2026-12-11: the lifetime field is named `lifetime`, so that `scope` names the plugin's
claims of §6.10; `host-call`, `service`, `scope` and `text` are added.)

For WebAuthn the hash is the challenge. The machine checks all of the following before acting:

- the assertion is valid against a pinned key: the `rpIdHash`, the `origin` in `clientDataJSON`,
  the UV flag, and a sign count that does not go backwards when it is not zero;
- the statement names this device;
- the subject matches the exact operation (command digest, path, host, service and digest);
- the statement has not expired;
- the nonce was not used before. The machine keeps a local replay cache until expiry; there is one
  machine, so no multi-replica concern.

For the app key the machine checks a plain ECDSA signature over the hash. A failed check refuses
the operation with `approval_signature_invalid`, logs it in `commands.log`, and the kernel audits it.

**Lifetimes (designer's call).**

| `lifetime` | Duration |
|---|---|
| `call` | 15 minutes, used once (a `host-call` is used when its service verifies it, §6.10) |
| `conversation` (directories) | 24 hours. The conversation can ask again after that, because the machine cannot verify which conversation a request belongs to. |
| `device` (private hosts) | Until revoked |

**Delegations** (designer's call). A delegation is a signed statement of kind `delegation`:

```
{ deviceId, kinds: subset of ["outside-sandbox", "directory", "private-host", "host-service"],
  directories?: [root],    // directories inside these roots only
  hosts?: [host],          // private hosts listed only
  services?: [ext.service],
  serviceScopes?: { [ext.service]: scope },  // per listed service, enforced by the service (§6.10)
  conversationId? | taskId?, notBefore, expiresAt }
```

- **Run lineage.** When a person joins a run of a conversation-mode automation, the task’s
  delegation still governs that run, even if the conversation has a broader delegation.
- **Limits.** At most 24 hours for a conversation, and at most 30 days for an automation.
- **When the person signs one.** Choosing Full access or Approve for me on a conversation whose
  device has an owner asks the person to sign a delegation. Enabling an automation does the same.
  The dialog lists what it allows, in plain words.
- **What a request carries.** The kernel attaches the delegation to each automatically granted
  request. The machine checks that the request fits the delegation's kinds, roots, hosts, services
  and time.
- **What a compromised server can still do inside a delegation.** It can do everything the
  delegation allows, until it expires, for any request it chooses. That includes running any
  command outside the sandbox if `outside-sandbox` is delegated, which is full owner power for that
  window. The conversation or task id in a delegation does not constrain a compromised server,
  because the machine cannot check it. Device, kinds, roots, hosts, services and time do.
- **What the dialog says.** It states this plainly ("while this is on, Capybara can run commands
  outside the sandbox on this computer without asking you, until 18:00"). It offers narrower
  delegations without `outside-sandbox` first.

**Owner conversation defaults (December 13, #1556).** Start new conversations on owner
devices in Request approval. When a conversation grant expires or is revoked, the composer
shows that the grant ended and offers another authorization or Request approval. Other
devices keep their configured defaults.

**Machine consent from a signed statement (amendment 2026-12-12, phase 2).** The on-machine consent
questions of §6.1 are: the outside-sandbox switch, the host-services switch, and a service's first
start or "updated" digest. In phase 1 they can be answered only on the computer, by a dialog or by
`capybara-device prompts` in a terminal there. A person away from the computer could not answer
them. The maintainer decided that an enrolled key may answer them remotely:

- **The statement.** It is a new kind, `machine-consent`, with `lifetime: device`. Its subject is
  one of:
  - `{ switch: "outside-sandbox" }`;
  - `{ switch: "host-services" }`;
  - `{ service: "<extension>.<service>", digest }`.
- **Where it is offered.** When an operation is refused because one of these questions is
  unanswered (`not-now`, `timeout`, or a queued prompt), the conversation card offers "Allow on
  this computer". It is offered only on a device with enrolled keys, in the web or the app. The
  dialog shows the same text as the machine's dialog, residuals included.
- **How it reaches the machine.** The kernel sends the signed statement as an owed operation, like
  a revocation.
- **What the machine checks.** It verifies the statement as in the checks above. It records the
  answer in the consent file with the key's name and fingerprint, writes it to `commands.log`, and
  the kernel audits it as `device.machine_consent_signed`. A queued prompt for the same question is
  dropped.
- **`never` stays local.** A signed statement never overrides an answer of `never` given on the
  machine; only the machine can change it. A device without enrolled keys keeps the phase 1
  behavior.
- **Revoking.** A signed `machine-consent` can be revoked by a signed removal or on the machine
  (`services revoke`, and the outside-sandbox command). Revoking owes the same stops as in §6.2.

**Amendment 2026-12-12 (phase 2 plan refresh; maintainer rulings 1–3).** These replace the
corresponding points above where they differ:

- **Subjects.** A service subject names the entry too: `{ service, digest, entry }`. When host
  services are off and a service starts for the first time, one statement answers both, mirroring
  the machine's combined dialog: `{ switch: "host-services", service, digest, entry }` (ruling 2).
  `{ switch: "outside-sandbox" }` is unchanged. The digest is the kernel's
  `deviceServiceFilesDigest` of the start's files, never a value read from the refusal.
- **Where it is offered (ruling 3).** For every refusal reason except `never` (only the machine
  changes it), `full` (remove an approval first) and `unreadable`: `not-now`, `timeout`, a queued
  prompt, `pending`, `changed` ("updated"), `declined`, `rate_limited` and `revoked`. A host start
  begun from a plugin page has no conversation; its card appears on the device page as a signing
  request for the device, and the plugin's refusal details name that request.
- **Signed removal.** A removal is its own kind, `machine-consent-remove`, with the same subjects,
  sent from the device page.
- **Replay after revoke.** `machine-consent`, `machine-consent-remove`, `key-add`, `key-remove` and
  a project's `directory` (`lifetime: device`) are recorded statements: the kernel delivers each
  once as an owed operation, its `expiresAt` is a delivery window of at most 15 minutes, the machine
  records the result, and its nonce stays spent until `logout`. Every revocation on the machine
  (`outside-sandbox off|never`, `services revoke`, `keys remove`) and every applied signed removal
  records a time; a statement for that subject or key issued before it is refused as `revoked`.
- **The outside-sandbox subject** is the SHA-256 of the canonical `{ command, cwd, env }` of the
  exec as sent (plus `background` for a background start), so a changed environment needs a new
  signature.
- **Re-login is a clean slate (ruling 1).** A new `login` or `keys add` replaces the pinned keys
  with the newly enrolled ones; the kernel revokes all of the device's delegations, and statements
  issued before the enrollment are refused. `logout` clears `keys.json`, the signed consents and the
  replay and revoked lists on the machine; the kernel revokes the device's delegations, clears its
  mirrored keys and refuses signing for the logged-out device.
- **Refusals reach the kernel as scope denials** with a machine-readable head
  (`approval_signature_invalid[<reason> kind=<kind>]: `), like the outside-sandbox consent head,
  so every provider relays them unchanged.

This keeps the baseline of §5.5. The person's own key answers, and the deployment cannot forge it.
Losing all keys still needs the machine.

**Where approvals cannot be signed.** An IM card (Lark, Slack, …) cannot sign. On a device with an
owner, a widening ask from an IM thread links to the web or the app to sign. Asks that do not widen
the device stay answerable in IM.

### 5.5 The security baseline and what each phase protects

**The deployment can never exceed what the machine's owner consented to on the machine when
connecting (decided).** The connect-time consent covers the rule set of §5.2. It says in plain
words what can later be approved in a conversation, and that from phase 2 every such approval needs
the person's signature.

The old design had layered ceilings for real reasons. The new model answers each of them, phase by
phase:

| Threat | Old design | Phase 1 (interim) | Phase 2 onward (signed approvals) |
|---|---|---|---|
| Prompt injection: exfiltration, attacking the intranet, metadata credentials | Reach tiers, closed private ranges, closed metadata | The deny list and protected paths are fixed on the machine. Metadata is closed without exception. Every private host needs an approval, and approvals and accesses are audited. What the sandbox can read can leave over the open internet, as in Claude Code. The deny list keeps credentials out of it. | Same. Automatic approvals are bounded by the delegation the person signed. |
| Compromised deployment or malicious admin forging web approvals | Only the owner widened, and only on the machine | Fixed on the machine: deny list, metadata, protected paths, host-service dialogs. Running outside the sandbox is off until the owner turns it on in a dialog on the machine. **After that, a compromised server can forge per-call approvals**, and directory and private-host approvals too. This is the stated residual of phase 1. | A forged approval fails the signature check. A compromised server can act only inside delegations the person signed, and only until they expire. Enrollment is trust on first use. |
| Unattended runs | Never used approvals or grants | Remembered private hosts apply. Other crossings ask in the automation's own conversation. | Automatic steps only inside the automation's signed delegation. |
| Local services (databases, admin UIs) | Loopback closed | Loopback open, matching Claude Code and the person's own habits. Unix sockets closed. | Same |
| LAN exposure of a dev server (macOS) | Listening refused | `HOST=127.0.0.1` by default. A server that binds all interfaces is reachable on the LAN, as when the person runs it themselves. The consent text says so. | Same |

## 6. Design by part

### 6.1 `capybara-device` (`packages/device`)

**Sandbox runtime.** All sandboxing goes through `@anthropic-ai/sandbox-runtime` **(decided)**:
Seatbelt on macOS, bubblewrap on Linux and WSL2. Native Windows is refused at `login` and `start`
with a message pointing to WSL2 **(decided)**. On Linux, `login` checks for `bwrap`, `socat`, `pasta`, `python3` and ripgrep (`rg`, which
the runtime uses), and for Linux ≥ 5.11, and says how to install or upgrade them (apt, dnf, pacman, zypper, apk). It then runs one
command through the operation worker the way every sandboxed command runs (the connection's namespace, the device's overlay mount,
bubblewrap with the runtime's options, the seccomp helper), so the overlay and bubblewrap are proven, not inferred from versions; if
the dependencies are present but that command fails, `login` refuses. AppArmor's `kernel.apparmor_restrict_unprivileged_userns=1`
(Ubuntu 24.04 and later) is read from the sysctl before that, and `login` refuses with the fix (`sudo sysctl
kernel.apparmor_restrict_unprivileged_userns=0`, kept in `/etc/sysctl.d/60-capybara-device.conf`) (maintainer, 2026-12-12). It refuses `~/.capybara/device` on overlayfs or NFS (a container's root: put a volume or bind mount at
`~/.capybara`) and a home whose path leaves no room for the program's unix sockets (103 bytes; nothing moves `~/.capybara/device`)
(core#1556 acceptance, 2026-12-12).

Our own sandbox code is deleted:

- the SDK-shipped Python Landlock launcher and broker (`sandbox-linux-runtime-source.ts`, staged
  by `exec/linux-*.ts`);
- the macOS read and write profiles (`exec/mac-read-policy.ts`, `mac-write-policy.ts`), as far as
  the runtime's `denyRead` / `allowWrite` cover them;
- the Python helpers: the native files helper driven by `exec/native-helper-client.ts` for
  `readFile` / `writeFile` / `stat` / `list` / `scan` (SDK `sandbox-native-runtime-source.ts`,
  pinned root descriptors), and the Python that `exec/operation-worker.ts` launches.

Our patch to the runtime (`patches/@anthropic-ai__sandbox-runtime@0.0.81.patch`, 600 lines) shrinks
to what the rules need and the runtime lacks: the resolved-address guard (metadata closed, private
hosts admitted per approval) and per-command reports of refused hosts. Each remaining piece gets an
upstream request **(designer's call)**.

**File operations without the helpers (designer's call).** `readFile`, `writeFile`, `stat`, `list`
and `scan` run in the capybara-device process, in Node, and apply the rules before touching the
file system:

- resolve the path with `realpath` on the deepest existing ancestor;
- refuse anything the deny list covers;
- for a write, require the resolved path to lie inside a writable root and outside the protected
  paths;
- open with `O_NOFOLLOW`, write a temp file in the same directory, and rename it into place.

This is the check that the Seatbelt and bubblewrap profiles make for `Bash`, written once in
TypeScript. The pinned-descriptor broker is not kept; instead each operation pins the checked
directory (planning notes, 2026-12-11). The builder tests the symlink and rename cases.

**Rules, not policy.** `policy.json`, `ownerCeiling`, `projectPaths`, `allowedDomains`,
`allowCredentials`, `cpu` / `memoryMb` and the reach tiers are deleted. That includes
`read-model.ts`'s `machine | paths | workspace`, `linux-read-carve.ts` and `linux-mountinfo.ts`.
They are replaced by three things:

- **The fixed machine rules**, compiled in: the deny list (SDK `DEVICE_DENIED_SECRET_PATHS` plus
  this program's state and other connections' directories), the protected paths, and the metadata
  block.
- **The operation's rules**, sent by the kernel with every operation:
  - `writeRoots`: the project or, in free mode, `~/.capybara/workspace/<deviceId>`; plus the conversation's approved
    directories;
  - `privateHosts`: remembered plus run grants;
  - `outsideSandbox`: a flag for this call only;
  - from phase 2, the signatures or delegation that admit each widening part.

  The machine applies them inside the fixed rules. It refuses a directory that is `/`, a system
  directory, an ancestor of the home, deny-listed or protected, whatever the kernel sends. It logs
  the source of each operation's rules in `commands.log`.
- **The connection consent** (`connections/<deviceId>/consent.json`, mode 0600):
  - the format version, the time and the consent text's digest;
  - `outsideSandbox` (phase 1 interim, below);
  - `hostServices`, with its "don't ask again" state;
  - the per-service approvals;
  - from phase 2, the pinned keys in `keys.json` and the remembered signed private-host approvals.

**Running outside the sandbox, phase 1 (decided).** The consent's `outsideSandbox` starts off.
The first approved outside-sandbox call shows a system dialog on the machine: "Allow Capybara to run
commands you approve in conversations outside the sandbox on this computer?" It offers Allow,
Not now, and Don't ask again. After Allow, approved calls run. A dialog nobody answers in time
refuses the call with `timeout` and queues the same question for `capybara-device prompts`, as on a
headless machine (below); while it waits, for at most five minutes, the next calls are refused
naming the same prompt without another dialog, as for host services. The owner can also answer ahead of time from a terminal on the machine:
`capybara-device outside-sandbox on` prints what it lets through (and that phase 1 trusts the
deployment's record of the approval) and asks to confirm (default No; without a terminal it needs
`--yes`); `off` asks in a dialog again, `never` refuses without asking, `status` shows the switch
**(amended 2026-12-12, #1556)**. Phase 2 replaces the trust in the server's approval with a signature
check; the switch stays as the owner's master control.

**Network.** Every sandboxed connection is decided on the resolved address:

- the public internet is open (a device with an owner has no allowlist);
- loopback is open: the host's `127.0.0.0/8` and `::1`, plus the name `localhost` resolved locally,
  directly rather than through the proxy;
- a private address is admitted only through the proxy, and only when its host is in
  `privateHosts`. In v1 only proxy-aware clients (HTTP(S) and SOCKS: curl, node, git, browsers)
  reach approved private hosts **(decided)**. A client that ignores the proxy, such as a raw
  database driver to a LAN host, runs outside the sandbox per call;
- metadata is refused and never reported as askable;
- unix-domain sockets are closed.

**Listening (decided).** `allowLocalBinding` turns on. Seatbelt cannot limit a bind to loopback
(`exec/operation-worker.ts`, around line 260), so on macOS a sandboxed listener that binds all
interfaces is reachable from the LAN. Two measures follow:

- the sandbox environment sets `HOST=127.0.0.1`, so the common dev servers (Next.js, Vite) bind
  loopback unless told otherwise;
- the consent text says what remains.

Bubblewrap's network namespace has no such exposure. The "no own-listener connect" rule goes.

*Builder spike, required before planning:* on Linux, bubblewrap gives each command its own network
namespace. A dev server started in one `Bash` call is therefore not on the loopback that the next
call or the browser service reaches. One connection's sandboxed commands and services must share
one loopback: either a per-connection namespace that all of them join, or a forwarder from the
sandbox's loopback to the host's. The spike covers UDP as well; TCP is the acceptance bar and UDP is
best effort **(designer's call)**.

The acceptance test is the reported failure, on macOS and Linux:

1. the agent runs `next dev` in the background;
2. `curl localhost:3000` succeeds in a second call;
3. the browser service opens the page.

**Reporting.** An exec result reports:

- `network.asks`: private hosts refused;
- `network.privateAccess`: private hosts reached under an approval;
- optionally, `writeRefused` with the path, only where it is cheap, such as a runtime violation line
  that already names it.

Each list is deduplicated per operation and capped at 20 entries.

**Host services** (local agents spec, Part 1, amended). capybara-device stays generic and knows no
plugin **(decided)**.

- **At first connect.** `login` asks one question, default No: "Allow trusted platform plugins to
  run programs on this computer as you?" With `--json`, the question is an event that the calling
  client answers.
- **After a No (decided).** When a host-service request arrives and the switch is off, the machine
  shows one system dialog combining the question and the service. It offers Allow, Not now, and
  Don't ask again. After Don't ask again, requests are refused with `host_consent_missing` and no
  dialog, until `capybara-device services enable`.
- **The first start of each service.** A system dialog built only from the request: plugin name,
  service name, program path.
  - It is never shown in the web or in a terminal, because the program runs in the background under
    launchd or systemd.
  - On macOS it is `osascript` in the user's GUI session. On Linux it is `zenity` or `kdialog` when
    a display session exists.
  - On a headless machine the request is queued, and `capybara-device prompts allow|deny <id>`
    answers it. A dialog that was shown but not answered in time is queued too: the request is
    refused with `timeout` naming the prompt id, so an owner away from the screen answers it over
    ssh **(amended 2026-12-12, #1556)**. One prompt waits per subject (the outside-sandbox switch, or
    one service): a newer question about the same service replaces the older one, an answer in a
    dialog drops it, and a full queue refuses a new question rather than evicting a waiting one.
    `prompts allow` shows what it grants and asks to confirm like `outside-sandbox on` (`--yes`
    without a terminal), records exactly what the prompt named (a digest that changed since is not
    approved), and never turns on a switch set to never; Don't ask again drops every queued
    host-service question. A refusal naming a prompt stands only for the files that prompt names. The dialog caps still bound the dialogs shown. Remote approval from the
    web comes in phase 2 as a passkey-signed statement the machine verifies.
  - The approval is remembered per service and bound to the files digest. A changed digest asks
    again, worded "updated" **(designer's call)**.
- **From phase 2,** each start also carries a signature or a delegation naming the service, and a
  running service can have signed statements verified by the machine (§6.10).

**Docker mode** (`--mode docker`) is removed **(decided)**. That deletes `exec/docker*.ts`,
`docker-host.ts`, `docker-image.ts`, the `mode` credential field and the 0131 column's meaning. A
person who wants a clean, uniform environment uses a device whose provider supplies one.

**CLI after the change (decided).**

- `login`, `logout`, `status`, `start`, `stop`, `drain`;
- `service install|uninstall|start|stop|restart|status`;
- `services list|enable|revoke`;
- `outside-sandbox status|on|off|never` **(amended 2026-12-12, #1556)**;
- `prompts list|allow [--yes]|deny`, for headless machines and dialogs nobody answered in time;
- from phase 2, `keys list|add|remove`.

`status` shows the consent, the host-service approvals, the remembered private hosts and the
pinned keys, read only. Remembered private hosts are revoked on the device page or with `logout`.
`ceiling`, `policy` and `keep-awake` are deleted. Keep awake moves to the device page, because it
carries no security meaning **(designer's call)**.

**Phase 2 on the machine (amendment 2026-12-12, plan refresh).**

- Signatures are verified in the program process before any consent dialog, never in an operation
  worker: a forged approval never shows a dialog.
- `keys.json`, `replay.json`, `revoked.json` and `signed.json` (recorded project directories) live
  beside `consent.json`, are written to a temp file, fsynced and renamed, and CLI edits reach the
  running program through the same poll as the consent file.
- A consent answered by a signed statement records `signedBy { keyId, clientName, fingerprint }`
  in the consent file; a queued prompt for the same subject is dropped.
- `keys add` runs the link flow without the probe and the consent question, and replaces the pinned
  keys. `login` again does the same; `logout` clears the keys, the signed consents and the replay
  and revoked lists (§5.4 amendment 2026-12-12).
- `status` shows the pinned keys and the signed consents.
- `commands.log` records the signatures that admitted each operation, every refused signature, and
  every key and consent change with its signer (§6.9).
- The connect consent text (§5.5) says that from phase 2 every widening approval needs the
  person's signature and that the machine's own questions can be answered from an enrolled key, so
  the consent text digest changes.
- The hello reports the pinned keys and a keys revision; a change sends a `keys` event. The device
  protocol moves to 8.

### 6.2 Kernel (`packages/kernel`)

**One rule function.** `effectiveDeviceSandbox(platform, org, device, provider)` and its layers are
replaced by `operationRules(conversation, device)`. The layers being replaced:

- `sandbox/device-sandbox.ts`, `device-sandbox-settings.ts`, `permission-ceiling-writes.ts`;
- the `owner` / `provider` / `platform` / `org` layer names in refusals.

`operationRules` returns:

- `writeRoots`:
  - with an owner: the project directory and the workspace, or in free mode the device workspace `~/.capybara/workspace/<deviceId>` and temp; plus the
    conversation's approved directories;
  - without an owner: the whole instance.
- `privateHosts`: the device's remembered hosts plus the run's grants (empty when the provider does
  not declare `privateHosts`).
- `publicNetwork`: `open` for a device with an owner. Without an owner, the platform default
  narrowed by the org (§6.5).
- `outsideSandbox`: whether the provider declares it.

It reads PG only, under the existing device authority lock and epoch. The epoch bumps on:

- a remembered approval or its revocation;
- a consent or key revision reported by the machine;
- a device replaced.

It no longer bumps on ceilings. Full-access consent binds to the device and its rule revision.

**Projects stay what they are (decided).** A conversation either picks a project, whose directory
becomes writable, or runs in free mode. Approved extra directories are not projects and add no rows
to `device_projects`. The picker browses from the reported home; reads are machine-wide, so listing
works (core#1543). `PermissionFacts.projectScope` reach handling and `browse-roots.ts` narrowing go.

**The mechanism is the existing per-call crossings (designer's call).** `PermissionCrossingKind`
`directory`, `host` and `outside-sandbox`, the directories-and-hosts grants of
`permission-call-grants.ts`, and the review's permission candidate stay the way a crossing is
asked, decided and granted.

- **File tools** (`Write`, `Edit`) know the path and ask before the call. The grant's scope is the
  conversation.
- **Bash** needs no read-only-file-system (EROFS) detection in v1. The model is told the writable
  roots in its device facts, and it requests a directory with the `directory` crossing before
  running. The proposal is the nearest git root, or the directory itself, never a place the machine
  refuses. The card reads 「允许智能体在本次会话中写入 ~/code/app？」 / "Allow writing in ~/code/app for this
  conversation?". This replaces the add-project dialog's dead-end error (the folded-in UX item).
- **Private host.** `planNetworkAsk` accepts a `private` class. The card reads
  「允许在这台设备上访问内网地址 db.corp:5432？」 / "Allow reaching the private address db.corp:5432 on
  this device?". The options are "Allow on this device" and "Deny". The approval is remembered only
  when it is the person's own approval, which is signed from phase 2. The run-grant option is dropped
  because public hosts no longer ask **(designer's call)**.
- **Outside the sandbox** keeps its per-call approval (`approverForCrossing`). It is offered only
  where the provider declares `outsideSandbox`.
- **Signing.** From phase 2, an approval card for a widening crossing on a device with an owner
  signs on approve. Each such card is a WebAuthn or app-key prompt. The kernel stores the signed
  statement with the approval (`approvals.signature jsonb`) and sends it with the operation. The
  kernel also verifies signatures, against its copy of the device's enrolled public keys, so that
  it fails fast. The machine's check is the authority.
- **Asks reuse the network-ask machinery** of the 2026-11-12 spec. They are an approval `kind`
  with a `detail`, the run waits in `Waits`, and the call is resumed. An in-flight callback stays
  rejected for that spec's §4.3 reasons.

**Network grants on the device (designer's call).** A provider may apply the union of remembered
hosts and run grants to the whole instance or connection. The trade-off, stated: a run-only grant
is then visible to concurrent runs on the same device while it lives.

**Remembered private hosts.** A new table `device_private_hosts`:

- columns `(org_id, device_id, host, approval_id, signature jsonb null, granted_by, created_at,
  revoked_at)`, with RLS in the creating migration;
- one live row per `(device_id, host)`;
- the host is matched as requested, a name or an IP literal. A name admits the private addresses it
  resolves to. Metadata is never admitted.

From phase 2, the device with an owner keeps the signed rows too and refuses a remembered host that
has no valid signature.

**Signing keys and delegations** (phase 2). Two new tables, each with RLS in its migration:

- `account_signing_keys`: `(org_id, account_id, key_id, kind webauthn|app, public_key,
  client_name, created_at, revoked_at)`, the WebAuthn credentials and app keys;
- `device_delegations`: `(org_id, device_id, conversation_id | task_id, statement, signature,
  expires_at, revoked_at)`.

The pinned set on the machine is authoritative. The kernel mirrors it from the machine's report so
that the UI and the fail-fast check have it. Approvals, automation enabling and the Full access or
Approve for me switch request a signature through the web's WebAuthn call or the app's key API. The
route gives the web a `signingRequest` (statement plus challenge) and accepts the assertion.

**Amendment 2026-12-12 (phase 2 plan refresh).**

- The kernel stores the machine's reported keys (`device_machines.pinned_keys`) and keys revision
  when it records a connect, in the same transaction as the consent, and bumps the device authority
  epoch when the revision moves, as for a consent revision. A new enrollment revokes all of the
  device's delegations and clears the stored signatures of its remembered private hosts and project
  directories, so their next use asks for a new signature (§5.4 amendment, ruling 1). A logout
  revokes the delegations and clears the mirrored keys; signing for a logged-out device is refused
  with `signature_unavailable`.
- Revocations, key add and remove, machine consents and project directories are owed to the device
  as ordered signed operations: one table of owed rows per device, delivered in order by one outbox
  job kind, acknowledged by the machine. A row the machine refuses is audited
  (`device.signature_refused`) and not retried.
- A machine-consent card is built from the refused operation: for a host start from the start's
  files digest and entry; for outside-sandbox from the consent head of the scope denial. A host
  start without a conversation raises a signing request on the device instead of a card.
- Audit adds `device.machine_consent_signed`; `device.key_removed` is written by the removal route
  and when the machine reports a removed key.

**Kernel durability stays (designer's call).** These guarantees stay, in a slimmer form keyed by the
`@2` exec tag instead of `SandboxExecutionRef`:

- operation intents written before the call;
- the outcome-unknown handling after a lost relay;
- the managed background start;
- stop proofs;
- the revoke outbox job.

Revoking a private host or a delegation kills that device's running and background commands that
hold it, or all of the device's runs if the provider cannot tell. The kill is owed (an outbox row in
the revoking transaction) until the device acknowledges it. New admissions see the revocation at
once through the epoch. None of the multi-replica guarantees regress.

**The host gate** (`device-access/host-gate.ts`) loses `reach_capped` and `outside_sandbox_off`.
Admission checks, in order:

1. the plugin is platform-trusted and enabled;
2. the device is the person's own and its provider declares `hostServices`;
3. the machine has not set host services to `never` (`off` asks on the machine);
4. the service's consent;
5. from phase 2, a signature or delegation for the start.

Stops are still owed transactionally on plugin off, device deletion, person removal or account
disable, and now also on the machine's consent being revoked.

### 6.3 Clients

- **Web (`apps/web`):** WebAuthn registration and assertion for signing, behind one design
  component for the approval prompt. The web holds no private key.
- **Mobile app (capybara-hq/clients):** a P-256 key in the Secure Enclave or Keystore, enrolled
  like a passkey. It signs approvals and delegations after biometrics. Phase 2 can ship with
  passkeys first and add the app key when the app adds it **(designer's call)**.
- **Desktop client:** later, same model.

### 6.4 SDK: `device-provider@2` (`packages/plugin-sdk`)

`@2` replaces `@1` with no overlap: a plugin declaring `@1` fails to load. It keeps:

- the multi, brokered, org-scoped point;
- the lifecycle (`createFileSystem`, `destroyFileSystem[ByName]`, `create`, `resume`, `suspend`,
  `destroy[ByName]`) and the gone and abort semantics;
- `report`, without `limitedBy` and `changeHint`;
- `list`, for the project picker;
- device services (`device-service.ts`);
- dial-in (`ctx.dialIn`).

Declarations (static, §5.1): `owner`, `outsideSandbox`, `privateHosts`, `egressAllowlist`,
`hostServices`. A provider that declares `outsideSandbox` or `hostServices` must declare `owner`.
A provider that declares `owner` must verify signed approvals (§5.4) with the SDK's
`verifySignedApproval`, against keys pinned on its side of the trust boundary.

What a provider implements for work:

```ts
interface OperationRules {
  writeRoots: string[] | "instance";
  privateHosts: string[];                        // ignored without the privateHosts declaration
  publicNetwork: "open" | { allowlist: string[] }; // allowlist only without owner
  outsideSandbox?: true;                         // only with the outsideSandbox declaration
  approvals?: SignedApproval[];                  // with owner, from phase 2
}
exec(h, { command, cwd?, env?, timeoutMs, maxOutputBytes, background?, tag, actor, rules, signal })
  → { exitCode, timedOut, stdout, stderr, truncated,
      network?: { asks: Host[]; privateAccess: Host[] }, writeRefused?: { path: string } }
kill(h, { tags }, signal)          // background and abort
readFile / writeFile / stat        // under the same rules
```

The provider must:

- enforce `rules`; it may apply host grants to the whole instance or connection (§6.2);
- close metadata for the whole instance;
- keep loopback open inside the instance;
- report the private hosts it refused and reached.

Background execution becomes `exec({ background: true })` plus a status and tail call on the same
tag. The exact shape is the builder's call.

Deleted from the SDK:

- `permissionSupport` v2 and `boundary`;
- the operation-scoped surface (`device-operation.ts`: `operation`, `prepare`, `browse`,
  `revokeOperation`, background refs) and `SandboxOperationScope`;
- the runtime sources (`sandbox-runtime-source.ts`, `sandbox-linux-runtime-source.ts`,
  `sandbox-native-runtime-source.ts`);
- `networkAllowlist` (replaced by the `egressAllowlist` declaration), `loopbackPorts`,
  `limitsApplyAt`, and `update` for network changes;
- from `device-protocol.ts`: the owner ceiling, `projectReach`, the reach grant and its ack, and the
  `loopbackPorts` hello feature.

The dial-in protocol takes a new major version. The hello carries the consent revision, host
services on or off, and the pinned key fingerprints.

The conformance suite in `@capybara-hq/testing` is rewritten for `@2`. It covers:

- metadata refused;
- a private host refused, then admitted;
- a loopback listener reached from a second exec;
- writes refused outside `writeRoots`;
- abort kills, and gone;
- for `owner` providers, forged, expired, replayed and mismatched signatures refused.

### 6.5 Devices without an owner (plugins: `device-docker`, `device-e2b`, enterprise)

Each provider implements `@2` only. The instance is the sandbox, and nothing personal is in it.

- **Consent.** The platform or org consents by turning the provider plugin on. There is no
  on-machine consent and nothing is signed.
- **Writes** cover the whole instance **(decided)**.
- **Public internet:** open, or an allowlist **(decided)**.
  - The platform sets a default for devices without an owner. An org may narrow it to an allowlist
    with its own hosts. There is no per-device setting and no member-to-admin request flow
    **(designer's call)**.
  - A provider without `egressAllowlist` is unavailable in an org that sets an allowlist.
  - A host off the list is refused with a note saying an org admin adds it. Nothing is asked.
- **Localhost** is the instance's own loopback, open.
- **Private ranges** are what is behind the provider:
  - **`device-docker`** and an enterprise's own provider: the Docker host's LAN or the enterprise
    network. Asked, remembered and audited.
  - **`device-e2b`**: E2B's own infrastructure, not anything of the customer's. `device-e2b` does
    not declare `privateHosts` **(decided)**. A private address there is refused without an ask,
    with the text "Private addresses on this device belong to its hosting provider's
    infrastructure and are not reachable."
- **Metadata** is closed for the whole instance: `device-docker` closes it at its egress proxy,
  `device-e2b` through `denyOut` plus the documented residual.
- **Outside the sandbox** does not exist.

`device-docker` drops the staged `capybara-operation.py`, `native-files.py`, `linux-sandbox.py` and
the image's runtime directory. `device-e2b` drops `operation-agent-source.ts`. Both drop the
permission-support report.

### 6.6 Browser (plugins: `browser`)

**Amendment of 2026-12-14 for #1427.** The owner can use an intranet site interactively
from the live panel and from Browser tools. A blocked navigation reports the exact host and
port through `reportBlockedHosts`. The kernel validates the report and asks the owner about
each eligible private destination separately. Only a verified owner session can approve or
remember a destination. A refusal report grants nothing. Site decisions still use
`requestSiteAccess`. The existing viewer authorization and per-conversation loopback port
grant remain separate. A scoped tab can use both at once. A local service requires the
conversation's live loopback port grant. Admit only the exact granted port on `localhost`,
`127.0.0.1` or `[::1]`. A loopback-only update keeps the context and closes connections on
withdrawn ports before acknowledgement. Each port expires independently.

**Name and address checks.** Both the sandbox and the Browser proxy bind a name approval
to a canonical hostname and port. For each connection, resolve once, validate the selected
address, then dial that same numeric address without another lookup. Check literal addresses
as well. Before any private match, deny metadata, link-local, loopback and every address of
the device's own interfaces, including IPv6 and IPv4-mapped forms. Refresh the interface
set as it changes. Fail closed if the destination cannot be verified. A matching name never
overrides a closed address class. This rule does not change direct sandbox loopback policy.

**Conversation isolation.** Only the approved platform Browser revision may receive private
scopes. It runs in the sandbox. Keep the shared profile and its proxy closed to private
destinations. Each authorized conversation has a separate Chromium context with its own
authenticated proxy, the ordinary public network policy and exactly its approved private
hosts. Login cookies survive follow-up navigation, clicks and typing in that context only.
The reviewed daemon sees the proxy credentials for all active scopes. It routes tools by
the kernel's trusted conversation and scope ID and the panel by the verified viewer's exact
conversation. Reject mismatches and stale tab IDs. An extension body, parent conversation
or panel message cannot select a private context.

**Delivery and retirement.** The kernel sends one full snapshot per service and enrollment,
including all active scopes, and renews it in one batch. Each renewal advances the revision.
A duplicate cannot extend the lease. The machine enforces at most 60 seconds using both wall
and monotonic time. It delivers proxy credentials only on a separate local control frame.
Close affected tunnels and contexts when approval ends or narrows, a run or conversation
ends, enrollment changes, the connection is lost or the lease expires. An empty snapshot
retires every scope. Close affected tunnels and detach the retired contexts before
acknowledging. Chromium can finish closing asynchronously after the contexts are inaccessible.
Keep unchanged scopes and public requests available during replacement. A missing receipt
leaves delivery owed. Never widen the shared proxy or leave the sandbox to recover access.

Close idle private contexts after 30 minutes without tool or viewer activity. Retire the idle
scope even when the owner remembered the host. On the next authorized use create a fresh
context. The owner may need to log in again.

**Access audit (§6.9).** Each successful private outbound socket connection counts as one
operation, including traffic from the live panel. Generate one UUID and reuse it on delivery
retries. The kernel validates the event against the authenticated enrollment and the exact
issued scope and host entry. Record each unique event once and aggregate the audit count
per scope and host:port per minute. Store no URL paths, credentials, content or inferred tool
IDs. An access report is an observation and never grants permission.

### 6.7 Local agents (plugins: `local-agents`)

Only error handling changes. The plugin's host services meet the master switch and the dialogs on
the machine, not the `services allow` command. `host_gate_closed` becomes `host_consent_missing`,
with the kernel text "The owner of this computer has not allowed trusted plugins to run programs on
it." The new-conversation page shows the same text. From phase 2, starting a session from the page
signs the start, or uses a delegation that names the service.

From phase 2 the daemon uses §6.10 to keep §5.5's baseline for what happens inside the running
service (amendment 2026-12-11, core#1556 comment of 2026-12-07):

- A session in a mode that asks nothing (Claude Code `bypassPermissions`, Codex `full-access`,
  Antigravity `yolo`) starts only with a signed `host-call` or a delegation whose scope for
  `local-agents.agents` allows that mode, initiator and project directory.
- On a device with enrolled keys, "allow" on a CLI permission request is a signed `host-call`
  (`lifetime: call`), and the daemon refuses an unsigned allow. "Deny" needs no signature.
- **Sessions started by an agent default to the mode that asks nothing (decided, 2026-12-08)**, bounded
  by a delegation that names `local-agents.agents`, the project directories and an expiry (at most
  24 hours for a conversation, 30 days for an automation). Its dialog says plainly that this mode
  gives the agent the owner's full power on this computer inside those directories until the expiry,
  and offers the narrower modes first. Peer starts themselves are local agents plan 4, not this
  design.

### 6.8 Web UI (`apps/web`)

There is no "local" or "cloud" wording anywhere. A device shows its name and its provider's display
name **(decided)**.

**Device page** (`devices/[id]`): one page for every provider.

- **Overview.** The provider's description, and what the device may do in the §5.2 wording for its
  declarations.
- **Approvals** (replaces 网络 / `DeviceNetworkSection`):
  - remembered private hosts, with revoke;
  - active delegations, with revoke;
  - enrolled signing keys, with remove (signed);
  - the host services the machine reports as allowed, read only, with "revoke on the computer".
- **Projects.** Unchanged, except that the picker's refusals are only the machine's own refusals,
  each with its reason.
- **Keep awake.** Only where the provider declares `owner`.

**Conversation.**

- New approval cards: directory for this conversation, private host, and the signing prompt. The
  loopback card goes.
- The Full access and Approve for me switch asks for a delegation signature on a device with an
  owner.
- `NetworkFacts` and `PermissionPicker` lose the ceiling layers.

**Settings.**

- Org `/settings/sandbox` shrinks to the public-network section for devices without an owner (mode
  and hosts, narrowing only). Outside-sandbox and limits go.
- The device ceilings section of `/settings/security` goes.
- The platform's device fields in `/admin/settings` become one network default plus a host list for
  devices without an owner.
- Tool rules and profile ceilings stay.

### 6.9 Audit

| Event | When |
|---|---|
| `device.consent_reported` | The machine reports a consent revision: outside-sandbox or host services on or off. |
| `device.key_enrolled` / `device.key_removed` | A signing key is pinned or removed on the machine. |
| `device.approval_signed` / `device.signature_refused` | A widening approval is signed, or a signature fails on the kernel or the machine. |
| `device.delegation_signed` / `device.delegation_revoked` | A delegation is signed or revoked. |
| `device.directory_granted` | An extra directory is approved for a conversation. |
| `device.private_host_granted` / `device.private_host_revoked` | A private host is remembered or revoked. |
| `device.private_host_accessed` | A private host is reached. One row per (operation, host). |
| `device.network_denied` | Kept: a private-host ask is denied. |
| `device.host_service.started` | Kept. |
| `device.loopback_granted` / `device.loopback_revoked` | Deleted. |

The machine's `commands.log` records each operation's rules and the signatures that admitted it,
every refused signature, and every consent and key change.

### 6.10 Signatures inside host services (amendment 2026-12-11, phase 2)

From core#1556's comment of 2026-12-07. Once a host service runs, its requests are plugin protocol
the machine does not read, so a start signature alone does not bound what a compromised deployment
can make the service do. Three generic pieces close that. capybara-device still knows no plugin.

**1. Verification for running host services.** A host service sends
`{ op: "verify", id, approval }` on its event socket (`CAPYBARA_SERVICE_EVENT_SOCKET`). The answer
is `{ op: "verified", id, result }`. The machine checks the approval exactly as in §5.4, against
`keys.json`, and also checks:

- `service` equals the calling service's id. The machine knows which service owns the socket, so
  one service cannot use another's statements.
- The statement or delegation is not revoked (§6.2: revocations reach the machine as owed
  operations).
- A `lifetime: call` statement is used once. The machine spends the nonce at the first `verify`.

`result` is either `{ valid: true, kind, service, scope, lifetime, issuedAt, expiresAt,
conversationId?, taskId?, keyId, clientName }` or `{ valid: false, reason }`. `reason` is one of
`bad_signature | unknown_key | wrong_device | wrong_service | expired | not_yet_valid | replayed |
revoked | malformed`. For a delegation, `scope` is the delegation's `serviceScopes` entry for the
calling service. A service request carries the whole signed statement for machine verification,
so the receiving service can see other services’ scope claims in a multi-service delegation.
A refusal is written to `commands.log` and reported to the kernel, which audits
`device.signature_refused`.

**2. Plugin-scoped claims.** `host-service` and `host-call` statements carry an optional `scope`,
and delegations carry `serviceScopes`. A scope is canonical JSON (sorted keys, no floats), at most
4 KiB, defined by the plugin. The machine checks only the signature and the time, then hands `scope`
to the service unchanged. The service enforces it. A local agents example:
`{ "modes": ["ask"], "roots": ["~/src/app"], "initiators": ["person", "agent"] }`.

- **The text the signer sees** comes from the plugin's manifest:
  `permissions.deviceAccess.signingTexts: { [id]: { zh, en } }`. There are at most 16 templates,
  each at most 300 characters, with `{field}` placeholders naming top-level scope fields. The
  templates are part of the reviewed permission display, so they are reviewed with the revision.
- **Rendering.** The kernel renders the text. It escapes each value and cuts it at 120 characters.
  A string array is joined with the locale's list separator.
- **The statement records the rendered text** in `text`, so the audit and the service see what the
  person was shown.
- **Scope variables.** A scope may use two variables that the kernel substitutes before signing:
  `$project` (the conversation's project directory, or `~/.capybara/workspace/<deviceId>` in free mode) and
  `$conversationId`. A plugin that lists options before a conversation exists can therefore still
  bind the directory.

**3. Per-call statements.** `host-call` is a decision for a running service, such as an answer to
a CLI permission request. It always has `lifetime: call` (15 minutes, used once at `verify`), a
`service`, a `scope`, and `subject` = the SHA-256 of the canonical scope.

**How a plugin obtains signatures (kernel and SDK).** No new extension point is added. These are
additions to existing contracts:

- `ctx.deviceAccess.hostRequest(at, { …, approvals? })` and `ensureHostService(at, spec,
  { approvals? })`. The kernel passes the approvals to the machine with the request. The machine
  passes them to the service unread, in the request envelope, and the service verifies each one.
- `ctx.deviceAccess.requestSignature(at, { service, kind: "host-call" | "delegation", scope, text,
  expiresInMs? })`. It is only for a tool call scope. It raises a signing ask in the conversation
  (the §6.2 approval machinery, kind `signature`) and resolves with the signed approval. It throws
  `approval_denied` when the person declines, and `signature_unavailable` when the device has no
  owner or no enrolled key. An IM thread links to the web or the app (§5.4).
- `ctx.deviceAccess.delegations(at, { service })`: the person's live delegations for this device
  and service.
- `conversation-target@1` options. `TargetOption.signing?: { scope, text }`, on the modes offered
  for a device and on the options of an `external_request`. When the person picks such an option on
  a device with enrolled keys, the client signs a `host-call` before submitting. `start` and
  `answer` then receive `approval`.

Without enrolled keys, nothing is signed. That is a device without an owner, or an owner device
before enrollment. A service then sees no approval and applies its own rule for that case. The
local agents rule is in §6.7.

## 7. What is deleted

**`packages/device`**

- `commands/ceiling.ts`, `commands/policy.ts`, `commands/keep-awake.ts`;
- `policy.ts`, `policy-store.ts`, `owner-report.ts`, and the `Policy` / `OwnerCeilingPolicy` parts
  of `state.ts`;
- `exec/read-model.ts` reach tiers, `exec/linux-read-carve.ts`, `exec/linux-mountinfo.ts`;
- the `exec/linux-*` Landlock backend;
- the native files helper path (`exec/native-helper-client.ts`, the Python that
  `exec/operation-worker.ts` launches), replaced by the in-process file operations of §6.1;
- `exec/docker*.ts`, `docker-host.ts` and the `--mode` flag.

**`packages/plugin-sdk`**

- `device-operation.ts` (the scoped surface);
- `sandbox-runtime-source.ts`, `sandbox-linux-runtime-source.ts`, `sandbox-native-runtime-source.ts`;
- `permissionSupport` v2;
- `SandboxPermissionSupport.limitedBy` (with the rest of `permissionSupport`) and
  `DeviceReport.changeHint`;
- the owner ceiling, `projectReach` and `loopbackPorts` parts of `device-protocol.ts`;
- `device-provider@1`.

**`packages/kernel`**

- `sandbox/loopback-grants.ts`, `loopback-grant-records.ts`, `loopback-live-ports.ts`,
  `loopback-expiry.job.ts`;
- `permission-ceiling-writes.ts`, `device-sandbox-settings.ts`;
- the layered parts of `device-sandbox.ts`, `permission-facts.ts`, `permission-availability.ts`,
  `operation-authority.ts` and `browse-roots.ts`;
- the `reach_capped` / `outside_sandbox_off` gate.

**Config keys**

- Removed: `devices.outsideSandbox` and `devices.projectReach.ceiling`.
- `devices.network.default`, `devices.network.ceiling` and `sandbox.limits.egress` / `allowHosts` /
  `orgHosts` become one setting for devices without an owner: a mode and a host list. The names are
  the builder's call.

**Org settings**

- `outsideSandbox` and `projectReach` go.
- `deviceNetwork` shrinks to a narrowing for devices without an owner.
- `devices.allowedProfiles` and the org tool policy stay.

**Tables, through new contract migrations**

- `device_loopback_grants`;
- `devices.network_mode` / `network_hosts`;
- the member-to-admin network request flow (catalog request kind `network_allowlist`).
  `org_network_allowances` stays: it holds the extensions' `ctx.net` private endpoints, not device
  settings (corrected 2026-12-11);
- the `device_machines` columns that carried the owner report and policy ops.

**Plugins**

- `device-local`: `owner-report.ts`, and the reach parts of `project-refusal.ts` and `report.ts`;
- `browser`: loopback detection and the grant routes;
- `device-docker`, `device-e2b`: the runtime staging and the permission-support report.

**Specs superseded.** Each gets a superseded note in the PR that deletes the code:

- `2026-11-28-browser-loopback-port-grants-design.md` (whole);
- `2026-11-23-docker-device-without-host-python-design.md` (whole: docker mode);
- `2026-12-01-org-security-ceilings-design.md` §Project reach;
- `2026-11-19-approval-only-profiles-design.md` §Settings model layers and the address classes of
  §Open network;
- `2026-11-21-device-provider-design.md` §6.1 (`limitedBy`, `changeHint`), §6.3, §7.1 and §7.3;
- `2026-11-12-network-ask-to-allow-design.md` §5 (layers) and §6.3 (options);
- `2026-12-01-local-agents-design.md`: the host gate and the CLI consent;
- `2026-11-15-org-egress-ceiling-design.md`: its parts on devices with an owner.

The builder checks `2026-11-12-sandbox-dev-tiers-design.md` and
`2026-11-23-docker-in-place-network-update-design.md` for remaining references.

## 8. Phases

Each phase ships working and deletes what it replaced. Phase 2 (signed approvals) and phase 3
(`@2`) touch different code and may run alongside each other. Phase 2 must land no later than
phase 3, so that `@2` launches with `owner` providers verifying signatures **(decided)**.

**Phase 1: devices with an owner on the new rules, with interim trust.** It runs on the existing
`@1` operation surface in `device-local` and `capybara-device`: the scoped operation, browse,
prepare and background calls stay, and only what they carry and enforce changes **(designer's
call)**.

Ships:

- the sandbox-runtime-only machine (Seatbelt, bubblewrap), with the loopback spike solved and
  `HOST=127.0.0.1`;
- the fixed rules, and the operation rules on the wire with a protocol major bump;
- project or free-mode writable roots, and the conversation-scoped directory crossing;
- localhost open, the private-host ask (proxy-aware clients) with remember and audit, metadata
  closed;
- the consent file: the outside-sandbox first-use dialog (default off), the host-services question
  and its combined dialog, the per-service dialogs, `prompts` for headless machines;
- `device_private_hosts` and the Approvals section;
- WSL2 only.

The kernel stops applying platform and org ceilings to devices with an owner. This closes core#1543
and the UX item.

Deletes:

- docker mode and the reach tiers;
- `policy.json` and the `ceiling`, `policy` and `keep-awake` commands;
- the Landlock launcher and native helpers on the machine;
- the owner report and owner layers;
- `reach_capped` / `outside_sandbox_off`.

**Phase 2: signed approvals.**

Ships:

- the signing keys: web passkeys, then the app key;
- enrollment in the link flow, `keys` commands, and key add and remove by signed statement;
- signing on widening approval cards, and delegations for Full access, Approve for me and
  automations;
- verification on the machine (`verifySignedApproval` in the SDK) and the kernel's fail-fast check;
- signed remembered private hosts, the audit events, and IM links to sign.

Deletes:

- trusting server-side approvals for widening crossings on devices with an owner;
- the phase-1 outside-sandbox switch's role as the only machine-side check (the switch stays).

**Phase 3: `device-provider@2`.**

Ships:

- the `@2` contract with its declarations and conformance suite;
- `device-local`, `device-docker` and `device-e2b` on `@2`;
- the slimmer kernel durability;
- the official plugins released against the new SDK.

Deletes:

- `@1`, `permissionSupport`, the operation-scoped surface;
- the SDK runtime sources and the providers' staged runtimes.

**Phase 4: clean-up.**

Deletes:

- the loopback port grants: kernel files, table, browser parts, approval kind;
- the remaining ceiling layers and their config keys, org settings, columns and tables;
- the device ceilings section of `/settings/security` and the outside-sandbox and limits parts of
  `/settings/sandbox`.

It also updates AGENTS.md and the device skills (`writing-device-providers` in core and in plugins,
and the host-service text of `writing-extensions`), and marks the superseded specs.

## AGENTS.md rules touched

Applied in phase 4, except where noted. Each change shortens AGENTS.md
(`check:agent-docs-budget`).

**Device access (`ctx.deviceAccess`)**

Today:

> only the conversation's owner on their own personal device; approvals and grants are bound and
> short-lived, never for unattended runs; host services only for platform plugins, after
> on-machine consent, their stop owed transactionally.

Becomes:

> only the conversation's owner on their own device; on a device with an owner every widening
> approval is signed by the person's key and checked on the machine, and automatic approvals act
> only inside a signed delegation; host services only for platform plugins, after the machine's
> switch and a per-service dialog on it, their stop owed transactionally.

Edit after phase 2. The skill's full text loses the loopback grant and the host gate's reach and
outside-sandbox terms.

**Sandboxes**

Today:

> writes stay in the project and workspace; the network is one kernel setting under org and
> platform ceilings; private ranges, metadata and host services stay closed (only a granted
> loopback port opens)

Becomes:

> writes stay in the conversation's project (or `~/.capybara/workspace/<deviceId>` without one) and
> its approved directories; internet and localhost open (devices without an owner: org may narrow
> to an allowlist); a private host asks, remembered per device; metadata always closed; the
> machine's consent is the ceiling

Unchanged: "every command and outside write passes the command review, failing closed; abort kills;
never publish the socket proxy on a host address". The skill's full text drops:

- the ceiling layers and `effectiveDeviceSandbox`;
- project reach;
- `limitedBy` / `changeHint` and permission support v2;
- the own-listener and loopback rules.

**Platform tool**

"may only narrow org tool policy, profile availability, project reach and plugin scope" loses
"project reach".

**Repository map**

`packages/device` keeps its line. If a phase adds a dependency of `device` beyond `plugin-sdk` and
`@anthropic-ai/sandbox-runtime` (for example a WebAuthn verifier in phase 2), that phase updates
`check:deps` and the map.

**Rules followed, not changed**

- Public API reports: phases 2 and 3 are SDK public API changes (`gen:sdk-api` plus a changeset).
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- New migrations drop the old tables and columns; applied migrations stay immutable.

## Open questions for the maintainer

None open. Every question raised in review or planning is answered.

- **Adding a project on a device with an owner is signed (maintainer, 2026-12-11).** From phase 2,
  adding a project signs a `directory` statement with `lifetime: device`, revoked when the project
  is removed. The machine treats project roots like approved directories, so a compromised server
  cannot name an arbitrary directory as a project.

**Planning notes (2026-12-11).** Corrections and calls made while planning, recorded here so the
plans can cite them:

- §6.10 and the §5.4 field rename (`scope` → `lifetime`) add the core#1556 comment's three asks to
  phase 2.
- `org_network_allowances` is not a device table (§7 corrected).
- `limitedBy` lives on `SandboxPermissionSupport`, not on `DeviceReport` (§7 corrected).
- Today a `Write` / `Edit` directory grant is bound to one call (`callInputHash`). The
  conversation-scoped directory of §5.2 is a new grant record, not a reuse of
  `permission_call_grants`.
- The machine reports its consent revision (hello and a `consent` event) from phase 1. Today
  nothing reports host-service consent to the kernel, so a revocation on the machine owed no stop.
- Revoking an extension's revision grant, or its `permissions.deviceaccess.host:*` key, owes a
  host-service stop in the revoking transaction. Agreed with the permission model line on
  2026-12-11, delivered in phase 1.
- The permission model plan's 5.1b (`device-provider` codec) and 5.1e (device-access controls)
  depend on phases 1–3. 5.1e also depends on phase 2's signature parameters, 5.1b targets `@2`, and
  5.1e drops `grantLoopbackPort`. Agreed 2026-12-11.
- Phase 3 stops sending `loopbackPorts` with the SDK change of §6.4. The grants are then inert, and
  phase 4 deletes them, with a contract migration that also strips the key from stored revision
  grants.
- For `device-local`, the "side of the trust boundary" of §6.4 is the machine:
  `capybara-device` verifies, and the provider passes approvals through unread.
- `@2` background execution is three named methods (`startBackground`, `backgroundStatus`,
  `backgroundTail`) keyed by the exec tag, which is the builder's call. The kernel tracks live
  tags, so `kill({ tags })` replaces `killAll`.
- The org's narrowing for devices without an owner intersects the platform's allowlist and never
  widens it. Clearing an org allowlist widens, so only the interactive web route may do it, not the
  Platform tool.
- On Linux, bubblewrap gives each command its own PID namespace, so a shell `&` does not outlive
  its call. Long-running dev servers are the kernel's managed background execs. The model's
  sandbox facts say so.
- The Linux shared loopback (§6.1 spike) works like this:
  - each connection has a holder network namespace with `pasta -T auto -U auto`, and every
    sandboxed command and service joins it;
  - the namespace has no route except loopback, so egress goes only through the proxy;
  - a device-side forwarder bound to `127.0.0.1` lets the host open the agent's servers;
  - the sandbox-runtime patch adds `linuxNetworkNamespacePid`, per-command relay ports, and a
    `NO_PROXY` without private ranges.
  - The phase 1 plan records the result table.
- **`~/.capybara` is the home of Capybara's official tools (maintainer, 2026-12-11).**
  Layout:
  - `~/.capybara/device` holds capybara-device's state. It was `~/.config/capybara-device`, and
    `$XDG_CONFIG_HOME` no longer moves it.
  - `~/.capybara/workspace/<deviceId>` is the device's workspace. Free mode writes exactly this
    workspace, with no separate free-mode directory.
  - `~/.capybara/devices/<deviceId>/…` holds the device's internals: skills, tmp, services.
  - `~/.capybara/devices/.install-cache` holds the service install cache.

  There is one workspace and one internals directory per connection, so two connections (two orgs)
  on one machine never share files. The deny list covers every other connection's directories.
  Background task output stays in the working root's `.capybara/tasks/`.
- **Free mode writes `~/.capybara/workspace/<deviceId>`, not the whole home (maintainer, 2026-12-11).** Review showed the
  home holds an open-ended set of files that run code later (shell, editor, terminal, direnv, tool
  configs), and on Linux a whole-home write root cannot be protected (bubblewrap cannot deny by
  name pattern; the home is too large to index). Other home directories are approved per
  conversation (§6.2's directory crossing).
- **Linux writes go through a per-command overlay, vetted before they reach the host
  (maintainer, 2026-12-11).** bubblewrap protects only paths that exist when a command starts, and
  an inotify quarantine was bypassed four ways in review, each a race against a path already on
  the host. So each sandboxed command writes into its own overlay (lower = the write root, upper =
  a device-owned directory).
  - The device merges the upper directory into the host after the command, and every 2 s for
    background work.
  - The merge uses the same rules as macOS. It drops new `.git` nodes, gitdir config, hooks,
    `commondir`, `gitdir`, bare-repo `HEAD` lookalikes and protected names, and reports each drop.
  - Writes go through pinned directories.
  - When the person changed a path during the command, the person's version is kept and the
    command's version is saved beside it.
  - Requirements: Linux ≥ 5.11 (unprivileged overlay) and `python3`, which reads the overlay
    markers. Under `userxattr`, the kernel escapes markers a sandboxed process sets itself, so only
    genuine ones count.
  - The device mounts the overlay itself, not bubblewrap (amended 2026-12-12, core#1556
    acceptance): bubblewrap's `--overlay` exists only from 0.11, and Ubuntu 24.04 LTS ships 0.9,
    Debian 12 0.8; users are not asked to upgrade it. After `nsenter` joins the connection's
    namespace, a small Python launcher creates a user and mount namespace of the command's own
    (mounts private), mounts each overlay with `userxattr` on a device-owned `merged` directory,
    and execs bubblewrap, which only binds `merged` over the root. The mounts never reach the host
    or another command and end with the command's last process; a failed mount stops the launch
    before any bind. The vetting and merge are unchanged. The staged runtime's helpers that run
    inside the sandbox (`apply-seccomp`, the JVM proxy agent) are re-allowed for reading by exact
    path, and staged executable from the runtime manifest's mark, never the installed mode.
  - Costs: other sandboxed commands see a command's writes only after a merge, and setuid bits and
    a new repository's `.git` are not merged.
- **The home itself is refused as a write root; `MachineFiles` refuses new `.git` nodes
  (2026-12-11, final review).** `machineWriteRootRefusal` returns `home` for the home directory
  itself, on the machine and in the kernel (the kernel never proposes it and refuses approving it),
  consistent with free mode having moved off the home. In-process writes refuse to create a new
  `.git` node (file or directory), or `HEAD` outside an existing gitdir, matching Seatbelt and the
  Linux overlay.
- **In-process file operations pin the checked directory** (§6.1 corrected): the earlier sentence
  that a rename race "only lets a process redirect a write within its reach" was false (review
  reproduced writes outside the root). Each operation runs in one synchronous block that changes
  into the checked directory, verifies it, and uses relative names; reads check the handle's
  device and inode.
- **Residuals the consent text states:** PATH directories under the home that the deny tables do
  not list; existing separate git directories with arbitrary names inside a write root; a hard
  link to a secret that the person created inside a write root; sandboxed listeners on macOS
  reachable on the LAN when bound to all interfaces; connections of one machine share host
  loopback, so one connection's sandbox can reach another's forwarded dev servers; `git init` /
  `git clone` / submodule checkout are refused inside the sandbox on macOS.

## Left to the builder

- **Machine refusals.** The exact list of directories the machine refuses, and of protected paths
  in free mode.
- **Linux loopback.** The shared-loopback mechanism, decided by the spike and its acceptance test.
- **Runtime patch.** How to split the sandbox-runtime patch, and the upstream requests.
- **`@2` details.** The shape of background execution, and table, column and config names.
- **Text.** The consent text, which must state what the web can approve and what a delegation
  allows. The dialog tools for each Linux desktop.
- **Signed statements.** The canonical JSON encoding, the WebAuthn library on the machine and in the
  kernel, and the replay cache's size.
- **Host services.** How their stops are re-owed after consent revocation, within the existing
  intent-first `device_host_services` rows.
- **Tests,** placed under the test-portfolio rules:
  - unit: the rule function, the machine-side refusals and signature verification;
  - integration: asks, remembered approvals and delegations;
  - container: dual-replica revocation;
  - device conformance: `@2`.
