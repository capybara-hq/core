import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { childInitSchema } from "../child-protocol.js";
import { personalStorageTreeDigest } from "./identity.js";

// The release directory is immutable. Only regular files contribute to the reviewed tree.
export function checkTree(root: string, expected: string) {
  const files = new Map<string, string>();
  function visit(dir: string) {
    for (const child of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, child.name);
      if (child.isDirectory()) visit(path);
      else if (child.isFile())
        files.set(
          path,
          createHash("sha256")
            .update(readFileSync(join(root, path)))
            .digest("hex"),
        );
      else throw new Error("Unexpected storage package file");
    }
  }
  visit("");
  if (personalStorageTreeDigest(files) !== expected) throw new Error("Storage package mismatch");
}

export function admitInit(value: unknown, slot: string, lane: string, entry: string) {
  const init = childInitSchema.parse(value);
  const allowed =
    slot === "control"
      ? init.mode === "registration" || init.mode === "setupCheck"
      : slot === "standard" && init.mode === "deployment";
  if (
    !allowed ||
    init.nonce !== lane ||
    init.entry !== entry.replace(/^\.\//, "") ||
    init.orgId !== undefined ||
    init.db ||
    init.modelProvider ||
    init.rls
  )
    throw new Error("Storage initialization refused");
}
