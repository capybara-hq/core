import { fixture, icons, avatars, logo } from "./assets.js";
const {
  computer,
  direct,
  bots: BOT,
  sessions: SES,
  artifacts: ART,
  automations: AUTO,
  plugins: PLUG,
  settings: SETS,
  members,
} = fixture;
const start = JSON.parse(document.querySelector("[data-ref-block]").dataset.start);
const theme = new URLSearchParams(location.search).get("theme");
if (theme === "dark" || theme === "light") start.theme = theme;

const S = Object.assign(
  {
    view: "xiaoli",
    theme: "dark",
    code: "run",
    doc: "run",
    ti: "queue",
    duty: "wait",
    open: { xiaoli: 1 },
    panel: 0,
    tab: "任务",
    full: 0,
    tools: {},
    drafts: {},
    queue: [],
    extra: {},
    f: {},
    on: {
      lake: 1,
      n1: 1,
      n3: 1,
      n4: 1,
      m1: 1,
      m2: 1,
      m3: 1,
      l1: 1,
      l2: 1,
      a_recon: 1,
      a_week: 1,
      a_duty: 1,
      p_local: 1,
      p_mem: 1,
      p_collab: 1,
      p_chat: 1,
      p_gh: 1,
      b_local: 1,
      b_mem: 1,
      b_chat: 1,
      bpro: 1,
    },
    pins: [],
    gone: {},
    mode: "自动",
    model: "Opus 5.6",
    effort: "中",
    who: "直接聊",
    dev: "不用电脑",
    chats: [],
  },
  start,
);
const i = (n, c = "") =>
  n === "folder-dashed"
    ? `<svg class="i ${c}" viewBox="0 0 24 24" stroke-dasharray="3 3.2">${icons.folder}</svg>`
    : `<svg class="i ${c}" viewBox="0 0 24 24" aria-hidden="true">${icons[n]}</svg>`;
const av = (k, s) =>
  `<svg data-part="avatar" class="av" width="${s}" height="${s}" viewBox="-1 -1 14 14" shape-rendering="crispEdges" style="background:var(--cb-${avatars[k].ground})" aria-hidden="true">${avatars[k].paths}</svg>`;
const g = (k, c) =>
  k === "cc"
    ? `<svg class="g cc ${c ? "c" : ""}" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">${[
        0, 1, 2, 3, 4,
      ]
        .map((n) => {
          const a = (n * Math.PI) / 5 + 0.3,
            x = Math.cos(a) * 5.6,
            y = Math.sin(a) * 5.6;
          return `<path d="M${8 - x} ${8 - y}L${8 + x} ${8 + y}"/>`;
        })
        .join("")}</svg>`
    : `<svg class="g codex ${c ? "c" : ""}" viewBox="0 0 16 16"><rect x="1.5" y="2" width="13" height="12" rx="4" fill="currentColor"/><path d="M5 6l2 2-2 2M8.6 10.2h2.4" stroke="var(--cb-sidebar)" stroke-width="1.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const wave = `<span data-part="working" class="wave" role="img" aria-label="在做"><i></i><i></i><i></i><i></i></span>`,
  dot = `<span data-part="waiting" class="dot" role="img" aria-label="等你"></span>`;
const ring = (p) =>
  `<svg class="ring" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.5"/><circle class="v" cx="7" cy="7" r="5.5" pathLength="100" stroke-dasharray="${p} 100"/></svg>`;
const ib = (n, a, l, x = "") =>
  `<button data-part="icon-button" class="ib ${x}" data-a="${a}" aria-label="${l}" title="${l}">${i(n)}</button>`;
const mark = (s) =>
  s === "run"
    ? wave
    : s === "wait"
      ? dot
      : s === "done"
        ? `<span class="ok">${i("check", "s")}</span>`
        : s === "queue"
          ? i("clock-3", "s")
          : "";
SES.codex.st = () => S.code;
if (S.direct) {
  Object.assign(BOT.xiaoli, direct.assistant);
  BOT.recon.l = BOT.recon.role;
  BOT.duty.l = BOT.duty.role;
  delete SES.docs;
  Object.assign(SES.limits, { k: 1, m: direct.limits });
  Object.assign(SES.note, { k: 1, m: direct.note });
  if (S.np) {
    SES.n2 = direct.n2;
    S.chats = ["n2"];
  }
  if (S.qv) {
    SES.n1 = { ...direct.n1, st: () => (S.halt ? "" : "run") };
    S.chats = ["n1"];
  }
} else SES.docs.st = () => S.doc;
const member = S.direct ? direct.member : members[0][0];
const organization = S.direct ? direct.organization : "示例组织";
const localTool = () => S.direct && direct.tools.find(([name]) => name === S.who)?.[1];
if (localTool()) S.dev = computer;
SES.slow.st = () => "run";

const waits = () =>
  [
    S.code === "wait" && ["codex", S.ask ? "Codex 想修改文件" : "Codex 想运行命令"],
    !S.direct && S.ti === "wait" && ["xiaoli", "提测内容等你看"],
    !S.direct && S.duty === "wait" && ["duty", "要不要重启网关"],
  ].filter(Boolean);
const bst = (k) => {
  if (S.direct) return "";
  if (k === "duty") return S.duty === "wait" ? "wait" : "";
  if (k !== "xiaoli") return "";
  if (S.code === "wait" || S.ti === "wait") return "wait";
  return S.code === "run" || S.doc === "run" ? "run" : "";
};
const bln = (k) => {
  if (S.direct) return BOT[k].l;
  if (k === "duty" && S.duty !== "wait") return "已按你说的处理";
  if (k !== "xiaoli") return BOT[k].l;
  if (S.code === "wait") return "等你：Codex 想运行命令";
  if (S.ti === "wait") return "等你：提测内容看一眼";
  const r = [S.code, S.doc].filter((x) => x === "run").length;
  return r
    ? `${r} 件在做${S.ti === "queue" ? " · 1 件排队" : ""}`
    : S.ti === "done"
      ? "提测已发给阿叶"
      : "都做完了";
};
export {
  computer,
  direct,
  member,
  organization,
  localTool,
  S,
  BOT,
  SES,
  ART,
  AUTO,
  PLUG,
  SETS,
  members,
  i,
  av,
  g,
  wave,
  dot,
  ring,
  ib,
  mark,
  waits,
  bst,
  bln,
  logo,
};
