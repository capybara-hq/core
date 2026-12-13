import { createHash } from "node:crypto";

/** Whether `path` is `root` or lies beneath it (`/` contains everything). */
export function within(path: string, root: string): boolean {
  return root === "/" || path === root || path.startsWith(`${root}/`);
}

/** The sha256 of a value's JSON (an admission hash, a journal name). */
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** This machine could not verify or launch its sandbox. Never retry unwrapped. */
export class SandboxRuntimeError extends Error {
  override name = "SandboxRuntimeError";
}
