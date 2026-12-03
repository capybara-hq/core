import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// design 是浏览器包（无扩展名导入）；names.ts 无 React 依赖，直接按相对路径取常量。
import { PAGE_TEMPLATES } from "../../../packages/design/src/templates/names.js";
import { isParseError, parseFile } from "../src/source.js";
import { checkWebUi, WEB_UI_TEMPLATES } from "../src/web-ui.js";
import {
  dialogFooterFindings,
  dialogFooterTreeFindings,
  filtersScopeFindings,
  filtersScopeTreeFindings,
  loadMoreFindings,
  loadMoreTreeFindings,
  mayDrawLoadMore,
  type SizeBranchAllowed,
  sizeBranchFindings,
  sizeBranchTreeFindings,
  TABLE_LOAD_MORE_PENDING,
  tableLoadMoreFindings,
  tableLoadMoreTreeFindings,
  templateOnlyPropsFindings,
} from "../src/web-ui-responsive.js";

const run = (name: string) => {
  const dir = fileURLToPath(new URL(`../fixtures/web-ui/${name}`, import.meta.url));
  return checkWebUi(join(dir, "apps/web/src"), join(dir, "packages/design/src"), {
    sizeAllowed: [],
    dualPending: [],
    tableLoadMorePending: [],
  });
};

