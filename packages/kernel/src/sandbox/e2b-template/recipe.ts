import { createHash } from "node:crypto";
import { canonicalJson } from "../../tools/canonical-json.js";
import recipe from "./recipe.json" with { type: "json" };
import step from "./step.generated.json" with { type: "json" };

export const E2B_SANDBOX_IMAGE = recipe.image;
export const CPU = recipe.cpu;
export const MEMORY_MB = recipe.memory;
export const E2B_STEP = step;
export const E2B_STEP_COMMAND = `/usr/bin/python3 -I - --build <<'PYTHON'\n${E2B_STEP}\nPYTHON`;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export const E2B_RECIPE_DIGEST = sha256(
  canonicalJson({
    image: E2B_SANDBOX_IMAGE,
    cpu: CPU,
    memory: MEMORY_MB,
    step: sha256(E2B_STEP),
  }),
);
