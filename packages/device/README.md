# @capybara-hq/device

`capybara-device` connects a laptop or server to a [Capybara](https://github.com/capybara-hq/core)
deployment as a device with an owner: the platform's agents run commands and read and write files
on this machine while the program is online, under the fixed machine rules below, the rules the
deployment sends with each operation, and the consent you give on this machine.

Runs on macOS and Linux (WSL2 counts as Linux). Native Windows is refused: run it inside WSL2.
Node 22.12 or newer.

```bash
npm i -g @capybara-hq/device
capybara-device login --url https://capybara.example.com   # approve in the browser
capybara-device login --url https://capybara.example.com --no-browser   # headless: prints a code
capybara-device start      # connect and serve commands (runs in the foreground)
capybara-device status [--json]
capybara-device logout
```

A machine can hold several connections (one per deployment device). Every command except `login`
takes `-c <connection>` / `--connection <connection>`: a device id, a device name or a host (a
selector shaped like a device id, a UUID, matches a device id only, never a name or host). With
one connection it is implied; with several, a command that needs one refuses and lists them, and
`status` lists all. `login` adds a connection (or replaces the credential of a device the machine
already serves). `start -c <id>` with no such connection exits 0, so a logged-out connection's
service stays stopped. `logout -c <id>` removes that connection's credential and login service only;
its consent, logs, device directory and workspace stay.

`login --json` is for programs that drive the CLI (the desktop app): it opens no browser and writes one
JSON object per line to stdout, the human lines going to stderr: `{"event":"verification","url":…,
"userCode":…,"expiresIn":…}`, the login question (below) as `{"event":"question",…}`, then
`{"event":"done","deviceId":…,"orgId":…,"dir":…,"workspace":…}` or
`{"event":"error","code":…,"message":…}` (for example `device_sign_in.expired`, `device_sign_in.denied`).
It never prints the credential.

`login` shows a code like `BCDF-GHJK`; with `--no-browser` it prints the address (`<url>/devices/link`) and
the code to enter on any signed-in browser, where you pick the org and the device (a new one or
an existing connected one of yours) after reading what the program can do. Logging in again from
another machine into the same device replaces the first machine (its credential is revoked).
`stop` ends the running program, `drain` makes it accept no new commands and exit when the running
ones finish (`drain --wait [--timeout <seconds>]` returns only once it has exited, at most 600 s by
default). Both signal only a pid the pid file names **and** `ps` shows to be `capybara-device`,
started before the file was written; a stale file (a reused pid) is never signalled. When the login
service runs the program, `stop` refuses and points at `service stop`; `drain` exits 0, which the
service leaves stopped until `service start`. `logout` stops a
running program, then forgets the credential (the machine stays
connected on the platform until it is revoked there). Deleting the device in the web app
revokes the machine and stops the program; the files in its directories stay on your machine.

The deployment must route `/device/connect` on its public URL to the gateway role (see
[Connected devices](https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#connected-devices)).
While connecting keeps failing, `start` retries with exponential backoff (capped at 60 s, with
jitter) and never gives up: a failure different from the last one is printed at once, the same one
at most once a minute. The message is the HTTP status (a 404 usually means that route is missing),
the close reason, or the network error.

`start` exits 0 only for a deliberate stop: the machine was revoked or the device deleted, another
connection of this device replaced this one, `stop` / `drain` / `logout`, or the machine is not
logged in. The login service (below) leaves such an exit stopped. Every exit it must recover from is
non-zero, and the service restarts it: a crash, an invalid start (`Cannot start: …`), a credential
issued for an older protocol (`Log in again: capybara-device login`), or a deployment that needs a
newer program (426: upgrade the package in place and the next restart runs the new one). A failing
connection never ends the program: it reconnects with backoff, so a kernel restart needs no service
restart. When the deployment turns the device provider off for the organization or the deployment
(close code 4004), the program stops every host service and keeps reconnecting with backoff; the
stops the kernel owes arrive once it is on again. After logging in again, start the installed
service with `capybara-device service restart -c <connection>`; `capybara-device service status`
shows what is true now.

If the device directory (or its marker `.capybara-device`, or one of `skills/`, `tmp/`) or the
workspace is removed, the program never recreates it: operations answer that the files are lost
and the device page says so. To start afresh, run `capybara-device logout` and then
`capybara-device login` into the same device: login recreates them, and the platform rebuilds the
device on its next use.

Commands: `login --url <url> [--no-browser] [--json]`, `logout`, `status [--json]`, `start`, `stop`,
`drain [--wait] [--timeout <seconds>]`, `service install|uninstall|start|stop|restart|status`,
`services list | enable | revoke <extension>.<service> | revoke --all`,
`outside-sandbox status | on [--yes] | off | never`, `prompts list | allow <id> | deny <id>` and
`keys list | add [--no-browser] | remove <fingerprint>`. The old `ceiling`, `policy`, `keep-awake` and `mode`
commands and the `--mode` and `--dir` options are gone: keep awake is a setting on the device page,
and the rules below replace the owner ceiling.

## Where things live

Everything is in `~/.capybara` (it does not move with `XDG_CONFIG_HOME`):

- `~/.capybara/device`: the state (the machine directory): `machine.json` (format version), `run/`
  (the control sockets, 0700) and one directory per connection, `connections/<deviceId>/` (0700),
  with `credential.json` (0600; the program refuses a file other users can read; it also holds the
  device protocol it was issued for, the deployment's reconnect grace and frame limit),
  `consent.json`, `prompts.json`, the signed state (`keys.json`, `replay.json`, `revoked.json`,
  `signed.json`, all 0600), `commands.log`, `service.log`, the pid file, the running host
  services' records and, on Linux, the network namespace's run directory and the commands' overlays.
- `~/.capybara/devices/<deviceId>`: the device's own directory: `skills/`, `tmp/`, `home/` (the
  sandboxed commands' home), and the device services' state, code and installs (`svc*`).
  `~/.capybara/devices/.install-cache` holds what device services install once.
- `~/.capybara/workspace/<deviceId>`: the device's workspace (0700), where a conversation without a
  project writes.

`login` removes files of the old format it finds in the state directory and in the connection
(`policy.json`, `host-services.json`, `owner-report.json`, `projects.json`, …); nothing of the old
`~/.config/capybara-device` is read.

## Rules

Every operation runs under three things:

- **The fixed machine rules**, compiled in: the deny list (never read nor written: the secret paths
  of `DEVICE_DENIED_SECRET_PATHS` in the plugin SDK, `~/.capybara/device`, and every other
  connection's state, device directory, workspace and temporary directory), the protected paths
  (never written: shell, editor, terminal, direnv and REPL startup files, git's global configuration
  and what it includes, git hooks and configuration in any repository, persistence locations, and
  the rest of the SDK's `sandbox-write-denies.ts`), and the cloud metadata addresses.
- **The operation's rules**, sent by the deployment with each operation: the write roots (the
  project or, without a project, the workspace; plus the directories approved in the
  conversation), the private hosts it may reach, and whether this one call runs outside the sandbox.
  The machine refuses a write root that is `/`, a system directory, an ancestor of your home, on the
  deny list or protected, or anywhere under `~/.capybara` but this connection's own workspace,
  whatever the deployment sends.
- **Your consent** on this machine (`consent.json`, 0600, per connection): whether approved calls
  may run outside the sandbox, whether trusted platform plugins may run programs as you, and the
  host services you approved. `status -c <connection>` shows it, read only.

Reads cover the whole machine except the deny list. The public internet is open; loopback is open
(the host's `127.0.0.0/8`, `::1` and `localhost`), and commands get `HOST=127.0.0.1` so dev servers
listen on this computer only; a private address (10/8, 172.16/12, 192.168/16, fc00::/7, 100.64/10)
is reached only through the operation's proxy and only when its host is in the operation's private
hosts (other private hosts are refused and reported, so the conversation can ask you); metadata
is never reached; unix-domain sockets are closed.

**Running outside the sandbox.** An approved call that runs outside the sandbox needs your consent
on this machine: off at first, the first such call shows a system dialog ("Allow Capybara to run
commands you approve in conversations outside the sandbox on this computer?": Allow, Not now,
Don't ask again). After Allow such calls run as you, with the program's environment minus every
`CAPYBARA_*` variable; after Don't ask again they are refused (`outside_sandbox_refused`) without a
dialog. On a machine without a display, and when nobody answers the dialog in time, the question
waits for `prompts allow <id>` (in a terminal on the machine, or over ssh); while it waits (at
most five minutes) the next calls are refused naming it, without another dialog. `outside-sandbox on`
answers ahead of time from a terminal: it prints what it lets through and asks to confirm (without
a terminal it needs `--yes`); `outside-sandbox off` asks in a dialog again, `outside-sandbox never`
refuses without asking, and `outside-sandbox status` shows the switch.

**macOS** runs every sandboxed command in `@anthropic-ai/sandbox-runtime` (Seatbelt). **Linux**
runs it in bubblewrap inside the connection's one network namespace (so a dev server started in one
command is on the loopback the next command and the browser service reach), with each write root
mounted as an overlay: what a command writes reaches your files only after the device vetted it
against the same rules macOS enforces (a new `.git`, a `HEAD` outside git's places, a gitdir's
`config` or hooks, a protected name, a link into a `.git` are dropped and reported; a file you
changed meanwhile is kept as you left it, with the command's version beside it as
`<name>.capybara-conflict-<random>`). Linux needs bubblewrap (0.8 or later; the device mounts the
overlays itself, so Ubuntu 24.04's 0.9 works), socat, ripgrep, passt, util-linux, iproute2,
`/usr/bin/python3`, Linux 5.11 or later and unprivileged user namespaces (on Ubuntu 24.04 and later
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`); `login` checks each, runs one
command the way every sandboxed command runs, and says what to install or change. `~/.capybara`
must not be on overlayfs or NFS (inside a container, put a volume or bind mount at `~/.capybara`):
`login` refuses it, as it refuses a home directory whose path leaves no room for the program's
unix sockets (103 bytes).

File operations (`Read`, `Write`, `Edit`, project browsing) run in this program, not in a helper:
each resolves the path, refuses the deny list (and, for a write, anything outside the write roots or
protected), and works relative to the checked directory pinned for the duration of one synchronous
step, writing a temporary file and renaming it into place.

**What the sandbox leaves open**, as `login` says it: on macOS a server that listens on all
interfaces is reachable from your local network; the connections on this computer share its
loopback; directories on your `PATH` inside your home that the deny tables do not list can be
written when they lie in an approved directory; a separate git directory with an unusual name
inside a writable directory is not protected like `.git` unless it is the write root's own; a hard
link you made yourself inside a writable directory to a secret file is readable through it; on macOS
`git init`, `git clone` and a submodule's first checkout are refused in the sandbox.

As defence in depth, owners are advised to run

    git config --global safe.bareRepository explicit

so git never treats a directory a command prepared as a repository unless it is named with
`--git-dir`. capybara-device never changes your git configuration.

## Host services

Host services (macOS and Linux) are plugin services that run outside the device sandbox as
you, with your login environment, for platform plugins that declare them. `login` asks once
whether trusted platform plugins may run programs on this computer as you (default No). After a
No, the first request shows one system dialog combining that question and the service (Allow,
Not now, Don't ask again); after Don't ask again requests are refused without a dialog until
`services enable`. Each service's first start shows a dialog naming the plugin, the service and
the program, and the approval is bound to the digest of its files (an upgrade that changes them
asks again, worded "updated"; so does another entry). After Not now or no answer, that service
with the same files is refused without a dialog for five minutes. The machine shows at most five
consent dialogs per
ten minutes, and at most three per plugin; past that a request is refused `rate_limited` without a
dialog. kdialog offers only Not now (the default) and Allow. A host service's file and entry paths
use only letters, digits and `. _ - / @ +` (at most 200 characters, no empty, `.` or `..` part).
The dialog is `osascript` on macOS and `zenity` or `kdialog` on Linux with a display; a machine
without one queues the question for `prompts list` and `prompts allow|deny <id>`; so does a dialog
nobody answered in time (the request is refused `timeout` naming the prompt), so the owner can
answer it over ssh. One question waits per service: a newer one (other files) replaces it; a full
queue (64) keeps the waiting ones and refuses the new one (plain `timeout`). `prompts allow <id>`
shows what it grants and asks to confirm (without a terminal it needs `--yes`), approves exactly
the files it names, and never turns on a switch set to never (`outside-sandbox on` and
`services enable` do that); Don't ask again drops every queued host-service question. `services list`
shows the consent, `services revoke <extension>.<service>` removes one approval and
`services revoke --all` turns host services off: the running program stops what no longer holds at
once (it watches the file, connected or not). A host service takes no environment from the
deployment and keeps its state and installs in `svc-host/` and `svc-host-install/` of the device
directory. Host services keep running through idle suspensions and new instances, and never
outlive the program: each is tied to it by a pipe and ends when the program ends, even when it is
killed, and each running one is recorded in the connection directory (`host-services-run/`) so the
next start stops any that were left. The program stops every host service and exits when its
connection ends for good; a lost network connection keeps them running while it reconnects.

A host service's start also needs the person's signature, checked before any dialog: a
`host-service` call for exactly this service, files and arguments, the machine consent answering
exactly this start (applied on this computer, and good for one start), or a delegation listing the
service; a forged one never shows a dialog. Without an enrolled key no host service starts
("Connect a signing key: run capybara-device keys add on the computer."): there is no fallback to
the deployment's word. The signature is spent only when the start is admitted, before a running
service with other files is stopped (a refusal leaves it running), so a start refused for the
owner's consent can be retried with it. A host service whose socket goes away is relaunched on its
own only with the spec of its last signed start, under the same enrollment; anything else needs a
new signed start. A running host service has signed statements verified on its event socket
(`CAPYBARA_SERVICE_EVENT_SOCKET`): it sends `{ op: "verify", id, approval }` and gets
`{ op: "verified", id, result }`. Only a `host-call` of that service or a delegation listing it
verifies (a delegation answers its scope for that service); a call is used once, a revocation
refuses, and the result names the statement's digest. At most 20 verifies a second per service:
more answer `rate_limited` (reported once a second, and a connection over the rate five seconds in
a row is closed). Request approvals reach the service unread in its request envelope. The event
socket's directory is private to the service, but any process running as the same OS user could
reach a socket it can find: the machine names the service by the socket it listens on, never by
what a frame says, and a host service runs as that user anyway.

The consent file carries an `epoch` (random, made with the file; a removed file comes back with a
new one) and a `revision` (at most 2^31−1). The hello reports it, and a change made on the machine
is reported at once as a `consent` event.

## Signing keys and signed approvals

Every approval that widens what the device may do (a directory beyond the workspace and the
temporary directory, a private host, running a command outside the sandbox, a host service start)
needs the person's signature. `login` pins the signing keys the person chose on the link page (a
passkey, the mobile app's key) in `keys.json` and prints each client name and fingerprint. A new
`login` or `keys add` (the link flow again, without the sandbox check or the consent question) is a
clean slate: it replaces the pinned keys, takes back every answer a signed statement gave in the
consent (even one the same key signed; what the person set on the machine stays) and forgets the
remembered approvals and recorded project directories, which are signed again for the new keys;
`keys remove <fingerprint>` unpins one and stops what its delegations admitted; `logout` clears
the keys, the answers signed statements gave in the consent, and the replay, revocation and
recorded-project lists.

A write root reached through a link is refused, by the checks and by the backend alike: a
signature, a delegation root and the workspace name the directory itself. A removed key is kept
as retired: it still verifies the remembered approvals (private hosts, a conversation's
directories) this machine verified with it before its removal, never anything else; `status`
lists it, and a new enrollment or `logout` drops it. Every statement names the keys epoch of the
enrollment it is for (the hello reports it, the kernel mirrors it): a new `login` or `keys add`
refuses everything signed before it, exactly, and the person can sign right away. A revocation on
this computer refuses what was issued up to two minutes after it (the clock skew a statement may
carry): signing the same thing again works a couple of minutes later.

The program checks every signature itself, before an operation reaches a consent dialog or a
worker: against a pinned key, this deployment's origin, this device, the exact operation (the
outside-sandbox subject covers the command, its directory, its environment, its time limit and a
background start's output), the time, revocations and the enrollment cutoff. A `call` approval is
used once (`replay.json`); a refused one is a scope denial whose message starts with
`approval_signature_invalid[<reason> kind=<kind>]: `, a `signature.refused` event and a line in the
command log. Without a pinned key every widening part is refused: connect one with
`capybara-device keys add`.

The kernel also delivers signed statements as the `signed` operation: revocations, and recorded
statements applied once (a machine consent, never over `never`; its removal; a key added or
removed; a project directory). A consent answered that way records the signer in `consent.json`
and drops the queued prompt for the same question. Any revocation on the machine
(`outside-sandbox off|never`, `services revoke`, `keys remove`) records a time, and an older
statement for the same subject is refused. Every store is written to a temporary file, fsynced
and renamed; the running program reads them fresh, and the hello reports the pinned keys and their
revision (a change is a `keys` event).

## The command log

`commands.log` (in the connection directory, mode 0600, rotated to `commands.log.1` at 10 MiB)
records one line per command (exec or background start: tag, account, conversation, `restricted`
or `full`, exit code) with the source of its rules (its write roots, its private hosts, whether it
ran outside the sandbox), the signatures that admitted it (key id, kind, statement digest), every
refused signature, every key and signed consent change with its signer, and the paths the device
dropped or kept on Linux. It never holds a
command's text, its environment or file contents.

```text
{"op":"exec","tag":"t1","actor":{"accountId":"acc_123","conversationId":"conv_1"},"exitCode":0,"isolation":"restricted","detail":"rules: write /Users/ada/code/app; private db.lan:5432",...}
```

Limits to know: the platform's `Grep` tool assumes GNU grep, so on macOS (BSD grep) some Grep
options behave differently or fail.

## Control socket

While `start` serves, it answers on `<machineDir>/run/<16 hex>.sock` (the first 16 hex digits of the
SHA-256 of the device id; `capybara-device status` prints the path): a unix socket of mode 0600,
made only when the machine directory and its `run/` directory belong to you and have no group or
other permissions (mode 0700), and `run/` is not a symlink. A socket left by a program that crashed
(nothing listens on it) is replaced; one another running program answers on is never touched. When
the path is longer than 103 bytes (a long home path) or the directory is open to other users, the
program keeps serving without the socket and says why once.

The protocol is JSON lines. A request is `{"id":<positive integer>,"op":"<op>"}`; each answer
carries the request's id: `{"id":1,"ok":true,"result":...}` or
`{"id":1,"ok":false,"error":{"code":"...","message":"..."}}` (`bad_request`, with id 0 for a line
without a usable id, `unknown_op`). A malformed line keeps the connection open; a line over 64 KiB,
or more than 1 MiB of answers a peer leaves unread, closes it.

| Op | Result |
|---|---|
| `status` | The live status: `pid`, `version`, `url`, `orgId`, `deviceId`, `connection` (`starting`, `online`, `offline` or `draining`), `offlineReason` (while offline), `since` (when `connection` last changed), `keepAwake` (`mode`, `held`, and `unavailable` with the reason when the holder cannot run), `lastWakeAt` (once the computer woke from sleep) |
| `running` | The operations executing now (an exec while it runs, a background task until it completes or is killed): `tag`, `conversationId`, `accountId`, `isolation` (`restricted` or `full`), `startedAt`; never a command's text, environment or output |
| `subscribe` | The live status now; afterwards the connection receives `{"event":"status","status":{...}}` after each change |
| `drain` | `null`; drains as `capybara-device drain` does |
| `stop` | `null`; stops as `capybara-device stop` does |

`status --json` asks the socket (for at most 500 ms) and adds `control` (`ok`, `absent` or
`unavailable` with `controlReason`), `live` (the live status above, or `null`), `workspace` and
`consent` (the consent read only: `outsideSandbox`, `hostServices` and the approved services, or
`unreadable` with the reason).

The credential is never part of any answer.

## Keep-awake

While the device serves, it can keep this computer from going to idle sleep, so a command a
conversation started is not cut off and the deployment can reach the device. The mode is a setting
of the device on its page in the web app; the deployment sends it after each connection and on
every change:

- `off`: never;
- `while-busy` (the default until the deployment sends a setting): only while operations run (an
  exec, or a background task until it ends);
- `connected`: the whole time the device is connected to the deployment.

The hold is a helper process: `/usr/bin/caffeinate -i -w <pid>` on macOS and
`systemd-inhibit --what=idle:sleep --mode=block --who=capybara-device --why="Capybara device is
serving" sleep infinity` on Linux. If it cannot start or ends early, the status says so
(`keepAwake.unavailable`); it is never reported as held then. The program also notices a wake from
sleep (a wall-clock jump of over 30 s): it writes `{ "op": "wake" }` to `commands.log` and sets
`lastWakeAt` in the live status.

A holder that cannot start or ends early is not started again while the same mode still wants it;
it is tried again after nothing is wanted for one check, or when the mode changes. On Linux a runner
killed with SIGKILL leaves `sleep infinity` holding the inhibitor until that process is killed (on
macOS `caffeinate -w` ends with the runner).

What this cannot prevent: closing the lid of a Mac on battery without an external display
(clamshell) still sleeps; so do choosing Sleep, a critically low battery and thermal emergencies;
on Linux, the lid switch as logind handles it (taking `handle-lid-switch` needs privileges the user
service lacks). While the computer sleeps the device's WebSocket stops, and the kernel sees a
sleeping machine as offline, as for a lost network.

## Running at login

`capybara-device service install` makes the program start at login, one service per connection
(`-c` picks it): on macOS a launchd agent (`~/Library/LaunchAgents/top.capybara.device.<deviceId>.plist`,
log `service.log` in the connection directory), on Linux an instance of the systemd user unit
template (`~/.config/systemd/user/capybara-device@.service`, instance `capybara-device@<deviceId>`). Both restart the
program only when it exits non-zero: the macOS agent uses `KeepAlive { SuccessfulExit: false }`, at
most every 30 s (`ThrottleInterval`); systemd `Restart=on-failure`, after 5 s. Exit 0 is a deliberate
stop and stays stopped.

Every line the program writes while it runs as `start` (so everything in `service.log`) begins with a
local-time ISO-8601 timestamp with offset, e.g.
`2026-11-21T12:56:30.913+08:00 capybara-device: serving device <id>`; an uncaught
exception is logged the same way, stack included, and the program exits 1. The interactive commands
(`status`, `login`, `services`, `prompts`, ...) print plain lines.

`service start|stop|restart` control it without knowing launchctl or systemctl. `stop` unloads the
service (the plist or unit stays) rather than signalling the program; running commands end with
it, and it reports a failure when the service is still loaded afterwards. `start` and `restart`
wait (up to 10 s) until the service manager runs the program and report a failure, pointing at
`service.log`, when it does not come back; `service start` refuses while a program started in a
terminal runs ("stop it first"). On macOS a loaded agent whose program exited is started again with
`launchctl kickstart`. `restart` reloads the program from the installed `bin`, so it is **the way to
apply a package upgrade**: `npm i -g @capybara-hq/device@latest && capybara-device service restart -c <connection>`
(once for each connection that has a service).
The top-level `stop` refuses only when the service manager runs the program it would signal (launchd
has the agent loaded, or systemd the unit active, and its pid is the pid file's) and points at
`service stop`; a program started in a terminal is signalled as before. `start` in a terminal says
how to restart the installed service; started by the service manager (launchd sets
`XPC_SERVICE_NAME`, systemd `INVOCATION_ID`) it prints no such hint.

`capybara-device service status --json` prints one object instead: `installed`, `loaded`, `running`,
`binExists` (false when the service file's `bin` path is gone, e.g. the app that installed it moved)
and, when known, `pid`, `runningVersion`, `installedVersion`, `nodePath`, `binPath`. The exit code is
the same as the human report's.

`capybara-device service status` says one of four things: not installed; installed but not loaded
(`service start`); loaded but the program is not running, i.e. it exited (the reason is at the end of
`service.log`; fix it, then `service restart`); or running, with the service manager's pid and the
program's **version**. When the package at the service file's `bin` path (its `package.json`) is a
different version from the running program, it adds the restart command: an upgrade the service has
not picked up yet. The pid file records the version (`{pid, version, startedAt}`); one written by an
older program reads as "version unknown". A user unit runs only
while you have a session, so run `loginctl enable-linger $USER` to start it at boot and keep it
running after you log out. `service.log` is emptied into `service.log.1` at 10 MiB when the program
starts. The service runs `node <bin> start --connection <deviceId>` with the `PATH` of the shell that installed it. `service uninstall` reverses it. On macOS, installing again first boots the old
agent out and waits (up to 10 s) until launchd has let it go, because `launchctl bootout` returns
before that; a `bootstrap` that still fails with error 5 (Input/output error) is retried a few
times. On Linux, installing again restarts the unit so the new file applies.

## Operation backend

The program speaks device protocol 8 only; the kernel and this program upgrade together (a
protocol 8 program facing an older deployment says the deployment must be upgraded, and a
credential issued for protocol 7 or older asks to log in again). Every operation scope carries the
operation's rules; the hello carries the consent instead of an owner ceiling. The program binds each
instance generation the deployment creates to a verified, sealed runtime and reports sandbox support
only once a self-check on that runtime passed (macOS: a write in its root goes through, while a
write outside it, a read of a denied secret, a direct non-loopback connection and a private address
through the proxy are refused) or the sandbox's dependencies are present (Linux); nothing falls back
to running outside the sandbox.

Each sandboxed command has its own sandbox-runtime process and proxy lifetime. The private
supervisor consumes operation IDs durably before launch, records trusted child identities, bounds
output tails to 65,536 bytes and preserves cancellation and unknown outcomes. A restarted
supervisor never signals a recorded PID or relaunches a consumed operation. Cleanup covers its
registered execution groups; it does not discover arbitrary unregistered detached processes.
Journals fail closed when their bounded capacity is exhausted; terminal results remain subject to
their reference retention deadlines.