describe("checkWebUi", () => {
  it("WEB_UI_TEMPLATES 与 design 的 PAGE_TEMPLATES 一致", () => {
    expect([...WEB_UI_TEMPLATES]).toEqual([...PAGE_TEMPLATES]);
  });

  it("clean -> 0 条", () => {
    expect(run("clean")).toEqual([]);
  });

  it("bad-import (a Radix dialog) -> web-ui-overlay-primitive，行号正确", () => {
    const f = run("bad-import");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-overlay-primitive"]);
    expect(f[0]?.line).toBe(2);
    expect(f[0]?.message).toContain("@capybara-hq/design");
  });

  it("overlay packages -> web-ui-overlay-primitive; other Radix packages stay web-ui-import", () => {
    const f = run("overlay-import");
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["web-ui-overlay-primitive", 2],
      ["web-ui-import", 3],
      ["web-ui-overlay-primitive", 4],
      ["web-ui-overlay-primitive", 5],
      ["web-ui-overlay-primitive", 6],
    ]);
  });

  it("class-name -> web-ui-class-name", () => {
    const f = run("class-name");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-class-name"]);
    expect(f[0]?.line).toBe(6);
  });

  it("inline-style -> web-ui-style", () => {
    const f = run("inline-style");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-style"]);
    expect(f[0]?.line).toBe(6);
  });

  it("css-file -> web-ui-css-file", () => {
    const f = run("css-file");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-css-file"]);
    expect(f[0]?.file).toMatch(/local\.css$/);
  });

  it("color-literal -> web-ui-color", () => {
    const f = run("color-literal");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-color"]);
    expect(f[0]?.line).toBe(3);
  });

  it("page-without-template -> web-ui-template", () => {
    const f = run("page-without-template");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-template"]);
    expect(f[0]?.message).toContain("ListPage");
  });

  it("design-color -> design-color-literal (the generated tokens.css and tokens.ts are exempt)", () => {
    const f = run("design-color");
    expect(f.map((x) => x.rule)).toEqual(["design-color-literal"]);
    expect(f[0]?.file).toMatch(/button\.tsx$/);
    expect(f[0]?.line).toBe(1);
  });

  const one = (name: string, rule: string, line?: number) => {
    const f = run(name);
    expect(f.map((x) => x.rule)).toEqual([rule]);
    if (line !== undefined) expect(f[0]?.line).toBe(line);
  };

  it("dev 目录豁免模板规则，其他规则仍生效", () => {
    expect(run("dev-exempt")).toEqual([]);
  });
  it("web-ui-page-path flags a page without a header path", () =>
    one("page-path-missing", "web-ui-page-path", 4));
  it("web-ui-page-path reports a top-level spread as unconfirmable", () => {
    const f = run("page-path-spread");
    expect(f.map((x) => x.rule)).toEqual(["web-ui-page-path"]);
    expect(f[0]?.message).toContain("cannot be confirmed statically");
  });
  it("web-ui-page-path follows a const and exempts conversation/auth templates", () =>
    expect(run("page-path-ok")).toEqual([]));
  it("{...{ className }} 展开 -> web-ui-class-name", () =>
    one("spread-class", "web-ui-class-name", 6));
  it("createElement 的 style -> web-ui-style", () =>
    one("create-element-style", "web-ui-style", 7));
  it("JSX class 属性 -> web-ui-class-name", () => one("class-attr", "web-ui-class-name", 6));
  it("<style> 元素 -> web-ui-style", () => one("style-element", "web-ui-style", 6));
  it('a <form> without method="post" -> web-ui-form-method (web and design)', () => {
    const f = run("form-method");
    expect(f.map((x) => [x.rule, x.file.split("/").at(-1), x.line])).toEqual([
      ["web-ui-form-method", "sign-in.tsx", 7],
      ["web-ui-form-method", "sign-in.tsx", 10],
      ["web-ui-form-method", "sign-in.tsx", 19],
      ["web-ui-form-method", "form.tsx", 3],
    ]);
    expect(f[0]?.message).toContain('method="post"');
  });
  it("<iframe> 元素 -> web-ui-iframe", () => one("iframe-element", "web-ui-iframe", 6));
  it("Extension* blocks outside extension-ui -> web-ui-extension-slot", () =>
    one("extension-slot-outside", "web-ui-extension-slot", 7));
  it("ClientComponentBlock outside extension-ui is refused", () => {
    const f = run("extension-slot-client");
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["web-ui-extension-slot", 8],
      ["web-ui-extension-slot", 9],
      ["web-ui-extension-slot", 10],
    ]);
  });
  it("blocks inside extension-ui and a locally declared name pass", () =>
    expect(run("extension-slot-ok")).toEqual([]));
  it('createElement("iframe") -> web-ui-iframe', () =>
    one("create-element-iframe", "web-ui-iframe", 7));
  it("别名导入的模板通过", () => expect(run("aliased-template")).toEqual([]));
  it("本地同名组件不算模板", () => one("local-template", "web-ui-template"));
  it("styled-components 导入 -> web-ui-import", () => one("styled-import", "web-ui-import", 1));
  // drag and drop is the design Board's (spec §6.69); a page never drags with the library itself
  it("a @dnd-kit import -> web-ui-import", () => one("dnd-kit-import", "web-ui-import", 1));
  it("require 的 .css -> web-ui-import", () => one("require-css", "web-ui-import", 3));
  it("大写十六进制 -> web-ui-color", () => one("uppercase-hex", "web-ui-color", 3));
  it("模板字面量里的颜色函数 -> web-ui-color", () => one("template-color", "web-ui-color", 3));
  it("只调用 next/navigation 的 notFound()、不含 JSX 的 page 豁免模板规则", () =>
    expect(run("not-found-only")).toEqual([]));
  it("调用 notFound() 但含 JSX 且无模板 -> web-ui-template", () =>
    one("not-found-with-jsx", "web-ui-template"));
  it("本地定义的 notFound 不算豁免 -> web-ui-template", () =>
    one("not-found-local", "web-ui-template"));

  it("a mention of an older kernel (older logs, 旧内核) in apps/web -> web-ui-older-kernel", () => {
    const f = run("older-kernel");
    expect(f.map((x) => [x.rule, x.file.split("/").at(-1), x.line])).toEqual([
      ["web-ui-older-kernel", "legacy.ts", 1],
      ["web-ui-older-kernel", "legacy.ts", 3],
      ["web-ui-older-kernel", "legacy.ts", 5],
    ]);
  });

  describe("design-char-icon", () => {
    it("reports characters used as icons in design and web, with lines and icon names", () => {
      const f = run("char-icon");
      const rel = (file: string) => file.slice(file.indexOf("char-icon/") + "char-icon/".length);
      expect(f.map((x) => [x.rule, rel(x.file), x.line])).toEqual([
        // the tab alert's old square mark (■): now a drawn dot
        ["design-char-icon", "apps/web/src/alert.tsx", 2],
        ["design-char-icon", "apps/web/src/bad.tsx", 2],
        ["design-char-icon", "packages/design/src/bad.tsx", 2],
        ["design-char-icon", "packages/design/src/bad.tsx", 5],
      ]);
    });
    it("suggests the icon name in the message", () => {
      const msgs = run("char-icon").map((x) => x.message);
      expect(msgs.some((m) => m.includes('<Icon name="chevron-down">'))).toBe(true);
      expect(msgs.some((m) => m.includes('<Icon name="spinner">'))).toBe(true);
      expect(msgs.some((m) => m.includes('<Icon name="check">'))).toBe(true);
      for (const m of msgs) expect(m).toContain("characters are not icons");
    });
    it("allows box-drawing, ⌘, ↵, →, · and …", () => {
      expect(run("char-icon-ok")).toEqual([]);
    });
    it("checks apps/web/messages/*.json values", () => {
      const f = run("char-icon-messages");
      expect(f.map((x) => [x.rule, x.file.split("/").at(-1), x.line])).toEqual([
        ["design-char-icon", "zh.json", 3],
      ]);
    });
  });

  describe("web-ui-extension-label", () => {
    it("flags a hand-built provider-slash-model template label outside lib/extension-label.ts", () => {
      const f = run("provider-label");
      expect(f.map((x) => [x.rule, x.file.split("/").at(-1), x.line])).toEqual([
        ["web-ui-extension-label", "Picker.tsx", 1],
      ]);
      expect(f[0]?.message).toContain("modelLabel");
    });
    it("flags an unspaced label property but not the value", () => {
      const f = run("provider-label-unspaced");
      expect(f.map((x) => [x.rule, x.line])).toEqual([["web-ui-extension-label", 3]]);
    });
    it("allows an unspaced option value", () => {
      expect(run("provider-label-value-ok")).toEqual([]);
    });
    it("allows the helper file itself", () => {
      expect(run("provider-label-ok")).toEqual([]);
    });
  });

  describe("server-rendered pages (web-ssr-*)", () => {
    const at = (name: string) => run(name).map((x) => [x.rule, x.file.split("/").at(-1), x.line]);
    it("web-ssr-loading-file flags a loading.tsx", () =>
      expect(at("ssr-loading-file")).toEqual([["web-ssr-loading-file", "loading.tsx", 1]]));
    it("web-ssr-client-page flags a use-client page under (app)", () =>
      expect(at("ssr-client-page")).toEqual([["web-ssr-client-page", "page.tsx", 1]]));
    it("web-ssr-first-paint is gone: an unseeded useLoad is no longer an ssr finding", () =>
      expect(at("query-direct-read").map((x) => x[0])).not.toContain("web-ssr-first-paint"));
    it("a server page rendering ./view passes web-ui-template when the view has a template", () =>
      expect(run("ssr-template-view")).toEqual([]));
    it("a server page whose ./view has no template fails web-ui-template", () =>
      one("ssr-template-view-missing", "web-ui-template"));
  });

  it("web-lib-client-hook flags a hook imported by a lib module without use client", () => {
    const f = run("lib-client-hook");
    expect(f.map((x) => [x.rule, x.file.split("/").pop(), x.line])).toEqual([
      ["web-lib-client-hook", "plain.ts", 2],
      ["web-lib-client-hook", "define.ts", 1],
    ]);
    expect(f[1]?.message).toContain("useEffect");
  });

  describe("query cache rules (web-query-*)", () => {
    const at = (name: string) => run(name).map((x) => [x.rule, x.file.split("/").at(-1), x.line]);
    it("web-query-no-direct-read flags lib reads, useLoad and apiFetch outside fn", () =>
      expect(at("query-direct-read")).toEqual([
        ["web-query-no-direct-read", "view.tsx", 16],
        ["web-query-no-direct-read", "view.tsx", 17],
        ["web-query-no-direct-read", "view.tsx", 19],
        ["web-query-no-direct-read", "view.tsx", 20],
        ["web-query-no-direct-read", "view.tsx", 22],
      ]));
    it("web-query-no-direct-read names the spec section", () =>
      expect(run("query-direct-read")[0]?.message).toContain("web-query-cache-design.md §8"));
    it("web-query-keys flags an array literal key outside keys.ts", () =>
      expect(at("query-key-literal")).toEqual([
        ["web-query-keys", "view.tsx", 7],
        ["web-query-keys", "view.tsx", 12],
      ]));
    it("web-query-freshness flags an inline queryKey / queryFn object, not a spread", () =>
      expect(at("query-no-freshness")).toEqual([["web-query-freshness", "view.tsx", 8]]));
    it("web-query-page-read flags loaders, read, workspace in a server page", () =>
      expect(at("query-page-read")).toEqual([
        ["web-query-page-read", "page.tsx", 9],
        ["web-query-page-read", "page.tsx", 10],
        ["web-query-page-read", "page.tsx", 10],
      ]));
    it("web-query-route-table flags a page without an entry and an entry without a reason", () =>
      expect(at("query-route-missing")).toEqual([
        ["web-query-route-table", "page.tsx", 1],
        ["web-query-route-table", "page.tsx", 1],
      ]));
    it("web-query-route-table reports which page is which", () => {
      const f = run("query-route-missing");
      expect(f[0]?.file).toContain("/y/");
      expect(f[0]?.message).toContain("none");
      expect(f[1]?.file).toContain("/z/");
      expect(f[1]?.message).toContain("/z");
    });
    it("web-query-route-client-import flags value imports from client modules in the route table", () => {
      const findings = run("query-route-client-import");
      expect(
        findings.map((finding) => [finding.rule, finding.file.split("/").at(-1), finding.line]),
      ).toEqual([["web-query-route-client-import", "routes.ts", 3]]);
      expect(findings[0]?.message).toContain("./client-query");
    });
    it("query-ok passes", () => expect(run("query-ok")).toEqual([]));
  });

  describe('web-ui-box-in-box (spec §1 "One box is enough")', () => {
    /** The findings of one fixture file (`boxes.tsx`: direct and through components). */
    const at = (file = "boxes.tsx") =>
      run("box-in-box")
        .filter((x) => x.file.endsWith(`/${file}`))
        .map((x) => [x.rule, x.line, x.message.split(":")[0]]);
    it("flags a box inside a box: direct, through components, imports, re-exports and attributes", () =>
      expect(at()).toEqual([
        ["web-ui-box-in-box", 37, "<Card> inside <FormSection>"],
        ["web-ui-box-in-box", 40, "<PurposeCard> (draws Card) inside <Card>"],
        ["web-ui-box-in-box", 43, "<Notice> (draws ObjectList) inside <Sheet>"],
        ["web-ui-box-in-box", 46, "<DataTable> inside <FormSection>"],
        ["web-ui-box-in-box", 47, "<Table> (draws a DataTable) inside <FormSection>"],
        ["web-ui-box-in-box", 50, "<CodeBlock> (framed) inside <Card>"],
        ["web-ui-box-in-box", 53, "<FilePicker> inside <Card>"],
        ["web-ui-box-in-box", 56, "<ReNotice> (draws ObjectList) inside <Card>"],
        ["web-ui-box-in-box", 58, "<Card> inside <Card>"],
        ["web-ui-box-in-box", 60, "<StatCards> inside <OverviewSection>"],
        ["web-ui-box-in-box", 63, "<OverviewSection> inside <Card>"],
      ]));
    it("follows identifiers and calls: a const (a .map result), a helper, hook render functions, renamed children and slot props", () =>
      expect(at("follow.tsx")).toEqual([
        ["web-ui-box-in-box", 51, "<cards> (draws Card) inside <FormSection>"],
        ["web-ui-box-in-box", 53, "<renderCard> (draws Card) inside <Card>"],
        // a hook in another file, then one in the same file passed to .map
        ["web-ui-box-in-box", 55, "<editor> (draws Card) inside <FormSection>"],
        ["web-ui-box-in-box", 56, "<local> (draws Card) inside <FormSection>"],
        // `{ children: body }`, a slot prop `aside`, and `props.footer`
        ["web-ui-box-in-box", 59, "<Card> inside <Card>"],
        ["web-ui-box-in-box", 61, "<Card> inside <Card>"],
        ["web-ui-box-in-box", 62, "<Card> inside <Card>"],
        // a component in a table cell's render function
        ["web-ui-box-in-box", 66, "<Cell> (draws Card) inside <Sheet>"],
        ["web-ui-box-in-box", 72, "<Card> inside <AgentMapDialog>"],
      ]));
    it("a CardGrid or an ObjectCard inside a box is a second box; the cards of a grid are judged by the grid alone (spec §6.34)", () =>
      expect(at("cards.tsx")).toEqual([
        ["web-ui-box-in-box", 15, "<CardGrid> inside <Card>"],
        ["web-ui-box-in-box", 20, "<ObjectCard> inside <Sheet>"],
        ["web-ui-box-in-box", 23, "<Grid> (draws CardGrid) inside <Card>"],
      ]));
    it("portals reset the outer box: a Card in a Menu, the command palette or the agent map's transcript in a Card is not reported", () => {
      const src = readFileSync(
        fileURLToPath(
          new URL(
            "../fixtures/web-ui/box-in-box/apps/web/src/components/follow.tsx",
            import.meta.url,
          ),
        ),
        "utf8",
      ).split("\n");
      const portals = src.findIndex((l) => l.startsWith("export function Portals")) + 1;
      expect(portals).toBeGreaterThan(1);
      expect(at("follow.tsx").filter((r) => Number(r[1]) >= portals)).toEqual([]);
    });
    it("recursive hooks finish and read their cycles as nothing; a parameter shadows an outer name; a Callout is not a second box; traits cut by a cycle are not kept", () =>
      // useSelf returns what it returns itself, usePing / usePong each other's: before the guard
      // either one crashed the whole check with a RangeError. `{cards}` in `.map((cards) => …)`
      // is the parameter, not the module-level `cards`; a Callout inside a Card draws its unboxed
      // form (it adapts inside a box like a CodeBlock).
      expect(at("hooks.tsx")).toEqual([
        ["web-ui-box-in-box", 30, "<drawn> (draws Card) inside <FormSection>"],
        ["web-ui-box-in-box", 34, "<card> (draws Card) inside <FormSection>"],
        // Loop1's traits first read inside the Loop1 / Loop2 cycle are not kept
        ["web-ui-box-in-box", 68, "<Loop1> (draws Card) inside <FormSection>"],
      ]));
    it("a pane resets the box for a followed component too: what a TranscriptFrame holds is on the page ground, while a component drawing a Card without a pane is still an inner box", () =>
      expect(at("pane.tsx")).toEqual([
        ["web-ui-box-in-box", 33, "<Nested> (draws Card) inside <AgentMapDialog>"],
      ]));
    it("names the fix", () => {
      const f = run("box-in-box");
      expect(f[0]?.message).toContain("ItemList");
      expect(f[3]?.message).toContain("flush");
    });
  });
});

