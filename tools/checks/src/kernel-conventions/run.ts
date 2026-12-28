import { join, relative } from "node:path";
import { type Finding, isParseError, listSourceFiles, parseFile } from "../source.js";
import { toPosix } from "./ast.js";
import {
  FACADE_ROOTS,
  KC_ALLOWED_FACTORY_TOKENS,
  KC_EXCEPTIONS,
  KERNEL_SRC,
  WIRING_ROOTS,
} from "./config.js";
import { checkDuplicateProviders } from "./duplicate-providers.js";
import { buildResolver } from "./resolver.js";
import { scanFile } from "./scan-file.js";
import { collectKnown } from "./scan-helpers.js";
import { checkTransactionalMethods } from "./transactional.js";
import type { FileInfo, Hit, KcException, KcFactoryAllowance, KcOptions } from "./types.js";
import { checkWorkerOnly } from "./worker-only.js";

function loadProjectFiles(root: string, out: Finding[]): FileInfo[] {
  const files: FileInfo[] = [];
  for (const dir of FACADE_ROOTS) {
    const kernelSrc = dir === KERNEL_SRC;
    const wiring = WIRING_ROOTS.includes(dir);
    for (const { file, isTest } of listSourceFiles(join(root, dir))) {
      if ((kernelSrc || wiring) && isTest) continue;
      if (file.endsWith(".d.ts")) continue;
      const parsed = parseFile(file);
      if (isParseError(parsed)) {
        out.push(parsed);
        continue;
      }
      const rel = toPosix(relative(root, file));
      files.push({
        rel,
        k: kernelSrc ? rel.slice(KERNEL_SRC.length + 1) : undefined,
        wiring,
        parsed,
      });
    }
  }
  return files;
}

function coveredBy(path: string, rel: string): boolean {
  return path.endsWith("/") ? rel.startsWith(path) : rel === path;
}

function applyExceptionsAndDedup(
  root: string,
  hits: Hit[],
  exceptions: readonly KcException[],
  out: Finding[],
): Set<KcException> {
  // De-duplicate (rule, file, line), then apply exceptions.
  const seen = new Set<string>();
  const usedException = new Set<KcException>();
  for (const h of hits.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line)) {
    const key = `${h.rule} ${h.rel}:${h.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ex = exceptions.find(
      (e) =>
        e.rule === h.rule &&
        coveredBy(e.path, h.rel) &&
        (e.within === undefined || h.within.includes(e.within)) &&
        (e.what === undefined || h.message.startsWith(e.what)),
    );
    if (ex) {
      usedException.add(ex);
      continue;
    }
    out.push({ file: join(root, h.rel), line: h.line, rule: h.rule, message: h.message });
  }
  return usedException;
}

function reportStaleExceptions(
  root: string,
  factoryTokens: readonly KcFactoryAllowance[],
  usedFactoryTokens: ReadonlySet<KcFactoryAllowance>,
  exceptions: readonly KcException[],
  usedException: ReadonlySet<KcException>,
  out: Finding[],
): void {
  for (const a of factoryTokens) {
    if (usedFactoryTokens.has(a)) continue;
    out.push({
      file: join(root, a.path),
      line: 1,
      rule: "kc-stale-exception",
      message: `the factory allowance for ${a.token} matches no useFactory / useValue provider here: remove it from KC_ALLOWED_FACTORY_TOKENS in tools/checks/src/kernel-conventions.ts`,
    });
  }
  for (const e of exceptions) {
    if (usedException.has(e)) continue;
    out.push({
      file: join(root, e.path),
      line: 1,
      rule: "kc-stale-exception",
      message: `the ${e.rule} exception${e.within ? ` (within ${e.within})` : ""}${e.what ? ` (${e.what})` : ""} matches nothing: remove it from KC_EXCEPTIONS in tools/checks/src/kernel-conventions.ts`,
    });
  }
}

/** Runs every rule on the repository or a fixture laid out like it. */
export function checkKernelConventions(root: string, opts: KcOptions = {}): Finding[] {
  const exceptions = opts.exceptions ?? KC_EXCEPTIONS;
  const factoryTokens = opts.factoryTokens ?? KC_ALLOWED_FACTORY_TOKENS;
  const usedFactoryTokens = new Set<KcFactoryAllowance>();
  const out: Finding[] = [];

  const files = loadProjectFiles(root, out);
  const kernelFiles = files.filter((f) => f.k !== undefined);
  const resolver = buildResolver(files.filter((f) => f.k !== undefined || f.wiring));
  const known = collectKnown(kernelFiles, resolver);
  const hits: Hit[] = [];

  for (const f of files) {
    scanFile(f, known, resolver, hits, { tokens: factoryTokens, used: usedFactoryTokens });
  }
  for (const f of kernelFiles) checkTransactionalMethods(f, known, resolver, hits);
  checkDuplicateProviders(resolver, hits);
  checkWorkerOnly(resolver, hits);

  const usedException = applyExceptionsAndDedup(root, hits, exceptions, out);
  reportStaleExceptions(root, factoryTokens, usedFactoryTokens, exceptions, usedException, out);
  return out;
}
