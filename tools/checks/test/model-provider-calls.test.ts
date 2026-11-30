import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkModelProviderCalls } from "../src/model-provider-calls.js";

it("reports provider calls and method aliases outside the model boundary", () => {
  const root = mkdtempSync(join(tmpdir(), "model-provider-calls-"));
  try {
    const dir = join(root, "packages/kernel/src");
    mkdirSync(join(dir, "runtime"), { recursive: true });
    writeFileSync(join(dir, "../tsconfig.json"), '{"include":["src"]}');
    writeFileSync(
      join(dir, "runtime/providers.ts"),
      `
      export interface BoundProvider {
        stream(): void;
        embed?(): void;
        generateImage?(): void;
      }
      export const allowed = (p: BoundProvider) => p.stream();
    `,
    );
    writeFileSync(
      join(dir, "violating.ts"),
      `
      import type { BoundProvider } from "./runtime/providers";
      declare const other: { embed(): void };
      export function run(p: BoundProvider) {
        p.stream();
        const method = p.embed?.bind(p);
        p["generateImage"]?.();
        const { stream: alias } = p;
        other.embed();
        return [method, alias];
      }
    `,
    );
    expect(checkModelProviderCalls(root).map(({ rule }) => rule)).toEqual([
      "model-provider-call",
      "model-provider-call",
      "model-provider-call",
      "model-provider-call",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
