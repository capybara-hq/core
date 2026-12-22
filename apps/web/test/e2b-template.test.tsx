import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { E2bTemplateSection } from "../src/components/plugins/E2bTemplateSection";
import type { E2bTemplateStatus } from "../src/lib/admin-extensions";
import { e2bTemplateQuery } from "../src/lib/query/admin";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, stubApi } from "./support/api";
import { renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const t = en.admin.extensions.e2bTemplate;
const path = "/api/v1/admin/extensions/device-e2b/template";
const initial: E2bTemplateStatus = {
  state: "not_built",
  alias: null,
  release: null,
  currentRelease: "1.1.0",
  latest: null,
  unavailable: null,
};
const latest = {
  id: "job",
  alias: "new-template",
  phase: "building" as const,
  failure: null,
  release: "1.1.0",
  createdAt: "2026-12-22",
  updatedAt: "2026-12-22",
};
function mount(value: E2bTemplateStatus, dirty = false, locale: "en" | "zh" = "en") {
  let current = value;
  const client = testQueryClient();
  client.setQueryData(e2bTemplateQuery().queryKey, current);
  const config = keys.deployment().extensionConfig("device-e2b");
  client.setQueryData(config, {});
  const calls = stubApi({
    [`GET ${path}`]: () => json(200, current),
    [`POST ${path}/builds`]: () => {
      current = { ...initial, state: "building", latest };
      return json(200, current);
    },
    [`POST ${path}/builds/job/apply`]: () => {
      current = {
        ...initial,
        state: "ready",
        latest: { ...latest, phase: "applied" },
        alias: latest.alias,
        release: latest.release,
      };
      return json(200, current);
    },
  });
  renderPage(<E2bTemplateSection dirty={dirty} orgId={null} />, { client, locale });
  return { client, calls, config };
}
it("requires a click, submits no parameters and blocks a second build", async () => {
  const { calls } = mount(initial);
  expect(calls).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: t.build }));
  expect(await screen.findByRole("button", { name: t.progress })).toHaveProperty("disabled", true);
  expect(screen.getByText(latest.alias)).toBeTruthy();
  expect(bodyOf(calls[0])).toEqual({});
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
});
it("uses a ready build without requesting another and refreshes deployment settings", async () => {
  const { calls, client, config } = mount({
    ...initial,
    state: "awaiting_apply",
    latest: { ...latest, phase: "ready" },
  });
  fireEvent.click(screen.getByRole("button", { name: t.apply }));
  await screen.findByText(t.state.ready);
  expect(calls[0]?.url).toBe(`${path}/builds/job/apply`);
  await waitFor(() => expect(client.getQueryState(config)?.isInvalidated).toBe(true));
});
it("shows both the old release and the current kernel and protects edits", () => {
  mount({ ...initial, state: "outdated", alias: "old", release: "1.0.0" }, true);
  expect(screen.getByText("v1.0.0")).toBeTruthy();
  expect(screen.getByText("v1.1.0")).toBeTruthy();
  expect(screen.getByRole("button", { name: t.rebuild })).toHaveProperty("disabled", true);
});
it("explains missing settings in Chinese", () => {
  mount({ ...initial, state: "unavailable", unavailable: "missing_config" }, false, "zh");
  expect(screen.getByText(zh.admin.extensions.e2bTemplate.unavailable.missing_config)).toBeTruthy();
  expect(screen.getByRole("button")).toHaveProperty("disabled", true);
});
it("shows a failure without losing the previous alias", () => {
  mount({
    ...initial,
    state: "failed",
    alias: "old",
    latest: { ...latest, phase: "failed", failure: "timeout" },
  });
  expect(screen.getByText(t.failure.timeout)).toBeTruthy();
  expect(screen.getByText(latest.alias)).toBeTruthy();
  expect(screen.getByText("old")).toBeTruthy();
  expect(screen.getByRole("button", { name: t.rebuild })).toHaveProperty("disabled", false);
});

it("preserves unsaved form edits when a build finishes in the background", () => {
  const { client, config } = mount(
    { ...initial, state: "ready", latest: { ...latest, phase: "applied" }, alias: latest.alias },
    true,
  );
  expect(screen.getByText(t.unsaved)).toBeTruthy();
  expect(client.getQueryState(config)?.isInvalidated).toBe(false);
});
