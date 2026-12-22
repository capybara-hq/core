import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  CPU,
  E2B_RECIPE_DIGEST,
  E2B_SANDBOX_IMAGE,
  E2B_STEP,
  E2B_STEP_COMMAND,
  MEMORY_MB,
} from "../../src/sandbox/e2b-template/recipe.js";

it("ships the exact hardening bytes used by the manual template builder", () => {
  const source = readFileSync(new URL("../../src/sandbox/e2b-template/step.py", import.meta.url));
  expect(Buffer.from(E2B_STEP)).toEqual(source);
  expect(E2B_STEP_COMMAND).toBe(`/usr/bin/python3 -I - --build <<'PYTHON'\n${source}\nPYTHON`);
});

it("pins the reviewed image, resources and hardening step together", () => {
  expect(E2B_SANDBOX_IMAGE).toMatch(
    /^ghcr\.io\/capybara-hq\/capybara-sandbox@sha256:[a-f0-9]{64}$/,
  );
  expect([CPU, MEMORY_MB]).toEqual([1, 2048]);
  expect(E2B_RECIPE_DIGEST).toBe(
    "579a17666cdca9dcbe863d0a1b90aad563389a9d73b8e4f2eb5358a93c0b55f9",
  );
});
