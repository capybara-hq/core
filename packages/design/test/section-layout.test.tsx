import { act, cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesignProvider,
  DetailPage,
  FormPage,
  FormSection,
  formSectionLayout,
  SECTION_COLUMNS_MIN,
  SettingsPage,
  Stack,
} from "../src/index";
import { css, parseCss } from "./css-rules";

// Spec §5.3 "Columns by count": one or two sections stack, three or more stand in columns; the
// template decides from its section count, a page cannot.

afterEach(cleanup);

const header = { path: [{ label: "capybara" }], title: "页面" };
const row = { primary: { label: "保存", onSelect: () => {} } };
const sections = (n: number, prefix = "s") =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}`).map((id) => (
    <FormSection key={id} id={id} title={`分组 ${id}`}>
      <input aria-label={`字段 ${id}`} />
    </FormSection>
  ));
const layoutOf = (ui: React.ReactElement) => {
  const { container } = render(<DesignProvider locale="zh">{ui}</DesignProvider>);
  const template = container.querySelector(".cb-template");
  if (template === null) throw new Error("no template");
  return formSectionLayout(template);
};

describe("FormSection columns by count", () => {
  it("the threshold is three", () => {
    expect(SECTION_COLUMNS_MIN).toBe(3);
  });

  it.each([
    [1, "stacked"],
    [2, "stacked"],
    [3, "columns"],
    [5, "columns"],
  ] as const)("a FormPage with %i sections is %s", (n, want) => {
    expect(
      layoutOf(
        <FormPage header={header} actionRow={row}>
          {sections(n)}
        </FormPage>,
      ),
    ).toBe(want);
  });

  it("a DetailPage tab counts its own sections, a callout between them included", () => {
    expect(
      layoutOf(
        <DetailPage header={header}>
          <Stack gap={12}>
            {sections(1)}
            <p>说明</p>
            {sections(2, "b")}
          </Stack>
        </DetailPage>,
      ),
    ).toBe("columns");
    cleanup();
    expect(
      layoutOf(
        <DetailPage header={header}>
          <Stack gap={12}>{sections(1)}</Stack>
        </DetailPage>,
      ),
    ).toBe("stacked");
  });

  it("a SettingsPage is stacked whatever its count (its sub-nav is the title column)", () => {
    expect(
      layoutOf(
        <SettingsPage header={header} nav={[]} activeNav="">
          {sections(4)}
        </SettingsPage>,
      ),
    ).toBe("stacked");
  });

  it("ignores mounted inactive tabs and hidden siblings when counting sections", () => {
    const { container } = render(
      <DesignProvider locale="en">
        <DetailPage header={header}>
          <div role="tabpanel" hidden>
            {sections(3, "inactive")}
          </div>
          <div role="tabpanel">{sections(3)}</div>
        </DetailPage>
      </DesignProvider>,
    );
    const template = container.querySelector(".cb-template") as HTMLElement;
    const third = container.querySelector("#s2") as HTMLElement;
    third.hidden = true;
    expect(formSectionLayout(template)).toBe("stacked");
    third.hidden = false;
    expect(formSectionLayout(template)).toBe("columns");
    expect(formSectionLayout(third)).toBe("columns");
  });

  it("does not flag two tabs as a split group", () => {
    expect(
      layoutOf(
        <DetailPage header={header}>
          <div role="tabpanel" hidden>
            {sections(2, "inactive")}
          </div>
          <div role="tabpanel">{sections(2)}</div>
        </DetailPage>,
      ),
    ).toBe("stacked");
  });

  it.each(["scrollWidth", "scrollHeight"] as const)(
    "offers keyboard disclosure when %s overflows",
    async (axis) => {
      const user = userEvent.setup();
      const description = "An unbroken summary".repeat(40);
      let measure = () => {};
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private callback: () => void) {}
          observe(el: HTMLElement) {
            if (el.dataset.part === "page-header-description") measure = this.callback;
          }
          disconnect() {}
        },
      );
      try {
        const { getByRole, queryByRole } = render(
          <DesignProvider locale="en">
            <DetailPage header={{ ...header, description }} />
          </DesignProvider>,
        );
        expect(queryByRole("button", { name: description })).toBeNull();
        const extent = vi.spyOn(HTMLElement.prototype, axis, "get").mockReturnValue(100);
        act(measure);
        const toggle = getByRole("button", { name: description });
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(toggle.querySelector('[data-icon="chevron-down"]')?.getAttribute("width")).toBe(
          "14",
        );
        toggle.focus();
        await user.keyboard("{Enter}");
        expect(toggle.querySelector('[data-icon="chevron-up"]')).toBeTruthy();
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(toggle.textContent).toBe(description);
        await user.keyboard(" ");
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(toggle);
        // The text now fits the whole width but would still clip beside the chevron.
        extent.mockImplementation(function (this: HTMLElement) {
          return this.closest("button") && !this.hasAttribute("data-measuring") ? 100 : 0;
        });
        act(measure);
        act(measure);
        expect(queryByRole("button", { name: description })).toBeNull();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );

  it("reveals authored paragraph breaks even when the flattened summary fits", async () => {
    const user = userEvent.setup();
    const description = "First.\n\nSecond.";
    const { getByRole } = render(
      <DesignProvider locale="en">
        <DetailPage header={{ ...header, description }} />
      </DesignProvider>,
    );
    const toggle = getByRole("button", { name: "First. Second." });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe(description);
    const rule = parseCss(css("shell.css")).find(
      (r) =>
        r.selector ===
        '.cb-pageheader-disclosure[aria-expanded="true"] > .cb-pageheader-description',
    );
    expect(rule?.decls["white-space"]).toBe("pre-wrap");
    await user.keyboard("{Escape}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps a long summary scrollable from its toggle and returns to the first line on collapse", async () => {
    const user = userEvent.setup();
    const description = "说明".repeat(2048);
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1800);
    try {
      const { getByRole } = render(
        <DesignProvider locale="zh">
          <DetailPage header={{ ...header, description }} />
        </DesignProvider>,
      );
      const toggle = getByRole("button", { name: description });
      Object.defineProperty(toggle, "clientHeight", { value: 100 });
      toggle.focus();
      await user.keyboard("{Enter}{End}");
      expect(toggle.scrollTop).toBe(1700);
      await user.keyboard("{PageUp}");
      expect(toggle.scrollTop).toBeLessThan(1700);
      await user.keyboard("{Home}");
      expect(toggle.scrollTop).toBe(0);
      await user.keyboard("{PageDown}");
      expect(toggle.scrollTop).toBeGreaterThan(0);
      await user.keyboard("{End}{Escape}");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.scrollTop).toBe(0);
      expect(document.activeElement).toBe(toggle);
      await user.keyboard("{Enter}{End} ");
      expect(toggle.scrollTop).toBe(0);
      expect(document.activeElement).toBe(toggle);
      const rule = parseCss(css("shell.css")).find(
        (r) => r.selector === '.cb-pageheader-disclosure[aria-expanded="true"]',
      );
      expect(rule?.decls["overflow-y"]).toBe("auto");
      expect(rule?.decls["max-height"]).toBe("20dvh");
    } finally {
      height.mockRestore();
    }
  });

  it("FormSection takes no columns layout: only `stacked` can be forced", () => {
    // @ts-expect-error the columns are the template's choice
    const forced = <FormSection id="x" title="x" layout="columns" />;
    expect(forced).toBeTruthy();
  });

  it("three or more sections split across wrappers fail in development and tests", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      render(
        <DesignProvider locale="zh">
          <FormPage header={header} actionRow={row}>
            <Stack gap={12}>{sections(2)}</Stack>
            <Stack gap={12}>{sections(1, "c")}</Stack>
          </FormPage>
        </DesignProvider>,
      ),
    ).toThrow(/3 sections stand in 2 wrappers/);
    error.mockRestore();
  });

  it("gives the flex parent the single sibling gap and keeps the heading rhythm", () => {
    const rules = parseCss(css("templates.css"));
    const gap = rules.find((r) => r.selector.includes("> .cb-form-section ~ .cb-form-section"));
    expect(gap?.selector).toContain(".cb-body-frame");
    expect(gap?.selector).toContain(".cb-stack");
    expect(gap?.decls["row-gap"]).toBe("var(--cb-space-6)");
    const margins = rules.filter((r) => r.selector.endsWith(".cb-form-section + .cb-form-section"));
    expect(margins.map((r) => r.selector)).toEqual([
      ":not(.cb-body-frame, .cb-stack, .cb-settings-content) > .cb-form-section + .cb-form-section",
    ]);
    expect(rules.find((r) => r.selector === ".cb-form-section-head")?.decls.gap).toBe(
      "var(--cb-space-1)",
    );
    expect(rules.find((r) => r.selector === ".cb-form-section")?.decls.gap).toBe(
      "var(--cb-space-3)",
    );
  });

  it("the stylesheet: columns only under the three-sibling :has() rule, never in settings", () => {
    const rules = parseCss(css("templates.css"));
    const columned = rules.filter(
      (r) => r.decls["grid-template-columns"] === "240px minmax(0, 1fr)",
    );
    expect(columned.length).toBe(1);
    expect(columned[0]?.at).toBe("cb-body (min-width: 792px)");
    const selector = (columned[0]?.selector ?? "").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
    expect(selector).toContain(
      ':not([data-template="SettingsPage"]) :has(> :nth-child(3 of .cb-form-section:not([hidden]))) > .cb-form-section',
    );
  });
});
