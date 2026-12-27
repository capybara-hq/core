import { localEntryIndex } from "../service-launch.js";
import type { ReviewFacts, ReviewResult, RuleHit, RuleOutcome, SimpleCommand } from "../types.js";
import type { RuleContext } from "./constants.js";
import { commandLineActivatesVenv, stripNeutral } from "./invocations.js";
import { parseDetailed } from "./parser.js";
import {
  CONFIG_REASONS,
  configClassOf,
  isDevicePath,
  isGitHook,
  isHomeLevelSensitive,
  isSecretPath,
} from "./path-classification.js";
import { expandPath, inside, resolveFacts, tmpRootOf } from "./paths.js";
import { hasUnreviewedReadEffect, prepareCommands, READ_REASON } from "./read-checks.js";
import { RULES } from "./rule-table.js";
import { writtenBeforeEach, writtenBy } from "./write-targets.js";

const RANKS: Record<RuleOutcome, number> = { allow: 0, unsure: 1, ask: 2, deny: 3 };

function strictest(hits: RuleHit[]): RuleOutcome {
  let outcome: RuleOutcome = "allow";
  for (const hit of hits) if (RANKS[hit.outcome] > RANKS[outcome]) outcome = hit.outcome;
  return outcome;
}

/**
 * Whether a line's `cd` leads only to reads (#2353): it parses, every `cd` resolves, and every
 * command after the first `cd` only reads (`onlyReadAway`), wherever the `cd` goes. The permission
 * candidate then proposes no write directory for the `cd`: nothing after it writes.
 */
export function cdLeadsOnlyToReads(command: string, facts: ReviewFacts): boolean {
  const parsed = parseDetailed(command);
  if (!parsed.ok) return false;
  if (!parsed.value.some((c) => stripNeutral(c.argv)?.program === "cd")) return false;
  return prepareCommands(parsed.value, resolveFacts(facts), () => true).ok;
}

/**
 * The absolute paths a command line writes, for the review's record of what a conversation wrote
 * (hardening spec R1: running one of them later is not a development command). An unparseable line
 * writes nothing the review can name.
 */
export function writtenPaths(command: string, facts: ReviewFacts): string[] {
  const resolved = resolveFacts(facts);
  const parsed = parseDetailed(command);
  if (!parsed.ok) return [];
  const prepared = prepareCommands(parsed.value, resolved);
  if (!prepared.ok) return [];
  return [...new Set(prepared.value.flatMap((c) => writtenBy(c, resolved)))];
}

/**
 * The rule table over a command line: the strictest outcome and every hit, in rule order. A parse
 * the tokenizer cannot make confidently yields only `unsure.unparsed`; a command no rule covers
 * adds `unsure.uncovered`.
 */
export function reviewRules(command: string, facts: ReviewFacts): ReviewResult {
  const resolved = resolveFacts(facts);
  const parsed = parseDetailed(command);
  let commands: SimpleCommand[] = [];
  let unsure = parsed.ok ? null : parsed.unsure;
  if (parsed.ok) {
    const prepared = prepareCommands(parsed.value, resolved);
    if (prepared.ok) commands = prepared.value;
    else unsure = prepared.unsure;
  }
  const ctx: RuleContext = {
    localEntry: facts.serviceLaunch
      ? (localEntryIndex(command, commands, facts) ?? null)
      : undefined,
    facts: resolved,
    commands,
    unsure,
    venv: commandLineActivatesVenv(commands),
    writtenBefore: writtenBeforeEach(commands, resolved),
  };
  const hits: RuleHit[] = [];
  const covered = new Set<SimpleCommand>();
  for (const rule of RULES) {
    const match = rule.check(ctx);
    if (match === null) continue;
    hits.push({ id: rule.id, outcome: rule.outcome, reason: match.reason });
    for (const cmd of match.covered ?? match.commands) {
      if (rule.outcome === "allow" && hasUnreviewedReadEffect(cmd)) continue;
      covered.add(cmd);
    }
  }
  const uncovered = commands.filter((cmd) => cmd.argv.length > 0 && !covered.has(cmd));
  if (uncovered.length > 0) {
    hits.push({
      id: "unsure.uncovered",
      outcome: "unsure",
      reason: "No rule covers every command in this line; it needs review.",
    });
  }
  if (hits.length === 0) {
    hits.push({
      id: "unsure.uncovered",
      outcome: "unsure",
      reason: "No rule covers this command; it needs review.",
    });
  }
  return { outcome: strictest(hits), hits };
}

/**
 * The same table for a file-tool write: the device's own files are denied; git hooks and
 * home-level sensitive paths (shell rc files, SSH, launch agents, credentials) ask wherever they
 * lie, inside the workspace too; other workspace and tmp writes pass; a `.env*` file outside the
 * workspace asks; anything else outside asks to write outside.
 */
