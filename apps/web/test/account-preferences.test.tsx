import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { timeZoneOptions } from "../src/lib/account-preferences";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { ORG_SETTINGS, orgSettingsReply } from "./support/org-settings";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { openSelect, optionOf, pickOption } from "./support/select";
import { expectTimeZoneHydration } from "./support/time-zone-hydration";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

/**
 * Representative IANA list for the page interaction tests (above `MENU_FILTER_THRESHOLD = 10` so
 * the filterable Select path still runs, without mounting ~420 Radix DropdownMenu items in jsdom
 * per test). `timeZoneOptions` itself is still tested below against the real `Intl.supportedValuesOf`.
 */
const SAMPLE_ZONES = [
  "Africa/Cairo",
  "America/Los_Angeles",
  "America/New_York",
  "America/Sao_Paulo",
  "Asia/Seoul",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Europe/Berlin",
  "Europe/London",
  "Pacific/Auckland",
  "UTC",
];

function stubTimeZones() {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  if (typeof intl.supportedValuesOf === "function") {
    vi.spyOn(intl, "supportedValuesOf").mockReturnValue([...SAMPLE_ZONES]);
  }
}

beforeAll(() => preloadRoute("/account/preferences"));

const BASE = "/api/v1/orgs/o1";
const PREFS = "/api/v1/me/preferences";
const msgs = { zh, en } as const;

/** The page's other server reads answer empty. */
const api = (routes: Parameters<typeof stubApi>[0]) =>
  stubApi({
    [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
    [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
    [`GET ${BASE}/themes`]: () =>
      json(200, { themes: [], resolved: null, org: { id: null, personal: "allowed" } }),
    "GET /api/v1/platform/theme": () => json(200, null),
    [`GET ${BASE}/settings`]: () => json(200, ORG_SETTINGS),
    ...routes,
  });

/**
 * The time-zone section, once rendered. The cases query inside it (and find the save button by its
 * text): page-wide role queries walk the 外观 cards and the field's ~420 option labels, and their
 * cost made these cases slow under load.
 */
async function timeZoneSection(title: string): Promise<HTMLElement> {
  const heading = await screen.findByText(title, { selector: "h1, h2, h3, h4" });
  const section = heading.closest("section");
  if (section === null) throw new Error("the time zone heading is outside a section");
  return section;
}

/** The page's save button (the action row), by its text. */
function saveButton(label: string): HTMLElement {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (button === undefined) throw new Error(`no button ${label}`);
  return button;
}

describe("/account/preferences: the time zone (run context spec §3.4)", () => {
  beforeEach(() => {
    resetNavigation("/account/preferences");
    stubTimeZones();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each(["zh", "en"] as const)(
    "defaults to following the browser; a chosen zone is saved with PUT (%s)",
    async (locale) => {
      const m = msgs[locale].preferences;
      let saved: string | null = null;
      const calls = api({
        [`GET ${PREFS}`]: () => json(200, { timeZone: saved }),
        [`PUT ${PREFS}`]: (call) => {
          saved = (JSON.parse(String(call.body)) as { timeZone: string | null }).timeZone;
          return json(200, { timeZone: saved });
        },
      });
      await renderRouteWithCache("/account/preferences", lastStubRoutes(), { locale });
      const section = await timeZoneSection(m.timeZone.title);
      const select = within(section).getByRole("combobox", { name: m.timeZone.label });
      expect(select.textContent).toContain(m.timeZone.follow);
      const user = userEvent.setup();
      // one opening of the ~420 options: read the labels, then pick from the same list
      const listbox = await openSelect(select, user);
      const labels = [...listbox.querySelectorAll('[role="option"]')].map((o) => o.textContent);
      expect(labels[0]).toBe(m.timeZone.follow);
      expect(labels).toContain("UTC");
      await user.click(optionOf(listbox, "UTC"));
      await user.click(saveButton(m.save));
      await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ timeZone: "UTC" });
    },
  );

  it("choosing 跟随浏览器 again clears the setting", async () => {
    const calls = api({
      [`GET ${PREFS}`]: () => json(200, { timeZone: "Asia/Shanghai" }),
      [`PUT ${PREFS}`]: () => json(200, { timeZone: null }),
    });
    await renderRouteWithCache("/account/preferences", lastStubRoutes(), { locale: "zh" });
    const section = await timeZoneSection(zh.preferences.timeZone.title);
    const select = within(section).getByRole("combobox", { name: zh.preferences.timeZone.label });
    expect(select.textContent).toContain("Asia/Shanghai");
    const user = userEvent.setup();
    await pickOption(select, zh.preferences.timeZone.follow, user);
    await user.click(saveButton(zh.preferences.save));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ timeZone: null });
  });

  it.each([null, "Africa/Asmera"])(
    "hydrates a saved time zone of %s with the browser's list",
    async (timeZone) => {
      api({ [`GET ${PREFS}`]: () => json(200, { timeZone }) });
      await expectTimeZoneHydration(
        "/account/preferences",
        lastStubRoutes(),
        timeZone ?? "browser",
      );
    },
  );

  it("keeps a saved zone the browser does not list as an option", () => {
    vi.restoreAllMocks();
    const options = timeZoneOptions("Etc/Unlisted");
    expect(options[0]).toEqual({ value: "UTC", label: "UTC" });
    expect(options.at(-1)).toEqual({ value: "Etc/Unlisted", label: "Etc/Unlisted" });
  });
});

