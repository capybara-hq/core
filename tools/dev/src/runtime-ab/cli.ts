import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecordV1 } from "./contract.ts";
import { evaluate, plan } from "./report.ts";

export interface LocalIO {
  check(path: string, limit: number): void;
  read(path: string, limit: number): string;
  write(output: string): void;
}

const mib = 1024 * 1024;
function requireInput(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid local input");
}
const local: LocalIO = {
  check(path, limit) {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const stat = lstatSync(parts.slice(0, i).join("/"));
      requireInput(i === parts.length ? stat.isFile() && stat.size <= limit : stat.isDirectory());
    }
  },
  read(path, limit) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      requireInput(stat.isFile() && stat.size <= limit);
      const bytes = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const n = readSync(fd, bytes, used, bytes.length - used, null);
        if (!n) break;
        used += n;
      }
      requireInput(used === stat.size);
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    } finally {
      closeSync(fd);
    }
  },
  write: (s) => process.stdout.write(s),
};
function* ledger(source: string): Iterable<RecordV1 | null> {
  let start = 0;
  while (start < source.length) {
    const next = source.indexOf("\n", start);
    const line = source.slice(start, next < 0 ? source.length : next);
    start += line.length + 1;
    // Oversized and malformed lines have no trustworthy producer. Report
    // the loss without parsing oversized data or discarding other evidence.
    if (line.length > mib / 4 || Buffer.byteLength(line) > mib / 4) {
      yield null;
      continue;
    }
    let value: RecordV1 | null;
    try {
      value = JSON.parse(line);
    } catch {
      value = null;
    }
    yield value;
  }
}
export function main(args: string[], io: LocalIO): number {
  let code = 2;
  let output: string;
  try {
    const [mode, m, l] = args;
    requireInput(
      m && ((mode === "plan" && args.length === 2) || (mode === "check" && args.length === 3 && l)),
    );
    for (const [i, path] of args.slice(1).entries()) {
      requireInput(path.split("/").every((p) => /^[\w][\w.-]*$/.test(p)));
      io.check(path, i ? 256 * mib : mib);
    }
    function read(path: string, limit: number) {
      const s = io.read(path, limit);
      requireInput(Buffer.byteLength(s) <= limit);
      return s;
    }
    const manifest = JSON.parse(read(m, mib));
    const result = l ? evaluate(manifest, ledger(read(l, 256 * mib))) : plan(manifest);
    output = JSON.stringify(result);
    code = result.exit;
  } catch {
    output = '{"exit":2,"invalid":["input"]}';
  }
  io.write(`${output}\n`);
  return code;
}
export function bind(argv: string[], io: LocalIO, exit: (code: number) => void) {
  if (argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url)) exit(main(argv.slice(2), io));
}
bind(process.argv, local, (code) => {
  process.exitCode = code;
});
