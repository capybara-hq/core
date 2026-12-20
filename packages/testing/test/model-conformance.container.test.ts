import { fileURLToPath } from "node:url";
import { runModelProviderConformance } from "../src/model-conformance.js";

runModelProviderConformance({
  plugin: "model-fake",
  dir: fileURLToPath(new URL("../../../plugins/model-fake/", import.meta.url)),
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
