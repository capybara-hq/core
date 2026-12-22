// This preload is an explicit command argument on the two diagnostic
// roles only. The test mount is read-only. Never modify a package on disk.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { instrument, targets } from "./proof-hooks.ts";

const dir = "/repo/packages/testing/test/personal-storage/";
if (process.platform !== "linux" || process.argv[1] !== `${dir}role.mjs`)
  throw Error("Unexpected diagnostic entry");
const local =
  process.argv[2] === "credential_destroy" ? await import("./proof-destroy-hooks.ts") : undefined;
const imports = local ? `import {local as __local} from "${dir}proof-destroy-runtime.ts";\n` : "";
const prepared = new Map<string, { original: string; patched: string }>();
for (const target of targets) {
  const path = target === "role.mjs" ? dir + target : `/repo/packages/kernel/dist/${target}`;
  const original = readFileSync(path, "utf8");
  let body = instrument(target, original);
  if (local) body = local.instrumentDestroy(target, body);
  const verify =
    target === "role.mjs"
      ? `import { verifyTargets } from "${dir}proof-preload.ts"; verifyTargets();\n`
      : "";
  prepared.set(`file://${path}`, {
    original,
    patched: `${verify}${imports}import { probe as __proof } from "${dir}proof-runtime.ts";\n${body}`,
  });
}
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const record = prepared.get(url);
    if (!record) return loaded;
    const source = loaded.source;
    if (
      loaded.format !== "module" ||
      !source ||
      (typeof source === "string" ? source : new TextDecoder().decode(source)) !== record.original
    )
      throw Error("Unexpected diagnostic module");
    prepared.delete(url);
    return { ...loaded, source: record.patched };
  },
});

// Executed by the role after its static kernel imports, before starting PG.
// A different package resolution must never produce a partial trace.
export function verifyTargets() {
  if (prepared.size) throw Error("Missing diagnostic module");
}
