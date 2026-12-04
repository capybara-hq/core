import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENTS_MD_MAX_LINES, checkAgentDocsBudget } from "../src/agent-docs-budget.js";
import { root } from "../src/cli/report.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A repository root whose AGENTS.md has `lines` lines (each ending in a newline). */
function repoWith(lines: number): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-docs-budget-"));
  dirs.push(dir);
  writeFileSync(join(dir, "AGENTS.md"), "x\n".repeat(lines));
  return dir;
}

describe("check:agent-docs-budget", () => {
  it("the limit only goes down: it never exceeds the 300 lines the maintainer set", () => {
    expect(AGENTS_MD_MAX_LINES).toBeLessThanOrEqual(300);
  });

  it("fails an AGENTS.md one line over the limit", () => {
    const findings = checkAgentDocsBudget(repoWith(AGENTS_MD_MAX_LINES + 1));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("agent-docs-budget");
    expect(findings[0]?.line).toBe(AGENTS_MD_MAX_LINES + 1);
  });

  it("fails a 301-line AGENTS.md", () => {
    expect(checkAgentDocsBudget(repoWith(301)).map((f) => f.rule)).toEqual(["agent-docs-budget"]);
  });

  it("passes an AGENTS.md at the limit", () => {
    expect(checkAgentDocsBudget(repoWith(AGENTS_MD_MAX_LINES))).toEqual([]);
  });

  it("counts a last line without a newline", () => {
    const dir = repoWith(0);
    writeFileSync(join(dir, "AGENTS.md"), `${"x\n".repeat(AGENTS_MD_MAX_LINES)}tail`);
    expect(checkAgentDocsBudget(dir)).toHaveLength(1);
  });

  it("reports a missing AGENTS.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-docs-budget-"));
    dirs.push(dir);
    expect(checkAgentDocsBudget(dir).map((f) => f.rule)).toEqual(["agent-docs-budget-missing"]);
  });

  it("passes the repository's AGENTS.md", () => {
    expect(checkAgentDocsBudget(root)).toEqual([]);
  });
});
