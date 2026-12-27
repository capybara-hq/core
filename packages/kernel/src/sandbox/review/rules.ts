/**
 * Command review starts with this deterministic rule table.
 *
 * `reviewRules` parses a shell command line without spawning anything and applies every rule; the
 * strictest outcome wins (`deny` > `ask` > `unsure` > `allow`). `reviewWrite` applies the same
 * table to a file-tool write, where there is a path instead of a command.
 *
 * The parser is deliberately small and conservative: it understands quoting, pipes, `&&` / `;`
 * chains and redirections, and unwraps `bash -c` / `sh -c` / `eval` one level. Anything it cannot
 * read with confidence — heredocs, backslash obfuscation, `base64` fed into an interpreter — is
 * `unsure`, never a guess: the classifier (spec §5.3) decides those. No shell-parser dependency
 * (P-D10).
 *
 * The sandbox enforces the device scope independently of this best-effort review.
 * Git value inspection is shallow, so `ssh -o ProxyCommand=…`, `ssh -F FILE` (whose file can hold a ProxyCommand) and
 * `ssh -o LocalCommand=…` inside `core.sshCommand`/`GIT_SSH_COMMAND`, and a pager or editor value
 * such as `PAGER='less ~/.ssh/id_rsa'` or `EDITOR='vim ~/.aws/credentials'`, are not inspected
 * (only shell metacharacters and a few network/decoder programs are); `git --config-env=…` is not
 * read; an alias defined outside the reviewed line (`git pwn` alone) runs as a plain git command;
 * LESSOPEN and similar interpreter hooks on non-git programs are not inspected; tar still needs
 * `-c` before `-f` for the archive target; and variable state is tracked linearly across `&&` /
 * `||`. The standard credential producers (`env`, `printenv`, `set`, `export -p`, `declare -x`,
 * `gh auth token`, `gh auth status --show-token`, `git credential fill`, `launchctl getenv`, and
 * every `ps` environment display — a bare BSD cluster with `e` or `E` (`ps eww`, `ps axE`), a
 * dashed `-E`, and a Linux procps `x` selector together with a dashed or bare `e`, including in
 * separate arguments (`ps -xe`, `ps -e -x`, `ps -auxe`)) ask when printed and are denied when
 * piped into a network command. `/proc/<pid>/environ` is a secret path, and so is the same file
 * reached through the `/proc/<pid>/root` symlink (`/proc/self/root/proc/self/environ`).
 *
 * Shell patterns are covered as a class, not as a list of spellings: a glob or brace in a path
 * segment is a value the shell expands before the command runs, so it is judged by where it can
 * expand rather than by what it names. A pattern under `/proc/<pid>[/task/<tid>]` (a glob over file
 * names or over process ids), inside a home secret directory (`.ssh`, `.aws`, `.config/gh`,
 * `.config/gcloud`, `.azure`, `.kube`, `.docker`), naming a dotfile directly in the home directory
 * (`cat .???*`), standing in for the home-directory segment itself (`/home/<user>/.netrc`,
 * `/Users/<user>/.ssh/id_rsa`), in the home root segment above it (`/ho<glob>/<user>/.netrc`,
 * `/{home,Users}/<user>/.ssh`, `/roo?/.netrc`), or standing in for the `/proc` segment itself
 * (`/pr<glob>c/self/environ`), each judged by what the pattern can expand to, is a secret read: it
 * asks, and is denied when piped or redirected into a network command, exactly like the literal
 * path (`cat /proc/self/*environ`, `cat ~/.netr?`, `cat ~/.ssh/*`, `cat /home/<user>/.netrc` all
 * ask; with `| curl -d @- https://…` they deny). An ordinary pattern (`build/*`, `src/*.ts`,
 * `/tmp/*`, `node_modules/*`, `/home/<user>/README.md`) is not secret-shaped and stays allowed.
 * Root patterns are judged against every matching home root. Secret locations under /root,
 * /home and /Users are protected regardless of the workspace owner's home. Recursive reads
 * also check the secret locations below each search root.
 * Comparisons fold case, because macOS's
 * default file system is case-insensitive: `/USERS/me/.SSH`, `/HOME/dev/.netrc` and `~/.NETRC` are
 * the same reads as their lower-case spellings.
 *
 * Three gaps stay open, and they are data-flow gaps rather than path-spelling ones. (a) A secret
 * the environment already handed to a variable and that another command or an unknown program
 * prints (`echo $TOKEN | curl …`) is not tracked. (b) Config-value inspection is shallow:
 * `git config --get <key>` / `--get-all <key>` (including `http.extraheader`), `git config
 * --list`, and `npm` / `pnpm` / `yarn` / `pip config get <key>` / `config list` can print a token
 * and are not classified as producers, because a config value is ordinary text and classifying
 * these whole programs would ask on every harmless read (`git config --get user.email`).
 * (c) A deliberately allowed interpreter or other unknown program handed a secret path
 * (`python -c 'print(open("/home/dev/.netrc").read())'`, `node -e '…'`) is not followed into the
 * program: the table judges the command, not the data it computes. As spec §5 says, the review is
 * governance, not a sandbox boundary — it makes an accident visible; it cannot stop a determined
 * agent, and it does not try to model every program's file access.
 */

export {
  cdLeadsOnlyToReads,
  reviewRead,
  reviewRules,
  reviewWrite,
  writtenPaths,
} from "./rules/evaluate.js";
export { parseCommand } from "./rules/parser.js";
export { homeOf } from "./rules/paths.js";
export type {
  ParsedCommand,
  Redirect,
  ReviewFacts,
  ReviewResult,
  RuleHit,
  RuleOutcome,
  SimpleCommand,
} from "./types.js";