describe("/account/preferences: idle compaction", () => {
  beforeEach(() => {
    resetNavigation("/account/preferences");
    stubTimeZones();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const sectionOf = async (label: string) => {
    const heading = await screen.findByText(label, { selector: "h1, h2, h3, h4" });
    return heading.closest("section") as HTMLElement;
  };

  it('turning the switch off saves "off", turning it on again saves null', async () => {
    const m = en.preferences.idleCompaction;
    let saved: "off" | null = null;
    const calls = api({
      [`GET ${PREFS}`]: () => json(200, { timeZone: null, theme: null, idleCompaction: saved }),
      [`PUT ${PREFS}`]: (call) => {
        saved = (JSON.parse(String(call.body)) as { idleCompaction: "off" | null }).idleCompaction;
        return json(200, { timeZone: null, theme: null, idleCompaction: saved });
      },
    });
    await renderRouteWithCache("/account/preferences", lastStubRoutes());
    const section = await sectionOf(m.title);
    const user = userEvent.setup();
    const toggle = within(section).getByRole("switch", { name: m.label });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.click(toggle);
    await user.click(saveButton(en.preferences.save));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ idleCompaction: "off" });
    await vi.waitFor(() =>
      expect(
        within(section).getByRole("switch", { name: m.label }).getAttribute("aria-checked"),
      ).toBe("false"),
    );
    await user.click(within(section).getByRole("switch", { name: m.label }));
    await user.click(saveButton(en.preferences.save));
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({ idleCompaction: null });
  });

  it.each(["zh", "en"] as const)("shows the read-only org-off state (%s)", async (locale) => {
    const m = msgs[locale].preferences.idleCompaction;
    api({
      [`GET ${PREFS}`]: () => json(200, { timeZone: null, theme: null, idleCompaction: null }),
      [`GET ${BASE}/settings`]: () =>
        json(200, orgSettingsReply({ settings: { compaction: { idleEnabled: false } } })),
    });
    await renderRouteWithCache("/account/preferences", lastStubRoutes(), { locale });
    const section = await sectionOf(m.title);
    await vi.waitFor(() => expect(within(section).queryByText(m.orgOff)).not.toBeNull());
    expect(within(section).queryByRole("switch")).toBeNull();
  });
  const guest: typeof ME = {
    ...ME,
    memberships: ME.memberships.map((m) => ({ ...m, role: "guest" as const })),
  };

  it("keeps the switch disabled while the org setting loads, then enables it", async () => {
    const m = en.preferences.idleCompaction;
    let release: (r: Response) => void = () => {};
    api({
      [`GET ${PREFS}`]: () => json(200, { timeZone: null, theme: null, idleCompaction: null }),
      [`GET ${BASE}/settings`]: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    await renderRouteWithCache("/account/preferences", lastStubRoutes(), { me: guest });
    const section = await sectionOf(m.title);
    const toggle = within(section).getByRole("switch", { name: m.label });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    release(json(200, ORG_SETTINGS));
    await vi.waitFor(() =>
      expect(within(section).getByRole("switch", { name: m.label }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
  });

  it("leaves the switch editable when the viewer may not read the org settings", async () => {
    const m = en.preferences.idleCompaction;
    api({
      [`GET ${PREFS}`]: () => json(200, { timeZone: null, theme: null, idleCompaction: null }),
      [`GET ${BASE}/settings`]: () => json(403, { error: { code: "forbidden", message: "no" } }),
    });
    await renderRouteWithCache("/account/preferences", lastStubRoutes(), { me: guest });
    const section = await sectionOf(m.title);
    await vi.waitFor(() =>
      expect(within(section).getByRole("switch", { name: m.label }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
  });
});
