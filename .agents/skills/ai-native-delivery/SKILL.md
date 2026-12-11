---
name: ai-native-delivery
description: Use when a maintainer hands over a goal, an issue or a whole line of work, and when planning or executing any change with more than a few tasks. Covers who decides what (the four things that go to the maintainer, everything else ruled and recorded), designing and planning, splitting work into PR-sized tasks by area and risk, running area owner sessions and subagents in parallel waves, review by risk tier with at most two fix rounds, integration branches and worktrees, the verification ladder from task to live acceptance, merging and releasing on green, and how sessions report.
---

# AI-native delivery

A maintainer gives a goal. One **coordinator** session owns it from design to merge and release,
and runs the work in parallel through **area owner** sessions and subagents. The maintainer is
asked only about the four things below and is otherwise told about milestones, not tasks.

This skill replaces per-task requests from the maintainer. It sits on top of
superpowers' brainstorming, writing-plans and subagent-driven-development (SDD). Use those skills
for their mechanics (briefs, report files, review packages, fix-loop bookkeeping), and this skill
for everything it overrides.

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

Ask in Chinese, with AskUserQuestion. Each question stands alone, with a recommended option
first. Batch the questions you have, and keep working on everything the answer does not block.

**Everything else is decided by the coordinator**, with the spec as the binding authority and the
plan as its argument. That covers ambiguities, plan defects, naming, the order of work, review
outcomes after the fix cap, and choices between valid designs. Record each decision in the line's
ledger as `Ruling: <what> — <why> — <cost if wrong>`, and in the spec's planning notes when a later
phase depends on it. A wrong ruling costs rework the maintainer can see and undo. A session waiting
on a question costs a day.

## 2. Lifecycle of a line

1. **Intake.** Read AGENTS.md, the issue, and the skills of every area the goal touches. Check
   the other active lines for overlapping files or contracts. Agree a boundary with their
   coordinators through `mcp__hapi__ping_peer`, and write it into both plans.
2. **Design** (new features, cross-package changes, new contracts, behaviour changes). Write a spec
   in `docs/superpowers/specs/` with `## AGENTS.md rules touched`. Make the designer's calls
   yourself and mark them; only the four kinds of question go to the maintainer. A spike that the
   design depends on runs before the plan: local Docker, never shared hosts.
3. **Plan.** Write one plan per independently shippable phase in `docs/superpowers/plans/` (§3).
   Specs and plans go through a docs PR that the coordinator self-reviews and merges on green.
   Implementation starts when the PR merges, unless the plan raised one of the four questions.
4. **Execute** in waves across area owners (§4–§6).
5. **Integrate, verify, merge and release** per phase (§6–§7). Then do live acceptance, then the
   milestone summary to the maintainer.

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

## 4. Who does the work

| Role | Who | Owns |
|---|---|---|
| Coordinator | one Claude session per line | the plan, the ledger, rulings, integration, final review, PRs, merge, release |
| Area owner | up to 3 Claude sessions per line, long-lived, spawned with `mcp__hapi__spawn_peer` | one area across all waves, running its own implement and review loop with subagents |
| Implementer | subagent, one per task (resumed for its fix rounds) | one task in its own worktree |
| Reviewer | fresh subagent | one review; never the implementer, never spawned by the implementer |
| Small tasks | Antigravity | i18n sweeps, docs, notes, manifest declarations |

- A line keeps **its own** sessions and never borrows another line's.
- Every peer remit says it comes from the coordinator and asks for replies through
  `mcp__hapi__ping_peer` to the Parent.
- Peers never merge, never push to `main`, and never touch the integration branch. They push their
  task branches and report the branch, the commit SHAs, the review verdict and any leftovers.
- **Model tiers.** Most capable for high-risk implementers, high-risk reviews and the final
  review. Mid-tier for routine implementers, batched reviews and re-reviews. Cheapest for
  transcription-only edits. Always name the model when dispatching.

## 5. Review by risk

| Tier | What | Review |
|---|---|---|
| **High** | Trust boundaries (auth, permissions, code execution, secrets, on-machine enforcement), migrations, multi-replica concurrency, cross-tenant rules, public contracts | Alone, by the most capable model, given the code and the spec and never your conclusions |
| **Normal** | Everything else that ships | One batched review per wave and area, mid-tier |
| **Docs and tests only** | Specs, plans, skills, test-only changes | The coordinator's own read |

