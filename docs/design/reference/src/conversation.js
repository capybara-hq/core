// Conversation-page renderers of the reference set (UI refresh B). Loaded before fill.js, which
// merges them into its RENDER table: window.__CB_EXTRA__(helpers) returns { kind: (opts) => html }.
// Not product code: it draws the target design from @capybara-hq/design/fixtures (conversation.ts).
//
// Copy is zh placeholder copy; every size is a token step (reference.css, "Conversation" part).
window.__CB_EXTRA__ = ({ F, esc, icon, state, stamp, sidebar, emptyPanel }) => {
  const C = F.CONV_FIXTURE;
  const K = F.CONV_COPY;
  const T = F.TOOL_FIXTURES;
  const H = F.HITL_FIXTURE;
  const D = F.DIVIDER_FIXTURE;
  const S = F.SUBAGENT_FIXTURE;
  const FI = F.FILE_FIXTURE;
  const P = F.PANEL_FIXTURE;
  const SH = F.SHARE_FIXTURE;

  // The template's new-conversation pieces (§6.16.25, §6.16.26; the quick actions are a button in
  // the composer), drawn from NEW_CONVERSATION_FIXTURE like greeting.html and agent-row.html (the avatars' pixel paths are
  // precomputed from avatar-presets.ts, as the pages are).
  const NEW_CONVERSATION = {"greeting": "<div class=\"r-greeting\" data-part=\"greeting\"><div class=\"r-greeting-line\" data-part=\"greeting-line\"><span class=\"r-greeting-mark\" data-part=\"greeting-mark\" aria-hidden=\"true\"><svg width=\"28\" height=\"20\" viewBox=\"0 0 28 20\" shape-rendering=\"crispEdges\" aria-hidden=\"true\"><path d=\"M20 0h2v2h-2zM18 2h2v2h-2zM20 2h2v2h-2zM22 2h2v2h-2zM6 4h2v2h-2zM8 4h2v2h-2zM10 4h2v2h-2zM12 4h2v2h-2zM14 4h2v2h-2zM16 4h2v2h-2zM18 4h2v2h-2zM20 4h2v2h-2zM22 4h2v2h-2zM24 4h2v2h-2zM26 4h2v2h-2zM4 6h2v2h-2zM6 6h2v2h-2zM8 6h2v2h-2zM10 6h2v2h-2zM12 6h2v2h-2zM14 6h2v2h-2zM16 6h2v2h-2zM18 6h2v2h-2zM20 6h2v2h-2zM24 6h2v2h-2zM26 6h2v2h-2zM2 8h2v2h-2zM4 8h2v2h-2zM6 8h2v2h-2zM8 8h2v2h-2zM10 8h2v2h-2zM12 8h2v2h-2zM14 8h2v2h-2zM16 8h2v2h-2zM18 8h2v2h-2zM20 8h2v2h-2zM22 8h2v2h-2zM24 8h2v2h-2zM26 8h2v2h-2zM2 10h2v2h-2zM4 10h2v2h-2zM6 10h2v2h-2zM8 10h2v2h-2zM10 10h2v2h-2zM12 10h2v2h-2zM14 10h2v2h-2zM16 10h2v2h-2zM18 10h2v2h-2zM20 10h2v2h-2zM22 10h2v2h-2zM24 10h2v2h-2zM26 10h2v2h-2zM2 12h2v2h-2zM4 12h2v2h-2zM6 12h2v2h-2zM8 12h2v2h-2zM10 12h2v2h-2zM12 12h2v2h-2zM14 12h2v2h-2zM16 12h2v2h-2zM18 12h2v2h-2zM20 12h2v2h-2zM22 12h2v2h-2zM24 12h2v2h-2zM4 14h2v2h-2zM6 14h2v2h-2zM8 14h2v2h-2zM10 14h2v2h-2zM12 14h2v2h-2zM14 14h2v2h-2zM16 14h2v2h-2zM18 14h2v2h-2zM20 14h2v2h-2zM22 14h2v2h-2zM4 16h2v2h-2zM6 16h2v2h-2zM12 16h2v2h-2zM18 16h2v2h-2zM20 16h2v2h-2zM4 18h2v2h-2zM6 18h2v2h-2zM12 18h2v2h-2zM18 18h2v2h-2zM20 18h2v2h-2z\"/></svg></span><h2 class=\"r-greeting-text\" data-part=\"greeting-text\">下午好，grant</h2></div><p class=\"r-greeting-sub\" data-part=\"greeting-sub\">选一个智能体开始</p></div>", "row": "<div class=\"r-agent-row\" data-part=\"agent-row\" role=\"group\" aria-label=\"选择智能体\"><button class=\"r-agent-chip\" data-part=\"agent-chip\" aria-pressed=\"true\" title=\"检索资料、核对数据并整理成报告。\"><span class=\"r-avatar\" data-part=\"avatar\" data-kind=\"preset\" data-preset=\"capybara\" data-size=\"24\" style=\"background:var(--cb-avatar-capybara-ground)\" aria-hidden=\"true\"><svg width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" shape-rendering=\"crispEdges\" aria-hidden=\"true\"><path style=\"fill:var(--cb-accent)\" d=\"M16 2h2v2h-2zM14 4h2v2h-2zM16 4h2v2h-2zM18 4h2v2h-2zM4 6h2v2h-2zM6 6h2v2h-2zM8 6h2v2h-2zM10 6h2v2h-2zM12 6h2v2h-2zM14 6h2v2h-2zM16 6h2v2h-2zM18 6h2v2h-2zM20 6h2v2h-2zM22 6h2v2h-2zM2 8h2v2h-2zM4 8h2v2h-2zM6 8h2v2h-2zM8 8h2v2h-2zM10 8h2v2h-2zM12 8h2v2h-2zM14 8h2v2h-2zM16 8h2v2h-2zM20 8h2v2h-2zM22 8h2v2h-2zM2 10h2v2h-2zM4 10h2v2h-2zM6 10h2v2h-2zM8 10h2v2h-2zM10 10h2v2h-2zM12 10h2v2h-2zM14 10h2v2h-2zM16 10h2v2h-2zM18 10h2v2h-2zM20 10h2v2h-2zM22 10h2v2h-2zM2 12h2v2h-2zM4 12h2v2h-2zM6 12h2v2h-2zM8 12h2v2h-2zM10 12h2v2h-2zM12 12h2v2h-2zM14 12h2v2h-2zM16 12h2v2h-2zM18 12h2v2h-2zM20 12h2v2h-2zM22 12h2v2h-2zM2 14h2v2h-2zM4 14h2v2h-2zM6 14h2v2h-2zM8 14h2v2h-2zM10 14h2v2h-2zM12 14h2v2h-2zM14 14h2v2h-2zM16 14h2v2h-2zM18 14h2v2h-2zM20 14h2v2h-2zM4 16h2v2h-2zM6 16h2v2h-2zM8 16h2v2h-2zM10 16h2v2h-2zM12 16h2v2h-2zM14 16h2v2h-2zM16 16h2v2h-2zM18 16h2v2h-2zM4 18h2v2h-2zM6 18h2v2h-2zM10 18h2v2h-2zM16 18h2v2h-2zM18 18h2v2h-2zM4 20h2v2h-2zM6 20h2v2h-2zM10 20h2v2h-2zM16 20h2v2h-2zM18 20h2v2h-2z\"/></svg></span><span class=\"r-agent-chip-name\" data-part=\"agent-chip-name\">研究助手</span></button><button class=\"r-agent-chip\" data-part=\"agent-chip\" aria-pressed=\"false\" title=\"按月核对总账与银行流水，列出差异。\"><span class=\"r-avatar\" data-part=\"avatar\" data-kind=\"preset\" data-preset=\"owl\" data-size=\"24\" style=\"background:var(--cb-avatar-owl-ground)\" aria-hidden=\"true\"><svg width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" shape-rendering=\"crispEdges\" aria-hidden=\"true\"><path style=\"fill:var(--cb-avatar-owl)\" d=\"M2 2h2v2h-2zM20 2h2v2h-2zM2 4h2v2h-2zM4 4h2v2h-2zM6 4h2v2h-2zM8 4h2v2h-2zM10 4h2v2h-2zM12 4h2v2h-2zM14 4h2v2h-2zM16 4h2v2h-2zM18 4h2v2h-2zM20 4h2v2h-2zM2 6h2v2h-2zM10 6h2v2h-2zM12 6h2v2h-2zM20 6h2v2h-2zM2 8h2v2h-2zM10 8h2v2h-2zM12 8h2v2h-2zM20 8h2v2h-2zM2 10h2v2h-2zM20 10h2v2h-2zM2 12h2v2h-2zM4 12h2v2h-2zM6 12h2v2h-2zM8 12h2v2h-2zM14 12h2v2h-2zM16 12h2v2h-2zM18 12h2v2h-2zM20 12h2v2h-2zM2 14h2v2h-2zM20 14h2v2h-2zM2 16h2v2h-2zM20 16h2v2h-2zM4 18h2v2h-2zM18 18h2v2h-2zM6 20h2v2h-2zM8 20h2v2h-2zM10 20h2v2h-2zM12 20h2v2h-2zM14 20h2v2h-2zM16 20h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-owl-eye)\" d=\"M4 6h2v2h-2zM6 6h2v2h-2zM8 6h2v2h-2zM14 6h2v2h-2zM16 6h2v2h-2zM18 6h2v2h-2zM4 8h2v2h-2zM8 8h2v2h-2zM14 8h2v2h-2zM18 8h2v2h-2zM4 10h2v2h-2zM6 10h2v2h-2zM8 10h2v2h-2zM14 10h2v2h-2zM16 10h2v2h-2zM18 10h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-black)\" d=\"M6 8h2v2h-2zM16 8h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-beak)\" d=\"M10 10h2v2h-2zM12 10h2v2h-2zM10 12h2v2h-2zM12 12h2v2h-2zM6 22h2v2h-2zM16 22h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-owl-belly)\" d=\"M4 14h2v2h-2zM6 14h2v2h-2zM8 14h2v2h-2zM10 14h2v2h-2zM12 14h2v2h-2zM14 14h2v2h-2zM16 14h2v2h-2zM18 14h2v2h-2zM4 16h2v2h-2zM6 16h2v2h-2zM8 16h2v2h-2zM10 16h2v2h-2zM12 16h2v2h-2zM14 16h2v2h-2zM16 16h2v2h-2zM18 16h2v2h-2zM6 18h2v2h-2zM8 18h2v2h-2zM10 18h2v2h-2zM12 18h2v2h-2zM14 18h2v2h-2zM16 18h2v2h-2z\"/></svg></span><span class=\"r-agent-chip-name\" data-part=\"agent-chip-name\">财务对账</span></button><button class=\"r-agent-chip\" data-part=\"agent-chip\" aria-pressed=\"false\" title=\"审合同条款，标出风险和要改的地方。\"><span class=\"r-avatar\" data-part=\"avatar\" data-kind=\"preset\" data-preset=\"elephant\" data-size=\"24\" style=\"background:var(--cb-avatar-elephant-ground)\" aria-hidden=\"true\"><svg width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" shape-rendering=\"crispEdges\" aria-hidden=\"true\"><path style=\"fill:var(--cb-avatar-elephant)\" d=\"M8 4h2v2h-2zM10 4h2v2h-2zM12 4h2v2h-2zM14 4h2v2h-2zM16 4h2v2h-2zM6 6h2v2h-2zM8 6h2v2h-2zM10 6h2v2h-2zM12 6h2v2h-2zM14 6h2v2h-2zM16 6h2v2h-2zM18 6h2v2h-2zM20 6h2v2h-2zM4 8h2v2h-2zM6 8h2v2h-2zM8 8h2v2h-2zM10 8h2v2h-2zM12 8h2v2h-2zM16 8h2v2h-2zM18 8h2v2h-2zM20 8h2v2h-2zM22 8h2v2h-2zM2 10h2v2h-2zM4 10h2v2h-2zM6 10h2v2h-2zM8 10h2v2h-2zM10 10h2v2h-2zM12 10h2v2h-2zM16 10h2v2h-2zM20 10h2v2h-2zM22 10h2v2h-2zM2 12h2v2h-2zM4 12h2v2h-2zM6 12h2v2h-2zM8 12h2v2h-2zM10 12h2v2h-2zM12 12h2v2h-2zM16 12h2v2h-2zM18 12h2v2h-2zM20 12h2v2h-2zM22 12h2v2h-2zM2 14h2v2h-2zM4 14h2v2h-2zM6 14h2v2h-2zM8 14h2v2h-2zM10 14h2v2h-2zM12 14h2v2h-2zM14 14h2v2h-2zM16 14h2v2h-2zM18 14h2v2h-2zM22 14h2v2h-2zM2 16h2v2h-2zM4 16h2v2h-2zM6 16h2v2h-2zM8 16h2v2h-2zM10 16h2v2h-2zM12 16h2v2h-2zM14 16h2v2h-2zM16 16h2v2h-2zM18 16h2v2h-2zM22 16h2v2h-2zM2 18h2v2h-2zM4 18h2v2h-2zM8 18h2v2h-2zM10 18h2v2h-2zM14 18h2v2h-2zM16 18h2v2h-2zM22 18h2v2h-2zM2 20h2v2h-2zM4 20h2v2h-2zM8 20h2v2h-2zM10 20h2v2h-2zM14 20h2v2h-2zM16 20h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-elephant-ear)\" d=\"M14 8h2v2h-2zM14 10h2v2h-2zM14 12h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-black)\" d=\"M18 10h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-white)\" d=\"M20 14h2v2h-2z\"/></svg></span><span class=\"r-agent-chip-name\" data-part=\"agent-chip-name\">合同审阅</span></button><button class=\"r-agent-chip\" data-part=\"agent-chip\" aria-pressed=\"false\" title=\"汇总一周的进展，写成周报。\"><span class=\"r-avatar\" data-part=\"avatar\" data-kind=\"preset\" data-preset=\"rabbit\" data-size=\"24\" style=\"background:var(--cb-avatar-rabbit-ground)\" aria-hidden=\"true\"><svg width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" shape-rendering=\"crispEdges\" aria-hidden=\"true\"><path style=\"fill:var(--cb-avatar-rabbit)\" d=\"M4 0h2v2h-2zM6 0h2v2h-2zM16 0h2v2h-2zM18 0h2v2h-2zM4 2h2v2h-2zM18 2h2v2h-2zM4 4h2v2h-2zM18 4h2v2h-2zM4 6h2v2h-2zM18 6h2v2h-2zM4 8h2v2h-2zM6 8h2v2h-2zM8 8h2v2h-2zM10 8h2v2h-2zM12 8h2v2h-2zM14 8h2v2h-2zM16 8h2v2h-2zM18 8h2v2h-2zM2 10h2v2h-2zM4 10h2v2h-2zM6 10h2v2h-2zM8 10h2v2h-2zM10 10h2v2h-2zM12 10h2v2h-2zM14 10h2v2h-2zM16 10h2v2h-2zM18 10h2v2h-2zM20 10h2v2h-2zM2 12h2v2h-2zM4 12h2v2h-2zM8 12h2v2h-2zM10 12h2v2h-2zM12 12h2v2h-2zM14 12h2v2h-2zM18 12h2v2h-2zM20 12h2v2h-2zM2 14h2v2h-2zM4 14h2v2h-2zM6 14h2v2h-2zM8 14h2v2h-2zM10 14h2v2h-2zM12 14h2v2h-2zM14 14h2v2h-2zM16 14h2v2h-2zM18 14h2v2h-2zM20 14h2v2h-2zM2 16h2v2h-2zM4 16h2v2h-2zM6 16h2v2h-2zM8 16h2v2h-2zM14 16h2v2h-2zM16 16h2v2h-2zM18 16h2v2h-2zM20 16h2v2h-2zM4 18h2v2h-2zM6 18h2v2h-2zM16 18h2v2h-2zM18 18h2v2h-2zM6 20h2v2h-2zM8 20h2v2h-2zM10 20h2v2h-2zM12 20h2v2h-2zM14 20h2v2h-2zM16 20h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-rabbit-pink)\" d=\"M6 2h2v2h-2zM16 2h2v2h-2zM6 4h2v2h-2zM16 4h2v2h-2zM6 6h2v2h-2zM16 6h2v2h-2zM10 16h2v2h-2zM12 16h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-black)\" d=\"M6 12h2v2h-2zM16 12h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-white)\" d=\"M8 18h2v2h-2zM10 18h2v2h-2zM12 18h2v2h-2zM14 18h2v2h-2z\"/></svg></span><span class=\"r-agent-chip-name\" data-part=\"agent-chip-name\">周报整理</span></button><button class=\"r-agent-chip\" data-part=\"agent-chip\" aria-pressed=\"false\" title=\"回答工单里的常见问题。\"><span class=\"r-avatar\" data-part=\"avatar\" data-kind=\"preset\" data-preset=\"panda\" data-size=\"24\" style=\"background:var(--cb-avatar-panda-ground)\" aria-hidden=\"true\"><svg width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" shape-rendering=\"crispEdges\" aria-hidden=\"true\"><path style=\"fill:var(--cb-avatar-white)\" d=\"M6 4h2v2h-2zM8 4h2v2h-2zM10 4h2v2h-2zM12 4h2v2h-2zM14 4h2v2h-2zM16 4h2v2h-2zM4 6h2v2h-2zM6 6h2v2h-2zM8 6h2v2h-2zM10 6h2v2h-2zM12 6h2v2h-2zM14 6h2v2h-2zM16 6h2v2h-2zM18 6h2v2h-2zM0 8h2v2h-2zM2 8h2v2h-2zM4 8h2v2h-2zM6 8h2v2h-2zM8 8h2v2h-2zM10 8h2v2h-2zM12 8h2v2h-2zM14 8h2v2h-2zM16 8h2v2h-2zM18 8h2v2h-2zM20 8h2v2h-2zM22 8h2v2h-2zM0 10h2v2h-2zM2 10h2v2h-2zM8 10h2v2h-2zM10 10h2v2h-2zM12 10h2v2h-2zM14 10h2v2h-2zM20 10h2v2h-2zM22 10h2v2h-2zM0 12h2v2h-2zM6 12h2v2h-2zM8 12h2v2h-2zM10 12h2v2h-2zM12 12h2v2h-2zM14 12h2v2h-2zM16 12h2v2h-2zM22 12h2v2h-2zM0 14h2v2h-2zM2 14h2v2h-2zM4 14h2v2h-2zM6 14h2v2h-2zM8 14h2v2h-2zM10 14h2v2h-2zM12 14h2v2h-2zM14 14h2v2h-2zM16 14h2v2h-2zM18 14h2v2h-2zM20 14h2v2h-2zM22 14h2v2h-2zM2 16h2v2h-2zM4 16h2v2h-2zM6 16h2v2h-2zM8 16h2v2h-2zM14 16h2v2h-2zM16 16h2v2h-2zM18 16h2v2h-2zM20 16h2v2h-2zM4 18h2v2h-2zM6 18h2v2h-2zM8 18h2v2h-2zM10 18h2v2h-2zM12 18h2v2h-2zM14 18h2v2h-2zM16 18h2v2h-2zM18 18h2v2h-2zM6 20h2v2h-2zM8 20h2v2h-2zM10 20h2v2h-2zM12 20h2v2h-2zM14 20h2v2h-2zM16 20h2v2h-2z\"/><path style=\"fill:var(--cb-avatar-black)\" d=\"M2 2h2v2h-2zM4 2h2v2h-2zM6 2h2v2h-2zM16 2h2v2h-2zM18 2h2v2h-2zM20 2h2v2h-2zM2 4h2v2h-2zM4 4h2v2h-2zM18 4h2v2h-2zM20 4h2v2h-2zM2 6h2v2h-2zM20 6h2v2h-2zM4 10h2v2h-2zM6 10h2v2h-2zM16 10h2v2h-2zM18 10h2v2h-2zM2 12h2v2h-2zM4 12h2v2h-2zM18 12h2v2h-2zM20 12h2v2h-2zM10 16h2v2h-2zM12 16h2v2h-2z\"/></svg></span><span class=\"r-agent-chip-name\" data-part=\"agent-chip-name\">客服助手</span></button><button class=\"r-agent-chip\" data-part=\"agent-more\">更多 +3</button></div>"};

  const spin = (size = 12) => `<span class="r-spin" role="img" aria-label="进行中">${icon("spinner", size)}</span>`;
  const chev = (open) => icon(open ? "chevron-down" : "chevron-right", 12);
  const failWord = '<span class="r-fail-word">失败</span>';
  // A call that returned an error (§2.4, §6.16.9): the error dot, never the word.
  const errorDot = (label = "调用返回了错误") =>
    `<span class="r-error-dot" data-part="error-dot" role="img" aria-label="${label}" title="${label}"></span>`;
  const QUICK_LABEL = "常用任务";
  const iconBtn = (name, label, o = {}) =>
    `<button class="r-icon-btn"${o.step ? ` data-step="${o.step}"` : ""}${o.pressed ? ' aria-pressed="true"' : ""}${state(o.state)} aria-label="${esc(label)}">${icon(name, o.size || 16)}</button>`;
  const btn = (label, variant = "default", o = {}) =>
    `<button class="r-btn" data-variant="${variant}"${o.step ? ` data-step="${o.step}"` : ""}${state(o.state)}>${o.icon ? icon(o.icon, 14) : ""}${esc(label)}</button>`;

  /** "长文件名.xlsx" -> "前段…后段.xlsx": middle truncation that keeps the extension. */
  function midTrunc(name, max = 30) {
    const chars = [...name];
    if (chars.length <= max) return name;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot) : "";
    const base = [...(dot > 0 ? name.slice(0, dot) : name)];
    const keep = max - [...ext].length - 1;
    const head = Math.ceil(keep * 0.6);
    const tail = keep - head;
    return `${base.slice(0, head).join("")}…${base.slice(base.length - tail).join("")}${ext}`;
  }
  const typeBadge = (t) => `<span class="r-ftype">${esc(t)}</span>`;
  const modelLabel = (provider, id) =>
    C.models.find((g) => g.provider === provider)?.models.find((m) => m.id === id)?.label ?? id;

  // ── Markdown (the subset the fixtures use; text is escaped, links only http(s)) ──

  function inline(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, '<code class="r-code">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a class="r-link" href="$2">$1</a>');
  }
  function markdown(src) {
    const lines = src.split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        i++;
        continue;
      }
      const h = /^(#{1,3}) (.*)$/.exec(line);
      if (h) {
        out.push(`<h${h[1].length + 1} class="r-md-h">${inline(h[2])}</h${h[1].length + 1}>`);
        i++;
        continue;
      }
      if (line.startsWith("|")) {
        const rows = [];
        while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
        const cells = (r) => r.slice(1, -1).split("|").map((c) => c.trim());
        const align = cells(rows[1]).map((c) => (c.endsWith(":") ? ' class="r-num"' : ""));
        const head = cells(rows[0]).map((c, j) => `<th${align[j]}>${inline(c)}</th>`).join("");
        const body = rows
          .slice(2)
          .map((r) => `<tr>${cells(r).map((c, j) => `<td${align[j]}>${inline(c)}</td>`).join("")}</tr>`)
          .join("");
        out.push(`<table class="r-md-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
        continue;
      }
      const list = /^(- |\d+\. )/.exec(line);
      if (list) {
        const ordered = list[1] !== "- ";
        const items = [];
        while (i < lines.length && /^(- |\d+\. )/.test(lines[i])) {
          items.push(`<li>${inline(lines[i].replace(/^(- |\d+\. )/, ""))}</li>`);
          i++;
        }
        out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
        continue;
      }
      const para = [];
      while (i < lines.length && lines[i].trim() !== "" && !/^(#|\||- |\d+\. )/.test(lines[i])) {
        para.push(lines[i++]);
      }
      out.push(`<p>${inline(para.join(" "))}</p>`);
    }
    return out.join("");
  }

  // ── Tool rows and groups ───────────────────────────────────────────────

  /** "**name [tool]** preview · extra" (design spec §6.16.9: the Claude Code look). */
  function toolLabel(t, summary = false) {
    const shown = t.kind === "question" ? "已提问" : t.tool ? `${t.name} [${t.tool}]` : t.name;
    const name = summary ? `<b>${esc(shown)}</b>` : `<b class="r-em">${esc(shown)}</b>`;
    const preview = t.kind === "command" && t.description ? t.description : t.keyArg;
    // a guessed key argument (a Write whose content came before its path) carries the muted prefix
    const guess = t.keyArgGuess && t.keyArg ? `<span class="r-muted">推测：</span>` : "";
    const key = preview ? (summary ? ` <span class="r-faint">${guess}${esc(preview)}</span>` : ` ${guess}${esc(preview)}`) : "";
    const extra =
      t.kind === "edit" && t.added !== undefined
        ? ` <span class="r-faint">· +${t.added} −${t.removed}</span>`
        : t.extra
          ? ` <span class="r-faint">· ${esc(t.extra)}</span>`
          : "";
    const fail = t.status === "failed" ? ` ${errorDot()}<span class="r-muted"> · ${esc(t.error)}</span>` : "";
    return `<span class="r-tlabel"${t.tooltip ? ` title="${esc(t.tooltip)}"` : ""}>${name}${key}${extra}${fail}</span>${toolMeta(t)}`;
  }

  const CROSSING = { directory: "目录", host: "主机", "outside-sandbox": "在沙箱外运行", sensitive: "敏感命令" };

  /** The row's meta (§6.16.9): the status words after the label, never shrunk or cut. */
  function toolMeta(t) {
    if (t.status !== "done" && t.status !== "failed") return "";
    // a non-zero exit is named in fail; a zero one only in the detail (§6.16.9)
    const exit =
      t.exitCode !== undefined && t.exitCode !== 0
        ? `<span class="r-fail-word" data-part="exit-code"> · 退出码 ${t.exitCode}</span>`
        : "";
    const words = [
      ...(t.outsideSandbox ? ["在沙箱外运行"] : []),
      ...(t.autoGranted ? [`已自动批准：${CROSSING[t.autoGranted]}`] : []),
      ...(t.approvedBy ? [t.approvedBy === "auto" ? "已自动批准" : "审查模型已批准"] : []),
    ];
    return words.length || exit
      ? `<span class="r-tmeta r-muted">${exit}${words.map((w) => ` · ${esc(w)}`).join("")}</span>`
      : "";
  }

  function toolDetail(t, o = {}) {
    // An ended question's detail is its answers (§6.16.9): question muted, answer ink, none faint.
    if (t.answers) {
      const none = t.answers.outcome === "skipped" ? "已跳过" : "未回答";
      const items = t.answers.pairs
        .map(
          (p) =>
            `<div class="r-tanswer" data-part="tool-answer"><span class="r-tquestion" data-part="tool-question">${esc(p.question)}</span>${
              p.answer !== null
                ? `<span class="r-tanswer-text" data-part="tool-answer-text">${esc(p.answer)}</span>`
                : `<span class="r-tanswer-none" data-part="tool-answer-none">${none}</span>`
            }</div>`,
        )
        .join("");
      return `<div class="r-tdetail"${o.flush ? " data-flush" : ""}><div class="r-tanswers" data-part="tool-answers">${items}</div></div>`;
    }
    const parts = [];
    const io = (label, body) =>
      `<div class="r-tio"><span class="r-tio-l">${label}</span><div class="r-tio-b">${body}</div></div>`;
    let input = "";
    if (t.command) input = `<div class="r-tcmd"><span class="r-faint">$</span> ${esc(t.command)}</div>`;
    else if (t.input) {
      input = `<div class="r-kv">${t.input.map(([k, v]) => `<span class="r-kv-k">${esc(k)}</span><span class="r-kv-v">${esc(v)}</span>`).join("")}</div>`;
    }
    if (input) parts.push(io("输入", input));
    if (t.output) {
      const foot = [];
      if (t.exitCode !== undefined) foot.push(`<span data-part="tool-exit">退出码 ${t.exitCode}</span>`);
      if (t.outputBytes) {
        foot.push(`<span>输出 ${Math.round(t.outputBytes / 1024)} KB，已显示前 4 KB</span>`);
        foot.push(`<button class="r-linkbtn">${esc(K.viewAll)}</button>`);
      } else if (t.durationMs !== undefined) {
        foot.push(`<span>${(t.durationMs / 1000).toFixed(1)} 秒</span>`);
        foot.push(`<button class="r-linkbtn">${esc(K.copyOutput)}</button>`);
      }
      const thumbs = t.images
        ? `<div class="r-timages">${t.images.map((n) => `<button class="r-tthumb" aria-label="${esc(n)}" title="${esc(n)}"></button>`).join("")}</div>`
        : "";
      parts.push(
        io(
          "输出",
          `<pre class="r-tout">${esc(t.output)}</pre>${thumbs}${foot.length ? `<div class="r-tfoot">${foot.join("")}</div>` : ""}`,
        ),
      );
    }
    return `<div class="r-tdetail"${o.flush ? " data-flush" : ""}>${parts.join("")}</div>`;
  }

  const WAITING = { input: "等待你回答", approval: "等待你批准", connect: "等待你连接" };

  // The stream mark (§6.16.9): three accent dots pulsing in turn, decorative (the word says it).
  const streamMark = () =>
    '<span class="r-stream-mark" data-part="stream-mark" aria-hidden="true"><span class="r-stream-dot" data-part="stream-dot"></span><span class="r-stream-dot" data-part="stream-dot"></span><span class="r-stream-dot" data-part="stream-dot"></span></span>';

  /** "Writing · 86 lines · 2.7 KB" (§6.16.9; formatBytes as the design package rounds it). */
  function streamProgress(p) {
    const bytes = (n) => {
      if (n < 1024) return `${n} B`;
      const v = Math.round((n / 1024) * 10) / 10;
      return `${Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)} KB`;
    };
    const parts = [p.generic ? "生成参数中" : "生成中"];
    if (p.lines !== undefined && !p.generic) parts.push(`${p.lines.toLocaleString("en-US")} 行`);
    parts.push(bytes(p.bytes));
    return parts.join(" · ");
  }

  /** The result table (§6.16.9): a done connector / tool call whose output is one small object. */
  function toolFacts(t) {
    if (t.status !== "done" || (t.kind !== "connector" && t.kind !== "tool") || typeof t.output !== "string") return "";
    let obj;
    try {
      obj = JSON.parse(t.output.trim());
    } catch {
      return "";
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return "";
    const entries = Object.entries(obj);
    if (entries.length < 1 || entries.length > 6 || entries.some(([, v]) => v !== null && typeof v === "object")) return "";
    const rows = entries
      .map(([k, v]) => {
        const text = String(v);
        const cell = typeof v === "string" && /^https?:\/\/\S+$/i.test(v) ? `<a href="${esc(v)}">${esc(text)}</a>` : esc(text);
        return `<div class="r-fact"><dt>${esc(k)}</dt><dd title="${esc(text)}">${cell}</dd></div>`;
      })
      .join("");
    return `<dl class="r-facts" data-part="tool-result-facts">${rows}</dl>`;
  }

  // The disclosure and the background task link are independently operable siblings.
  function linkedCommand(inBox) {
    const task = {
      kind: "command",
      name: "Bash",
      description: "启动开发服务器",
      extra: "后台运行",
      status: "done",
    };
    const arrow = inBox ? `<span class="r-tend">${chev(false)}</span>` : chev(false);
    const toggle = `<button type="button" class="r-tool-toggle" aria-expanded="false">${toolLabel(task)}${arrow}</button>`;
    const link = '<button type="button" class="r-linkbtn r-tlink">查看「启动开发服务器」的输出</button>';
    const line = `<div class="${inBox ? "r-trow" : "r-tline"}">${toggle}${link}</div>`;
    return col(inBox ? `<div class="r-tbox">${line}</div>` : line);
  }

  function toolRow(t, o = {}) {
    const expandable = Boolean(t.input || t.output || t.command || t.diff || t.answers);
    if (t.status === "streaming") {
      // Input still being written: the mark, an ink label, the progress where the timer stands.
      const end = `<span class="r-tend"><span class="r-stream-progress" data-part="stream-progress">${esc(streamProgress(t.progress))}</span>${expandable ? chev(o.open) : ""}</span>`;
      return `<div class="r-trow" data-running aria-busy="true"${expandable ? ` role="button" aria-expanded="${Boolean(o.open)}"` : ""}>${streamMark()}${toolLabel(t)}${end}</div>`;
    }
    // A call waiting for a person: no spinner, no timer, the waiting word in accent (§6.16.9).
    const waiting = t.status === "running" && t.waiting;
    const lead = t.status === "running" && !waiting ? spin(16) : "";
    const end = waiting
      ? `<span class="r-tend r-accent">${esc(WAITING[t.waiting])}</span>`
      : t.status === "running"
        ? `<span class="r-tend r-faint">${esc(t.elapsed)}</span>`
        : expandable
          ? `<span class="r-tend">${chev(o.open)}</span>`
          : "";
    const st = o.hover ? "hover" : o.focus ? "focus" : "";
    const row = `<div class="r-trow"${t.status === "running" ? ' data-running' : ""}${state(st)}${expandable ? ` role="button" aria-expanded="${Boolean(o.open)}"` : ""}>${lead}${toolLabel(t)}${end}</div>`;
    return row + toolFacts(t) + (o.open ? toolDetail(t) : "");
  }

  const KIND_GROUP = { command: "command", connector: "tool", tool: "tool", search: "tool", meta: "tool", question: "tool", read: "read", edit: "edit" };

  /** The group header: counts by kind with their verbs; one object is named. */
  function groupSummary(rows) {
    const running = rows.find((r) => r.status === "running");
    if (running) {
      // the running verb counts the group's calls of the running call's kind (§7)
      const g = KIND_GROUP[running.kind];
      const n = rows.filter((r) => KIND_GROUP[r.kind] === g).length;
      const what = { command: `正在运行 ${n} 个命令`, tool: `正在使用 ${n} 个工具`, read: `正在读取 ${n} 个文件`, edit: `正在修改 ${n} 个文件` }[g];
      const done = rows.filter((r) => r.status !== "running").length;
      return `${spin(16)}<span class="r-tlabel">${what}<span class="r-faint"> · 已完成 ${done} 个</span></span>`;
    }
    const by = { command: [], tool: [], read: [], edit: [] };
    for (const r of rows) by[KIND_GROUP[r.kind]].push(r);
    const parts = [];
    if (by.command.length) parts.push(`已运行 ${by.command.length} 个命令`);
    if (by.tool.length) parts.push(`已使用 ${by.tool.length} 个工具`);
    if (by.read.length === 1) parts.push(`已读取 <span class="r-em">${esc(by.read[0].keyArg)}</span>`);
    else if (by.read.length) parts.push(`已读取 ${by.read.length} 个文件`);
    if (by.edit.length === 1) parts.push(`已修改 <span class="r-em">${esc(by.edit[0].keyArg)}</span>`);
    else if (by.edit.length) parts.push(`已修改 ${by.edit.length} 个文件`);
    const failed = rows.filter((r) => r.status === "failed").length;
    const fail = failed
      ? ` <span class="r-tool-errors" data-part="tool-errors">${errorDot(`${failed} 个调用返回了错误`)}<span aria-hidden="true">${failed}</span></span>`
      : "";
    const added = by.edit.reduce((n, r) => n + (r.added || 0), 0);
    const removed = by.edit.reduce((n, r) => n + (r.removed || 0), 0);
    const diff = by.edit.length ? `<span class="r-faint"> · +${added} −${removed}</span>` : "";
    return `<span class="r-tlabel">${parts.join("，")}${fail}${diff}</span>`;
  }

  function toolGroup(rows, o = {}) {
    if (rows.length === 1 && !o.forceGroup) {
      // A single call: one gray line, no box.
      return `<div class="r-tline" role="button" aria-expanded="${Boolean(o.open)}">${toolLabel(rows[0], Boolean(toolFacts(rows[0])))}${chev(o.open)}</div>${toolFacts(rows[0])}${o.open ? `<div class="r-tbox">${rows[0].diff ? diffBlock(rows[0]) : toolDetail(rows[0])}</div>` : ""}`;
    }
    const running = rows.some((r) => r.status === "running");
    const open = running || o.open;
    const head = `<div class="r-tline"${running ? "" : ` role="button" aria-expanded="${Boolean(open)}"`}>${groupSummary(rows)}${running ? "" : chev(open)}</div>`;
    if (!open) return head;
    const body = rows.map((r) => toolRow(r, { open: (o.openRows || []).includes(r.id) })).join("");
    return `${head}<div class="r-tbox">${body}</div>`;
  }

  function diffBlock(t, o = {}) {
    const lines = t.diff.map((l) => {
      const n = l.kind === "del" ? l.old : l.new;
      const sign = l.kind === "add" ? "+" : l.kind === "del" ? "−" : " ";
      return `<div class="r-dl"${l.kind === "ctx" ? "" : ` data-kind="${l.kind}"`}><span class="r-ln">${n ?? ""}</span><span class="r-sign">${sign}</span><span class="r-dtext">${esc(l.text)}</span></div>`;
    });
    // The shown count is computed from the drawn lines, as the product does (§7.1 amendment).
    const cut = o.truncated
      ? `<div class="r-dcut">差异过长，已截断 · 显示前 ${t.diff.length.toLocaleString("en-US")} / 10,000 行 · <button class="r-linkbtn">${esc(K.viewAll)}</button></div>`
      : "";
    return `<div class="r-diff">${lines.join("")}${cut}</div>`;
  }

  /**
   * The live diff block (§6.16.10 Live): a viewport that follows the tail, the caret on the last
   * line receiving text, the pending line (base lines not reached yet), the earlier line (long
   * text keeps its last lines) and the footer of the writing and edit forms.
   */
  function liveDiff(l) {
    const caret = '<span class="r-dcaret" data-part="diff-caret" aria-hidden="true"></span>';
    const collapsed = (part, text) =>
      `<div class="r-dl r-dcollapsed" data-part="${part}"><span class="r-ln"></span><span class="r-sign"></span><span class="r-dtext">${esc(text)}</span></div>`;
    const rows = l.lines.map((x, i) => {
      const sign = l.signs === false ? " " : x.kind === "add" ? "+" : x.kind === "del" ? "−" : " ";
      const n = l.gutter === "pending" ? "" : x.kind === "del" ? x.old : x.new;
      const last = i === l.lines.length - 1;
      return `<div class="r-dl"${x.kind === "ctx" ? "" : ` data-kind="${x.kind}"`}><span class="r-ln">${n ?? ""}</span><span class="r-sign">${sign}</span><span class="r-dtext">${esc(x.text)}</span>${last ? caret : ""}</div>`;
    });
    const earlier = l.earlier ? collapsed("diff-earlier", `前面 ${l.earlier.toLocaleString("en-US")} 行`) : "";
    const pending = l.pending ? collapsed("diff-pending", `后面 ${l.pending.toLocaleString("en-US")} 行待对齐`) : "";
    const foot = l.foot ? `<div class="r-dfoot" data-part="diff-foot">${esc(l.foot)}</div>` : "";
    return `<div class="r-diff" data-live data-part="diff">${earlier}${rows.join("")}${pending}</div>${foot}`;
  }

  // ── Prose, thinking, bubbles, dividers ─────────────────────────────────

  const prose = (html) => `<div class="r-prose">${html}</div>`;

  function proseBlock(o) {
    if (o.state === "reply-actions") {
      const R = F.PROSE_FIXTURE.reply;
      return `<div class="r-reply">${prose(`<p>${esc(R.markdown)}</p>`)}<div class="r-reply-actions" data-part="reply-actions">${iconBtn("copy", "复制", { step: "dense", size: 14 })}<time class="r-reply-time" data-part="reply-time">${esc(R.time)}</time></div></div>`;
    }
    if (o.state === "streaming")
      return prose(`<p>${esc(F.PROSE_FIXTURE.streaming)}<span class="r-cursor" aria-hidden="true"></span></p>`);
    if (o.state === "file-chip") {
      const known = new Set([...FI.outputs, ...FI.many].map((f) => f.name));
      let html = inline(F.PROSE_FIXTURE.withPaths);
      for (const p of FI.paths) {
        if (!known.has(p.split("/").pop())) continue;
        html = html.replace(esc(p), `<a class="r-pathchip" href="#">${esc(p)}</a>`);
      }
      return prose(`<p>${html}</p>`);
    }
    return prose(markdown(F.PROSE_FIXTURE.markdown));
  }

  function thinking(o) {
    const PR = F.PROSE_FIXTURE;
    // live (§6.16.5): no spinner; the text's last three lines as rendered Markdown, the top fading
    if (o.state === "live")
      return `<div class="r-tline"><span class="r-tlabel">正在思考<span class="r-faint"> · 6 秒</span></span></div><div class="r-think-tail" data-part="thinking-tail">${markdown(PR.thinkingLive)}<span class="r-cursor" aria-hidden="true"></span></div>`;
    const open = o.state === "expanded" || o.state === "in-rail";
    const head = `<div class="r-tline" role="button" aria-expanded="${open}"><span class="r-tlabel">思考了 ${PR.thinkingSeconds} 秒</span>${chev(open)}</div>`;
    const rail = o.state === "in-rail" ? ' data-in-rail="true"' : "";
    return open ? `${head}<div class="r-think"${rail}>${esc(PR.thinking)}</div>` : head;
  }

  function attachmentChip(a) {
    if (a.kind === "image") return `<span class="r-thumb" role="img" aria-label="${esc(a.name)}"></span>`;
    return `<span class="r-achip">${typeBadge(a.type)}<span class="r-ellipsis">${esc(midTrunc(a.name, 22))}</span><span class="r-muted">${esc(a.size)}</span></span>`;
  }

  /** A person in a line (spec §6.50, size 16): the circle with the initial, then the name. */
  const personName = (name) =>
    `<span class="r-person-name" data-part="person-name" data-size="16"><span class="r-avatar" data-part="avatar" data-kind="initial" data-shape="circle" data-size="16" aria-hidden="true">${esc([...name][0].toUpperCase())}</span><span class="r-person-name-text" data-part="person-name-text" title="${esc(name)}">${esc(name)}</span></span>`;

  /** A referenced conversation's chip (§6.16.6, §6.16.21): the chats icon, then the title. */
  function convChip(r, o = {}) {
    const title = r.title || "未命名会话";
    const remove = o.remove ? `<button class="r-icon-btn" data-step="dense" aria-label="移除 ${esc(title)}">${icon("x", 12)}</button>` : "";
    const error = o.error ? `<span class="r-fail-word" role="alert">${esc(o.error)}</span>` : "";
    const tag = o.link ? "a" : "span";
    const href = o.link ? ` href="${esc(r.href)}" aria-label="打开会话 ${esc(title)}"` : "";
    return `<${tag} class="r-achip r-convchip" data-kind="conversation"${o.error ? " data-rejected" : ""}${o.wrap ? " data-wrap" : ""}${href}><span class="r-convchip-icon">${icon("chats", 14)}</span><span class="r-convchip-title">${esc(title)}</span>${error}${remove}</${tag}>`;
  }

  function userBubble(o) {
    const R = F.CONVERSATION_REF_FIXTURE;
    if (o.state === "conversation" || o.state === "compact-conversation") {
      // at-conversation spec §3: link chips above the bubble; compact: own line, the title wraps
      const compact = o.state === "compact-conversation";
      const refs = compact ? [R.long] : R.refs;
      const atts = `<div class="r-uatts" data-conv>${refs.map((r) => convChip(r, { link: true, wrap: compact })).join("")}</div>`;
      return `<div class="r-ucol">${atts}<div class="r-bubble">${esc(R.message)}</div></div>`;
    }
    const withAtts = o.state === "attachments";
    const atts = withAtts
      ? `<div class="r-uatts"><div class="r-row-tight">${attachmentChip(FI.attachments[0])}${attachmentChip(FI.attachments[0])}</div>${attachmentChip(FI.attachments[1])}</div>`
      : "";
    if (o.state === "skill") {
      const S = F.SKILL_FIXTURE;
      const chip = `<span class="r-bubble-skill">${esc(S.chip.label)}</span>`;
      const details = `<div class="r-bubble-details"><div class="r-tline" role="button" aria-expanded="false"><span class="r-tlabel">${esc(S.bubble.details)}</span>${chev(false)}</div></div>`;
      return `<div class="r-ucol"><div class="r-bubble">${chip}${esc(S.bubble.arguments)}</div>${details}</div>`;
    }
    if (o.state === "author") {
      // spec §6.16.6: the name above (showName), the 40 circle after the bubble (as tall as a one-line bubble), top-aligned
      const A = F.PERSON_FIXTURE;
      const circle = `<span class="r-avatar" data-part="avatar" data-kind="initial" data-shape="circle" data-size="40" aria-hidden="true">${esc([...A.name][0].toUpperCase())}</span>`;
      return `<div class="r-ucol"><div class="r-bubble-author-name" data-part="bubble-author-name">${esc(A.name)}</div><div class="r-bubble-row" data-part="bubble-row"><div class="r-bubble">${esc(C.user.text)}</div>${circle}</div></div>`;
    }
    if (o.state === "sender") {
      const AD = F.AGENT_MAP_FIXTURE.detail;
      return `<div class="r-ucol"><div class="r-bubble-sender">来自 ${esc(AD.spawnedBy.label)}</div><div class="r-bubble">${esc(AD.message)}</div></div>`;
    }
    if (o.state === "long" || o.state === "expanded") {
      // AC4: clamped at layout.bubble-clamp with the last line fading, 展开 / 收起 under it
      const open = o.state === "expanded";
      const body = `<div class="r-bubble-body" id="long-msg" data-expanded="${open}">${esc(F.LONG_MESSAGE_FIXTURE.text)}</div>`;
      const more = `<button class="r-linkbtn r-bubble-more" data-part="bubble-more" aria-expanded="${open}" aria-controls="long-msg">${open ? "收起" : "展开"}</button>`;
      return `<div class="r-ucol"><div class="r-bubble">${body}</div>${more}</div>`;
    }
    const text = withAtts ? "帮我对一下这几个文件" : C.user.text;
    return `<div class="r-ucol">${atts}<div class="r-bubble">${esc(text)}</div></div>`;
  }

  function divider(o) {
    const rule = '<span class="r-drule"></span>';
    const line = (body, tone) => `<div class="r-divider"${tone ? ` data-tone="${tone}"` : ""} role="status">${rule}<span>${body}</span>${rule}</div>`;
    switch (o.state) {
      case "stopped":
        return line(`已停止 · ${esc(D.stopped.who)} ${esc(D.stopped.at)}`);
      case "failed":
        return line(`运行失败：${esc(D.failed.reason)} · <button class="r-linkbtn" data-tone="fail">${esc(K.retry)}</button>`, "fail");
      case "compacted":
        return line(`较早的对话已压缩 · 节省 ${esc(D.compacted.saved)} · <button class="r-linkbtn" aria-expanded="false">查看摘要</button>`);
      case "compacted-open":
        return `${line(`较早的对话已压缩 · 节省 ${esc(D.compacted.saved)} · <button class="r-linkbtn" aria-expanded="true">收起摘要</button>`)}<div class="r-summary">${esc(D.compacted.summary)}</div>`;
      case "fallback":
        return line(`所选模型 ${esc(D.fallback.from)} 已不可用，本条起改用智能体的模型 ${esc(D.fallback.to)}`);
      case "hook-denied":
        return line(`运行被扩展「${esc(D.hookDenied.extension)}」拦截：${esc(D.hookDenied.reason)}`, "fail");
    }
    return "";
  }

  // ── Human in the loop ──────────────────────────────────────────────────

  const kv = (pairs, cls = "") =>
    `<div class="r-kv${cls}">${pairs.map(([k, v]) => `<span class="r-kv-k">${esc(k)}</span><span class="r-kv-v">${esc(v)}</span>`).join("")}</div>`;
  // The model-visible tool key after the title: the title is unreviewed text, the key is not.
  const toolKey = (k) => `<span class="r-faint r-small r-tkey">${esc(k)}</span>`;

  // The command ask with its in-card details (spec §6.16.11, "Details inside the card"): the
  // reason first, the lead, the facts or the working root above the command, the short hint under
  // the allow button and the notes under the actions; decided, one line with the crossing phrase.
  const midClip = (s, max = 64) => {
    const chars = [...s];
    if (chars.length <= max) return s;
    const keep = max - 1;
    const head = Math.floor(keep * 0.4);
    return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - (keep - head)).join("")}`;
  };
  function commandApproval(o) {
    const X = H.command;
    if (o.state === "command-allowed")
      return `<div class="r-tline">${icon("check", 12)}<span class="r-tlabel">已允许（一次） <span class="r-faint">Bash · ${esc(X.decidedNote)} · ${esc(H.decided.who)}</span><span class="r-faint"> · ${esc(X.at)}</span></span></div>`;
    const scope = o.state === "command-scope";
    const head = `<div class="r-card-head"><span class="r-dot" aria-hidden="true"></span><strong class="r-strong">智能体想运行这条命令，允许吗？</strong><span class="r-muted r-small">Bash</span>${toolKey("Bash")}</div>`;
    const reason = scope
      ? ""
      : `<figure class="r-reason" data-part="reason"><figcaption class="r-muted r-small" data-part="reason-label">智能体的理由</figcaption><blockquote class="r-reason-text" data-part="reason-text">${esc(X.reason)}</blockquote></figure>`;
    const lead = `<div class="r-small" data-part="command-reason">${esc(scope ? X.scopeLead : X.lead)}</div>`;
    const facts = scope
      ? `<dl class="r-approval-facts" data-part="facts">${X.facts
          .map(
            (f) =>
              `<div class="r-approval-fact"><dt class="r-approval-fact-k" data-part="fact-label">${esc(f.label)}</dt>${f.values.map((v) => `<dd class="r-approval-fact-v" data-part="fact-value">${esc(v)}</dd>`).join("")}</div>`,
          )
          .join("")}</dl>`
      : "";
    const root = scope
      ? ""
      : `<div class="r-muted r-small r-root" data-part="working-root">在 <code class="r-root-path" title="${esc(X.workingRoot)}">${esc(midClip(X.workingRoot))}</code> 运行</div>`;
    const cmd = `<figure class="r-codeblock" data-framed="false" data-part="code-block"><pre>${esc(scope ? X.scopeCommand : X.command)}</pre></figure>`;
    // the buttons stay adjacent; the hint is its own line under the whole action row
    const actions = `<div class="r-card-actions">${btn("允许一次", "primary")}${btn("拒绝", "default")}</div>`;
    const hint = `<div class="r-muted r-small" data-part="scope-hint">${esc(scope ? X.scopeHint : X.hint)}</div>`;
    const notes = scope ? "" : `<div class="r-muted r-small" data-part="card-hint">${esc(X.note)}</div>`;
    return `<div class="r-card" data-pending role="group" aria-label="智能体想运行这条命令，允许吗？">${head}${reason}${lead}${facts}${root}${cmd}${actions}${hint}${notes}</div>`;
  }

  // A directory for this conversation (a device with an owner): the lead asks to write there for
  // the conversation, the directory is the read-write fact, the button and hint say so.
  function directoryApproval() {
    const X = H.command;
    const D = X.directory;
    const head = `<div class="r-card-head"><span class="r-dot" aria-hidden="true"></span><strong class="r-strong">智能体想写入这个文件，允许吗？</strong><span class="r-muted r-small">Write</span>${toolKey("Write")}</div>`;
    const lead = `<div class="r-small" data-part="command-reason">${esc(D.lead)}</div>`;
    const facts = `<dl class="r-approval-facts" data-part="facts"><div class="r-approval-fact"><dt class="r-approval-fact-k" data-part="fact-label">${esc(X.facts[0].label)}</dt><dd class="r-approval-fact-v" data-part="fact-value">${esc(D.path)}</dd></div></dl>`;
    const cmd = `<figure class="r-codeblock" data-framed="false" data-part="code-block"><figcaption class="r-codeblock-title">路径</figcaption><pre>${esc(D.file)}</pre></figure>`;
    const actions = `<div class="r-card-actions">${btn(D.allow, "primary")}${btn("拒绝", "default")}</div>`;
    const hint = `<div class="r-muted r-small" data-part="scope-hint">${esc(D.hint)}</div>`;
    return `<div class="r-card" data-pending role="group" aria-label="智能体想写入这个文件，允许吗？">${head}${lead}${facts}${cmd}${actions}${hint}</div>`;
  }

  // The secure input request (§6.16.11): the head names the target, the note, the secret fields,
  // Submit (primary, disabled while a field is empty) and Cancel; decided, one line.
  function secureInput(o) {
    const S = H.secureInput;
    if (o.state === "secure-input-submitted")
      return `<div class="r-tline">${icon("check", 12)}<span class="r-tlabel">已提交 <span class="r-faint">${esc(S.target)} · ${esc(S.at)}</span></span></div>`;
    if (o.state === "secure-input-cancelled")
      return `<div class="r-tline">${icon("x", 12)}<span class="r-tlabel">已取消 <span class="r-faint">${esc(S.target)} · ${esc(S.at)}</span></span></div>`;
    const title = `输入密钥：${S.target}`;
    const head = `<div class="r-card-head"><span class="r-dot" aria-hidden="true"></span><strong class="r-strong">${esc(title)}</strong></div>`;
    const fields = S.fields
      .map(
        (f) =>
          `<div class="r-person-field" data-part="person-field"><label class="r-person-field-label r-small" for="si-${esc(f.path)}" data-part="person-field-label">${esc(f.label)}</label>${f.description ? `<span class="r-muted r-small" data-part="person-field-description">${esc(f.description)}</span>` : ""}<input class="r-input" id="si-${esc(f.path)}" type="password" autocomplete="new-password" aria-label="${esc(f.label)}"></div>`,
      )
      .join("");
    const body = `<div class="r-person" data-part="person-fields"><span class="r-muted r-small" data-part="person-note">值直接保存，智能体看不到。</span>${fields}</div>`;
    const actions = `<div class="r-card-actions"><button class="r-btn" data-variant="primary" disabled>提交</button>${btn("取消", "default")}</div>`;
    return `<div class="r-card" data-pending data-secure-input role="group" aria-label="${esc(title)}">${head}${body}${actions}</div>`;
  }

  function approval(o) {
    if (String(o.state).startsWith("network")) return networkApproval(o);
    if (String(o.state).startsWith("command")) return commandApproval(o);
    if (o.state === "directory-conversation-allowed")
      return `<div class="r-tline">${icon("check", 12)}<span class="r-tlabel">本次会话已允许 <span class="r-faint">Write · ${esc(H.decided.who)}</span><span class="r-faint"> · ${esc(H.command.at)}</span></span></div>`;
    if (o.state === "directory-conversation") return directoryApproval();
    const A = H.approval;
    const W = H.decided;
    if (o.state === "approved")
      return `<div class="r-tline">${icon("check", 12)}<span class="r-tlabel">${esc(W.who)} 批准了 ${esc(W.approved.tool)} <span class="r-faint">${esc(W.approved.toolKey)} · ${esc(W.approved.scope)} · ${esc(W.approved.at)}</span></span></div>`;
    if (o.state === "denied")
      return `<div class="r-tline">${icon("x", 12)}<span class="r-tlabel">${esc(W.who)} 拒绝了 ${esc(W.denied.tool)} <span class="r-faint">${esc(W.denied.toolKey)}</span><span class="r-muted"> · 「${esc(W.denied.reason)}」</span><span class="r-faint"> · ${esc(W.denied.at)}</span></span></div>`;
    if (String(o.state).startsWith("secure-input")) return secureInput(o);
    const scopes = o.state === "pending-once" ? ["once"] : A.scopes;
    const head = `<div class="r-card-head"><span class="r-dot" aria-hidden="true"></span><strong class="r-strong">需要你批准</strong><span class="r-muted r-small">${esc(A.tool)}</span>${toolKey(A.toolKey)}</div>`;
    const summary =
      o.state === "pending-summary" ? `<div class="r-small" data-part="summary">${esc(A.summary)}</div>` : "";
    const args = `<div class="r-args">${kv(A.args, " r-kv-capped")}<button class="r-linkbtn r-small">查看完整输入</button></div>`;
    let actions;
    if (o.state === "deny-reason") {
      actions = `<div class="r-deny"><label class="r-sr" for="deny">拒绝原因</label><input class="r-input" id="deny" data-state="focus" value="${esc(A.denyReason)}" placeholder="拒绝原因（选填，会告诉模型）"><div class="r-card-actions">${btn("拒绝", "danger")}${btn("取消", "ghost")}<span class="r-card-note">原因会写入会话，模型能看到</span></div></div>`;
    } else {
      const LABEL = { once: "批准", session: "本会话内都批准", always: "总是批准" };
      const buttons = scopes.map((s, i) => btn(LABEL[s], i === 0 ? "primary" : "default")).join("");
      actions = `<div class="r-card-actions">${buttons}${btn("拒绝…", "default")}<span class="r-card-note">${esc(A.policy)}</span></div>`;
    }
    return `<div class="r-card" data-pending role="group" aria-label="需要你批准">${head}${summary}${args}${actions}</div>`;
  }

  // The network ask (spec §6.16.11, network ask spec §6.5): hosts, the refused command, the
  // checked hosts, "allow this time" (primary) with its hint, "add to this device's list" with
  // when it applies (alone, as the primary, on a device without per-operation hosts), "deny",
  // and its decided lines.
  const registrable = (h) => h.split(".").slice(-2).join(".");
  const netHost = (h) =>
    `<span class="r-net-host"><strong>${esc(registrable(h))}</strong><code class="r-code">${esc(h)}</code></span>`;
  function networkApproval(o) {
    const N = H.network;
    const W = H.decided;
    if (o.state === "network-private") {
      const title = `允许在这台设备上访问内网地址 <code class="r-code">${esc(N.privateHost)}</code>？`;
      const host = `<div class="r-net-hosts"><span class="r-net-host"><code class="r-code">${esc(N.privateHost)}</code></span></div>`;
      const allow = `<span class="r-choice">${btn("在这台设备上允许", "primary")}<span class="r-muted r-small" data-part="scope-hint">从下一条命令起生效</span></span>`;
      const actions = `<div class="r-card-actions" data-hints>${allow}${btn("拒绝", "default")}</div>`;
      return `<div class="r-card" data-pending data-variant="private" role="group"><div class="r-card-head"><span class="r-dot" aria-hidden="true"></span><strong class="r-strong">${title}</strong></div><div>这条命令访问内网地址时被拦下了，需要你允许。</div><pre class="r-net-cmd">${esc(N.privateCommand)}</pre>${host}${actions}</div>`;
    }
    // a private address decided: remembered on the device (the person), or this run only (the
    // review model or Full access)
    const privDecided = {
      "network-private-allowed": ["已在这台设备上允许", W.who],
      "network-private-once": ["已允许（这次）", "系统"],
    }[o.state];
    if (privDecided)
      return `<div class="r-tline">${icon("check", 12)}<span class="r-tlabel">${esc(privDecided[0])} <span class="r-faint">${esc(N.privateHost)} · ${esc(privDecided[1])}</span><span class="r-faint"> · ${esc(W.approved.at)}</span></span></div>`;
    const decided = {
      "network-allowed": ["check", "已允许（这次）", W.who, "", W.approved.at],
      "network-added": ["check", "已加入此设备的列表", W.who, "", W.approved.at],
      "network-denied": ["x", "已拒绝", W.who, `「${W.denied.reason}」`, W.denied.at],
      "network-skipped": ["x", "已跳过", W.who, "", W.denied.at],
    }[o.state];
    if (decided) {
      const [ic, word, who, note, at] = decided;
      return `<div class="r-tline">${icon(ic, 12)}<span class="r-tlabel">${esc(word)} <span class="r-faint">${esc(N.host)} · ${esc(who)}</span>${note ? `<span class="r-muted"> · ${esc(note)}</span>` : ""}<span class="r-faint"> · ${esc(at)}</span></span></div>`;
    }
    const many = o.state === "network-hosts";
    const title = many
      ? `智能体想访问 ${N.hosts.length} 个域名，允许吗？`
      : `智能体想访问 <code class="r-code">${esc(N.host)}</code>，允许吗？`;
    const body = many
      ? "这条命令被这台设备的网络规则拦下了。"
      : `这条命令被这台设备的网络规则拦下了：${esc(N.description)}`;
    const hosts = many
      ? `<div class="r-net-hosts" role="group" aria-label="域名">${N.hosts
          .map(
            (h) =>
              `<label class="r-net-check"><span class="r-net-box" aria-hidden="true">${icon("check", 12)}</span>${netHost(h)}</label>`,
          )
          .join("")}</div>`
      : `<div class="r-net-hosts">${netHost(N.host)}</div>`;
    const choice = (label, variant, hint) =>
      `<span class="r-choice">${btn(label, variant)}<span class="r-muted r-small" data-part="scope-hint">${hint}</span></span>`;
    const once = choice("这次允许", "primary", "到智能体这次回复结束为止有效");
    const choices =
      o.state === "network-always"
        ? `${once}${choice("加入此设备的列表", "default", "从下一条命令起生效")}`
        : o.state === "network-list-only"
          ? choice("加入此设备的列表", "primary", "下次使用这台设备时生效")
          : once;
    const actions = `<div class="r-card-actions" data-hints>${choices}${btn("拒绝", "default")}</div>`;
    return `<div class="r-card" data-pending role="group"><div class="r-card-head"><span class="r-dot" aria-hidden="true"></span><strong class="r-strong">${title}</strong></div><div>${body}</div><pre class="r-net-cmd">${esc(N.command)}</pre>${hosts}${actions}</div>`;
  }

  // Network facts (spec §6.16.11a): the org and address layers, one info callout each.
  function networkFacts(o) {
    const N = H.network;
    const text =
      o.state === "org"
        ? `<code class="r-code">${esc(N.orgHost)}</code> 不在组织的网络白名单里，只有组织管理员能添加。`
        : `<code class="r-code">${esc(N.addressHost)}</code>：这个地址指向内网或本机，智能体的命令不能访问。`;
    return `<section class="r-callout" data-part="callout" data-tone="info" role="note">${icon("circle-alert", 16)}<span class="r-callout-text" data-part="callout-text"><span class="r-net-fact" data-part="network-fact">${text}</span></span></section>`;
  }

  function question(o) {
    const Q = H.question;
    if (o.state === "answered")
      return `<div class="r-qa"><div class="r-tline"><span class="r-tlabel">${esc(Q.question)}</span></div><div class="r-tline">${icon("corner-down-right", 12)}<span class="r-tlabel"><span class="r-em">${esc(H.decided.answered.answer)}</span><span class="r-faint"> · ${esc(H.decided.who)}</span></span></div></div>`;
    if (o.state === "person")
      return `<div class="r-qa"><div class="r-tline"><span class="r-tlabel">${esc(Q.question)}</span></div><div class="r-tline">${icon("corner-down-right", 12)}<span class="r-tlabel"><span class="r-em">${esc(H.decided.answered.answer)}</span><span class="r-faint"> · ${personName(F.PERSON_FIXTURE.name)}</span></span></div></div>`;
    if (o.state === "skipped")
      return `<div class="r-qa"><div class="r-tline"><span class="r-tlabel">${esc(Q.question)}</span></div><div class="r-tline">${icon("corner-down-right", 12)}<span class="r-tlabel">已跳过<span class="r-faint"> · ${esc(H.decided.who)}</span></span></div></div>`;
    if (o.state === "confirm") {
      const X = H.questionConfirm;
      return `<div class="r-card" role="group" aria-label="${esc(X.title)}"><div class="r-card-title">${esc(X.title)}</div><figure class="r-reason" data-part="question-body"><blockquote class="r-reason-text">${esc(X.body)}</blockquote></figure><div class="r-card-actions">${btn(X.yes, "primary")}${btn(X.no, "default")}${btn(X.action, "ghost", { icon: "globe" })}</div></div>`;
    }
    if (o.state === "url") {
      const U = H.questionUrl;
      return `<div class="r-card" role="group" aria-label="${esc(U.question)}"><div class="r-card-title">${esc(U.question)}</div><a class="r-url" href="#">${icon("external-link", 14)}<span>${esc(U.url)}</span></a><div class="r-card-actions">${btn("打开链接", "primary", { icon: "external-link" })}${btn("跳过", "default")}<span class="r-card-note">完成后回到这里继续</span></div></div>`;
    }
    const opts = Q.options
      .map(
        (x, i) =>
          `<label class="r-opt"${i === Q.selected ? " data-checked" : ""}><span class="r-radio" aria-hidden="true"></span>${esc(x)}</label>`,
      )
      .join("");
    const other = `<label class="r-opt"><span class="r-radio" aria-hidden="true"></span>其他：<input class="r-opt-input" placeholder="${esc(Q.other)}"></label>`;
    return `<div class="r-card" role="group" aria-label="${esc(Q.question)}"><div class="r-card-title">${esc(Q.question)}</div><div class="r-opts" role="radiogroup">${opts}${other}</div><div class="r-card-actions">${btn("回答", "primary")}${btn("跳过", "default")}</div></div>`;
  }

  function connect(o) {
    const X = H.connect;
    if (o.state === "closed")
      return `<div class="r-tline">${icon("connector", 12)}<span class="r-tlabel">${esc(H.decided.who)} 已连接 ${esc(H.decided.connected.service)}<span class="r-faint"> · ${esc(H.decided.connected.at)}</span></span></div>`;
    return `<div class="r-card r-card-row" role="group" aria-label="${esc(X.reason)}"><span class="r-initial r-initial-lg" aria-hidden="true">A</span><div class="r-min0"><div>${esc(X.reason)}</div><div class="r-muted r-small">${esc(X.note)}</div></div>${btn("连接", "primary")}</div>`;
  }

  function queued(o) {
    const items = F.QUEUE_FIXTURE;
    const sent = `<div class="r-bubble">${esc(C.user.second)}</div>`;
    const actions = (i) =>
      `<div class="r-qactions"><span class="r-faint">排队中</span>${iconBtn("copy", "复制", { step: "dense", size: 14 })}${iconBtn("square-pen", "编辑", { step: "dense", size: 14 })}${iconBtn("trash-2", "删除", { step: "dense", size: 14 })}${btn("立即发送", "default", { step: "dense", state: o.state === "hover" && i === 0 ? "hover" : "" })}</div>`;
    const q = items
      .map((m, i) => {
        if (o.state === "editing" && i === 0)
          return `<div class="r-qedit"><label class="r-sr" for="qedit">编辑排队消息</label><textarea class="r-input r-textarea r-prose-input" id="qedit" rows="2" data-state="focus">${esc(m.text)}</textarea><div class="r-qactions">${btn("取消", "ghost", { step: "dense" })}${btn("保存", "primary", { step: "dense" })}</div></div>`;
        const bubble = `<div class="r-bubble" data-queued>${esc(m.text)}</div>`;
        return o.state === "paused" ? bubble : bubble + actions(i);
      })
      .join("");
    const paused =
      o.state === "paused"
        ? `<div class="r-qactions"><span class="r-muted">运行已停止，队列已暂停（${items.length} 条）</span>${btn("继续发送", "default", { step: "dense" })}</div>`
        : "";
    return `<div class="r-ucol">${sent}${q}${paused}</div>`;
  }

  // ── Composer and picker menus ──────────────────────────────────────────

  function picker(label, o = {}) {
    const leading = o.icon ? icon(o.icon, o.iconSize ?? 14) : "";
    if (o.locked)
      return `<span class="r-picker" data-locked title="${esc(o.locked === true ? K.agentLocked : o.locked)}">${leading}${o.value ? `<span class="r-ellipsis">${esc(label)}</span>` : esc(label)}</span>`;
    // the model picker's effort word (§6.16.2 "Effort"): after the model's name in muted
    const value = o.detail ? `<span class="r-model-value">${esc(label)}</span>` : esc(label);
    const detail = o.detail ? `<span class="r-picker-detail" data-part="picker-detail">${esc(o.detail)}</span>` : "";
    const name = o.name ? ` aria-label="${esc(`${o.name}: ${label}${o.detail ? ` ${o.detail}` : ""}`)}"` : "";
    // An open picker is the anchor its menu hangs from (the menu is aligned with its trigger).
    return `<button class="r-btn r-picker" data-variant="ghost" data-part="picker"${name}${o.open ? ' aria-expanded="true" data-state="hover" style="anchor-name: --r-open-trigger"' : ""}>${leading}${value}${detail}${icon("chevron-down", 12)}</button>`;
  }

  /**
   * The model picker (§6.16.2, §6.16.3): the model's name, then the effort in muted when the
   * model declares efforts (`effort` false: a model declaring none).
   */
  function modelPicker(model, o = {}) {
    const effort = o.effort === false ? undefined : C.effortLabels[C.selected.effort];
    return picker(o.value ?? modelLabel(model.provider, model.model), { open: o.open, detail: effort, name: K.model, icon: "cpu", iconSize: 16 });
  }

  /** The mode button (§6.16.3a): the profile's icon and label (icon only at medium), a chevron. */
  function modeButton(o = {}) {
    const M = F.MODE_MENU_FIXTURE;
    const P = F.PERMISSION_FIXTURE.items.find((i) => i.id === M.selected);
    const label = o.form === "medium" ? "" : `<span class="r-mode-label">${esc(P.label)}</span>`;
    const title = `${P.label}: ${o.locked ? M.locked : P.description}`;
    return `<button class="r-btn r-picker" data-variant="ghost" data-part="mode-button" aria-label="${esc(`${M.label}: ${P.label}`)}" title="${esc(title)}"${o.locked ? " data-locked" : ""}${o.open ? ' aria-expanded="true" data-state="hover" style="anchor-name: --r-open-trigger"' : ""}>${icon(P.icon, 14)}${label}${icon("chevron-down", 12)}</button>`;
  }

  // The device picker (§6.16.2) between the agent and the model: "locked" after the first message.
  function devicePicker(o) {
    const E = F.DEVICE_FIXTURE;
    const label = E.items.find((i) => i.id === E.selected).label;
    return o.device === "locked" ? picker(label, { locked: K.deviceLocked }) : picker(label);
  }

  /**
   * The composer's top strip (§6.16.2 "Top strip"): `place` "open" (the new conversation: device
   * and project pickers) or "locked" (a conversation: static text); `form` "medium" draws the mode
   * as its icon and chevron, "compact" uses the same tray with touch-sized controls.
   */
  function placeComposer(o) {
    const E = F.DEVICE_FIXTURE;
    const PR = F.PROJECT_FIXTURE;
    const M = F.MODE_MENU_FIXTURE;
    const P = F.PERMISSION_FIXTURE.items.find((i) => i.id === M.selected);
    const device = E.items.find((i) => i.id === E.selected).label;
    const project = PR.items.find((i) => i.id === PR.selected).label;
    const locked = o.place === "locked";
    const model = modelLabel(C.selected.provider, C.selected.model);
    const effort = C.effortLabels[C.selected.effort];
    const placeholder = locked ? K.placeholder : K.newPlaceholder.replace("研究助手", C.agent.name);
    const textarea = `<textarea class="r-composer-input" id="msg" rows="1" placeholder="${esc(placeholder)}"></textarea>`;
    const send = `<button class="r-icon-btn r-send" aria-label="${esc(K.send)}" disabled>${icon("arrow-up", 16)}</button>`;
    const modeTitle = `${P.label}: ${P.description}`;
    const compact = o.form === "compact";
    const strip = picker(device, { icon: "cpu", value: true, locked: locked && `${device}: ${K.deviceLocked}` }) +
      picker(project, { icon: "folder", value: true, locked: locked && `${project}: ${K.projectLocked}` });
    const mode = compact
      ? `<button class="r-icon-btn" data-part="mode-button" title="${esc(modeTitle)}" aria-label="${esc(`${M.label}: ${P.label}`)}">${icon(P.icon, 18)}</button>`
      : modeButton({ form: o.form });
    return `<div class="r-cframe" data-part="composer"${o.bare ? " data-bare" : ""}${compact ? " data-touch" : ""}><div class="r-composer-place" data-part="composer-place" role="group" aria-label="${esc(K.place)}">${strip}</div><div class="r-composer"${o.focus ? ' data-state="focus"' : ""}><label class="r-sr" for="msg">消息</label>${textarea}<div class="r-composer-bar">${iconBtn("plus", K.attach)}${compact ? optionsChip([model, effort]) : modelPicker(C.selected)}<span class="r-grow"></span>${mode}${send}</div></div></div>`;
  }

  /** The settings chip (§6.16.2 touch form): "<model> · <effort>[ · <device>]" in the toolbar. */
  function optionsChip(parts) {
    const values = parts
      .map((v, i) => `${i > 0 ? '<span class="r-place-sep" aria-hidden="true">·</span>' : ""}<span class="r-place-value"${i === 1 ? " data-short" : ""}>${esc(v)}</span>`)
      .join("");
    return `<button class="r-place-chip r-options-chip" data-part="composer-options" aria-label="${esc(`会话选项: ${parts.join(" · ")}`)}">${icon("cpu", 16)}${values}${icon("chevron-down", 12)}</button>`;
  }

  /**
   * Touch without the place strip. Extra actions get their own row below the toolbar.
   */
  function compactComposer(tasks = 0, basic = false) {
    const E = F.DEVICE_FIXTURE;
    const M = F.MODE_MENU_FIXTURE;
    const P = F.PERMISSION_FIXTURE.items.find((i) => i.id === M.selected);
    const A = F.AGENTS_CHIP_FIXTURE;
    const device = E.items.find((i) => i.id === E.selected).label.replace(/\s*设备$/, "");
    const model = modelLabel(C.selected.provider, C.selected.model);
    const effort = C.effortLabels[C.selected.effort];
    const mode = `<button class="r-icon-btn r-touch-icon" data-part="mode-button" title="${esc(`${P.label}: ${P.description}`)}" aria-label="${esc(`${M.label}: ${P.label}`)}">${icon(P.icon, 14)}</button>`;
    const textarea = `<textarea class="r-composer-input" id="msg" rows="1" placeholder="${esc(K.placeholder)}"></textarea>`;
    const meter = `<span class="r-context-meter" role="meter" data-part="composer-context-meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="43" aria-label="上下文已用 43%" title="上下文已用 43%"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="r-ring-track" cx="12" cy="12" r="7"/><circle class="r-ring-arc" cx="12" cy="12" r="7" pathLength="100" stroke-dasharray="43 57" transform="rotate(-90 12 12)"/></svg></span>`;
    const send = `<button class="r-icon-btn r-send" aria-label="${esc(K.send)}" disabled>${icon("arrow-up", 16)}</button>`;
    const quick = `<button class="r-icon-btn r-touch-icon" data-part="quick-actions" aria-label="${esc(QUICK_LABEL)}">${icon("zap", 16)}</button>`;
    const chip = agentsChip({ count: A.count, running: A.running, waiting: A.waiting, tasks, narrow: true });
    return `<div class="r-composer" data-touch data-part="composer-box"><label class="r-sr" for="msg">消息</label>${textarea}<div class="r-composer-bar">${iconBtn("plus", K.attach)}${optionsChip(basic ? [model, effort] : [model, effort, device])}<span class="r-grow"></span>${basic ? "" : meter + mode}${send}</div><div class="r-cpose-under">${quick}${chip}</div></div>`;
  }

  /**
   * The place sheet (§6.16.2 compact, §6.59): the device group, then that device's projects, at
   * rest over an empty page at the phone size.
   */
  function placeSheet() {
    const E = F.DEVICE_FIXTURE;
    const PR = F.PROJECT_FIXTURE;
    const opt = (it, checked) =>
      `<div class="r-sheet-option" data-part="option" role="radio" aria-checked="${checked}"${it.disabled ? ' aria-disabled="true" data-disabled' : ""}><span class="r-sheet-option-check">${checked ? icon("check", 14) : ""}</span><span class="r-ellipsis">${esc(it.label)}</span>${it.tag ? `<span class="r-tag" data-part="option-tag">${esc(it.tag)}</span>` : ""}</div>`;
    const group = (heading, items, selected) =>
      `<h3 class="r-sheet-heading" data-part="sheet-group-heading">${esc(heading)}</h3><div class="r-sheet-group" data-part="sheet-group" role="radiogroup" aria-label="${esc(heading)}">${items.map((it) => opt(it, it.id === selected)).join("")}</div>`;
    const head = `<div class="r-sh-handle-zone" data-part="handle-zone"><span class="r-sh-handle" data-part="sheet-handle" aria-label="拖动以关闭"></span></div><div class="r-cmm-sheet-head" data-part="sheet-head"><h2 class="r-cmm-sheet-title">${esc(K.place)}</h2><button class="r-cmm-sheet-close" data-part="sheet-close" aria-label="关闭">${icon("x", 14)}</button></div>`;
    const body = `<div class="r-cmm-sheet-body"><section class="r-place-group">${group("设备", E.items, E.selected)}</section><section class="r-place-group">${group("项目", PR.items, PR.selected)}</section></div>`;
    return `<div class="r-sh-stage" data-part="sheet-stage" style="--r-drag:0"><div class="r-sh-scrim" data-part="scrim"></div><div class="r-sh r-cmm-sheet" role="dialog" aria-modal="true" aria-label="${esc(K.place)}" data-part="composer-place-sheet">${head}${body}</div></div>`;
  }

  /**
   * The options sheet's model page (§6.16.2 compact, §6.59 in-sheet drill-in, §6.16.3
   * "Unavailable rows"): one group per provider under its heading, the choices as radios, then the
   * provider's models off in the organization, each its name, status and a real dense button (none
   * once asked), at rest over an empty page at the phone size.
   */
  function modelSheet() {
    const PU = F.PICKER_UNAVAILABLE_FIXTURE;
    const opt = (m, checked) =>
      `<div class="r-sheet-option" data-part="option" role="radio" aria-checked="${checked}"><span class="r-sheet-option-check">${checked ? icon("check", 14) : ""}</span>${icon("cpu", 20)}<span class="r-ellipsis">${esc(m.label)}</span>${checked ? '<span class="r-tag">智能体默认</span>' : ""}</div>`;
    const off = (r) =>
      `<li class="r-options-unavailable-row" data-part="options-unavailable-row"><span class="r-options-body"><span class="r-ellipsis">${esc(r.label)}</span><span class="r-options-desc" data-part="options-desc">${esc(r.status)}</span></span>${r.action ? `<button class="r-btn" data-variant="default" data-step="dense" aria-label="${esc(`${r.action} · ${r.label}`)}">${esc(r.action)}</button>` : ""}</li>`;
    const groups = C.models
      .map((g) => {
        const rows = g.models
          .map((m) => opt(m, g.provider === C.selected.provider && m.id === C.selected.model))
          .join("");
        const asks =
          g.provider === PU.provider
            ? `<ul class="r-options-unavailable" data-part="options-unavailable">${PU.rows.map(off).join("")}</ul>`
            : "";
        return `<h3 class="r-sheet-heading" data-part="sheet-group-heading">${esc(g.label)}</h3><div class="r-sheet-group" data-part="options-model-group" role="group" aria-label="${esc(g.label)}"><div role="radiogroup" aria-label="${esc(g.label)}">${rows}</div>${asks}</div>`;
      })
      .join("");
    const head = `<div class="r-sh-handle-zone" data-part="handle-zone"><span class="r-sh-handle" data-part="sheet-handle" aria-label="拖动以关闭"></span></div><div class="r-cmm-sheet-head" data-part="sheet-head"><button class="r-cmm-sheet-back" data-part="sheet-back" aria-label="返回会话选项">${icon("chevron-left", 16)}</button><h2 class="r-cmm-sheet-title">模型</h2><button class="r-cmm-sheet-close" data-part="sheet-close" aria-label="关闭">${icon("x", 14)}</button></div>`;
    const body = `<div class="r-cmm-sheet-body"><div class="r-model-page" data-part="options-models">${groups}<p class="r-options-sheet-note">${esc(K.modelHint)}</p></div></div>`;
    return `<div class="r-sh-stage" data-part="sheet-stage" style="--r-drag:0"><div class="r-sh-scrim" data-part="scrim"></div><div class="r-sh r-cmm-sheet" role="dialog" aria-modal="true" aria-label="模型" data-part="composer-options-sheet">${head}${body}</div></div>`;
  }

  function composer(o = {}) {
    if (o.place) return placeComposer(o);
    if (o.form === "compact") return compactComposer();
    const isNew = o.state === "new";
    const running = o.state === "running";
    const model = o.state === "no-effort" ? C.noEffortModel : C.selected;
    const strip = o.state === "attachments" ? `<div class="r-astrip">${FI.attachments.slice(0, 2).map(attachmentChip).join("")}</div>` : "";
    const skill = o.state === "skill" ? F.SKILL_FIXTURE.chip : null;
    const suggestion = o.state === "suggestion" ? F.SUGGESTION_FIXTURE : null;
    const placeholder = skill
      ? skill.hint
      : suggestion
        ? suggestion.text
      : isNew
        ? K.newPlaceholder.replace("研究助手", C.agent.name)
        : running
          ? K.runningHint
          : K.placeholder;
    const value = o.value ?? (o.state === "attachments" ? "帮我对一下这几个文件" : o.state === "focus" ? "再按收款人汇总一张表" : "");
    // a picked skill can be sent without arguments
    const action = running
      ? `<button class="r-icon-btn r-stop" aria-label="${esc(K.stop)}">${icon("square", 14)}</button>`
      : `<button class="r-icon-btn r-send" aria-label="${esc(K.send)}"${value || skill ? "" : " disabled"}>${icon("arrow-up", 16)}</button>`;
    const textarea = `<textarea class="r-composer-input" id="msg" rows="1" placeholder="${esc(placeholder)}"${suggestion ? ' aria-describedby="msg-suggestion"' : ""}>${esc(value)}</textarea>`;
    // a prompt suggestion: the visually hidden Tab hint, and on a touch device the ghost dense
    // "Use suggestion" button before send (drawn here so the state shows it)
    const suggestionHint = suggestion ? `<span class="r-sr" id="msg-suggestion">${esc(suggestion.hint)}</span>` : "";
    const useSuggestion = suggestion
      ? `<button class="r-btn" data-variant="ghost" data-step="dense" data-part="composer-suggestion-use" aria-label="${esc(suggestion.useNamed)}">${icon("corner-down-left", 14)}${esc(suggestion.use)}</button>`
      : "";
    // the context meter (§6.16.2): a ring right before send; fail past the compaction threshold
    const meter = o.meter
      ? `<span class="r-context-meter" role="meter" data-part="composer-context-meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${o.meter}" aria-label="上下文已用 ${o.meter}%" title="上下文已用 ${o.meter}%"${o.meter >= 80 ? ' data-tone="fail"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="r-ring-track" cx="12" cy="12" r="7"/><circle class="r-ring-arc" cx="12" cy="12" r="7" pathLength="100" stroke-dasharray="${o.meter} ${100 - o.meter}" transform="rotate(-90 12 12)"/></svg></span>`
      : "";
    // The editor removes a skill token with the keyboard.
    const line = skill
      ? `<div class="r-composer-line"><span class="r-composer-token"><span>${esc(skill.label)}</span></span>${textarea}</div>`
      : textarea;
    // the agent's quick actions (§6.16.27): a zap button after + (and the device picker)
    const quick = o.quick
      ? `<button class="r-icon-btn" data-part="quick-actions"${o.menu === "quick" ? ' aria-expanded="true" data-state="hover" style="anchor-name: --r-open-trigger"' : state(o.quickState)} aria-label="${esc(QUICK_LABEL)}">${icon("zap", 16)}</button>`
      : "";
    // the agent map's entry (§6.16.29, AC3): "N agents" after the quick actions, before the
    // model picker, led by the status dot while a sub-agent runs or waits
    const agents = o.agents ? agentsChip(o.agents) : "";
    // the mode menu (§6.16.3a): one button after the context meter, before send (permissions only)
    const mode = o.mode ? modeButton({ locked: o.mode === "locked", open: o.mode === "open" || o.mode === "locked" }) : "";
    // the permission picker without a mode menu stands where the mode button would
    const permission = o.permission
      ? picker(F.PERMISSION_FIXTURE.items.find((i) => i.id === F.PERMISSION_FIXTURE.selected).label, { open: o.menu === "permission" })
      : "";
    // the model with its effort (§6.16.2 "Effort"); the model menus but `model-effort` are a
    // model declaring no efforts
    const modelOpen = ["model", "model-effort", "unavailable"].includes(o.menu);
    const noEffort = o.state === "no-effort" || o.menu === "model" || o.menu === "unavailable" || o.modelValue !== undefined;
    // the + menu open (§6.16.30): the button reads as pressed while its menu shows
    const plus = o.plusOpen
      ? `<button class="r-icon-btn" data-state="hover" aria-haspopup="menu" aria-expanded="true" aria-label="${esc(K.attach)}">${icon("plus", 16)}</button>`
      : iconBtn("plus", K.attach);
    // one order (§6.16.2): + · agent · device · quick actions · agents chip · model (with the
    // effort) · space · context meter · mode (or the permission picker) · the suggestion's touch
    // button · send
    return `<div class="r-composer"${o.state === "focus" ? ' data-state="focus"' : ""}>${strip}<label class="r-sr" for="msg">消息</label>${line}${suggestionHint}<div class="r-composer-bar">${plus}${o.noAgent || !isNew ? "" : picker(C.agent.name, { open: o.menu === "agent" })}${o.device ? devicePicker(o) : ""}${quick}${agents}${modelPicker(model, { open: modelOpen, effort: !noEffort, ...(o.modelValue !== undefined ? { value: o.modelValue } : {}) })}<span class="r-grow"></span>${meter}${mode}${permission}${useSuggestion}${action}</div></div>`;
  }

  /**
   * The mode menu (§6.16.3a): `closed` is the composer row with the mode button; `open`, `notice`
   * and `locked` hang the menu from it (end-aligned): the head with the Shift+Tab hint, the
   * described profile rows, the note, the action. Permissions only: the effort is the model menu's.
   */
  function modeMenu(o) {
    const M = F.MODE_MENU_FIXTURE;
    const PM = F.PERMISSION_FIXTURE;
    if (o.state === "closed") return composer({ state: "idle", mode: "closed", device: "default" });
    const locked = o.state === "locked";
    const head = `<div class="r-menu-label" data-part="menu-label" data-hinted><span>${esc(M.label)}</span><span class="r-grow"></span>${locked ? "" : `<span class="r-menu-hint" data-part="menu-hint"><span class="r-menu-keys">${M.hint.keys.map((key) => `<kbd>${esc(key)}</kbd>`).join("")}</span>${esc(M.hint.text)}</span>`}</div>`;
    const rows = PM.items
      .map((it) => {
        const sel = it.id === M.selected;
        const off = locked;
        return `<div class="r-menu-item" data-part="menu-item" data-described role="menuitemradio" aria-checked="${sel}"${off ? ' aria-disabled="true" data-disabled' : ""}>${icon(it.icon, 20)}<span class="r-menu-body"><span class="r-menu-head"><span>${esc(it.label)}</span></span><span class="r-menu-desc" data-part="menu-desc">${esc(it.description)}</span></span>${sel ? icon("check", 16) : ""}</div>`;
      })
      .join("");
    const note = locked ? `<div class="r-menu-note" data-part="menu-note">${esc(M.locked)}</div>` : "";
    // the notice (§6.16.3a): one muted line right after the head, before the profiles
    const notice = o.state === "notice" ? `<div class="r-menu-note" data-part="menu-note">${esc(M.notice)}</div>` : "";
    const action = locked ? "" : `<div class="r-menu-sep"></div><div class="r-menu-item" data-part="menu-item" role="menuitem">${icon(PM.action.icon, 14)}<span class="r-grow">${esc(PM.action.label)}</span>${icon("chevron-right", 16)}</div>`;
    const bar = composer({ state: "idle", mode: locked ? "locked" : "open", device: "default" });
    return `<div class="r-menu-stage" data-tall>${bar}<div class="r-menu r-anchored-menu r-anchored-end r-mode-menu" data-part="menu" role="menu">${head}${notice}${rows}${note}${action}</div></div>`;
  }

  /**
   * The model menu's effort row (§6.16.3 state `model-effort`): the lightbulb and the label
   * opposite the segments the model declares, under a hairline, before the note.
   */
  function effortRow() {
    return `<div class="r-menu-effort"><div class="r-menu-effort-label" data-part="menu-effort-label">${icon("lightbulb", 20)}${esc(K.effort)}</div><div class="r-menu-segments" data-part="menu-segments" role="group" aria-label="${esc(K.effort)}">${C.models[0].models[0].efforts.map((e) => `<div class="r-menu-segment" data-part="menu-segment" role="menuitemradio" aria-checked="${e === C.selected.effort}">${esc(C.effortLabels[e])}</div>`).join("")}</div></div>`;
  }

  // Agent activity excludes the root and its background tasks.
  function agentsChip(a) {
    const tasks = a.tasks || 0;
    const dot = a.running > 0 ? "running" : a.waiting > 0 ? "waiting" : null;
    const name = ["智能体图", a.count && a.count + " 个智能体", tasks && tasks + " 个任务",
      a.count && a.running + " 个运行中", a.waiting && a.waiting + " 个等待中"].filter(Boolean).join("，");
    const lead = a.count ? '<span class="r-amap-dot" data-part="agent-dot" aria-hidden="true"' + (dot ? ' data-status="' + dot + '"' : "") + '></span>' : "";
    const num = (n) => '<span class="r-agents-chip-number" data-part="agents-chip-number">' + n + '</span>';
    const label = [a.count && num(a.count) + " 个智能体", tasks && num(tasks) + " 个任务"].filter(Boolean).join(" · ");
    const compact = (a.count || "") + (tasks ? icon("list-checks", 14) + tasks : "");
    return '<button class="r-btn r-picker r-agents-chip" data-variant="ghost" data-part="agents-chip"' + state(a.state) + (a.narrow ? " data-narrow" : "") + ' aria-haspopup="dialog" aria-label="' + esc(name) + '" title="' + esc(name) + '">' +
      lead + icon("agent", 16) + (label ? '<span class="r-agents-chip-label" data-part="agents-chip-label">' + label + '</span><span class="r-agents-chip-count" data-part="agents-chip-count" aria-hidden="true">' + compact + '</span>' : "") + '</button>';
  }

  function pickerMenu(o) {
    let body;
    if (o.menu === "model" || o.menu === "model-effort" || o.menu === "unavailable") {
      // state unavailable (§6.16.3 "Unavailable rows"): the provider's off models follow its
      // choices, a described row ending in the action's button-styled label, or disabled once asked
      const PU = F.PICKER_UNAVAILABLE_FIXTURE;
      const offRows = (g) =>
        o.menu === "unavailable" && g.provider === PU.provider
          ? PU.rows
              .map(
                (r) =>
                  `<div class="r-menu-item" data-described role="menuitem" aria-label="${esc(r.action ? `${r.action} · ${r.label}` : `${r.label} · ${r.status}`)}"${r.action ? "" : ' aria-disabled="true" data-disabled'}><span class="r-menu-body"><span class="r-menu-head"><span>${esc(r.label)}</span></span><span class="r-menu-desc" data-part="menu-desc">${esc(r.status)}</span></span>${r.action ? `<span class="r-menu-trail" data-part="menu-trail" aria-hidden="true">${esc(r.action)}</span>` : ""}</div>`,
              )
              .join("")
          : "";
      body = C.models
        .map((g, gi) => {
          const items = g.models
            .map((m) => {
              const sel = g.provider === C.selected.provider && m.id === C.selected.model;
              const tag = gi === 0 && m === g.models[0] ? '<span class="r-tag">智能体默认</span>' : "";
              return `<div class="r-menu-item" role="menuitemradio" aria-checked="${sel}">${icon("cpu", 20)}${esc(m.label)}${tag}<span class="r-grow"></span>${sel ? icon("check", 14) : ""}</div>`;
            })
            .join("");
          return `<div class="r-menu-label">${esc(g.label)}</div>${items}${offRows(g)}`;
        })
        .join("");
      // the effort's segments end the model menu (state model-effort), the note after them
      if (o.menu === "model-effort") body += effortRow();
      body += `<div class="r-menu-note">${esc(K.modelHint)}</div>`;
      if (o.menu !== "model") {
        const wide = o.menu === "model-effort" ? " r-menu-wide" : "";
        return `<div class="r-menu-stage" data-tall${wide ? ' style="padding-top:300px"' : ""}>${composer({ state: "idle", menu: o.menu })}<div class="r-menu r-anchored-menu${wide}" role="menu">${body}</div></div>`;
      }
    } else if (o.menu === "permission") {
      // §6.16.3 state permission: three described rows (icon, label, reason tag, sentence), one
      // look for all of them, the checkmark on the chosen one; then the action and the note
      const PM = F.PERMISSION_FIXTURE;
      body = PM.items
        .map((it) => {
          const sel = it.id === PM.selected;
          const tag = it.tag ? `<span class="r-tag">${esc(it.tag)}</span>` : "";
          return `<div class="r-menu-item" data-described role="menuitemradio" aria-checked="${sel}"${it.disabled ? ' aria-disabled="true" data-disabled' : ""}>${icon(it.icon, 20)}<span class="r-menu-body"><span class="r-menu-head"><span>${esc(it.label)}</span>${tag}</span><span class="r-menu-desc">${esc(it.description)}</span></span>${sel ? icon("check", 16) : ""}</div>`;
        })
        .join("");
      body += `<div class="r-menu-sep"></div><div class="r-menu-item" role="menuitem">${icon(PM.action.icon, 14)}<span>${esc(PM.action.label)}</span></div>`;
      body += `<div class="r-menu-note">${esc(PM.note)}</div>`;
      return `<div class="r-menu-stage" data-tall>${composer({ state: "idle", menu: "permission", permission: true })}<div class="r-menu r-anchored-menu r-anchored-end" role="menu">${body}</div></div>`;
    } else if (o.menu === "long") {
      // The model picker pins the selected item above the first provider.
      const L = F.LONG_MODELS_FIXTURE;
      const all = L.groups.flatMap((g) => g.models.map((m) => ({ ...m, group: g.label })));
      const at = all.findIndex((m) => m.id === L.selected);
      const item = (m, selected) =>
        `<div class="r-menu-item" role="menuitemradio" aria-checked="${selected}" title="${esc(m.label)}">${icon("cpu", 20)}<span class="r-ellipsis">${esc(m.label)}</span><span class="r-grow"></span>${selected ? icon("check", 14) : ""}</div>`;
      const rows = `<div class="r-menu-label">当前与默认</div>${item(all[at], true)}<div class="r-menu-label">${esc(L.groups[0].label)}</div>${L.groups[0].models.map(m => item(m, false)).join("")}`;
      body = `<input class="r-menu-filter" placeholder="搜索模型" aria-label="搜索模型"><div class="r-menu-list">${rows}</div><div class="r-menu-note">${esc(K.modelHint)}</div>`;
      const value = all[at]?.label ?? L.selected;
      return `<div class="r-menu-stage" data-tall>${composer({ state: "idle", menu: "model", modelValue: value })}<div class="r-menu r-anchored-menu r-menu-capped" role="menu">${body}</div></div>`;
    } else {
      body = C.agents
        .map((a) => {
          const sel = a.id === C.agent.id;
          return `<div class="r-menu-item" role="menuitemradio" aria-checked="${sel}">${esc(a.name)}<span class="r-grow"></span>${sel ? icon("check", 14) : ""}</div>`;
        })
        .join("");
      body += `<div class="r-menu-note">${esc(K.agentLocked)}</div>`;
    }
    // Anchored to its picker (amendment 2026-10-27: menus hang from their own button), so the
    // menu follows the composer; it was drawn at fixed offsets.
    return `<div class="r-menu-stage">${composer({ state: o.menu === "agent" ? "new" : "idle", menu: o.menu })}<div class="r-menu r-anchored-menu" role="menu">${body}</div></div>`;
  }

  /** The quick actions' menu (§6.16.27), hanging above the composer from the zap button. */
  function quickMenu(o = {}) {
    const items = F.NEW_CONVERSATION_FIXTURE.quickActions
      .map((q) => `<div class="r-menu-item" data-part="menu-item" role="menuitem"><span class="r-ellipsis">${esc(q.title)}</span></div>`)
      .join("");
    const bar = composer({ state: "new", noAgent: true, quick: true, ...(o.open ? { menu: "quick" } : { quickState: o.state }) });
    return o.open
      ? `<div class="r-menu-stage">${bar}<div class="r-menu r-anchored-menu" data-part="menu" role="menu" aria-label="${esc(QUICK_LABEL)}">${items}</div></div>`
      : bar;
  }

  // ── Composer menus (§6.16.30: +, / and @ anchored above the composer) ─────

  /** One row: the lead (icon 16, the connector's mark, a file's type), name and hint, the line. */
  function cmmRow(it, active) {
    const lead = it.mark
      ? `<span class="r-cmm-mark" data-part="object-mark">${esc([...it.mark.text][0].toUpperCase())}</span>`
      : it.file
        ? typeBadge((it.file.name.split(".").pop() || "FILE").toUpperCase())
        : it.icon
          ? icon(it.icon, 16)
          : "";
    const hint = it.hint ? `<span class="r-cmm-hint" data-part="composer-menu-hint">${esc(it.hint)}</span>` : "";
    const desc = it.description ? `<span class="r-cmm-desc" data-part="composer-menu-desc">${esc(it.description)}</span>` : "";
    const badge = it.badge ? `<span class="r-cmm-badge" data-part="composer-menu-badge">${esc(it.badge)}</span>` : "";
    const drill = it.drill && !it.disabled ? `<button class="r-cmm-drill" data-part="composer-menu-drill" aria-label="${esc(it.drill)}" tabindex="-1">${icon("chevron-right", 16)}</button>` : "";
    return `<div class="r-cmm-item" data-part="composer-menu-item" role="option" aria-selected="${active}"${it.description ? " data-described" : ""}${it.disabled ? ' aria-disabled="true" data-disabled' : ""}><span class="r-cmm-lead" data-part="composer-menu-lead" aria-hidden="true">${lead}</span><span class="r-cmm-body"><span class="r-cmm-head"><span class="r-ellipsis">${esc(it.label)}</span>${hint}</span>${desc}</span>${badge}${drill}</div>`;
  }

  /** The groups (the first choosable row active), then the loading row or the empty line. */
  function cmmList(groups, o = {}) {
    let first = true;
    const list = groups
      .map((g) => {
        const rows = g.items
          .map((it) => {
            const active = first && !it.disabled;
            if (active) first = false;
            return cmmRow(it, active);
          })
          .join("");
        return `<div class="r-cmm-group" role="group" aria-label="${esc(g.label)}"><div class="${o.sheet ? "r-cmm-sheet-heading" : "r-cmm-label"}" data-part="composer-menu-label">${esc(g.label)}</div>${o.sheet ? `<div class="r-cmm-rows">${rows}</div>` : rows}</div>`;
      })
      .join("");
    const status = o.loading
      ? `<div class="r-cmm-loading" data-part="composer-menu-loading">${spin()}<span>正在加载</span></div>`
      : groups.length === 0
        ? `<div class="r-cmm-empty" data-part="composer-menu-empty">${esc(o.empty)}</div>`
        : "";
    return `<div class="r-cmm-list" role="listbox">${list}</div>${status}`;
  }

  /**
   * The menu shell (§6.16.30): as wide as the composer, space.2 above it, the list capped by
   * layout.menu-max-height, the key hints at its foot (the menu switches as buttons).
   */
  function composerMenu(o) {
    const M = F.COMPOSER_MENU_FIXTURE;
    if (o.state.startsWith("compact")) return composerMenuSheet(o.state === "compact-resources");
    const kind = { plus: "plus", slash: "slash", "slash-one-skill": "slash" }[o.state] ?? "at";
    // conversations: the @ menu's Conversations group after the files (at-conversation spec §3)
    const groups = { plus: M.plus, slash: M.slash, at: M.at, "at-connectors": M.atConnectors, "at-resources": M.resources.groups, "slash-one-skill": M.slashOneSkill, conversations: [M.at[0], M.conversations] }[o.state] ?? [];
    const value = { plus: "", slash: "/", "slash-one-skill": "/", "at-connectors": "@", "at-resources": "@", at: `对比一下 @${M.atQuery}`, conversations: `对比一下 @${M.atQuery}`, empty: `@${M.emptyQuery}`, loading: `@${M.atQuery}` }[o.state];
    const key = (k, label) => `<span class="r-cmm-key">${esc(k)}</span> ${esc(label)}`;
    const sw = (k, label, on) => `<button class="r-cmm-switch" data-part="composer-menu-switch" aria-pressed="${on}">${key(k, label)}</button>`;
    const dot = '<span aria-hidden="true">·</span>';
    const level = o.state === "at-resources"
      ? `<div class="r-cmm-level" data-part="composer-menu-level"><button class="r-cmm-back" data-part="composer-menu-back" aria-label="返回">${icon("chevron-left", 16)}</button><span>${esc(M.resources.title)}</span></div>`
      : "";
    const drill = !level && groups.some(g => g.items.some(it => it.drill))
      ? `<span data-part="composer-menu-drill-hint">→ 资源</span>${dot}` : "";
    const foot = `<div class="r-cmm-foot" data-part="composer-menu-foot">${sw("@", "连接器、文件与会话", kind === "at")}${dot}${sw("/", "技能与命令", kind === "slash")}${dot}<span>${key("↑↓", "选择")}</span>${dot}${drill}<span>${key("↵", "使用")}</span>${dot}<span>${key("esc", "关闭")}</span><span class="r-grow"></span>${kind === "plus" ? "" : '<span class="r-cmm-type" data-part="composer-menu-type">输入以搜索</span>'}</div>`;
    const menu = `<div class="r-cmm" data-part="composer-menu" data-kind="${kind}">${level}<div class="r-cmm-scroll">${cmmList(groups, { loading: o.state === "loading", empty: M.empty.at })}</div>${foot}</div>`;
    const bar = composer({ state: "idle", value, plusOpen: kind === "plus" });
    return `<div class="r-cmm-stage"${groups.length === 0 ? " data-short" : level || o.state === "slash-one-skill" ? " data-medium" : ""}><div class="r-cmm-anchor">${menu}${bar}</div></div>`;
  }

  /** Compact: the `/` menu as a bottom sheet at rest (§6.59 anatomy), a search field on top. */
  function composerMenuSheet(resources) {
    const M = F.COMPOSER_MENU_FIXTURE;
    const title = resources ? esc(M.resources.title) : "技能与命令";
    const back = resources ? `<button class="r-cmm-sheet-back" aria-label="返回">${icon("chevron-left", 16)}</button>` : "";
    const head = `<div class="r-sh-handle-zone" data-part="handle-zone"><span class="r-sh-handle" data-part="sheet-handle" aria-label="拖动以关闭"></span></div><div class="r-cmm-sheet-head" data-part="sheet-head">${back}<h2 class="r-cmm-sheet-title">${title}</h2><button class="r-cmm-sheet-close" data-part="sheet-close" aria-label="关闭">${icon("x", 14)}</button></div>`;
    const body = `<div class="r-cmm-sheet-body"><input class="r-cmm-search" data-part="composer-menu-search" type="search" placeholder="搜索" aria-label="搜索"><div data-part="composer-menu">${cmmList(resources ? M.resources.groups : M.slash, { sheet: true, empty: M.empty.slash })}</div></div>`;
    return `<div class="r-sh-stage" data-part="sheet-stage" style="--r-drag:0"><div class="r-sh-scrim" data-part="scrim"></div><div class="r-sh r-cmm-sheet" role="dialog" aria-modal="true" aria-label="${title}" data-part="composer-menu-sheet">${head}${body}</div></div>`;
  }

  // ── Project file picker (§6.16.31: project files, one folder at a time, a multi-select) ─

  /** "6420" -> "6.3 KB" (formatBytes: 1024 steps, one decimal, none when whole). */
  function pfpBytes(n) {
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB"];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    const r = Math.round(v * 10) / 10;
    return `${Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)} ${units[i]}`;
  }

  /** One row: the checkbox column, the lead (folder or type badge), the name, the chevron or size. */
  function pfpRow(e, o) {
    const checked = e.kind === "file" && o.selected.includes(e.path);
    const disabled = e.kind === "file" && !checked && o.selected.length >= o.max;
    const check =
      e.kind === "file"
        ? `<span class="r-pfp-check" data-part="project-file-check"><span class="r-tp-box" data-state="${checked ? "checked" : "unchecked"}">${checked ? icon("check", 12) : ""}</span></span>`
        : '<span class="r-pfp-check"></span>';
    const lead =
      e.kind === "dir" ? icon("folder", 16) : typeBadge((e.name.split(".").pop() || "FILE").toUpperCase());
    const trail =
      e.kind === "dir"
        ? `<span class="r-pfp-trail">${icon("chevron-right", 12)}</span>`
        : `<span class="r-pfp-size" data-part="project-file-size">${esc(pfpBytes(e.size))}</span>`;
    const name = e.kind === "dir" ? `文件夹 ${e.name}` : e.name;
    return `<div class="r-pfp-row" data-part="project-file-row" role="option" aria-selected="${checked}" aria-label="${esc(name)}"${disabled ? ' aria-disabled="true"' : ""}>${check}<span class="r-pfp-lead" data-part="project-file-lead">${lead}</span><span class="r-pfp-name">${esc(e.name)}</span>${trail}</div>`;
  }

  /** The body: the path row, the filter, then the rows or their status (no box of its own). */
  function pfpBody(o) {
    const P = F.PROJECT_FILES_FIXTURE;
    const parts = o.path ? o.path.split("/") : [];
    const crumbs = [P.project, ...parts]
      .map((label, i, all) => {
        const sep = i > 0 ? '<span class="r-pfp-sep">/</span>' : "";
        const seg =
          i === all.length - 1
            ? `<span class="r-pfp-segment" data-part="project-file-segment" aria-current="location">${esc(label)}</span>`
            : `<button class="r-pfp-segment" data-part="project-file-segment">${esc(label)}</button>`;
        return `<li class="r-pfp-crumb">${sep}${seg}</li>`;
      })
      .join("");
    const path = `<nav class="r-pfp-path" data-part="project-file-path" aria-label="位置"><ol class="r-pfp-crumbs">${crumbs}</ol></nav>`;
    const filter = `<div class="r-pfp-filter" data-part="project-file-filter"><label class="r-search r-pfp-search"${o.error ? ' data-disabled="true"' : ""}>${icon("search", 14)}<input type="search" placeholder="筛选此文件夹" aria-label="筛选此文件夹" value="${esc(o.filter || "")}"${o.error ? " disabled" : ""}></label></div>`;
    if (o.error) {
      return `<div class="r-pfp">${path}${filter}<div class="r-pfp-error" data-part="project-file-error"><div class="r-error-detail" data-part="error-detail"><span class="r-error-detail-summary" data-part="error-detail-summary"><span class="r-error-detail-icon">${icon("circle-x", 14)}</span>${esc(o.error)}</span></div></div></div>`;
    }
    const rows = o.loading ? [] : o.entries;
    const list = rows.length
      ? `<div class="r-pfp-list" role="listbox" aria-multiselectable="true">${rows.map((e) => pfpRow(e, o)).join("")}</div>`
      : "";
    const empty =
      !o.loading && rows.length === 0
        ? emptyPanel(o.filter ? `这里没有名称包含「${o.filter}」的项` : "这个文件夹是空的", "")
        : "";
    const status = o.loading
      ? `<div class="r-pfp-loading" data-part="project-file-loading">${spin()}<span>正在加载</span></div>`
      : o.truncated
        ? '<div class="r-pfp-truncated" data-part="project-file-truncated">未列出全部，用筛选缩小范围。</div>'
        : "";
    return `<div class="r-pfp">${path}${filter}<div class="r-pfp-scroll" data-part="project-file-scroll">${list}${empty}${status}</div></div>`;
  }

  /** The footer: the count at the start, Cancel and Reference at the end. */
  function pfpFoot(o) {
    const n = o.selected.length;
    const count = n === 0 ? "选择要引用的文件" : n >= o.max ? `已选 ${n} 个，最多 ${o.max} 个` : `已选 ${n} 个`;
    return `<div class="r-pfp-foot" data-part="project-file-foot"><span class="r-pfp-count" data-part="project-file-count"${n >= o.max ? " data-max" : ""}>${esc(count)}</span><span class="r-grow"></span><button class="r-btn" data-variant="ghost">取消</button><button class="r-btn" data-variant="primary"${n === 0 ? " disabled" : ""}>引用</button></div>`;
  }

  /** The responsive dialog uses the same header, body and footer at every width. */
  function projectFilePicker(o) {
    const P = F.PROJECT_FILES_FIXTURE;
    const s = {
      root: { path: "", entries: P.root, selected: [] },
      folder: { path: P.folderPath, entries: P.folder, selected: [], truncated: true },
      filtered: { path: "", entries: P.filtered, selected: [], filter: P.filter },
      selected: { path: P.folderPath, entries: P.folder, selected: P.selected },
      empty: { path: P.emptyPath, entries: [], selected: [] },
      loading: { path: P.folderPath, entries: [], selected: [], loading: true },
      unsupported: { path: "", entries: [], selected: [], error: P.unsupported },
      compact: { path: "", entries: P.root, selected: ["README.md"] },
    }[o.state];
    const v = { ...s, max: P.max };
    return `<div class="r-pfp-dialog" role="dialog" aria-label="引用项目文件" data-part="project-file-picker"><div class="r-pfp-head"><h2 class="r-pfp-title">引用项目文件</h2><button class="r-icon-btn" data-step="dense" aria-label="关闭">${icon("x", 14)}</button></div><div class="r-pfp-body">${pfpBody(v)}</div><div class="r-pfp-dfoot">${pfpFoot(v)}</div></div>`;
  }

  // ── Command palette (phase D: the `/` menu's tagged, searchable items) ─────

  /** Mirrors `commandScore` (design spec §6.7): label prefix > search prefix > label > search > description. */
  function paletteScore(it, query) {
    const norm = (x) => x.trim().toLowerCase().replace(/^\//, "");
    const q = norm(query);
    if (q === "") return 1;
    const label = norm(it.label);
    const search = (it.search || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (label.startsWith(q)) return 1;
    if (search.some((x) => norm(x).startsWith(q) || norm(x.slice(x.indexOf(":") + 1)).startsWith(q))) return 0.9;
    if (label.includes(q)) return 0.8;
    if (search.some((x) => x.includes(q))) return 0.7;
    if ((it.description || "").toLowerCase().includes(q)) return 0.3;
    return 0;
  }

  function palette(o = {}) {
    const query = o.state === "filtered" ? F.SKILL_FIXTURE.query : "";
    const groups = F.SKILL_FIXTURE.groups
      .map((g) => {
        const items = g.items
          .map((it) => ({ it, score: paletteScore(it, query) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        return { label: g.label, items, best: items.reduce((m, x) => Math.max(m, x.score), 0) };
      })
      .filter((g) => g.items.length > 0)
      .sort((a, b) => b.best - a.best);
    let first = true;
    const list = groups
      .map((g) => {
        const items = g.items
          .map(({ it }) => {
            const sel = first;
            first = false;
            const tags = (it.tags || []).map((t) => `<span class="r-tag">${esc(t)}</span>`).join("");
            const hint = it.hint ? `<span class="r-palette-hint">${esc(it.hint)}</span>` : "";
            const desc = it.description ? `<span class="r-palette-desc">${esc(it.description)}</span>` : "";
            const source = it.source ? `<span class="r-palette-source">${esc(it.source)}</span>` : "";
            return `<div class="r-palette-item" role="option" aria-selected="${sel}"${sel ? ' data-selected="true"' : ""}><span class="r-palette-label">${esc(it.label)}</span>${hint}${tags}${desc}${source}</div>`;
          })
          .join("");
        return `<div class="r-palette-heading">${esc(g.label)}</div>${items}`;
      })
      .join("");
    const kbd = (k) => `<kbd class="r-kbd">${esc(k)}</kbd>`;
    return `<div class="r-palette"><div class="r-palette-input"><span aria-hidden="true">&gt;</span><input placeholder="输入命令或搜索" value="${esc(query)}"></div><div class="r-palette-list" role="listbox">${list}</div><div class="r-palette-hints"><span>${kbd("↑↓")} 选择</span><span>${kbd("↵")} 执行</span><span>${kbd("esc")} 关闭</span></div></div>`;
  }

  // ── Title bar ──────────────────────────────────────────────────────────

  /** A text placeholder in the one bar look (spec §6.29). */
  const skel = (w, size) =>
    `<div class="r-skel-text" data-part="skeleton-text" data-size="${size}" style="width:${w}"><span class="r-skel-bar" data-part="skeleton-bar"></span></div>`;

  function titleBar(o = {}) {
    const untitled = o.state === "untitled";
    const title = untitled
      ? `${F.UNTITLED_CONVERSATION} · ${stamp(C.untitledAt)}`
      : o.state === "long-title"
        ? C.longTitle
        : o.title || C.title;
    const menuOpen = o.state === "rename-menu";
    const pressed = o.state === "panel-active" ? "files" : o.pressed;
    const ext = o.state === "overflow" ? [] : [["list-checks", "待办"], ["extension", "任务看板"]];
    const group2 = [["file-text", K.files, "files"], ...ext.map(([i, l]) => [i, l, l])]
      .map(([i, l, id]) => iconBtn(i, l, { pressed: pressed === id }))
      .join("");
    const menu = menuOpen
      ? `<div class="r-menu r-title-menu" role="menu"><div class="r-menu-item" role="menuitem">${icon("square-pen", 14)}${esc(K.rename)}</div><div class="r-menu-item" role="menuitem">${icon("link", 14)}${esc(K.copyLink)}</div><div class="r-menu-sep"></div><div class="r-menu-item" role="menuitem" data-tone="fail">${icon("trash-2", 14)}${esc(K.delete)}</div></div>`
      : "";
    const more = o.state === "overflow"
      ? `<div class="r-menu r-more-menu" role="menu"><div class="r-menu-item" role="menuitem">${icon("list-checks", 14)}待办</div><div class="r-menu-item" role="menuitem">${icon("extension", 14)}任务看板</div></div>`
      : "";
    return `<header class="r-titlebar"${o.narrow ? " data-narrow" : ""}>${o.loading ? `<span class="r-title" data-loading="true" data-part="title"><span class="r-ellipsis">${skel("100%", "body")}</span></span>` : `<button class="r-title"${untitled ? " data-untitled" : ""} aria-haspopup="menu" aria-expanded="${menuOpen}"${menuOpen ? ' data-state="hover"' : ""} title="${esc(title)}"><span class="r-ellipsis">${esc(title)}</span>${icon("chevron-down", 14)}</button>`}${iconBtn("panel-right", K.properties, { pressed: pressed === "properties" })}<span class="r-vsep" aria-hidden="true"></span>${group2}${o.state === "overflow" ? iconBtn("more-vertical", K.more, { pressed: true }) : ""}${menu}${more}</header>`;
  }

  // ── Sub-agents ─────────────────────────────────────────────────────────

  const TOK = (n) => (n < 1000 ? `${n} tokens` : `${(Math.round(n / 100) / 10).toFixed(1)}k tokens`);
  const STATUS_WORD = { running: "运行中", waiting: "等待", completed: "完成", limit: "已达上限", failed: "失败", aborted: "已停止" };

  /** One sub-agent row (§6.16.15): dot, "kind · name" toggle, the latest action, the open button. */
  function agentCall(s, status, o = {}) {
    const open = Boolean(o.expanded);
    let text;
    if (status === "running") text = s.current ? `后台运行中：${esc(s.current)}` : "后台运行中";
    else if (status === "waiting") text = s.current ? `后台等待中：${esc(s.current)}` : "后台等待中";
    else {
      const word =
        status === "failed"
          ? failWord
          : status === "limit"
            ? '<span class="r-warn-word">已达上限</span>'
            : STATUS_WORD[status];
      text = `${word} · ${esc(s.duration)} · ${TOK(s.tokens)}`;
    }
    const toggle = `<button class="r-subline-label r-subline-toggle" aria-expanded="${open}"><span class="r-subline-text"><span>${esc(s.agentType)}</span> · <b class="r-subline-name">${esc(s.description)}</b></span>${icon(open ? "chevron-up" : "chevron-down", 12)}</button>`;
    const line = `<div class="r-subline"><span class="r-amap-dot" data-status="${status}" role="img" aria-label="${STATUS_WORD[status]}"></span>${toggle}<span class="r-subline-action">${text}</span>${iconBtn("file-text", "在智能体图中查看", { step: "dense", size: 14 })}</div>`;
    const prompt = open
      ? `<div class="r-subline-prompt"><span class="r-subline-prompt-label">任务提示</span><p class="r-subline-prompt-text">${esc(s.prompt)}</p><div class="r-subline-prompt-foot"><span class="r-grow"></span><button class="r-linkbtn">在智能体图中查看</button></div></div>`
      : "";
    return `<div class="r-subline-item">${line}${prompt}</div>`;
  }

  function subGroup(o) {
    const failed = S.done.filter((s) => s.status === "failed").length;
    // the limit state: the second row ended on a limit (agent map spec §9.5), counted in warn
    const limited = o.state === "limit" ? 1 : 0;
    const limitPart = limited > 0 ? `<span class="r-warn-word">（${limited} 个已达上限）</span>` : "";
    const doneHead = (open) =>
      `<div class="r-tline" role="button" aria-expanded="${open}"><span class="r-tlabel">${S.done.length} 个子智能体已完成<span class="r-fail-word">（${failed} 个失败）</span>${limitPart}<span class="r-faint"> · 共 ${S.totals.calls} 次调用 · ${esc(S.totals.duration)}</span></span>${chev(open)}</div>`;
    if (o.state === "done") return doneHead(false);
    if (o.state === "failed" || o.state === "expanded" || o.state === "stopped" || o.state === "limit") {
      const status = (s, i) =>
        s.status === "failed"
          ? "failed"
          : i === 1 && o.state === "stopped"
            ? "aborted"
            : i === 1 && o.state === "limit"
              ? "limit"
              : "completed";
      const calls = S.done.map((s, i) => agentCall(s, status(s, i), { expanded: o.state === "expanded" && i === 0 })).join("");
      return `${doneHead(true)}<div class="r-acalls">${calls}</div>`;
    }
    const waiting = o.state === "waiting";
    // with onOpenMap the header ends with the agent map link (§6.16.15)
    const link = o.mapLink ? '<button class="r-linkbtn r-tlink">智能体图</button>' : "";
    const head = waiting
      ? `<div class="r-tline"><span class="r-tlabel"><span class="r-accent-word">等待批准</span></span>${link}</div>`
      : `<div class="r-tline">${spin(16)}<span class="r-tlabel">正在运行 ${S.running.length} 个子智能体</span>${link}</div>`;
    const calls = S.running.map((s) => agentCall(s, waiting ? "waiting" : "running")).join("");
    return `${head}<div class="r-acalls">${calls}</div>`;
  }

  // ── Files ──────────────────────────────────────────────────────────────

  function fileCard(f, o = {}) {
    if (f.removed)
      return `<div class="r-fcard" data-removed>${typeBadge(f.type)}<span class="r-fname r-ellipsis">${esc(f.name)}</span><span>${esc(f.reason)}</span></div>`;
    const st = o.hover ? "hover" : o.focus ? "focus" : "";
    return `<a class="r-fcard" href="#"${state(st)} title="${esc(f.name)}">${typeBadge(f.type)}<span class="r-fname">${esc(midTrunc(f.name, o.max || 30))}</span><span class="r-muted">${esc(f.size)}</span>${icon("chevron-right", 12)}</a>`;
  }

  function fileCardBlock(o) {
    if (o.state === "removed") return fileCard(FI.removed);
    if (o.state === "long-name") return fileCard(FI.outputs[1]);
    return fileCard(FI.outputs[0], { hover: o.state === "hover", focus: o.state === "focus" });
  }

  function chart() {
    const bars = [40, 55, 35, 70, 90, 60, 45, 80]
      .map((h, i) => `<span class="r-bar"${i === 4 ? " data-hi" : ""} style="height:${h}%"></span>`)
      .join("");
    return `<div class="r-chart" aria-hidden="true">${bars}</div>`;
  }

  function fileOutputs(o) {
    if (o.state === "two") return `<div class="r-fgrid">${FI.outputs.map((f) => fileCard(f, { max: 24 })).join("")}</div>`;
    if (o.state === "more") {
      const shown = FI.many.slice(0, 3).map((f) => fileCard(f, { max: 24 })).join("");
      return `<div class="r-fgrid">${shown}<a class="r-fcard r-fmore" href="#">还有 ${FI.many.length - 3} 个文件${icon("chevron-right", 12)}</a></div>`;
    }
    if (o.state === "generating" || o.state === "generating-several" || o.state === "generating-wide") {
      const G = FI.generating;
      const gen = (ratio, label) =>
        `<figure class="r-img"><div class="r-img-gen" role="img" aria-busy="true" aria-label="${esc(label)}" data-ratio="${ratio}">${icon("image", 16)}</div><figcaption class="r-tline"><span class="r-tlabel"><span class="r-em">${esc(label.split("，")[0])}</span><span class="r-faint"> · ${ratio}</span></span></figcaption></figure>`;
      if (o.state === "generating") return gen(G.ratio, "正在生成图片，" + G.ratio);
      if (o.state === "generating-several")
        return `<div class="r-col-gap">${[1, 2].map((i) => gen(G.several.ratio, `正在生成图片 ${i}/${G.several.count}，${G.several.ratio}`)).join("")}</div>`;
      const I = FI.image;
      const delivered = `<figure class="r-img"><div class="r-img-frame">${chart()}</div><figcaption class="r-tline"><span class="r-tlabel"><span class="r-em">${esc(I.name)}</span><span class="r-faint"> · ${esc(I.dimensions)} · ${esc(I.size)}</span></span></figcaption></figure>`;
      return `<div class="r-col-gap">${gen(G.wide.ratio, "正在生成图片，" + G.wide.ratio)}${delivered}</div>`;
    }
    if (o.state === "image" || o.state === "image-hover") {
      const I = FI.image;
      const tools =
        o.state === "image-hover"
          ? `<div class="r-imgtools">${iconBtn("zoom-in", "放大", { step: "dense", size: 14 })}${iconBtn("download", K.download, { step: "dense", size: 14 })}</div>`
          : "";
      return `<figure class="r-img"><div class="r-img-frame"${o.state === "image-hover" ? ' data-state="hover"' : ""}>${chart()}${tools}</div><figcaption class="r-tline"><span class="r-tlabel"><span class="r-em">${esc(I.name)}</span><span class="r-faint"> · ${esc(I.dimensions)} · ${esc(I.size)}</span></span></figcaption></figure>`;
    }
    const X = FI.text;
    return `<div class="r-ftext"><div class="r-ftext-head">${typeBadge(X.type)}<span class="r-fname r-ellipsis">${esc(X.name)}</span><span class="r-muted">${esc(X.size)}</span><button class="r-linkbtn">${esc(K.open)}${icon("chevron-right", 12)}</button></div><pre class="r-ftext-body">${esc(X.head)}</pre></div>`;
  }

  function attachmentStrip(o) {
    const R = F.CONVERSATION_REF_FIXTURE;
    if (o.state === "conversation")
      return `<div class="r-astrip">${[R.refs[0], R.long].map((r) => convChip(r, { remove: true })).join("")}</div>`;
    if (o.state === "conversation-refused")
      return `<div class="r-astrip">${convChip(R.refused.ref, { remove: true, error: R.refused.error })}</div>`;
    const A = FI.attachments;
    const pick = { image: A[0], file: A[1], uploading: A[2], rejected: A[3] }[o.state];
    let item;
    if (o.state === "image")
      item = `<span class="r-thumb-wrap">${attachmentChip(pick)}<button class="r-thumb-x" aria-label="移除 ${esc(pick.name)}">${icon("x", 12)}</button></span>`;
    else if (o.state === "uploading")
      item = `<span class="r-achip" data-uploading><span class="r-achip-row">${typeBadge(pick.type)}<span class="r-ellipsis">${esc(pick.name)}</span><span class="r-muted">${pick.progress}%</span></span><span class="r-progress" role="progressbar" aria-valuenow="${pick.progress}"><span style="width:${pick.progress}%"></span></span></span>`;
    else if (o.state === "rejected")
      item = `<span class="r-achip" data-rejected>${typeBadge(pick.type)}<span class="r-ellipsis">${esc(pick.name)}</span><span class="r-fail-text">${esc(pick.error)}</span></span>`;
    else
      item = `<span class="r-achip">${typeBadge(pick.type)}<span class="r-ellipsis">${esc(pick.name)}</span><span class="r-muted">${esc(pick.size)}</span><button class="r-icon-btn" data-step="dense" aria-label="移除 ${esc(pick.name)}">${icon("x", 12)}</button></span>`;
    return `<div class="r-astrip">${item}</div>`;
  }

  // ── Right panel and previews ───────────────────────────────────────────

  function panelHeader(o) {
    const back = o.back ? iconBtn("chevron-left", K.back) : "";
    const badge = o.type ? typeBadge(o.type) : "";
    const meta = o.meta ? `<span class="r-faint r-small r-nowrap r-inline">${o.meta}</span>` : "";
    const title = o.switcher === false
      ? `<span class="r-panel-title r-ellipsis">${esc(o.title)}</span>`
      : `<button class="r-panel-title r-btn" data-variant="ghost"${o.switching ? ' aria-expanded="true" data-state="hover" style="anchor-name: --r-open-trigger"' : ""}><span class="r-ellipsis">${esc(o.title)}</span>${icon("chevron-down", 14)}</button>`;
    const actions = (o.actions || []).join("");
    return `<header class="r-panel-head">${back}${badge}${title}${meta}<span class="r-grow"></span>${actions}${o.noFullscreen ? "" : iconBtn("maximize-2", K.fullscreen)}${iconBtn("x", K.close)}</header>`;
  }

  function todoList(big) {
    return `<ul class="r-todo"${big ? " data-big" : ""}>${P.tasks.items
      .map((t) => `<li data-state="${t.state}">${t.state === "current" ? '<span class="r-dot" aria-hidden="true"></span>' : ""}${esc(t.text)}${t.state === "done" ? '<span class="r-sr">（已完成）</span>' : ""}</li>`)
      .join("")}</ul>`;
  }

  function board() {
    return `<div class="r-board">${P.extensions.board.columns
      .map(
        (c) =>
          `<div class="r-board-col"><div class="r-board-head">${esc(c.title)}</div>${c.cards.map((k) => `<div class="r-board-card"${k.current ? " data-current" : ""}>${esc(k.text)}</div>`).join("")}</div>`,
      )
      .join("")}</div>`;
  }

  const failedBody = (name, reason) =>
    `<div class="r-failed" role="alert"><span class="r-fail-text">${icon("circle-alert", 14)}${esc(name)} 加载失败</span><span class="r-muted">${esc(reason)}</span><button class="r-linkbtn">${icon("refresh", 12)}${esc(K.retry)}</button></div>`;

  function csvTable(rows, limit) {
    const [head, ...body] = rows;
    const shown = limit ? body.slice(0, limit) : body;
    return `<table class="r-ptable"><thead><tr>${head.map((h, i) => `<th${i === 3 ? ' class="r-num"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${shown
      .map((r) => `<tr>${r.map((c, i) => `<td${i === 3 ? ' class="r-num"' : ""}>${esc(c)}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
  }

  function subPanelBody() {
    const SP = S.panel;
    return `<div class="r-panel-body r-subpanel"><div class="r-task"><div class="r-task-label">提示词 · 上级智能体派出</div>${esc(SP.task)}</div><div class="r-tline"><span class="r-tlabel">${esc(SP.meta)}</span></div>${toolGroup(T.expanded.slice(0, 3), { forceGroup: true })}${prose(`<p>${esc(SP.prose)}</p>`)}<div class="r-tline">${spin(16)}<span class="r-tlabel"><b>Acme 文档 [search_files]</b> <span class="r-faint">${esc(SP.current)}</span></span></div></div>`;
  }

  function filePanelBody(kind) {
    if (kind === "csv" || kind === "xlsx") {
      const tabs = kind === "xlsx" ? `<div class="r-tabs" role="tablist">${FI.sheets.map((s, i) => `<span role="tab" aria-selected="${i === 0}">${esc(s)}</span>`).join("")}</div>` : "";
      const note = kind === "csv" ? '<div class="r-pnote">显示前 10 行 · 共 14 行</div>' : "";
      return `${tabs}<div class="r-panel-body" data-flush>${csvTable(P.csvRows)}${note}</div>`;
    }
    if (kind === "image") return `<div class="r-panel-body r-pimage">${chart()}</div>`;
    if (kind === "text") return `<div class="r-panel-body"><pre class="r-ptext">${esc(FI.textPreview)}</pre></div>`;
    if (kind === "markdown") return `<div class="r-panel-body">${prose(markdown(FI.markdownPreview))}</div>`;
    if (kind === "none")
      return `<div class="r-panel-body r-pnone"><div class="r-pnone-card">${typeBadge("PDF")}<div class="r-min0"><div class="r-ellipsis">${esc(FI.many[2].name)}</div><div class="r-muted r-small">${esc(FI.many[2].size)} · 没有可用的预览</div></div>${btn(K.download, "default", { icon: "download" })}</div></div>`;
    if (kind === "failed")
      return `<div class="r-panel-body r-pnone">${failedBody("预览", "预览扩展 10 秒内没有响应")}<div class="r-pnone-card">${typeBadge("PDF")}<div class="r-min0"><div class="r-ellipsis">${esc(FI.many[2].name)}</div><div class="r-muted r-small">${esc(FI.many[2].size)}</div></div>${btn(K.download, "default", { icon: "download" })}</div></div>`;
    return "";
  }

  const FILE_FOR = {
    xlsx: FI.outputs[0],
    csv: FI.many[1],
    image: FI.image,
    text: FI.many[4],
    markdown: FI.text,
    none: FI.many[2],
    failed: FI.many[2],
  };

  // Share (§6.16.22, file sharing design §5): an icon button before Download; a live share adds
  // the `ok` marker and renames the button Shared.
  const shareBtn = (shared) =>
    `<button class="r-icon-btn r-share-btn" data-share="true" aria-label="${shared ? "已分享" : "分享"}">${icon("share", 16)}${shared ? '<span class="r-share-marker" aria-hidden="true"></span>' : ""}</button>`;

  function filePanel(kind, o = {}) {
    const f = FILE_FOR[kind];
    const share = o.share ? [shareBtn(o.share === "shared")] : [];
    const head = panelHeader({
      type: f.type,
      title: f.name,
      meta: `v${f.version ?? 1} · ${esc(FI.updated)}`,
      actions: [...share, iconBtn("download", K.download)],
      switching: o.switching,
    });
    return `${head}${filePanelBody(kind)}`;
  }

  function switcherMenu() {
    const item = (x, checked) =>
      `<div class="r-menu-item" role="menuitemradio" aria-checked="${checked}">${x.kind === "file" ? typeBadge(x.type) : icon(x.label === "待办" ? "list-checks" : "extension", 14)}<span class="r-ellipsis">${esc(x.label)}</span></div>`;
    const ext = P.switcher.filter((x) => x.kind === "extension").map((x) => item(x, false));
    const files = P.switcher.filter((x) => x.kind === "file").map((x, i) => item(x, i === 0));
    return `<div class="r-menu r-switch-menu r-anchored-menu" role="menu"><div class="r-menu-label">扩展</div>${ext.join("")}<div class="r-menu-sep"></div><div class="r-menu-label">${esc(K.files)}</div>${files.join("")}</div>`;
  }

  function rightPanel(o) {
    let inner;
    switch (o.state) {
      case "extension":
        inner = `${panelHeader({ title: "待办", meta: `${P.tasks.done} / ${P.tasks.total}` })}<div class="r-panel-body">${todoList(true)}</div>`;
        break;
      case "file":
        inner = filePanel("xlsx");
        break;
      case "subagent": {
        const s = S.running[0];
        inner = `${panelHeader({ back: true, switcher: false, title: s.description, meta: `${spin()}${esc(s.duration)}`, actions: [btn(K.stop, "default")] })}${subPanelBody()}`;
        break;
      }
      case "switcher":
        inner = `${filePanel("xlsx", { switching: true })}${switcherMenu()}`;
        break;
      case "failed":
        inner = `${panelHeader({ title: P.extensions.failed.name })}<div class="r-panel-body r-pnone">${failedBody(P.extensions.failed.name, P.extensions.failed.reason)}</div>`;
        break;
    }
    return `<aside class="r-rpanel" aria-label="右侧面板">${inner}</aside>`;
  }

  function filePreview(o) {
    // unshared / shared: the markdown file with the Share action (and its marker)
    const share = o.state === "unshared" || o.state === "shared";
    const panel = share ? filePanel("markdown", { share: o.state }) : filePanel(o.state);
    return `<aside class="r-rpanel" aria-label="文件预览">${panel}</aside>`;
  }

  // ── File sharing: the HTML document frame (§6.43) and the shared file page (§5.12) ──

  const htmlFrame = () =>
    `<iframe class="r-html-frame" data-part="html-frame" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="${esc(SH.name)}" srcdoc="${esc(SH.document)}"></iframe>`;

  function sharedPage(o) {
    const loading = o.state === "loading";
    const skelText = (w, size) =>
      `<span class="r-skel-text" data-size="${size}" style="width:${w}px"><span class="r-skel-bar"></span></span>`;
    // ready: the HTML report; ready-no-download: the CSV file, previewed by the built-in table
    const file = o.state === "ready" ? { name: SH.name, type: SH.badge } : FI.many[1];
    const name = loading ? skelText(200, "body") : `<h1 class="r-shared-name r-ellipsis">${esc(file.name)}</h1>`;
    const meta = loading ? skelText(160, "small") : `<span class="r-shared-meta r-ellipsis">${esc(SH.meta)}</span>`;
    const badge = loading ? "" : typeBadge(file.type);
    const download = o.state === "ready" ? btn(K.download, "default", { icon: "download" }) : "";
    const bar = `<header class="r-shared-bar">${badge}${name}${meta}<span class="r-grow"></span>${download}</header>`;
    let body;
    if (loading) body = '<div class="r-shared-loading">正在加载预览…</div>';
    else if (o.state === "ready") body = htmlFrame();
    else body = filePanelBody("csv");
    return `<div class="r-shared"${loading ? ' aria-busy="true"' : ""}>${bar}<main class="r-shared-body">${body}</main></div>`;
  }

  // ── Inline cards and property sections ─────────────────────────────────

  function inlineCard(o) {
    const todo = P.extensions.todo;
    const boardName = P.extensions.board.name;
    const name = o.state === "view" || o.state === "loading" ? todo.name : boardName;
    const count = o.state === "view" ? `<span class="r-faint">${P.tasks.done} / ${P.tasks.total}</span>` : "";
    const live = o.state === "embed" ? '<span class="r-muted">实时</span>' : "";
    const head = `<div class="r-tline r-icard-head"><span class="r-tlabel">来自 ${esc(name)} 的卡片</span><span class="r-grow"></span>${count}${live}${iconBtn("maximize-2", K.openInPanel, { step: "dense", size: 14 })}</div>`;
    let body;
    if (o.state === "view") body = todoList(false);
    else if (o.state === "embed") body = board();
    else if (o.state === "loading")
      body = `<div class="r-skel-list" aria-busy="true" aria-label="加载中">${[56, 72, 48, 64].map((w) => `<span class="r-skel" style="width:${w}%"></span>`).join("")}</div>`;
    else body = failedBody(boardName, P.extensions.failed.reason);
    return `${head}<div class="r-icard"${o.state === "embed" ? " data-embed" : ""}>${body}</div>`;
  }

  function propSection(o) {
    const sec = (title, value, body, extra = "", hint = false) =>
      `<section class="r-psec"${extra}><div class="r-psec-head"><span class="r-psec-title"><span class="r-muted">${esc(title)}</span>${hint ? `<span class="r-psec-hint" aria-label="关于「${esc(title)}」">${icon("info", 12)}</span>` : ""}</span>${value ? `<span>${value}</span>` : ""}</div>${body}</section>`;
    switch (o.state) {
      case "context": {
        const X = P.context;
        return sec("上下文", `${X.ratio}%`, `<div class="r-meter" role="meter" aria-valuenow="${X.ratio}"><span style="width:${X.ratio}%"></span></div><dl class="r-ctx-facts"><div class="r-ctx-row"><dt>模型</dt><dd>${esc(X.model)}</dd></div><div class="r-ctx-row"><dt>设备</dt><dd>${esc(X.device)}</dd></div><div class="r-ctx-row"><dt>连接器</dt><dd>${X.connectors.map(esc).join("、")}</dd></div><div class="r-ctx-row"><dt>轮次</dt><dd data-part="context-rounds">第 3 轮 · 已用 2 分 14 秒</dd></div><div class="r-ctx-row"><dt>上次运行</dt><dd>${X.lastRun.map(esc).join(" · ")}</dd></div></dl>`);
      }
      case "files":
        return sec(
          "文件",
          `<span class="r-muted">${FI.many.length}</span>`,
          `<div class="r-plist">${FI.many.slice(0, 4).map((f) => `<a class="r-pfile" href="#">${typeBadge(f.type)}<span class="r-ellipsis">${esc(f.name)}</span><span class="r-muted">${esc(f.size)}</span></a>`).join("")}<a class="r-pmore" href="#">全部 ${FI.many.length} 个文件${icon("chevron-right", 12)}</a></div>`,
        );
      case "background": {
        const B = P.background;
        return sec(
          "后台任务",
          "",
          `${B.running.map((r) => `<div class="r-bgrow">${spin()}<span class="r-ellipsis r-grow">${esc(r.name)}</span><span class="r-muted">${esc(r.duration.replace(/^(\d+):(\d+)$/, "$1 分 $2 秒"))}</span>${iconBtn("square", K.stop, { step: "dense", size: 12 })}</div>`).join("")}<a class="r-pmore" href="#">已完成 ${B.completed} 项${icon("chevron-right", 12)}</a>`,
          "",
          true,
        );
      }
      case "extension":
        return sec("待办", `<span class="r-muted">${P.tasks.done} / ${P.tasks.total}</span>`, todoList(false));
      case "failed":
        return sec("待办", "", failedBody("待办", "扩展 10 秒内没有响应"));
    }
    return "";
  }

  function propertiesPanel() {
    return `<aside class="r-props" aria-label="${esc(K.properties)}">${["context", "extension", "files", "background"].map((s) => propSection({ state: s })).join("")}</aside>`;
  }

  // ── Conversation template ──────────────────────────────────────────────

  /** The main thread of the template blocks (canvas "Refined" conversation). */
  function thread(kind) {
    if (kind === "subagent")
      return `<div class="r-ucol"><div class="r-bubble">有需要规整的吗？</div></div>${prose("<p>文件较多，我先让子智能体列出完整目录树，同时对照流程实际读写的文件。</p>")}<div class="r-chatcol">${subGroup({ state: "running" })}</div>${prose("<p>目录树还在生成，我先整理当前版本流程引用的文件和文件夹 ID……</p>")}`;
    if (kind === "file")
      return `<div class="r-ucol"><div class="r-bubble">把差异整理成表格</div></div>${toolGroup(T.done.slice(0, 3))}${prose("<p>整理好了，一共 14 行差异，按收款人汇总在第二个工作表：</p>")}${fileCard(FI.outputs[0])}`;
    return `<div class="r-ucol"><div class="r-bubble">${esc(C.user.text)}</div></div>${toolGroup(T.doneFailed.slice(0, 3))}${prose(`<p>${esc(F.PROSE_FIXTURE.streaming)}。明细整理成了表格：</p>`)}${fileCard(FI.outputs[0])}<div class="r-tline">${spin(16)}<span class="r-tlabel"><b>Bash</b> <span class="r-faint">正在核对总账</span></span><span class="r-faint r-nowrap"> · ${esc(C.stats.elapsed)}</span></div>`;
  }

  function template(o) {
    const sheet = o.state === "sheet" || o.state === "properties-sheet";
    const side = sidebar({ mode: sheet ? "rail" : "full", activeConversation: "cnv_r1", activeTitle: C.title });
    if (o.state === "new") {
      // The new conversation page (agent profile design §4): greeting, agents row, quick actions
      // and the composer without its agent picker (NEW_CONVERSATION, below).
      // The sky and the shore use separate crops of the approved new-chat artwork.
      const stars = Array.from({ length: 56 }, (_, i) =>
        `<i style="left:${(i * 137.142 + 8) % 99}%;top:${(i * i * 3.81 + 17 * i + 12) % 91}%;opacity:${0.24 + ((i * 47) % 64) / 100}"></i>`,
      ).join("");
      const sky = `<div class="r-sky" aria-hidden="true"><div class="r-moon"></div><div class="r-stars">${stars}</div></div>`;
      const body = `<div class="r-conv-new" data-start>${NEW_CONVERSATION.greeting}${NEW_CONVERSATION.row}<div class="r-lake-editor">${composer({ state: "new", noAgent: true, quick: true })}</div></div>`;
      return `<div class="r-app">${sidebar({ mode: "full", active: "new", activeConversation: null })}<main class="r-main"><header class="r-titlebar"><span class="r-title" data-untitled>${esc(F.NEW_CONVERSATION_LABEL)}</span></header><div class="r-conv-center r-lake"><div class="r-conv-scroll" data-center>${sky}${body}</div></div></main></div>`;
    }
    if (o.state === "loading") {
      // Every part on its way (spec §5.4): a title bar, three thread turns, the composer inert, and
      // the right panel's own loading state.
      const turns = `<div class="r-ucol" data-part="loading-turn"><div class="r-bubble-slot">${skel("100%", "prose")}</div></div><div data-part="loading-turn">${skel("100%", "prose")}</div><div data-part="loading-turn">${skel("70%", "prose")}</div>`;
      const centerL = `<div class="r-conv-center"><div class="r-conv-scroll"><div class="r-thread">${turns}</div></div><div class="r-conv-composer">${composer({ state: "idle" })}</div></div>`;
      const mainL = `<main class="r-main r-conv-main">${titleBar({ pressed: "files", loading: true })}<div class="r-conv-cols">${centerL}</div></main>`;
      const panelL = `<aside class="r-rpanel" aria-label="右侧面板" aria-busy="true">${panelHeader({ title: "文件", switcher: false, noFullscreen: true })}<div class="r-panel-body"><div class="r-skel-list">${[56, 72, 48, 64].map((w) => `<span class="r-skel" style="width:${w}%"></span>`).join("")}</div></div></aside>`;
      return `<div class="r-app r-conv-app" aria-busy="true">${side}${mainL}${panelL}</div>`;
    }
    const running = o.state === "properties";
    const props = o.state === "properties" ? propertiesPanel() : "";
    const pressed = o.state === "properties" || o.state === "properties-sheet" ? "properties" : o.state === "file-panel" || o.state === "sheet" ? "files" : undefined;
    const kind = o.state === "subagent-panel" ? "subagent" : o.state === "properties" ? "main" : "file";
    const center = `<div class="r-conv-center"><div class="r-conv-scroll"><div class="r-thread">${thread(kind)}</div></div><div class="r-conv-composer">${composer({ state: running ? "running" : "idle" })}</div></div>`;
    const main = `<main class="r-main r-conv-main">${titleBar({ pressed })}<div class="r-conv-cols">${center}${props}</div></main>`;
    let panel = "";
    if (o.state === "file-panel") panel = `<aside class="r-rpanel" aria-label="文件预览">${filePanel("xlsx")}</aside>`;
    if (o.state === "subagent-panel") panel = rightPanel({ state: "subagent" });
    if (o.state === "sheet")
      panel = `<div class="r-scrim r-sheet-scrim"></div><aside class="r-rpanel r-sheet" role="dialog" aria-modal="true" aria-label="文件预览">${filePanel("xlsx")}</aside>`;
    // The properties panel in the narrow sheet (spec §6.16.17): the sheet is the box, its sections
    // are heading and hairline groups (no ground, radius or hairline of their own).
    if (o.state === "properties-sheet")
      panel = `<div class="r-scrim r-sheet-scrim"></div><aside class="r-sheet r-props-sheet" role="dialog" aria-modal="true" aria-label="属性"><header class="r-panel-head"><span class="r-panel-title r-grow">属性面板</span>${iconBtn("x", "关闭")}</header><aside class="r-props" data-part="properties" aria-label="${esc(K.properties)}">${["context", "extension", "files", "background"].map((st) => propSection({ state: st }).replace('class="r-psec"', 'class="r-psec" data-part="property-section" data-inset="box"')).join("")}</aside></aside>`;
    return `<div class="r-app r-conv-app"${sheet ? " data-sheet" : ""}>${side}${main}${panel}</div>`;
  }

  // Each kind renders inside a 720-wide column (`.r-col-chat`) unless it is a whole frame.
  const col = (html) => `<div class="r-chatcol">${html}</div>`;

  return {
    "conv-template": template,
    "title-bar": (o) => `<div class="r-titlebar-stage">${titleBar(o)}</div>`,
    composer: (o) => (o.sheet ? placeSheet() : o.modelSheet ? modelSheet() : col(composer(o))),
    "composer-menu": (o) => (o.state.startsWith("compact") ? composerMenu(o) : col(composerMenu(o))),
    "project-file-picker": projectFilePicker,
    "picker-menu": (o) => col(pickerMenu({ menu: o.state })),
    "mode-menu": (o) => col(modeMenu(o)),
    "quick-actions": (o) => col(quickMenu({ open: o.state === "menu", state: o.state === "hover" ? "hover" : undefined })),
    "agents-chip": (o) => {
      if (o.state === "compact-mixed") return col(compactComposer(2));
      if (o.state === "narrow") return col(compactComposer(0, true));
      const A = F.AGENTS_CHIP_FIXTURE;
      const active = { running: [A.running, A.waiting], waiting: [0, A.waiting] }[o.state] ?? [0, 0];
      return col(composer({ state: "idle", agents: { count: ["empty", "tasks"].includes(o.state) ? 0 : A.count, tasks: o.state === "tasks" ? 1 : o.state === "mixed" ? 2 : 0, running: active[0], waiting: active[1], state: o.state === "hover" ? "hover" : undefined } }));
    },
    "command-palette": (o) => col(palette(o)),
    prose: (o) => col(proseBlock(o)),
    "thinking-row": (o) => col(thinking(o)),
    "user-bubble": (o) => col(userBubble(o)),
    "run-divider": (o) => col(divider(o)),
    "tool-group": (o) => {
      if (o.state === "linked") return linkedCommand(false);
      const rows = {
        single: null,
        running: T.running,
        collapsed: T.done,
        "collapsed-failed": T.doneFailed,
        "one-object": T.oneObject,
        expanded: T.expanded,
        edited: T.diff,
      }[o.state];
      if (o.state === "single")
        return col(`<div class="r-stack">${T.single.map((t) => toolGroup([t])).join("")}</div>`);
      return col(toolGroup(rows, { open: o.state === "expanded", openRows: o.state === "expanded" ? ["t_exp_conn", "t_exp_cmd"] : [] }));
    },
    "tool-row": (o) => {
      if (o.state === "linked") return linkedCommand(true);
      const STREAMING = { streaming: T.streaming[0], "streaming-input": T.streaming[1], "streaming-guess": T.streaming[2] };
      if (STREAMING[o.state]) return col(`<div class="r-tbox">${toolRow(STREAMING[o.state])}</div>`);
      const pick = {
        default: [T.expanded[1], {}],
        hover: [T.expanded[2], { hover: true }],
        focus: [T.expanded[2], { focus: true }],
        running: [T.running[2], {}],
        failed: [T.expanded[3], {}],
        "expanded-command": [T.expanded[4], { open: true }],
        "expanded-connector": [T.expanded[1], { open: true }],
        "expanded-failed": [T.expanded[3], { open: true }],
        "large-output": [T.largeOutput[0], { open: true }],
        "expanded-images": [T.images[0], { open: true }],
        "hook-denied": [T.hookDenied[0], { open: true }],
        waiting: [T.waiting[0], {}],
        "expanded-question": [T.answered[0], { open: true }],
        "exit-code": [T.exitCode[0], {}],
        "result-facts": [T.resultFacts[0], {}],
        "auto-granted": [T.autoGranted[0], {}],
        "auto-approved": [T.autoApproved[0], {}],
        "review-approved": [T.reviewApproved[0], {}],
      }[o.state];
      // the result table stands under a single tool line (no box), as a single call draws it
      if (o.state === "result-facts") return col(toolGroup([pick[0]]));
      return col(`<div class="r-tbox">${toolRow(pick[0], pick[1])}</div>`);
    },
    "diff-block": (o) => {
      // The live forms (§6.16.10 Live), in TOOL_FIXTURES.live's order.
      const live = { live: T.live[0], "live-writing": T.live[1], "live-edit": T.live[2], "live-cut": T.live[3] }[o.state];
      if (live) {
        const l = live.live ?? {};
        const spec = {
          lines: live.diff,
          gutter: l.gutter,
          signs: !l.preview,
          pending: l.pending,
          earlier: l.totalLines ? l.totalLines - live.diff.length : 0,
          foot: l.gutter === "pending" ? "行号待定" : l.preview ? "写入预览" : "",
        };
        // the single tool line of a streaming call: the mark, the label, " · " and the progress
        return col(`<div class="r-tline" role="button" aria-expanded="true" aria-busy="true">${streamMark()}${toolLabel(live)}<span class="r-stream-progress"> · ${esc(streamProgress(live.progress))}</span>${chev(true)}</div><div class="r-tbox">${liveDiff(spec)}</div>`);
      }
      const t = T.diff[0];
      return col(`<div class="r-tline" role="button" aria-expanded="true">${toolLabel(t)}${chev(true)}</div><div class="r-tbox">${diffBlock(t, { truncated: o.state === "truncated" })}</div>`);
    },
    "approval-block": (o) => col(approval(o)),
    "network-facts": (o) => col(networkFacts(o)),
    "question-block": (o) => col(question(o)),
    "connect-block": (o) => col(connect(o)),
    "queued-message": (o) => col(queued(o)),
    "subagent-group": (o) => col(subGroup(o)),
    "inline-card": (o) => col(inlineCard(o)),
    "property-section": (o) => `<div class="r-props">${propSection(o)}</div>`,
    "right-panel": rightPanel,
    "file-card": (o) => col(fileCardBlock(o)),
    "file-outputs": (o) => col(fileOutputs(o)),
    "attachment-strip": (o) => col(`<div class="r-composer">${attachmentStrip(o)}<div class="r-composer-input r-faint">${o.state.startsWith("conversation") ? esc(F.CONVERSATION_REF_FIXTURE.message) : "帮我对一下这几个文件"}</div></div>`),
    "file-preview": filePreview,
    "html-frame": htmlFrame,
    "shared-file-page": sharedPage,
  };
};
