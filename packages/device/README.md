# @capybara-hq/device

`capybara-device` connects a laptop or server to a [Capybara](https://github.com/capybara-hq/core)
deployment as a device: the platform's agents run commands and read and write files on this
machine while the program is online, confined by the conversation's permission profile and by this
machine's owner ceiling.

Runs on macOS and Linux. Native Windows is refused: use WSL (then it is a Linux machine) or Docker
mode inside WSL. Node 22.12 or newer.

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
its `policy.json`, logs and working directory stay.

`login --json` is for programs that drive the CLI (the desktop app): it opens no browser and writes one
JSON object per line to stdout, the human lines going to stderr: `{"event":"verification","url":…,
"userCode":…,"expiresIn":…}`, then `{"event":"done","deviceId":…,"orgId":…,"dir":…}` or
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
revokes the machine and stops the program; the files in the working directory stay on your machine.

The deployment must route `/device/connect` on its public URL to the gateway role (see
[Connected devices](https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#connected-devices)).
While connecting keeps failing, `start` retries with exponential backoff (capped at 60 s, with
jitter) and never gives up: a failure different from the last one is printed at once, the same one
at most once a minute. The message is the HTTP status (a 404 usually means that route is missing),
the close reason, or the network error.

`start` exits 0 only for a deliberate stop: the machine was revoked or the device deleted, another
connection of this device replaced this one, `stop` / `drain` / `logout`, or the machine is not
logged in. The login service (below) leaves such an exit stopped. Every exit it must recover from is
non-zero, and the service restarts it: a crash, an invalid start (`Cannot start: …`), or a
deployment that needs a newer program (426: upgrade the package in place and the next restart runs
the new one). A failing connection never ends the program: it reconnects with backoff, so a kernel
restart needs no service restart. After logging in again, start the installed service with
`capybara-device service restart -c <connection>`; `capybara-device service status` shows what is true now.

If the working directory (or its marker `.capybara-device`, or one of `workspace/`, `skills/`,
`tmp/`) is removed, the program never recreates it: operations answer that the files are lost and
the device page says so. To start afresh, run `capybara-device logout` and then
`capybara-device login` into the same device: login recreates the directory and the marker,
and the platform rebuilds the device on its next use.

Commands: `login --url <url> [--no-browser] [--dir <path>] [--mode os|docker]`, `logout`,
`status [--json]`, `start`, `stop`,
`drain [--wait] [--timeout <seconds>]`,
`ceiling show | ceiling set [--outside-sandbox on|off] [--network open|allowlist] [--project-reach machine|paths|workspace] [--yes]`,
`policy [show | set <key> <value> | add|remove <key> <value>]`,
`service install|uninstall|start|stop|restart|status` and
`services list | allow <extension>.<service> [--yes] | revoke <extension>.<service>`.
`ceiling set` is the only way to change the owner ceiling (`policy set mode` points there); a
widening prints the risk text and asks for confirmation unless `--yes` is given. The old daily
`mode auto|sandbox` command is gone.

Host services (macOS and Linux) are plugin services that run outside the device sandbox as
you, with your login environment, for platform plugins that declare them. `login` asks once
whether trusted platform plugins may run programs on this computer as you (default No). After a
No, the first request shows one system dialog combining that question and the service (Allow,
Not now, Don't ask again); after Don't ask again requests are refused without a dialog until
`services enable`. Each service's first start shows a dialog naming the plugin, the service and
the program, and the approval is bound to the digest of its files (an upgrade that changes them
asks again, worded "updated"; so does another entry). After Not now or no answer, that service
is refused without a dialog for five minutes, and a plugin gets at most three dialogs per ten
minutes. kdialog offers only Not now (the default) and Allow. A host service's file and entry
paths use only letters, digits and `. _ - / @ +` (at most 200 characters). The dialog is `osascript` on macOS and `zenity` or `kdialog` on
Linux with a display; a machine without one queues the question for `prompts list` and
`prompts allow|deny <id>`. Consent is per connection (device registration): it lives in the
connection directory (`consent.json`, 0600), and the `services` and `prompts` commands take `-c`
like the others. `services list` shows it, `services revoke <extension>.<service>` removes one
approval and `services revoke --all` turns host services off: the running program stops what no
longer holds at once (it watches the file, connected or not). A host service takes no
environment from the deployment (only your login environment) and keeps its state and installs
in `svc-host/` and `svc-host-install/` of the working directory, apart from sandboxed services and
the shared install cache. Host services keep running through idle suspensions and new instances,
and never outlive the program: each is tied to it by a pipe and ends when the program ends, even
when it is killed, and each running one is recorded in the connection directory
(`host-services-run/`) so the next start stops any that were left. The program stops every host
service and exits when its connection ends for good: the device was deleted or disconnected, its
credential is refused, another machine replaced it, a new login, `stop`, `drain`, SIGTERM or
SIGINT. A lost network connection keeps them running while the program reconnects.

State lives in `$XDG_CONFIG_HOME/capybara-device` (default `~/.config/capybara-device`), the
machine directory: `machine.json` (format version), `run/` (the control sockets, 0700) and one
directory per connection, `connections/<deviceId>/` (0700), holding that connection's files below.
A `credential.json` or `policy.json` directly in the machine directory (the old single-connection
layout) is never read, moved or deleted. A connection directory holds
`credential.json` (mode 0600; the program refuses a file other users can read; it also holds the
deployment's reconnect grace and frame limit: a result larger than the frame limit is answered
with an error instead) and `policy.json` (a file with wrong field types stops `start` with an
error naming it; once running, the program re-reads the file when it changes, and a broken edit
is no authority: operations and owner reports are refused with the reason until it is fixed, never
served from a policy read earlier). Changes made with `capybara-device policy` take
`policy.json.lock`, so two writers never lose an update; keys this version does not know are kept.
`projects.json` (mode 0600) lists the project directory of each scoped operation that launched,
most recent first, at most 256; the other connections of the machine read it only to learn which
directories they share.
The working directory (default `~/capybara-device/<deviceId>`) holds `workspace/`, `skills/`
and `tmp/`, and `home/`, the sandboxed commands' home (created when missing).
A new connection's working directory may neither contain nor lie inside another connection's
working directory or the machine directory (compared by real path too): `login` refuses it
(`work_dir_overlap`) and stores nothing; log in again with another `--dir`.

## Permissions

Every operation the deployment sends carries a scope: the roots it may read and write, its network
and the conversation's permission profile (for the record only: every profile runs in the sandbox,
Full access included; a profile only decides who approves going beyond it). The device checks each
scope against the **owner ceiling** in `policy.json`, which only you widen, on this machine:

- **Outside the sandbox** `on|off`: whether one approved call may run outside the sandbox
  (`sandbox: "escalated"`). Such a call runs as you (in Docker mode, as the container's user): your
  files, credentials and network, with the program's environment minus every `CAPYBARA_*` variable.
  The person, the review model or a Full access auto-grant approves each one, and each is recorded.
- **Network** `open|allowlist`: the sandbox network. `open` is the public internet (private, local
  and metadata addresses closed, below); `allowlist` is only the hosts in `allowedDomains` that the
  organization also allows, and the list is then this machine's ceiling for per-call host grants.
- **Project reach** `machine|paths|workspace` (a setting of each connection): what sandboxed work
  and project browsing may read besides the device's own directories. `machine` is the whole
  machine minus the deny list (below); `paths` is only the `projectPaths` you list (`capybara-device
  policy add projectPaths <dir>`), the device's roots and the tool directories; `workspace` is the
  device's roots (`workspace/`, `skills/`, `tmp/`, `home/`) and the tool directories. A project the
  reach does not cover is refused with a reason (`project_refused`: another connection's directory,
  outside the reach, or a denied path), never shown as missing.

A new connection starts with outside-the-sandbox on, the open network and `paths` reach with
an empty `projectPaths` list. Add directories with `capybara-device policy add projectPaths <dir>`.
A call can run outside the sandbox when the conversation's permission profile approves it.
An existing connection keeps its stored ceiling. `login` prints the
ceiling, the risk text when running outside the sandbox is on, and how to narrow or widen it
(`capybara-device ceiling set -c <device id> --outside-sandbox off`); a widening (including a
wider reach) prints the risk text and needs `--yes` or a `y` at the prompt. The organization and the platform have their own
settings; the narrowest wins.

**Upgrading from policy format 3.** This program reads only `policy.json` format 4. A format 3 file
(the one with `restrictedProjectReach`) is refused when `start` runs, with a message naming the
file. `capybara-device ceiling set ...` rewrites it from the closed policy (workspace reach,
allowlist network, nothing outside the sandbox, keep-awake off) and prints what was reset. The
allowed domains, credentials, resource limits and keep-awake setting are not carried over: set them
again with `capybara-device policy` and `capybara-device keep-awake`. Nothing is converted
silently, and a missing or broken file never reads as open.

```bash
capybara-device ceiling show                    # the owner ceiling, network, revision
capybara-device ceiling show --json             # {"outsideSandbox":…,"network":…,"allowedDomains":[…],"projectReach":…,"projectPaths":[…],"revision":…}  (revision: string | null)
capybara-device ceiling set --outside-sandbox off --network allowlist --project-reach workspace  # narrow
capybara-device ceiling set --project-reach machine --yes                                        # read the whole machine minus the deny list
capybara-device ceiling set --outside-sandbox on --network open --yes                            # widen
capybara-device policy add allowedDomains files.slack.com
capybara-device policy remove allowedDomains files.slack.com
capybara-device policy add projectPaths ~/code/app      # a directory the paths reach reads
capybara-device policy remove projectPaths ~/code/app
capybara-device policy show
```

**Sandboxed work** (every operation but an escalated call) runs each operation in its own sandbox: macOS uses
`@anthropic-ai/sandbox-runtime` (Seatbelt); Linux and Docker mode use the SDK's restricted Linux
runtime (Landlock plus a seccomp broker). Writes stay in the scope's roots (the project and the workspace). Reads follow the project reach
of the connection: under `machine` a sandboxed command reads the whole machine except the deny
list; under `paths` and `workspace` it reads the scope's roots, the listed `projectPaths` (`paths`
only), the system and developer tool directories (on macOS `/System`, `/usr`, `/bin`, `/sbin`,
`/private/etc`, Homebrew, Xcode and the Command Line Tools, `/Library/Apple`, `/Library/Frameworks`,
installed JDKs) and the data of the version managers your home uses, read only. The deny list is
never readable, whatever the reach: secret paths (`~/.ssh`, cloud CLI credentials, `~/.netrc`,
`~/.gnupg`, browser profiles, other tool credential stores, mise's `~/.config/mise` and the config
files it loads from the home (`~/.mise.toml`, `~/mise.toml`, `~/.mise/`, `~/mise/config.toml`, their
`.local` variants, the legacy `~/.rtx.toml`, ...;
globbed names such as `~/mise.<env>.toml` cannot be listed and stay readable), Maven's
`~/.m2/settings.xml` and `settings-security*.xml`, Gradle's `~/.gradle/gradle.properties` and
Develocity `keys.properties`, and shell histories:
`DEVICE_DENIED_SECRET_PATHS` in the plugin SDK), this program's state directory (and the default
`~/.config/capybara-device` when `XDG_CONFIG_HOME` moves it), every other connection's state and
working directory on this machine (a logged-out connection's default working directory too), and the private temporary directories of other connections
(on macOS `<userTemp>/capybara-op-<deviceId>/`; on Linux they lie in that connection's working
directory, `<workDir>/capybara-op-<deviceId>/`; this connection's own operations use their own
such directory). An escalated call runs outside the sandbox and reads everything you can, and the owner
report is unaffected by what follows.

If another connection's state cannot be read (a broken or half-removed credential), this
connection's sandboxed work is refused with a message naming it and
`capybara-device logout -c <id>`, because the deny list could not be built; escalated calls and the
owner report keep working.

Linux residuals of the deny list, stated plainly. Landlock only grants, so a denied path is
carved out of the whole machine by granting what lies beside it: in each directory on the path to
a denied one, the subdirectories off every denied path are granted whole and the regular files
directly inside it are granted one by one as exact file reads (for example `~/.bashrc` and
`~/.gitconfig` when `~/.ssh` is denied, and `~/.cargo/config.toml` beside a denied
`~/.cargo/credentials`). A denied file is never among them, nor a symbolic link, another file
type, a file you cannot read or one with a second name (a hard link). Such a directory still
cannot be listed (`ls ~` fails under `machine` reach), and a file created in it after the
operation started, or renamed, deleted or replaced by renaming another file over it before the
command starts, is not readable by that operation (the command still runs). Secrets a shell start
file exports (`export TOKEN=...` in `~/.bashrc`) are not covered: start files stay readable.
Neither are copies of a denied file under another name, such as an editor backup
(`~/.my.cnf.bak`, `~/.netrc~`): only the listed names are denied. A sandboxed Maven or Gradle build never
reads the denied settings files. On Linux Java takes the home from the password database and
Landlock does not hide `stat`, so the build sees the files exist but cannot open them and may fail
(Maven stops with "Non-readable settings") rather than run without them; on macOS they look
absent. Repository credentials reach a build only through an escalated call. Gradle init scripts
and a `GRADLE_USER_HOME` moved elsewhere are not covered. Because the carve works on paths, a
denied directory mounted again elsewhere would stay readable there, so the deny list is built
with `/proc/self/mountinfo` and names every path where another mount may show a denied directory
or something inside it: a bind mount of it or of a file in it, a mount of an ancestor's subtree (a
second mount of the disk holding your home, content covered by a later mount included), a file
system mounted inside it that is also mounted elsewhere, an overlay whose layer lies in or holds it,
and a loop device whose image file lies in it (also under a dm-crypt or LVM device stacked on that
loop device); a mount root or point naming it in another case (a case-folding directory) counts; those paths are denied under every reach. Mounts
whose content cannot be told are denied as a whole: an automount point with nothing mounted on it
yet (a lookup there would mount something; an indirect map such as `/home` that holds a denied
directory or this device's own directories is left alone, and its keys not mounted yet are not
seen), an overlay whose layer is relative or does not resolve, a loop device whose image cannot be
read. When the table itself cannot be read or decided (unreadable, a line or escape it cannot parse,
mounts that do not settle, unknown content holding this device's own directories), machine reach is
refused with the cause; fixing it restores machine reach. Meanwhile `capybara-device ceiling set
--project-reach paths` reads only the project directories you list, and listing a directory means
you trust it not to hold a second view of a denied one: while the table is undecided, the
`paths` and `workspace` reaches deny only the re-exposures found before the reading stopped (none
when the table cannot be read at all), so a listed directory that contains a mount point is not
checked; `ceiling` shows the cause. The table is read at each operation's start and
about every second while operations run; when the deny list changes, running operations are revoked,
so a mount made in between is readable until then. Not recognized: network file systems (NFS, CIFS)
or FUSE file systems (bindfs) showing the same files under another device, a disk or image mounted
twice under different devices, a file system no longer in the mount table, and snapshots (copies of
a directory, not mounts of it). More than
4096 carved directories refuses machine reach for that operation: use the `paths` reach instead;
files fill what the directories leave of the 4096 and the rest stay unreadable. Every granted root
is held open by the operation agent until the sandbox is set up; the agent raises its soft
open-file limit to fit them, drops files past its hard limit, and only directories past it refuse
an operation, with a message naming the limit and the `paths` reach. macOS
Seatbelt denies the paths directly and has none of these.

Commands get a minimal environment (`PATH`, `LANG`,
`HOME` and the XDG base directories set to the device's own home `<dir>/home`, a private temp
directory, the tool homes, the proxy variables), never this program's. `<dir>/home` is kept across
commands and writable inside the sandbox, so per-user state (a package manager's store, caches,
configuration) stays there instead of landing in a project or in your real home (in Docker mode,
`HOME` is the container's working root). The network is the owner ceiling's: `open` reaches the public
internet, `allowlist` only hosts in the local `allowedDomains` that the organization's allowlist
also admits (plus a run's or a task's grants, within that allowlist). Either way traffic goes
through the operation's own proxy, which decides each connection on the resolved address and dials
the address it checked: loopback (another program's localhost port), private and LAN, CGNAT, IPv6
ULA, link-local, cloud metadata and NAT64 addresses and this machine's own addresses stay closed,
for names and IP literals alike. A client that ignores the proxy variables (plain `ssh`) does not
connect. No sandboxed client connects to a loopback listener, its own included; on Linux a
restricted command may listen on loopback for clients outside the sandbox, and on macOS it cannot
listen at all (a dev server needs an approved call outside the sandbox). Behind a fake-IP resolver (a router or proxy in OpenClash-style fake-IP mode answers
every name with an address in `198.18.0.0/15`), the proxy re-resolves such a name through
DNS-over-HTTPS (RFC 8484) to Cloudflare (`1.1.1.1`, `1.0.0.1`) and then Google (`8.8.8.8`,
`8.8.4.4`), reached by IP over verified TLS within 5 seconds, and judges the real answer; when that
lookup fails the connection is refused with a reason naming the fake-IP resolver, never dialed to
the fake address. The open network decides on the address, not on where it routes: a router's
public WAN address reached by hairpin NAT, a VPN routing public addresses to an intranet, or an
operator NAT64 prefix are not closed; such a machine should keep the allowlist. Restricted work also
follows one write policy (below). Each restricted command also gets its own empty temporary directory
(`TMPDIR`, `TMP`, `TEMP`; 0700), removed when the command ends without following links: on macOS
in the user's temporary directory, on a Linux host beside the device's roots
(`<workDir>/capybara-op-<deviceId>/`, which no sandboxed command may write: a write root covering or
inside it is refused). It is private to the device, not to the command: under `machine` reach other
operations of the same device can read it. So on Linux a project at `~` or any directory containing
the working directory is refused for all restricted work (file operations included); pick a project
directory beside it or use Full access where the owner allows it. Known limitation: on macOS no such
refusal exists, so a restricted write root covering `<userTemp>` (only possible under `machine`
reach) could reach other operations' temporary directories. On
macOS `mktemp` without a template writes to the user's shared temporary directory instead, which
stays closed, so give it one (`mktemp "$TMPDIR/x.XXXXXX"`). A command in a local-Docker device's
container keeps its first write root as `TMPDIR`. When the restricted runtime is
unavailable here, the device reports it to the deployment and refuses restricted work with the
reason; nothing falls back to running unconfined.

A change to the ceiling or the policy applies at the next operation without a restart, and running
work the narrower ceiling no longer allows is stopped. `add` and `remove` work on `allowedDomains`
and `allowCredentials`; every domain must be a lowercase host name (optionally `*.` for
subdomains, never the apex), never an IP address or an internal name.

In OS mode the hello reports your home directory (the base for project paths), and browsing
follows the project reach. The device tracks every process an operation starts and stops it
exactly when the operation ends, is cancelled or its task is stopped; it never kills by guessing.

### Changes from the deployment

The deployment never changes the local policy: it cannot widen it or add hosts, and the owner
ceiling is changed only by `capybara-device ceiling set` and `policy` on this machine. An
approval's host grant lasts for its run instead.

### The command log

`commands.log` (next to `policy.json`, mode 0600, rotated to `commands.log.1` at 10 MiB) records
one line per command (exec or background start: tag, account, conversation, `restricted` or
`full`, exit code, the grants' source) and every policy change, from the deployment or the CLI,
refused or failed ones included. It never holds a command's text, its environment or file contents.

```text
{"op":"exec","tag":"t1","actor":{"accountId":"acc_123","conversationId":"conv_1"},"exitCode":0,"isolation":"restricted",...}
{"op":"policy","detail":"policy add files.slack.com by Ada Lovelace (acc_123) via web, approval apr_456",...}
{"op":"policy","detail":"ceiling set outsideSandbox on, network open by ada via cli",...}
```

Limits to know: the platform's `Grep` tool assumes GNU grep, so on macOS (BSD grep) in OS mode some
Grep options behave differently or fail. In OS mode the `cpu` and `memoryMb` ceilings are not
enforced yet, and `allowCredentials` is ignored (an escalated call already has your credentials,
sandboxed work gets none).

### Upgrading from a protocol 2 program

The old program's auto mode ran commands as you, outside any tracking this version has: processes
they left running survive the upgrade. Restart the machine, or kill such leftovers from before the
upgrade yourself; this version never searches for them. In Docker mode the old container is
recreated at the first operation, which ends whatever it still ran.

### Upgrading to the connection layout

Before upgrading, run `capybara-device service uninstall` with the **old** version. The old login
service (launchd `top.capybara.device`, systemd `capybara-device.service`) is never touched by
this version: when it runs its plain `start` (no `--connection`), this version says so in the
service log, exits 0 and stays stopped, so the service manager does not restart it. Remove it by
hand if you upgraded first (`launchctl bootout gui/$(id -u)/top.capybara.device` and delete
`~/Library/LaunchAgents/top.capybara.device.plist`; or `systemctl --user disable --now
capybara-device.service` and delete its unit file). After upgrading, run
`capybara-device login --url <url>` (choose the existing device to keep it) and then
`capybara-device service install -c <deviceId>`.
The old flat `credential.json` and `policy.json` stay where they are and can be deleted by hand.

## Control socket

While `start` serves, it answers on `<machineDir>/run/<16 hex>.sock` (the first 16 hex digits of the
SHA-256 of the device id; `capybara-device status` prints the path): a unix socket of mode 0600,
made only when the machine directory and its `run/` directory belong to you and have no group or
other permissions (mode 0700), and `run/` is not a symlink. A socket left by a program that crashed
(nothing listens on it) is
replaced; one another running program answers on is never touched. When the path is longer than
103 bytes (a long `XDG_CONFIG_HOME`) or the directory is open to other users, the program keeps
serving without the socket and says why once.

The protocol is JSON lines. A request is `{"id":<positive integer>,"op":"<op>"}`; each answer
carries the request's id: `{"id":1,"ok":true,"result":...}` or
`{"id":1,"ok":false,"error":{"code":"...","message":"..."}}` (`bad_request`, with id 0 for a line
without a usable id, `unknown_op`). A malformed line keeps the connection open; a line over 64 KiB,
or more than 1 MiB of answers a peer leaves unread, closes it.

| Op | Result |
|---|---|
| `status` | The live status: `pid`, `version`, `url`, `orgId`, `deviceId`, `mode` (`os` or `docker`), `connection` (`starting`, `online`, `offline` or `draining`), `offlineReason` (while offline), `since` (when `connection` last changed), `keepAwake` (`mode`, `held`, and `unavailable` with the reason when the holder cannot run), `lastWakeAt` (once the computer woke from sleep) |
| `running` | The operations executing now (an exec while it runs, a background task until it completes or is killed): `tag`, `conversationId`, `accountId`, `isolation` (`restricted` or `full`), `startedAt`; never a command's text, environment or output |
| `subscribe` | The live status now; afterwards the connection receives `{"event":"status","status":{...}}` after each change |
| `drain` | `null`; drains as `capybara-device drain` does |
| `stop` | `null`; stops as `capybara-device stop` does |

`status --json` asks the socket (for at most 500 ms) and adds:

- `control`: `ok` (the running program answered), `absent` (no program runs) or `unavailable`
  (a program runs but has no socket, with the reason in `controlReason`);
- `live`: the live status above, or `null`;
- `sharedProjects`: this connection's project directories that another connection on this machine
  also uses (from the connections' `projects.json`).

A directory two connections both use as a project stays allowed. `status` marks such a connection's
line "(N project directories also used by another connection on this machine)" and never names the
other connection. The deployment learns only of the shared directories you listed yourself for
this connection (`policy add projectPaths <dir>`, compared by real path), never one it picked
itself under the `machine` or `workspace` reach, so no deployment learns of the machine's other
connections from a directory it chose. It gets them, without the other connection's name, as the
optional `sharedProjectRoots` of the policy summary in the hello and the `policy` event. The summary
is sent again when that list changes, also when you edit `projectPaths`. The field is part of
protocol 6, and older peers ignore it.

The credential is never part of any answer.

## Keep-awake

While the device serves, it can keep this computer from going to idle sleep, so a command a
conversation started is not cut off and the deployment can reach the device. `policy.json` holds
the mode in `keepAwake`:

- `off`: never;
- `while-busy` (the default): only while operations run (an exec, or a background task until it
  ends);
- `connected`: the whole time the device is connected to the deployment.

```bash
capybara-device keep-awake                  # show the mode (--json for one JSON object)
capybara-device keep-awake off              # lower it: applies at once
capybara-device keep-awake connected --yes  # raise it: asks on a terminal, needs --yes without one
```

A running program applies a change within a few seconds, without a restart; the change is logged
in `commands.log`. The hold is a helper process: `/usr/bin/caffeinate -i -w <pid>` on macOS and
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

## Docker mode

`login --mode docker` runs every operation in one container per device
(`capybara-device-<deviceId>`, started on first use from the sandbox image this release pins by
digest, `ghcr.io/capybara-hq/capybara-sandbox@sha256:…`, never by tag). On Linux it runs
as your own uid:gid, so it can write the mounted directories you own (a root user falls back to the
image's `sandbox` user, uid 1000); on macOS as the image's `sandbox` user. `<dir>/workspace`,
`<dir>/skills` (read only) and `<dir>/tmp` are mounted at `/workspace`, `/skills` and `/tmp`; the
container has a read-only root file system, a pids limit of 1024, `--cap-drop ALL`,
`no-new-privileges`, and the policy's `cpu` and `memoryMb` as `--cpus`, `--memory` and an equal
`--memory-swap`.

The pinned digests (`packages/device/src/exec/docker-image.ts`: the multi-platform index, and the
manifest and config of linux/amd64 and linux/arm64) are part of the program's verified bytes. At
every bind the program checks that the container's image id is one of them for the daemon's
architecture and attests nothing otherwise; a container made from another image is recreated from
the pinned digest once idle (files kept). Docker mode refuses an architecture without a pinned
platform (JSON error code `docker_unsupported_architecture`). To pull from a mirror, set
`CAPYBARA_DEVICE_IMAGE_REPOSITORY` to its repository (e.g. `registry.example.com/capybara-sandbox`,
no tag or digest); the digest stays pinned, so the mirror must preserve it (`crane copy`,
`docker buildx imagetools create`).

Docker mode needs no interpreter on the host. The program's trusted helpers (the retained
output of background tasks, skills preparation, and the probe of the image's interpreter for the
environment fingerprint) run in short-lived helper containers of the same pinned image
(`capybara-helper-<deviceId>-…`, label `capybara.device.helper`): no network, a read-only root,
`--cap-drop ALL`, `no-new-privileges`, no log driver, as the device container's user, with only
the step's host directories mounted at the same paths (skills preparation: `<dir>/skills`; a
background task's output: the connection's `output` directory and `<dir>/workspace` or
`<dir>/tmp`). A link the work plants in the workspace can reach only those mounts, never the rest
of the host. Leftover helper containers of a killed run are removed at the next start. A program running as root on
Linux runs both containers as the image's `sandbox` user (uid 1000), which cannot write the
root-owned device directories: run the program as an ordinary user.

The container is always on Docker's default bridge: an escalated call has the container's whole network.
Restricted work inside it is confined by the Linux launcher (Landlock, the seccomp broker and the
proxy with the allowlist above), on the container's paths. The hello reports no home directory, and
browsing covers the container's `/workspace` only. The container is reused while its mounts, flags
and format match, and recreated, once no operation holds it, when they differ or when it lost its
bridge; it stays running (idle) between starts.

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
`2026-11-21T12:56:30.913+08:00 capybara-device: serving device <id> (os mode)`; an uncaught
exception is logged the same way, stack included, and the program exits 1. The interactive commands
(`status`, `login`, `ceiling`, `policy`, ...) print plain lines.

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
starts. The service runs `node <bin> start --connection <deviceId>` with the `PATH` of the shell that installed it (so
`docker` is found). `service uninstall` reverses it. On macOS, installing again first boots the old
agent out and waits (up to 10 s) until launchd has let it go, because `launchctl bootout` returns
before that; a `bootstrap` that still fails with error 5 (Input/output error) is retried a few
times. On Linux, installing again restarts the unit so the new file applies.

## Operation backend

The program speaks device protocol 6 only; the kernel and this program upgrade together (a
protocol 6 program facing an older deployment says the deployment must be upgraded). Protocol 6
adds `projectReach` (`machine`, `paths` or `workspace`) to the owner report, answers a browse of a
refused project path with `project_refused` and a `refusal` code, and drops the deployment's
narrowing of the ceiling. It binds each instance generation the deployment creates
to a verified, sealed runtime and reports restricted support only once a self-check on that runtime
passed (macOS: a write in its root goes through, while a write outside it, reads of a denied secret
and of an ordinary file it was never granted, and a local connection are refused) or the runtime's
probe passed (Linux, Docker); nothing falls back to running outside the sandbox.

Each restricted operation has its own immutable sandbox-runtime process and proxy lifetime.
Native methods use the SDK's hash-checked Python helper and pinned directory descriptors, with a
private descriptor-identity handshake before dispatch. An escalated call uses the existing OS
user directly.
Execution grants arrive separately over authenticated transport; scope hosts cannot manufacture
an owner allowance. Strict fresh owner-policy reads fail closed on missing or malformed policy.

Restricted operations follow one write policy on every platform (`sandbox-write-denies.ts` in
the SDK): no shell, git-global, direnv, npm, editor, agent or hook-manager configuration; inside
any `.git` only git's ordinary internals; no bare-repository lookalike; no `.git` moved away; no
OS persistence location (launch agents, systemd user units, autostart, the crontab spool). At
operation start each protected home location is resolved link by link (a dotfile manager's
`~/.zshrc` chain), and every link on the way and the final target are denied, with no move of
their ancestors. Names starting with `.capybara-staging-` (any case) are reserved for the Linux
broker's staged directory moves and denied to every sandboxed write.
As defence in depth, owners are advised to run

    git config --global safe.bareRepository explicit

so git never treats a directory a command prepared (for example inside `.git`) as a repository
unless it is named with `--git-dir`. capybara-device never changes the user's git configuration.

The private supervisor consumes operation IDs durably before launch, records trusted child
identities, bounds output tails to 65,536 bytes and preserves cancellation and unknown outcomes.
A restarted supervisor never signals a recorded PID or relaunches a consumed operation. Cleanup
covers its registered execution groups; it does not discover arbitrary unregistered detached
processes. Its owner-policy watcher runs while it owns live work independently of connection state,
and every successful policy write reconciles live work at once. Journals fail closed when their bounded
capacity is exhausted; terminal results remain subject to their reference retention deadlines.