export function reviewWrite(path: string, facts: ReviewFacts): ReviewResult {
  const resolved = resolveFacts(facts);
  const absolute = expandPath(path, resolved);
  if (absolute === null) {
    return {
      outcome: "unsure",
      hits: [
        {
          id: "unsure.uncovered",
          outcome: "unsure",
          reason: "The path cannot be resolved statically; it needs review.",
        },
      ],
    };
  }
  if (isDevicePath(absolute, resolved)) {
    return {
      outcome: "deny",
      hits: [
        {
          id: "deny.tooling-edit",
          outcome: "deny",
          reason: "Edits Capybara's own device files or the device directory's marker.",
        },
      ],
    };
  }
  if (isGitHook(absolute)) {
    return {
      outcome: "ask",
      hits: [
        {
          id: "ask.persistence",
          outcome: "ask",
          reason: "Changes a git hook; this needs approval.",
        },
      ],
    };
  }
  // home-level sensitive paths ask wherever they lie, inside the workspace fact too
  if (isHomeLevelSensitive(absolute, resolved)) {
    const id = configClassOf(absolute, resolved);
    return { outcome: "ask", hits: [{ id, outcome: "ask", reason: CONFIG_REASONS[id] }] };
  }
  if (inside(absolute, resolved.workspace)) {
    return {
      outcome: "allow",
      hits: [
        {
          id: "allow.workspace-write",
          outcome: "allow",
          reason: "Writes inside the workspace; this is allowed.",
        },
      ],
    };
  }
  if (tmpRootOf(absolute)) {
    return {
      outcome: "allow",
      hits: [
        {
          id: "allow.tmp-write",
          outcome: "allow",
          reason: "Writes to the device's temporary files; this is allowed.",
        },
      ],
    };
  }
  if (isSecretPath(absolute, resolved)) {
    const id = configClassOf(absolute, resolved);
    return { outcome: "ask", hits: [{ id, outcome: "ask", reason: CONFIG_REASONS[id] }] };
  }
  return {
    outcome: "ask",
    hits: [
      {
        id: "ask.outside-write",
        outcome: "ask",
        reason: `Writes ${path} outside the workspace and temporary files; this needs approval.`,
      },
    ],
  };
}

/** What a file-tool read of a credential asks with: the read rules keep the class, never a write's text. */
const CREDENTIAL_READ_REASONS: Record<"ask.ssh" | "ask.secret-file", string> = {
  "ask.ssh": "Reads SSH keys or configuration; this needs approval.",
  "ask.secret-file": "Reads a credential file; this needs approval each time.",
};

/**
 * The table for a file-tool `Read` under a permission profile, labelled as a read: the device's
 * own files are denied as for a write; SSH and credential files ask wherever they lie (the
 * workspace's own `.env` reads freely, as it writes); other workspace and tmp reads are
 * `allow.read`. The write-only classes (a git hook, a shell rc file, a write outside the
 * workspace) are no finding for a read: a read anywhere else carries no hit and the enforced
 * operation scope decides.
 */
export function reviewRead(path: string, facts: ReviewFacts): ReviewResult {
  const resolved = resolveFacts(facts);
  const absolute = expandPath(path, resolved);
  if (absolute === null) {
    return {
      outcome: "unsure",
      hits: [
        {
          id: "unsure.uncovered",
          outcome: "unsure",
          reason: "The path cannot be resolved statically; it needs review.",
        },
      ],
    };
  }
  if (isDevicePath(absolute, resolved)) {
    return {
      outcome: "deny",
      hits: [
        {
          id: "deny.tooling-edit",
          outcome: "deny",
          reason: "Reads Capybara's own device files or the device directory's marker.",
        },
      ],
    };
  }
  const credentialAsk = (): ReviewResult | null => {
    const id = configClassOf(absolute, resolved);
    if (id !== "ask.ssh" && id !== "ask.secret-file") return null;
    return { outcome: "ask", hits: [{ id, outcome: "ask", reason: CREDENTIAL_READ_REASONS[id] }] };
  };
  if (isHomeLevelSensitive(absolute, resolved)) {
    const ask = credentialAsk();
    if (ask) return ask;
  }
  if (inside(absolute, resolved.workspace) || tmpRootOf(absolute)) {
    return {
      outcome: "allow",
      hits: [{ id: "allow.read", outcome: "allow", reason: READ_REASON }],
    };
  }
  if (isSecretPath(absolute, resolved)) {
    const ask = credentialAsk();
    if (ask) return ask;
  }
  return { outcome: "allow", hits: [] };
}
