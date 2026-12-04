import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "./source.js";

/**
 * The most lines AGENTS.md may have (2026-11-30 design review finding `governance-load`, audit
 * issue #1434). This is a ratchet: lower it when AGENTS.md shrinks, never raise it (the test pins
 * the ceiling of 300). A rule that needs more room goes into the skill of its area, with one line
 * and a pointer left in AGENTS.md.
 */
export const AGENTS_MD_MAX_LINES = 300;

/** `agent-docs-budget`: AGENTS.md is longer than `AGENTS_MD_MAX_LINES`. */
export function checkAgentDocsBudget(root: string): Finding[] {
  const file = join(root, "AGENTS.md");
  if (!existsSync(file)) {
    return [{ rule: "agent-docs-budget-missing", file, line: 1, message: "AGENTS.md is missing" }];
  }
  const text = readFileSync(file, "utf8");
  const lines = text === "" ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
  if (lines <= AGENTS_MD_MAX_LINES) return [];
  return [
    {
      rule: "agent-docs-budget",
      file,
      line: AGENTS_MD_MAX_LINES + 1,
      message: `AGENTS.md has ${lines} lines, over the budget of ${AGENTS_MD_MAX_LINES}: move the detail into the skill of its area and leave one line with a pointer (never raise the budget)`,
    },
  ];
}
