import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { runModelProviderConformance } from "../src/model-conformance.js";
import { isolatedProfile } from "../src/packed-model.js";
import { stageModelFake } from "./model-fake-archive.js";

const dir = isolatedProfile() ? await mkdtemp(join(tmpdir(), "model-fake-")) : "";
beforeAll(async () => {
  if (dir) await stageModelFake(dir);
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

runModelProviderConformance({
  plugin: "model-fake",
  dir,
  config: {
    models: [
      { id: "fake-1" },
      { id: "emb-1", kind: "embedding" },
      { id: "img-1", kind: "image_generation" },
    ],
  },
  model: "fake-1",
  expect: {
    thinking: false,
    caching: true,
    embedding: { model: "emb-1", dimensions: 8 },
    imageGeneration: { model: "img-1" },
  },
});