- **At most two fix rounds per task.** The implementer fixes all findings in one round, then a
  scoped re-review follows. After round two, the coordinator rules on each open finding: fix it
  in a later task of the same area (recorded), park it with a reason, or reject it with a reason.
- **Minor findings** never enter the loop. They ride along with the next task in the same file,
  and are listed for the final review.
- **The final whole-branch review** runs on the most capable model before the PR. Its fixes are
  one wave.

## 6. Branches, waves and integration

- **One integration branch per phase**, for example `feat/<issue>-p1-<name>`, pushed to origin.
  Each task works in its own worktree (`pnpm wt:new <task-branch> --from <integration-branch>`).
  The coordinator cherry-picks or merges each finished task back, in dependency order.
- **The wave plan** goes into the ledger before the first dispatch. It has one row per task:
  depends on, files, risk, wave, reviewer, owner. A task joins the earliest wave after its
  dependencies whose files it does not share. Dispatch every task of a wave at once.
- **The ledger** lives in the integration worktree at
  `.superpowers/sdd/<plan>/progress.md`. It records the wave plan, dispatches, completions with
  commits, rulings, deferred minors and peer assignments, and is the recovery map after
  compaction. Trust it and `git log` over memory.
- **Rebase** the integration branch onto `origin/main` before each PR. Area owners rebase their
  task branches onto the integration branch when it moves.
- **One PR per phase** by default, or one per area when areas merge independently. Open it once
  the final review is clean, and mark it ready when local checks pass.

## 7. Verification ladder

| Step | Who | What must pass |
|---|---|---|
| Task | implementer | the task's focused tests, written red first for logic; package typecheck for the files it owns; lint |
| Wave | coordinator | `pnpm verify --fast` on the integration branch, once the wave's contract consumers have landed |
| PR | CI | `ci-ok`; `isolation-load` when isolation, sandbox entry or docker isolation files change; the changesets and API reports the AGENTS.md rules require |
| Phase | coordinator | the release train (core version PR, plugin SDK bumps, pins), then live acceptance on the real targets in the phase plan's checklist |

- Tests that need a real OS or service run where they are real: local Docker for Linux, this Mac
  for macOS. Remote hosts are only for acceptance.
- **Flaky means fixed.** Rerun once to unblock an unrelated PR, then dispatch a root-cause fix.
- Never kill processes by name on the shared Mac. Kill only what you started, by pid.

## 8. Merge and release

- The coordinator **merges its line's PRs** when `ci-ok` is green and every high-risk task's
  independent review is clean:
  `gh pr merge N --merge --admin --match-head-commit <sha>`. `--admin` only replaces the human
  approval of a single-maintainer repository. It never overrides red CI.
- **Docs PRs** (specs, plans, skills) are self-reviewed and merged on green.
- **Releases** are batched per phase train: version PRs, plugin SDK bumps and pins, and the images
  when the train needs them.
- **Production** is upgraded only at milestones, and the maintainer is told afterwards. Anything
  outside that is a category 3 question.

## 9. Reporting

- **To the maintainer:** the four kinds of question; a milestone summary per phase (what shipped,
  what was ruled, what is parked, what the live acceptance found); and an answer whenever asked.
  No per-task check-ins and no "should I continue".
- **From peers to the coordinator:** start, wave ends, blockers, and finished task branches, each
  through `ping_peer`. Long texts go in a file in the peer's worktree, never in `/tmp`.
- **Memory:** one project memory per line, holding the line's state, its boundaries with other
  lines, and its peer sessions. It is updated at phase boundaries.

## Common mistakes

- Asking the maintainer to approve a plan, a ruling or the next step when none of the four
  categories applies.
- Reviewing every task alone on the most capable model. It is slow where risk is low. Batch the
  normal tier.
- Running a fresh implementer for every small task. Merge same-area tasks, and let area owners
  keep their context.
- Two tasks of one wave editing the same shared file.
- Letting parallel implementers run `git add -A` or `git commit -a`.
- Starting the next wave on top of an unfixed Critical or Important finding in a task it depends
  on.
- Opening the PR before the final whole-branch review, or merging over red CI.
