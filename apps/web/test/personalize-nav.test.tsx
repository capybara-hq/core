// The Customize section sub-nav (workspace nav spec §3, acceptance item #54): the pages a nav level
// sees (cosmetic; the kernel decides), its routes and the label each page uses.
import { describe, expect, it } from "vitest";
import zh from "../messages/zh.json";
import { PERSONALIZE_HREFS } from "../src/components/personalize-nav";
import { pathLevel } from "../src/components/shell/levels";
import { activeNavOf, personalizePageOf, personalizePagesOf } from "../src/components/shell/nav";

describe("个性化", () => {
  it("lists the sub-pages by level", () => {
    expect(personalizePagesOf("admin")).toEqual(["skills", "connectors", "channels", "plugins"]);
    expect(personalizePagesOf("member")).toEqual(["skills", "connectors", "channels", "plugins"]);
    expect(personalizePagesOf("guest")).toEqual(["connectors"]);
  });

  it("its four pages are first-level routes, the entry is current on them and their details", () => {
    for (const href of PERSONALIZE_HREFS) {
      expect(pathLevel(href), href).toBe("first");
      expect(activeNavOf(href), href).toBe("personalize");
      expect(activeNavOf(`${href}/x`), href).toBe("personalize");
    }
  });

  it("names each page by its own label (the no-access state)", () => {
    expect(personalizePageOf("/channels/new")).toBe("channels");
    expect(personalizePageOf("/plugins/extensions/x")).toBe("plugins");
    expect(personalizePageOf("/admin/plugins")).toBeUndefined();
    expect(zh.nav.personalize).toBe("个性化");
  });
});
