/**
 * Runs locally what CI's required checks run for this branch's diff (`pnpm verify`).
 *
 *   tsx tools/dev/src/verify-cli.ts [--json] [--full] [--fast] [--all-tests] [--plan-only] [--no-lock]
 *
 * When CI's plan runs everything, only the tests of the packages the diff touches run here (CI
 * runs the full suite); `--full` runs the full suite locally too. `--fast` runs lint, typecheck,
 * the custom checks, CI's PR-only checks against the local upstream `main` (English comment lines
 * the branch adds, commit messages, applied migrations and migration numbers) and the
 * container-free tests (kernel unit, tools, design, plugin-client, web) the diff can affect
 * (related-tests.ts; `--all-tests` runs them all): a quick advisory signal that never fetches and
 * does not compute CI's plan. It reads local git state only (the remotes, the local
 * `<remote>/main` ref, a merge base); when that ref is missing the base steps are skipped with a
 * warning, never failed. It is never the gate and takes precedence over `--full`. `--plan-only`
 * (with `--fast` only) reports the steps and their commands without running them: a testing aid
 * for the fast path's own test.
 *
 * Runs in the worktrees of one repository take turns (a lock in the git common directory, up to 30
 * minutes; `--no-lock` or `CAPYBARA_VERIFY_NO_LOCK=1` skips it), and `CAPYBARA_TEST_WORKERS` and
 * `GOMAXPROCS`, when unset, allow half the cores with
 * the lock and a quarter without it. CI does neither.
 */
import { runVerifyCli } from "./verify-run.ts";

process.exitCode = runVerifyCli(process.argv.slice(2));
