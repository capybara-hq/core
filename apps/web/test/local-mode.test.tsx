import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import zh from "../messages/zh.json";
import { LocalMode } from "../src/components/conversation/LocalMode";
import { json, stubApi } from "./support/api";
import { renderPage } from "./support/render";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each([
  [390, "full-access", "default", "full-access"],
  [720, "obsolete", "default", "codexDefault"],
  [1200, undefined, "obsolete", "read-only"],
] as const)(
  "shows the projected mode at %i px",
  async (width, currentMode, defaultMode, expected) => {
    stubWindowWidth(width);
    const deviceId = "12345678-1234-1234-1234-123456789012";
    const modes = ["read-only", "default", "full-access"].map((id) => ({
      id,
      launch: { agent: "codex", mode: id },
      policy: {
        tier: id === "full-access" ? "full" : "ask",
        requiresOwnerReview: id === "full-access",
        canSwitch: true,
        restarts: true,
      },
      label: {
        zh: zh.owner.modes[(id === "default" ? "codexDefault" : id) as keyof typeof zh.owner.modes],
        en: id,
      },
    }));
    const device = { deviceId, modes, defaults: { mode: defaultMode } };
    stubApi({
      "GET /api/v1/orgs/o1/conversation-targets": () =>
        json(200, {
          targets: [{ extension: "local-agents", target: { key: "codex", devices: [device] } }],
        }),
    });
    renderPage(
      <LocalMode
        orgId="o1"
        id="c1"
        extension="local-agents"
        agent="codex"
        deviceId={deviceId}
        name="Laptop"
        root={`~/.capybara/workspace/${deviceId}`}
        modeRevision={1}
        currentMode={currentMode}
      />,
      { locale: "zh" },
    );
    const select = await screen.findByRole("combobox");
    expect(select.textContent).toContain(zh.owner.modes[expected]);
    await userEvent.setup().click(screen.getByRole("button", { name: zh.owner.switchMode }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(zh.owner.restartSession);
    expect(dialog.textContent).toContain("Laptop");
    expect(dialog.textContent).toContain("~/.capybara/workspace/…");
    expect(dialog.textContent).not.toContain(deviceId);
    expect(dialog.textContent).toContain(zh.owner.modes[expected]);
  },
);
