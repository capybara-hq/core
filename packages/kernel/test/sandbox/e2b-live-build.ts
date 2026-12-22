import { randomUUID } from "node:crypto";
import { E2B_RECIPE_DIGEST } from "../../src/sandbox/e2b-template/recipe.js";
import { advance } from "../../src/sandbox/e2b-template/steps.js";
import type { E2bTemplateBuild } from "../../src/sandbox/e2b-template/types.js";
import type { E2bEndpoint } from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { KERNEL_VERSION } from "../../src/version.js";
import { waitFor } from "../helpers/runs.js";

// Run the kernel's provider steps on an explicitly selected test team. An independent
// alias per live invocation keeps the test from touching a deployment's template.
export async function buildLiveTemplate(endpoint: E2bEndpoint, pin: Uint8Array, apiKey: string) {
  const now = new Date();
  const row: E2bTemplateBuild = {
    id: randomUUID(),
    alias: `capybara-live-${randomUUID()}`,
    recipe_digest: E2B_RECIPE_DIGEST,
    recipe_release: KERNEL_VERSION,
    endpoint_digest: Buffer.from(pin).toString("hex"),
    config_version: "live",
    requested_by: null,
    phase: "requested",
    step: "alias",
    attempt: 0,
    inventory: [],
    cursor_token: null,
    logs_offset: 0,
    template_id: null,
    build_id: null,
    failure: null,
    created_at: now,
    updated_at: now,
    deadline_at: new Date(now.getTime() + 20 * 60_000),
  };
  return waitFor(
    async () => {
      for (;;) {
        if (Date.now() >= row.deadline_at.getTime()) throw Error("E2B live build timed out");
        const next = await advance(row, endpoint, apiKey);
        if (next.failure) throw Error(`E2B live build ${row.step}: ${next.failure}`);
        Object.assign(row, next);
        if (next.phase === "ready") return row.alias;
        if (next.step === "poll") return false;
      }
    },
    20 * 60_000,
    "private E2B template",
    3000,
  );
}
