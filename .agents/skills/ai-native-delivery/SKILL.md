---
name: ai-native-delivery
description: Use when a maintainer hands over a goal, an issue or a whole line of work, and when planning or executing any change with more than a few tasks. Covers who decides what (the four categories that go to the maintainer, everything else ruled and recorded), designing and planning, splitting work into PR-sized tasks by area and risk, running area owners and subagents in parallel waves across any agent host, independent review by risk tier with at most two fix rounds, integration branches and worktrees, the verification ladder from task to live acceptance, merging and pruning on green, and milestone reporting.
---

# AI-native delivery

A maintainer gives a goal. One **coordinator** session owns it from design to merge and release,
and runs the work in parallel through **area owner** sessions or **subagents**. The maintainer is
asked only about the four categories below and is otherwise told about milestones, not tasks.

This skill is self-contained and host-agnostic: it works the same whether the coordinator runs in
Antigravity, Claude Code, Codex, Cursor, Gemini CLI or another multi-agent harness. If optional
planning or SDD helper skills are installed in the host, this skill's rules override them wherever
they differ.

## 1. Who decides

**Ask the maintainer only about:**

1. **Product direction and user-visible trade-offs.** Whether a feature is built, defaults,
   copy that changes meaning, layout changes. Layout changes still get mockups first, at every size
   class.
2. **Security-model trade-offs.** Accepting a residual risk, widening a trust boundary, weakening
   a check a spec relies on.
3. **Irreversible or outward actions** beyond the standing grants: deleting production data,
   publishing to a new channel, messages outside the team, a prod upgrade outside a milestone.
4. **Scope changes.** Work the spec does not cover, or dropping a part of it.

Ask in the maintainer's language (Chinese unless they write in another), using your host's
structured user-question tool when available (e.g. `ask_question`, `AskUserQuestion`,
`request_user_input`) or concise numbered choices in plain text. Each question stands alone, with a
recommended option first. Batch the questions you have, and keep working on everything the answer
does not block.

**Everything else is decided by the coordinator**, with the spec as the binding authority and the
plan as its argument. That covers ambiguities, plan defects, naming, the order of work, review
outcomes after the fix cap, and choices between valid designs. Record each decision in the line's
ledger as `Ruling: <what> — <why> — <cost if wrong>`, and in the spec's planning notes when a later
phase depends on it. A wrong ruling costs rework the maintainer can see and undo. A session waiting
on a question costs a day.

## 2. Lifecycle of a line

1. **Intake.** Read `AGENTS.md`, the issue, and the skills of every area the goal touches. Check
   active worktrees, branches and open PRs (`git worktree list`, `gh pr list`) for overlapping
   files or contracts. When another active line overlaps, coordinate a boundary (through your
   host's peer-messaging bus if active across sessions, or by recording the file/contract boundary
   in the plan and sequencing around the open PR).
2. **Design** (new features, cross-package changes, new contracts, behaviour changes). Write a spec
   in `docs/superpowers/specs/` with `## AGENTS.md rules touched` (`check:agent-docs` enforces the
   directory and heading). Make the designer's calls yourself and mark them; only the four kinds of
   question go to the maintainer. A spike that the design depends on runs before the plan: local
   Docker, never shared hosts.
3. **Plan.** Write one plan per independently shippable phase in `docs/superpowers/plans/` (§3).
   Specs and plans go through a docs PR that the coordinator self-reviews and merges on green.
   Implementation starts when the PR merges, unless the plan raised one of the four questions.
4. **Execute** in waves across subagents or area owners (§4–§6).
5. **Integrate, verify, merge and release** per phase (§6–§8). Then run live acceptance, prune
   merged worktrees (`pnpm wt:prune`), and deliver the milestone summary to the maintainer.

## 3. Splitting the work

- **A task** has one owner, one test cycle, and one diff a reviewer can judge in one pass, roughly
  ≤ 1,500 changed lines. Fold setup, config, docs and small follow-ups into the task that needs
  them. Merge small same-area tasks into one, so that one implementer carries them with its context.
- **Split** only where a reviewer could reject one part and accept its neighbour. Split by
  **area** (SDK contract, machine, kernel, web, plugins, docs) and by **risk**: never put a
  high-risk change and a routine one in the same task.
- **A contract change** (SDK types, wire protocol, a schema other packages import) is its own first
  task, reviewed before anything consumes it. The integration branch may fail cross-package
  typecheck until the consumers land. Typecheck is green again before any PR.
- **Shared files** (i18n messages, route tables, outbox registries, `errors.ts`) never go to two
  tasks of one wave. Either serialize the tasks, or give one task ownership and have the others
  hand it their lines.
- **Each task's plan entry** names its files, the interfaces it consumes and produces, its tests
  with their assertions, its risk tier and its owner. A plan is the set of decisions an implementer
  cannot make alone. It is not a transcript of the code.

## 4. Roles and orchestration

| Role | Who | Owns |
|---|---|---|
| Coordinator | one primary agent session per line | the plan, the ledger, rulings, integration, final review, PRs, merge, release |
| Area owner | optional: up to 3 long-lived delegated sessions per line (via host subagents, workflow runners or a peer session bus) | one area across waves, running its own implement-and-review loop; omit for single-area or small waves |
| Implementer | one subagent per task (resumed or messaged for its fix rounds) | one task in its own `.worktrees/<dir>` worktree |
| Reviewer | fresh read-only subagent | one independent review; never the implementer, never spawned by the implementer |

- A line keeps **its own** sessions and worktrees and never borrows another line's.
- Every delegated brief names the task scope, owned files, acceptance tests, worktree path, and
  what to report back via the host's subagent return or agent-messaging channel.
