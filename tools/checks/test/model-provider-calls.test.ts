import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { expect, it } from "vitest";
import { checkModelProviderCalls } from "../src/model-provider-calls.js";

it("reports provider calls and method aliases outside the model boundary", () => {
  const root = mkdtempSync(join(tmpdir(), "model-provider-calls-"));
  try {
    const dir = join(root, "packages/kernel/src");
    mkdirSync(join(dir, "runtime"), { recursive: true });
    mkdirSync(join(dir, "models"), { recursive: true });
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
    writeFileSync(join(dir, "keys.ts"), 'export const methodName: string = "stream";');
    writeFileSync(
      join(dir, "models/purposes.ts"),
      'import type { BoundProvider } from "../runtime/providers";' +
        "export const bypass = (p: BoundProvider) => p.stream();",
    );
    writeFileSync(
      join(dir, "violating.ts"),
      `
      import type { BoundProvider } from "./runtime/providers";
      import { methodName } from "./keys";
      declare const other: { embed(): void };
      export function run(p: BoundProvider) {
        p.stream();
        const method = p.embed?.bind(p);
        p["generateImage"]?.();
        const { stream: alias } = p;
        other.embed();
        p[methodName]();
        p?.["stream"]();
        (p as any).stream();
        const loose = p as any;
        loose[methodName]();
        Reflect.get(p, "embed")();
        Reflect.get((p as any), methodName)();
        Reflect.get(other, "embed")();
        const choice = Math.random() > 0.5 ? "stream" : "embed";
        p[choice]?.();
        return [method, alias];
      }
    `,
    );
    const findings = checkModelProviderCalls(root);
    expect(findings.every(({ rule }) => rule === "model-provider-call")).toBe(true);
    expect(findings.map(({ file, line }) => [file.split(sep).slice(-2).join("/"), line])).toEqual([
      ["models/purposes.ts", 1],
      ...[6, 7, 8, 9, 11, 12, 13, 15, 16, 17, 20].map((line) => ["src/violating.ts", line]),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
