import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "./source.js";

function scanFileConflictMarkers(file: string, text: string, findings: Finding[]): void {
  const report = (line: number, message: string) => {
    findings.push({ file, line, rule: "conflict-markers", message });
  };
  let opening = 0;
  let separated = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.startsWith("<<<<<<< ")) {
      if (opening) report(opening, "Remove the unmatched opening conflict marker.");
      opening = index + 1;
      separated = false;
    } else if (opening && line === "=======") {
      separated = true;
    } else if (line.startsWith(">>>>>>> ")) {
      if (opening && separated) {
        report(opening, `Resolve the merge conflict ending at line ${index + 1}.`);
      } else {
        if (opening) report(opening, "Remove the unmatched opening conflict marker.");
        report(index + 1, "Remove the unmatched closing conflict marker.");
      }
      opening = 0;
    }
  }
  if (opening) report(opening, "Remove the unmatched opening conflict marker.");
}

export function checkConflictMarkers(root: string): Finding[] {
  const findings: Finding[] = [];
  const paths = execFileSync("git", ["ls-files", "-z", "--deduplicate"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  for (const path of paths.split("\0")) {
    if (!path) continue;
    const file = join(root, path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = readFileSync(file);
    if (bytes.includes(0)) continue;
    scanFileConflictMarkers(file, bytes.toString(), findings);
  }
  return findings;
}