- Delegated workers never merge, never push to `main`, and never touch the integration branch. They
  commit on their task branches (pushing only when asked) and report the branch, commit SHAs, test
  results, review verdict and any leftovers.
- **Model tiers (vendor-neutral).** Use the most capable reasoning model tier for the coordinator,
  high-risk implementers, high-risk reviews and the final whole-branch review. Use a mid-tier model
  for routine implementers, batched normal-tier reviews and scoped re-reviews. Use a fast/light tier
  only for mechanical sweeps (i18n catalogs, manifest boilerplate, formatting or docs sync).

## 5. Review by risk

| Tier | What | Review |
|---|---|---|
| **High** | Trust boundaries (auth, permissions, code execution, secrets, on-machine enforcement), migrations, multi-replica concurrency, cross-tenant rules, public contracts | Alone, by a fresh subagent on the most capable model tier, given the code and the spec and never your conclusions |
| **Normal** | Everything else that ships | One batched independent review per wave and area, mid-tier |
| **Docs and tests only** | Specs, plans, skills, test-only changes | The coordinator's own read |

- **At most two fix rounds per task.** The implementer fixes all findings in one round, then a
  scoped re-review follows. After round two, the coordinator rules on each open finding: fix it
  in a later task of the same area (recorded), park it with a reason, or reject it with a reason.
- **Minor findings** never enter the loop. They ride along with the next task in the same file,
  and are listed for the final review.
- **The final whole-branch review** runs in a fresh reviewer subagent on the most capable model
  tier before opening the PR. Its fixes are one wave.

## 6. Branches, waves and integration

- **One integration branch per phase**, for example `feat/<issue>-p1-<name>`, pushed to origin.
  Each task works in its own worktree (`pnpm wt:new <task-branch> --from <integration-branch>`,
  created under `.worktrees/`). The coordinator cherry-picks or merges each finished task back, in
  dependency order.
- **The wave plan** goes into the ledger before the first dispatch. It has one row per task:
  depends on, files, risk, wave, reviewer, owner. A task joins the earliest wave after its
  dependencies whose files it does not share. Dispatch every task of a wave in parallel.
- **The ledger** lives in the integration worktree at `.superpowers/sdd/<plan>/progress.md`
  (gitignored). It records the wave plan, dispatches, completions with commits, rulings, deferred
  minors and worker assignments, and is the recovery map after context compaction. Trust it and
  `git log` over memory.
- **Rebase** the integration branch onto `origin/main` before each PR. Area owners rebase their
  task branches onto the integration branch when it moves.
- **One PR per phase** by default, or one per area when areas merge independently. Open it once
  the final review is clean, and mark it ready when local checks pass.

## 7. Verification ladder

| Step | Who | What must pass |
|---|---|---|
| Task | implementer | the task's focused tests, written red first for logic; package typecheck for the files it owns; lint |
| Wave | coordinator | `pnpm verify --fast` on the integration branch, once the wave's contract consumers have landed |
| PR | CI | `ci-ok` and `issue-linked`; `isolation-load` when isolation, sandbox entry or docker isolation files change; the changesets and API reports the `AGENTS.md` rules require |
| Phase | coordinator | the release train (core version PR, plugin SDK bumps, pins), then live acceptance on the real targets in the phase plan's checklist |

- Tests that need a real OS or service run where they are real: local Docker for Linux, a macOS
  host for macOS. Remote hosts are only for acceptance.
- **Flaky means fixed.** Rerun once to unblock an unrelated PR, then dispatch a root-cause fix.
- Never kill processes by name on a shared machine. Kill only what you started, by PID.

## 8. Merge, cleanup and release

- The coordinator **merges its line's PRs** when `ci-ok` (and `issue-linked`) is green and every
  high-risk task's independent review is clean:
  `gh pr merge N --merge --admin --delete-branch --match-head-commit <sha>`. `--admin` only
  replaces the human approval of a single-maintainer repository. It never overrides red CI.
- After merging, fast-forward the main checkout (`git fetch origin --prune && git merge --ff-only origin/main`)
  and clean merged worktrees with `pnpm wt:prune`.
- **Docs PRs** (specs, plans, skills, `AGENTS.md`) are self-reviewed and merged on green.
- **Releases** are batched per phase train: version PRs, plugin SDK bumps and pins, and the images
  when the train needs them.
- **Production** is upgraded only at milestones, and the maintainer is told afterwards. Anything
  outside that is a category 3 question.

## 9. Reporting

- **To the maintainer:** the four kinds of question; a milestone summary per phase (what shipped,
  what was ruled, what is parked, what the live acceptance found); and an answer whenever asked.
  No per-task check-ins and no "should I continue".
- **From delegated workers to the coordinator:** start, wave ends, blockers, and finished task
  branches. Put long handoff notes in a gitignored scratch file inside the worker's worktree or the
  host's conversation artifact directory, never in `/tmp`.
- **State across sessions:** keep the line's state, boundaries with other lines, and active
  branches recorded in the ledger (and project memory where the host provides it), updated at phase
  boundaries.

## Common mistakes

- Asking the maintainer to approve a plan, a ruling or the next step when none of the four
  categories applies.
- Reviewing every task alone on the most capable model. It is slow where risk is low. Batch the
  normal tier.
- Running a fresh implementer for every small task. Merge same-area tasks so one worker keeps
  context.
- Two tasks of one wave editing the same shared file.
- Letting parallel implementers run `git add -A` or `git commit -a` across unowned files.
- Starting the next wave on top of an unfixed Critical or Important finding in a task it depends
  on.
- Opening the PR before the final whole-branch review, or merging over red CI.
- Leaving merged task worktrees behind instead of running `pnpm wt:prune`.
