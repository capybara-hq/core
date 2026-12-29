import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import type { Finding } from "./source.js";

/**
 * The most lines AGENTS.md may have (2026-11-30 design review finding `governance-load`, audit
 * issue #1434). This is a ratchet: lower it when AGENTS.md shrinks, never raise it (the test pins
 * the ceiling of 300). A rule that needs more room goes into the skill of its area, with one line
 * and a pointer left in AGENTS.md.
 */
export const AGENTS_MD_MAX_LINES = 300;

/** Byte ceiling for AGENTS.md so long single-line paragraphs cannot bypass the line cap. */
export const AGENTS_MD_MAX_BYTES = 24 * 1024;

/**
 * Byte ceiling for each `.agents/skills/<name>/SKILL.md` entrypoint. Detailed sections belong in
 * `references/<topic>.md` linked from `SKILL.md` (progressive disclosure) so loading a skill does
 * not dump hundreds of kilobytes into an agent's context window.
 */
export const SKILL_MD_MAX_BYTES = 20 * 1024;

/**
 * Character ceiling for frontmatter `description` on repository-local (non-synced) skills.
 * Every skill's description is injected into every agent turn; keep trigger keywords concise and
 * move long enumerations into the body. Synced skills (`metadata.source: capybara-hq/.github`)
 * are governed by `capybara-hq/.github`.
 */
export const LOCAL_SKILL_DESCRIPTION_MAX = 400;

const SYNCED_SOURCE = "capybara-hq/.github";
const MD_LINK_RE = /(?<!!)\[(?:[^\]\\]|\\.|\[[^\]]*\])+\]\(([^)\s]+)\)/g;
const INLINE_CODE_RE = /`[^`]*`/g;

interface FrontmatterInfo {
  description: { value: string; line: number } | null;
  synced: boolean;
}

function parseFrontmatterInfo(lines: string[]): FrontmatterInfo {
  if (lines[0]?.trim() !== "---") return { description: null, synced: false };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) return { description: null, synced: false };
  let data: unknown;
  try {
    data = parse(lines.slice(1, end).join("\n"));
  } catch {
    return { description: null, synced: false };
  }
  const obj = data as { description?: unknown; metadata?: { source?: unknown } } | null;
  const synced = obj?.metadata?.source === SYNCED_SOURCE;
  const desc = obj?.description;
  if (typeof desc !== "string") return { description: null, synced };
  const idx = lines.findIndex((l, i) => i > 0 && i < end && l.startsWith("description:"));
  return { description: { value: desc, line: idx >= 0 ? idx + 1 : 1 }, synced };
}

function isRelativeDocTarget(raw: string): boolean {
  if (raw.startsWith("#") || raw.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    return false;
  }
  return true;
}

type FenceState = { char: string; len: number } | null;

function stepFence(line: string, fence: FenceState): { fence: FenceState; consumed: boolean } {
  const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!fenceMatch?.[1]) return { fence, consumed: false };
  const marker = fenceMatch[1];
  const char = marker[0] ?? "`";
  const rest = (fenceMatch[2] ?? "").trim();
  if (!fence) return { fence: { char, len: marker.length }, consumed: true };
  if (char === fence.char && marker.length >= fence.len && rest === "") {
    return { fence: null, consumed: true };
  }
  return { fence, consumed: false };
}

function checkLineRelativeLinks(
  file: string,
  baseDir: string,
  lineNum: number,
  line: string,
  findings: Finding[],
): void {
  const prose = line.replace(INLINE_CODE_RE, "");
  for (const match of prose.matchAll(MD_LINK_RE)) {
    const raw = match[1];
    if (!raw || !isRelativeDocTarget(raw)) continue;
    const target = raw.split("#")[0]?.split("?")[0] ?? "";
    if (!target || existsSync(resolve(baseDir, target))) continue;
    findings.push({
      rule: "skill-docs-broken-ref",
      file,
      line: lineNum,
      message: `Broken relative skill link "${raw}": target "${target}" does not exist`,
    });
  }
}

function checkRelativeLinks(file: string, lines: string[]): Finding[] {
  const findings: Finding[] = [];
  const baseDir = dirname(file);
  let fence: FenceState = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const next = stepFence(line, fence);
    fence = next.fence;
    if (next.consumed || fence) continue;
    checkLineRelativeLinks(file, baseDir, i + 1, line, findings);
  }
  return findings;
}

function checkAgentsMdBudget(root: string, findings: Finding[]): void {
  const agentsFile = join(root, "AGENTS.md");
  if (!existsSync(agentsFile)) {
    findings.push({
      rule: "agent-docs-budget-missing",
      file: agentsFile,
      line: 1,
      message: "AGENTS.md is missing",
    });
    return;
  }
  const text = readFileSync(agentsFile, "utf8");
  const lines = text === "" ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
  if (lines > AGENTS_MD_MAX_LINES) {
    findings.push({
      rule: "agent-docs-budget",
      file: agentsFile,
      line: AGENTS_MD_MAX_LINES + 1,
      message: `AGENTS.md has ${lines} lines, over the budget of ${AGENTS_MD_MAX_LINES}: move the detail into the skill of its area and leave one line with a pointer (never raise the budget)`,
    });
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > AGENTS_MD_MAX_BYTES) {
    findings.push({
      rule: "agent-docs-budget-bytes",
      file: agentsFile,
      line: 1,
      message: `AGENTS.md is ${bytes} bytes, over the budget of ${AGENTS_MD_MAX_BYTES} bytes: keep rules concise and move detail into area skills`,
    });
  }
}

function checkSkillBudget(skillsDir: string, name: string, findings: Finding[]): void {
  const skillDir = join(skillsDir, name);
  const file = join(skillDir, "SKILL.md");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > SKILL_MD_MAX_BYTES) {
    findings.push({
      rule: "skill-docs-budget",
      file,
      line: 1,
      message: `SKILL.md is ${bytes} bytes, over the progressive-disclosure budget of ${SKILL_MD_MAX_BYTES} bytes: move detailed topic sections into references/<topic>.md and link them from SKILL.md`,
    });
  }
  const lines = text.split(/\r?\n/);
  const fm = parseFrontmatterInfo(lines);
  if (!fm.synced && fm.description) {
    const length = [...fm.description.value].length;
    if (length > LOCAL_SKILL_DESCRIPTION_MAX) {
      findings.push({
        rule: "skill-docs-description-budget",
        file,
        line: fm.description.line,
        message: `Skill description is ${length} characters, over the local budget of ${LOCAL_SKILL_DESCRIPTION_MAX}: keep trigger keywords concise because every turn injects all skill descriptions`,
      });
    }
  }
  findings.push(...checkRelativeLinks(file, lines));
  const refsDir = join(skillDir, "references");
  if (!existsSync(refsDir)) return;
  for (const entry of readdirSync(refsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const refFile = join(refsDir, entry.name);
    findings.push(...checkRelativeLinks(refFile, readFileSync(refFile, "utf8").split(/\r?\n/)));
  }
}

/**
 * `agent-docs-budget`: enforces line and byte ceilings on `AGENTS.md`, plus progressive-disclosure
 * byte limits, local frontmatter description budgets, and valid relative links across every
 * `.agents/skills/<name>/SKILL.md` and its `references/*.md` files.
 */
export function checkAgentDocsBudget(root: string): Finding[] {
  const findings: Finding[] = [];
  checkAgentsMdBudget(root, findings);

  const skillsDir = join(root, ".agents/skills");
  if (!existsSync(skillsDir)) return findings;
  const names = readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    checkSkillBudget(skillsDir, name, findings);
  }
  return findings;
}
