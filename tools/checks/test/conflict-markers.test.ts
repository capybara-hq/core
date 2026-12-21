import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkConflictMarkers } from "../src/conflict-markers.js";

const start = "<<<<<<< HEAD";
const separator = "=======";
const end = ">>>>>>> topic";

function scan(...lines: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "conflict-markers-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(join(cwd, "tracked file.md"), lines.join("\r\n"));
    execFileSync("git", ["add", "-f", "tracked file.md"], { cwd });
    writeFileSync(join(cwd, "untracked"), start);
    return checkConflictMarkers(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("checkConflictMarkers", () => {
  it("allows a standalone setext underline", () => {
    expect(scan("Heading", separator)).toEqual([]);
  });
  it("reports a complete block once at its opening line", () => {
    expect(scan("before", start, "ours", separator, "theirs", end)).toMatchObject([
      { line: 2, message: expect.stringContaining("6") },
    ]);
  });
  it("rejects a lone opening marker", () => {
    expect(scan(start)).toMatchObject([{ line: 1 }]);
  });
  it("rejects a lone closing marker", () => {
    expect(scan(end)).toMatchObject([{ line: 1 }]);
  });
  it("requires an exact separator between the markers", () => {
    expect(scan(separator, start, `${separator}=`, end)).toMatchObject([{ line: 2 }, { line: 4 }]);
  });
  it("skips binary files", () => {
    expect(scan("\0", start)).toEqual([]);
  });
  it("ignores indented markers and markers without a space", () => {
    expect(scan(` ${start}`, ` ${end}`, "<<<<<<<HEAD", ">>>>>>>topic")).toEqual([]);
  });
});
