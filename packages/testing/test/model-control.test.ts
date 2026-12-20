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
const logs: string[] = [];
let provider: ModelProvider;
beforeAll(async () => {
  const work = await mkdtemp(join(tmpdir(), "model-control-"));
  cleanups.push(() => rm(work, { recursive: true, force: true }));
  const archive = await modelArchive(await packPluginArchive(dir, work));
  const fake = upstream(seen);
  // The isolated broker checks declared destinations before the fake HTTPS route applies.
  expect(archive.section.manifest.permissions?.network).toEqual(
    fake.hosts.map((value) => expect.objectContaining({ value })),
  );
  const baseUrl = "https://compatible.example.com";
  const net = await fakeNet(work, { ...fake, hosts: [new URL(baseUrl).hostname] }, cleanups);
  provider = await openModelControl(
    archive,
    { roles: ["api", "worker"], extensionConfig: { "comparison-model": { baseUrl } } },
    work,
    cleanups,
    net,
    [baseUrl],
    { level: "info", write: (line) => logs.push(line) },
  );
});
afterAll(async () => {
  for (const close of cleanups.reverse()) await close();
});
it("serves a reviewed packed model archive in process", async () => {
  expect(logs.some((line) => JSON.parse(line).level === "info")).toBe(true);
  const results = [];
  for (const input of cases) results.push(await observeModelCase(provider, input, []));
  expect(results).toEqual(expected);
  expect(seen).toEqual(["/chat", "/embed", "/limit"]);
});