describe("responsive guards (spec §5.3, §7)", () => {
  const fx = (name: string) =>
    fileURLToPath(new URL(`../fixtures/web-ui/${name}`, import.meta.url));
  const parse = (name: string) => {
    const p = parseFile(fx(name));
    if (isParseError(p)) throw new Error(p.message);
    return p;
  };
  const tree = fx("responsive-tree");
  const allow = (path: string): SizeBranchAllowed => ({ path, reason: "test" });

  describe("web-ui-size-branch", () => {
    it("imports of the class hooks and constants and reads of window.matchMedia / innerWidth fail", () => {
      const f = sizeBranchFindings(parse("size-branch.tsx"));
      expect(f.map((x) => [x.rule, x.line])).toEqual([
        ["web-ui-size-branch", 1],
        ["web-ui-size-branch", 1],
        ["web-ui-size-branch", 1],
        ["web-ui-size-branch", 1],
        ["web-ui-size-branch", 1],
        ["web-ui-size-branch", 7],
        ["web-ui-size-branch", 8],
        // a namespace import member and the bare globals
        ["web-ui-size-branch", 19],
        ["web-ui-size-branch", 20],
        ["web-ui-size-branch", 21],
        // destructuring the window and the namespace
        ["web-ui-size-branch", 41],
        ["web-ui-size-branch", 42],
        // the class forms and the other size queries
        ["web-ui-size-branch", 48],
        ["web-ui-size-branch", 49],
        ["web-ui-size-branch", 50],
        ["web-ui-size-branch", 51],
        ["web-ui-size-branch", 52],
        ["web-ui-size-branch", 53],
        ["web-ui-size-branch", 54],
        // useNative: a page never reads the shell
        ["web-ui-size-branch", 58],
      ]);
      expect(f[0]?.message).toContain("design package");
    });

    it("other window reads and a string naming a hook pass", () => {
      const f = sizeBranchFindings(parse("size-branch.tsx"));
      // line 13 reads other window props; 26-29 bind the names locally; 31-37 are keys and types
      expect(f.some((x) => (x.line >= 12 && x.line <= 18) || (x.line >= 22 && x.line <= 40))).toBe(
        false,
      );
    });

    it("the tree: tests and dev/ are skipped, a file fails unless allowlisted", () => {
      const f = sizeBranchTreeFindings(tree, []);
      expect(f.map((x) => x.file.slice(tree.length + 1))).toEqual(["pages/branch.tsx"]);
      expect(sizeBranchTreeFindings(tree, [allow("pages/branch.tsx")])).toEqual([]);
    });

    it("an allowlist entry for a clean or missing file fails as stale", () => {
      const f = sizeBranchTreeFindings(tree, [
        allow("pages/branch.tsx"),
        allow("pages/clean.tsx"),
        allow("pages/gone.tsx"),
      ]);
      expect(f.map((x) => [x.rule, x.message.includes("does not exist")])).toEqual([
        ["web-ui-size-branch-stale", false],
        ["web-ui-size-branch-stale", true],
      ]);
    });
  });

  describe("web-ui-filters-scope", () => {
    it("a Segmented / Tabs in ListPage filters fails: direct, const, spread, hook", () => {
      const f = filtersScopeFindings(fx("filters-scope.tsx"), tree);
      expect(f.map((x) => [x.rule, x.line])).toEqual([
        ["web-ui-filters-scope", 5],
        ["web-ui-filters-scope", 10],
        ["web-ui-filters-scope", 19],
        ["web-ui-filters-scope", 26],
        ["web-ui-filters-scope", 32],
        ["web-ui-filters-scope", 37],
        ["web-ui-filters-scope", 42],
      ]);
      expect(f[0]?.message).toContain("ListPage.scope");
    });

    it("Select fields in filters and a Segmented in the body pass", () => {
      const f = filtersScopeFindings(fx("filters-scope.tsx"), tree);
      expect(f.some((x) => x.line >= 44)).toBe(false);
    });

    it("the tree: a view choice in filters fails, with no allowlist", () => {
      expect(filtersScopeTreeFindings(tree).map((x) => x.file.slice(tree.length + 1))).toEqual([
        "pages/scope.tsx",
      ]);
    });
  });

  describe("web-ui-dialog-footer", () => {
    it("a Dialog footer wrapped in an element fails, also in a conditional branch or by a member name", () => {
      const f = dialogFooterFindings(parse("dialog-footer.tsx"));
      expect(f.map((x) => [x.rule, x.line])).toEqual([
        ["web-ui-dialog-footer", 11],
        ["web-ui-dialog-footer", 26],
        ["web-ui-dialog-footer", 35],
      ]);
      expect(f[0]?.message).toContain("fragment");
    });

    it("fragments (React.Fragment too), arrays, a single Button / LinkButton, values and other components pass", () => {
      const f = dialogFooterFindings(parse("dialog-footer.tsx"));
      expect(f.some((x) => x.line >= 40)).toBe(false);
    });
    it("reports the wrapped footer in the source tree", () => {
      expect(dialogFooterTreeFindings(tree).map((x) => x.file.slice(tree.length + 1))).toEqual([
        "pages/footer.tsx",
      ]);
    });
  });

  describe("web-ui-load-more", () => {
    it("a Load more button (by message key, by text) or the LoadMore wrapper fails", () => {
      const f = loadMoreFindings(parse("load-more.tsx"));
      expect(f.map((x) => [x.rule, x.line])).toEqual([
        ["web-ui-load-more", 10],
        ["web-ui-load-more", 19],
        ["web-ui-load-more", 27],
        ["web-ui-load-more", 31],
        ["web-ui-load-more", 35],
      ]);
      expect(f[0]?.message).toContain("onLoadMore");
    });

    it("lists given onLoadMore, other buttons and non-button text pass", () => {
      const f = loadMoreFindings(parse("load-more.tsx"));
      expect(f.some((x) => x.line >= 38)).toBe(false);
    });

    it("the tree: a Load more row fails, with no allowlist", () => {
      expect(loadMoreTreeFindings(tree).map((x) => x.file.slice(tree.length + 1))).toEqual([
        "pages/more.tsx",
      ]);
    });

    it("the tree scan parses only files that can say Load more", () => {
      expect(
        ["<LoadMore />", 't("run.loadMore")', "Load More", "加载更多"].map(mayDrawLoadMore),
      ).toEqual([true, true, true, true]);
      expect(mayDrawLoadMore("<ObjectList onLoadNext={next} />")).toBe(false);
    });

    it("no page of apps/web draws a Load more row", () => {
      const web = fileURLToPath(new URL("../../../apps/web/src", import.meta.url));
      expect(loadMoreTreeFindings(web)).toEqual([]);
    });
  });

  describe("web-ui-table-load-more", () => {
    const tlm = fx("table-load-more-tree");
    const rel = (f: { file: string }) => f.file.slice(tlm.length + 1);

    it("a DataTable given any load-more prop fails", () => {
      const f = tableLoadMoreFindings(parse("table-load-more.tsx"));
      expect(f.map((x) => [x.rule, x.line])).toEqual([
        ["web-ui-table-load-more", 8],
        ["web-ui-table-load-more", 9],
        ["web-ui-table-load-more", 10],
        ["web-ui-table-load-more", 11],
      ]);
      expect(f[0]?.message).toContain("paging");
    });

    it("a DataTable with paging or none, and an ObjectList with load-more pass", () => {
      const f = tableLoadMoreFindings(parse("table-load-more.tsx"));
      expect(f.some((x) => x.line >= 15)).toBe(false);
    });

    it("the tree: a pending file is held, the others fail", () => {
      const pending = [{ path: "pages/pending.tsx", max: 1 }];
      expect(tableLoadMoreTreeFindings(tlm, pending).map((x) => [x.rule, rel(x)])).toEqual([
        ["web-ui-table-load-more", "pages/bad.tsx"],
      ]);
      expect(tableLoadMoreTreeFindings(tlm, []).map(rel)).toEqual([
        "pages/bad.tsx",
        "pages/pending.tsx",
      ]);
    });

    it("a stale pending entry fails: fewer findings, a clean file or a missing file", () => {
      const stale = (path: string, max: number) =>
        tableLoadMoreTreeFindings(tlm, [
          { path: "pages/bad.tsx", max: 1 },
          ...(path === "pages/pending.tsx" ? [] : [{ path: "pages/pending.tsx", max: 1 }]),
          { path, max },
        ]).map((x) => [x.rule, rel(x)]);
      expect(stale("pages/pending.tsx", 2)).toEqual([
        ["web-ui-table-load-more-stale", "pages/pending.tsx"],
      ]);
      expect(stale("pages/paged.tsx", 1)).toEqual([
        ["web-ui-table-load-more-stale", "pages/paged.tsx"],
      ]);
      expect(stale("pages/gone.tsx", 1)).toEqual([
        ["web-ui-table-load-more-stale", "pages/gone.tsx"],
      ]);
    });

    it("more findings than a pending entry allows are all reported", () => {
      const f = tableLoadMoreTreeFindings(tlm, [
        { path: "pages/bad.tsx", max: 0 },
        { path: "pages/pending.tsx", max: 1 },
      ]);
      expect(f.map((x) => [x.rule, rel(x)])).toEqual([["web-ui-table-load-more", "pages/bad.tsx"]]);
      expect(f[0]?.message).toContain("allows 0");
    });

    it("apps/web: only the pending tables take load-more", () => {
      const web = fileURLToPath(new URL("../../../apps/web/src", import.meta.url));
      const left = tableLoadMoreTreeFindings(web, TABLE_LOAD_MORE_PENDING);
      expect(left).toEqual([]);
    });
  });

  describe("web-ui-template-only-props", () => {
    it("primaryForm on PageHeader or in a header object, and look on Tabs fail", () => {
      const f = templateOnlyPropsFindings(parse("template-only-props.tsx"));
      expect(f.map((x) => [x.rule, x.line])).toEqual([
        ["web-ui-template-only-props", 4],
        ["web-ui-template-only-props", 8],
        ["web-ui-template-only-props", 12],
        ["web-ui-template-only-props", 17],
        // two different findings on one line are both kept
        ["web-ui-template-only-props", 31],
        ["web-ui-template-only-props", 31],
      ]);
      expect(f[0]?.message).toContain("PageHeader");
      expect(f[3]?.message).toContain("Tabs");
    });
  });
});
