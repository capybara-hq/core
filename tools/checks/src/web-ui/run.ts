import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { boxFindings } from "../box-in-box.js";
import { breakpointFindings } from "../design-breakpoint.js";
import {
  DUAL_RENDER_PENDING,
  type DualRenderPending,
  dualRenderTreeFindings,
} from "../design-dual-render.js";
import { sheetPartsTreeFindings } from "../design-sheet-parts.js";
import { type Finding, isParseError, listSourceFiles, parseFile } from "../source.js";
import { shellAccessFindings } from "../web-shell-access.js";
import {
  dialogFooterTreeFindings,
  filtersScopeTreeFindings,
  loadMoreTreeFindings,
  SIZE_BRANCH_ALLOWED,
  type SizeBranchAllowed,
  sizeBranchTreeFindings,
  tableLoadMoreTreeFindings,
  templateOnlyPropsTreeFindings,
} from "../web-ui-responsive.js";
import { activationKeyFindings } from "./activation-keys.js";
import {
  charIconFindings,
  charIconMessageFindings,
  formMethodFindings,
  olderKernelFindings,
  overlayKeyFindings,
} from "./common-rules.js";
import { kernelReaders, routeTableFindings } from "./query.js";
import { COLOR, colorFindings, listCssFiles, stripCssComments } from "./shared.js";
import { checkWebFile } from "./web-file.js";

/** The allowlists and ratchets of the responsive rules (`web-ui-size-branch` & co.). */
export interface ResponsiveLists {
  sizeAllowed: readonly SizeBranchAllowed[];
  dualPending: readonly DualRenderPending[];
}

function checkDesign(designSrcDir: string): Finding[] {
  const out: Finding[] = [];
  const tokens = join(designSrcDir, "styles", "tokens.css");
  // The generated tokens.ts may carry values for what cannot read a CSS variable (the PWA
  // manifest's colors); like tokens.css it is rendered from tokens.json and kept in step by
  // check:tokens.
  const tokensTs = join(designSrcDir, "tokens.ts");
  const rule = "design-color-literal";
  const message = (s: string) =>
    `颜色字面量「${s}」只允许出现在 styles/tokens.css；在 tokens.css 定义 token，这里用 var(--…) 引用`;

  for (const f of listCssFiles(designSrcDir)) {
    if (f === tokens) continue;
    const css = stripCssComments(readFileSync(f, "utf8"));
    css.split("\n").forEach((text, i) => {
      const m = COLOR.exec(text);
      if (m) out.push({ file: f, line: i + 1, rule, message: message(m[0]) });
    });
    out.push(...breakpointFindings(f, css));
  }
  for (const { file, isTest } of listSourceFiles(designSrcDir)) {
    const p = parseFile(file);
    if (isParseError(p)) {
      out.push(p);
    } else {
      if (file !== tokensTs) out.push(...colorFindings(p, rule, message));
      if (!isTest) {
        out.push(
          ...activationKeyFindings(p),
          ...charIconFindings(p),
          ...formMethodFindings(p),
          ...overlayKeyFindings(p),
        );
        if (relative(designSrcDir, file) !== join("shell", "shell-environment.tsx")) {
          out.push(...shellAccessFindings(p));
        }
      }
    }
  }
  return out;
}

/**
 * Enforces the design import, style, template and color rules for the web and design packages.
 */
export function checkWebUi(
  webSrcDir: string,
  designSrcDir: string,
  responsive: ResponsiveLists = {
    sizeAllowed: SIZE_BRANCH_ALLOWED,
    dualPending: DUAL_RENDER_PENDING,
  },
): Finding[] {
  const findings: Finding[] = [];
  const readers = kernelReaders(webSrcDir);
  for (const { file, isTest } of listSourceFiles(webSrcDir)) {
    findings.push(...checkWebFile(file, isTest, webSrcDir, readers));
    findings.push(...olderKernelFindings(file));
  }
  findings.push(...routeTableFindings(webSrcDir));
  for (const css of listCssFiles(webSrcDir)) {
    findings.push({
      file: css,
      line: 1,
      rule: "web-ui-css-file",
      message: "apps/web/src 下不得有 .css 文件；删除它，样式写进 packages/design",
    });
  }
  findings.push(...charIconMessageFindings(join(webSrcDir, "..", "messages")));
  findings.push(...checkDesign(designSrcDir));
  findings.push(...dualRenderTreeFindings(designSrcDir, responsive.dualPending));
  findings.push(...sheetPartsTreeFindings(designSrcDir));
  findings.push(...sizeBranchTreeFindings(webSrcDir, responsive.sizeAllowed));
  findings.push(...filtersScopeTreeFindings(webSrcDir));
  findings.push(...templateOnlyPropsTreeFindings(webSrcDir));
  findings.push(...dialogFooterTreeFindings(webSrcDir));
  findings.push(...loadMoreTreeFindings(webSrcDir));
  findings.push(...tableLoadMoreTreeFindings(webSrcDir));
  findings.push(...boxFindings(webSrcDir));
  return findings;
}
