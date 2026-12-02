import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SecuritySettingsView from "../src/app/(app)/settings/security/view";
import type { OrgSecurityView } from "../src/lib/org-security";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, stubApi } from "./support/api";
import { READY } from "./support/readiness";
import { ME, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const PATH = "/api/v1/orgs/o1/settings/security";
const REVISION = "a".repeat(64);

const response: OrgSecurityView = {
  revision: REVISION,
  allowedProfiles: {
    configured: null,
    platform: ["request-approval"],
    effective: ["request-approval"],
    source: "db",
  },
  projectReach: {
    configured: null,
    platform: "paths",
    effective: "paths",
    source: "db",
    limitingLayer: "platform",
  },
  gitPushDenials: ["owner/repo"],
  tools: [
    { toolKey: "Bash", source: "builtin", policy: "allow", unattendedPolicy: "deny" },
    { toolKey: "retired", source: "unavailable", policy: "deny", unattendedPolicy: "allow" },
  ],
  nextCursor: null,
};

function show(locale: "en" | "zh") {
  const client = testQueryClient();
  client.setQueryData(keys.account("self").me(), ME);
  client.setQueryData(keys.org("o1").readiness(), READY);
  client.setQueryData(keys.org("o1").orgSecurity(), response);
  renderPage(<SecuritySettingsView />, { locale, client });
}

afterEach(cleanup);

describe("organization security controls", () => {
  it("saves a fixed ask with the displayed revision and preserves the unattended rule", async () => {
    const calls = stubApi({
      [`GET ${PATH}`]: () => json(200, response),
      [`PATCH ${PATH}`]: () => json(200, { revision: "b".repeat(64) }),
    });
    show("en");
    expect(await screen.findByRole("heading", { name: "Organization security" })).toBeTruthy();
    expect(screen.getByText("retired")).toBeTruthy();
    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(screen.queryByText("Approve for me")).toBeNull();

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Bash — Policy" }), { key: "ArrowUp" });
    fireEvent.click(screen.getByRole("option", { name: "Require one-time human approval" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const patch = calls.find((call) => call.method === "PATCH");
      expect(patch && bodyOf(patch)).toEqual({
        expectedRevision: REVISION,
        tools: [{ toolKey: "Bash", policy: "ask", unattendedPolicy: "deny" }],
      });
    });
  });

  it("shows the current reach and unattended rules in Chinese", async () => {
    stubApi({ [`GET ${PATH}`]: () => json(200, response) });
    show("zh");
    expect(await screen.findByRole("heading", { name: "组织安全" })).toBeTruthy();
    expect(screen.getByText("生效范围：已批准的路径。平台上限：已批准的路径。")).toBeTruthy();
    expect(screen.getByDisplayValue("owner/repo")).toBeTruthy();
  });
});
