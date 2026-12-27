import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENTS_MD_MAX_BYTES,
  AGENTS_MD_MAX_LINES,
  checkAgentDocsBudget,
  LOCAL_SKILL_DESCRIPTION_MAX,
  SKILL_MD_MAX_BYTES,
} from "../src/agent-docs-budget.js";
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

function repoWithSkill(name: string, skillMd: string, refs: Record<string, string> = {}): string {
  const dir = repoWith(10);
  const skillDir = join(dir, ".agents/skills", name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), skillMd);
  for (const [rel, body] of Object.entries(refs)) {
    const dest = join(skillDir, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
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

  it("fails an AGENTS.md over the byte ceiling even when under the line limit", () => {
    const dir = repoWith(0);
    writeFileSync(join(dir, "AGENTS.md"), `${"x".repeat(AGENTS_MD_MAX_BYTES + 1)}\n`);
    expect(checkAgentDocsBudget(dir).map((f) => f.rule)).toEqual(["agent-docs-budget-bytes"]);
  });

  it("reports a missing AGENTS.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-docs-budget-"));
    dirs.push(dir);
    expect(checkAgentDocsBudget(dir).map((f) => f.rule)).toEqual(["agent-docs-budget-missing"]);
  });

  it("fails a SKILL.md over the progressive-disclosure byte limit", () => {
    const body = `${"x".repeat(SKILL_MD_MAX_BYTES)}\n`;
    const dir = repoWithSkill("big", `---\nname: big\ndescription: Short trigger.\n---\n\n${body}`);
    expect(checkAgentDocsBudget(dir).map((f) => f.rule)).toEqual(["skill-docs-budget"]);
  });

  it("fails a local skill whose description exceeds the local character budget", () => {
    const desc = "x".repeat(LOCAL_SKILL_DESCRIPTION_MAX + 1);
    const dir = repoWithSkill("verbose", `---\nname: verbose\ndescription: ${desc}\n---\n\n# V\n`);
    const findings = checkAgentDocsBudget(dir);
    expect(findings.map((f) => f.rule)).toEqual(["skill-docs-description-budget"]);
    expect(findings[0]?.line).toBe(3);
  });

  it("exempts synced skills from the local description budget", () => {
    const desc = "x".repeat(LOCAL_SKILL_DESCRIPTION_MAX + 50);
    const dir = repoWithSkill(
      "synced",
      `---\nname: synced\ndescription: ${desc}\nmetadata:\n  source: capybara-hq/.github\n  version: v2.3.0\n---\n\n# S\n`,
    );
    expect(checkAgentDocsBudget(dir)).toEqual([]);
  });

  it("fails a broken references/ link in SKILL.md and ignores fenced/inline code examples", () => {
    const dir = repoWithSkill(
      "linked",
      [
        "---",
        "name: linked",
        "description: Short trigger.",
        "---",
        "",
        "See [ok](references/ok.md#section), `[inline](references/inline.md)` and [missing](references/missing.md).",
        "````md",
        "```",
        "Example [not checked](references/example.md)",
        "```",
        "````",
      ].join("\n"),
      { "references/ok.md": "# Ok\n\nBack to [SKILL.md](../SKILL.md) and [broken](../nope.md).\n" },
    );
    const findings = checkAgentDocsBudget(dir);
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["skill-docs-broken-ref", 6],
      ["skill-docs-broken-ref", 3],
    ]);
  });

  it("does not exempt a non-official metadata.source from the local description budget", () => {
    const desc = "x".repeat(LOCAL_SKILL_DESCRIPTION_MAX + 50);
    const dir = repoWithSkill(
      "fake-synced",
      `---\nname: fake-synced\ndescription: ${desc}\nmetadata:\n  source: someone/else\n---\n\n# F\n`,
    );
    expect(checkAgentDocsBudget(dir).map((f) => f.rule)).toEqual(["skill-docs-description-budget"]);
  });

  it("passes the repository's AGENTS.md and skills", () => {
    expect(checkAgentDocsBudget(root)).toEqual([]);
  });
});
