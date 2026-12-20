import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { packPluginArchive } from "../src/fixtures.js";
import { observeModelCase } from "../src/model-comparison.js";
import { fakeNet, modelArchive, openModelControl } from "../src/packed-model.js";
import { cases, dir, expected, upstream } from "./comparison-cases.js";

const cleanups: (() => Promise<unknown>)[] = [];
const seen: string[] = [];
let provider: ModelProvider;
beforeAll(async () => {
  const work = await mkdtemp(join(tmpdir(), "model-control-"));
  cleanups.push(() => rm(work, { recursive: true, force: true }));
  const archive = await packPluginArchive(dir, work);
  const net = await fakeNet(work, upstream(seen), cleanups);
  provider = await openModelControl(
    await modelArchive(archive),
    { roles: ["api", "worker"] },
    work,
    cleanups,
    net,
  );
});
afterAll(async () => {
  for (const close of cleanups.reverse()) await close();
});
it("serves a reviewed packed model archive in process", async () => {
  const results = [];
  for (const input of cases) results.push(await observeModelCase(provider, input, []));
  expect(results).toEqual(expected);
  expect(seen).toEqual(["/chat", "/embed", "/limit"]);
});
