import {
  computer,
  direct,
  member,
  organization,
  localTool,
  mark,
  dot,
  S,
  BOT,
  SES,
  ART,
  AUTO,
  i,
  av,
  g,
  ib,
  wave,
} from "./shared.js";
import { side, main, P, U, V } from "./conversation.js";
import { PG, AVS, inp } from "./workspace.js";
// Overlays
const pal = () => {
  const q = (S.q ?? "").toLowerCase(),
    a = [
      ...Object.entries(BOT).map(([k, b]) => [
        "go:" + k,
        av(b.a, 18),
        b.n,
        "Bot",
        [b.role, b.l].join(" "),
      ]),
      ...Object.entries(SES).map(([k, s]) => [
        "go:" + k,
        s.g ? g(s.g, 1) : i(s.i),
        s.t,
        s.p ?? "会话",
      ]),
      ...[
        S.direct ? ["over", "收件箱", "inbox"] : ["art", "产物", "layers"],
        ["auto", "自动化", "clock-3"],
        ["plug", "插件", "blocks"],
        ["set", "设置", "settings"],
      ].map((x) => ["go:" + x[0], i(x[2]), x[1], "页面"]),
    ]
      .filter((x) => !q || (x[2] + (x[4] ?? "")).toLowerCase().includes(q))
      .slice(0, 8);
  return a.length
    ? a
        .map(
          (x, n) =>
            `<button data-part="menu-item" class="mi ${n ? "" : "first"}" data-a="${x[0]}">${x[1]}<span class="sp cut">${x[2]}</span><span class="t3">${x[3]}</span></button>`,
        )
        .join("")
    : `<p class="t3 none">没找到“${(S.q ?? "").replace(/</g, "&lt;")}”</p>`;
};
const stepIcon = (n) => {
  // Detection failed at step 2, or access was disabled at step 1.
  const step = { 4: 2, 5: 1 }[S.pcs] ?? S.pcs;
  if (n < step) return mark("done");
  if (n > step) return i("circle-dashed", "s");
  if (S.pcs > 3) return i("triangle-alert", "s");
  return n === 1 ? dot : wave;
};
const connectionSteps = () => {
  if (!S.direct || !S.pcs) return `<div data-part="status" class="status">${wave}等它登录</div>`;
  const rows = [
    ["登录", member + "的 " + computer],
    ["允许它干活", S.pcs === 5 ? "电脑上已关闭" : ""],
    ["检测工具", { 3: "找到 2 个", 4: "没找到" }[S.pcs] ?? ""],
  ];
  return `<div data-part="connection-steps" class="stp">${rows.map(([label, result], n) => `<div data-part="connection-step"><span data-part="step-icon" class="st">${stepIcon(n)}</span><span data-part="label" class="sp ${n > S.pcs ? "t3" : ""}">${label}</span><span data-part="step-result" class="t3">${result}</span></div>`).join("")}</div>`;
};
const connectionNote = () => {
  const expanded = S.f.pcd === "1";
  const text = {
    1: `允许后，Capybara 能在这台电脑上用你的系统账号启动 Codex、Claude Code。随时可以关掉。<button data-part="link" class="lk" data-a="f:pcd:${expanded ? "" : "1"}">${expanded ? "收起" : "详情"}</button>${expanded ? `<br>执行账号 ${direct.account} · 不在沙箱里运行 · 服务 local-agents 1.8.0 · 10 分钟内有效` : ""}`,
    4: "没找到 Codex 或 Claude Code。在这台电脑上装好并登录后，再检测一次。",
    5: "这台电脑关掉了远程干活。在它的终端里运行 <code>capybara-device services enable</code>，再检测一次。",
  }[S.pcs];
  return text ? `<div data-part="connection-note" class="why">${text}</div>` : "";
};
const connectionActions = () => {
  if (S.pcs === 3)
    return `<span data-part="label" class="t3 sp">用哪个开始？</span>${direct.tools.map(([name, key]) => `<button data-part="button" class="btn out" data-a="pick:${name}">${g(key, 1)}${name}</button>`).join("")}`;
  const action = { 1: "允许并检测", 4: "再检测", 5: "再检测" }[S.pcs];
  return `<span data-part="label" class="t3 sp">先不连也能聊天</span><button data-part="button" class="btn" data-a="nodlg">稍后再说</button>${action ? `<button data-part="button" class="btn pri" data-a="pcok">${action}</button>` : ""}`;
};
const DL = {
  search: () =>
    `<div data-part="dialog" class="dlg pal" role="dialog" aria-label="搜索"><input data-part="search" class="pin" data-f="q" aria-label="搜索" placeholder="找会话、Bot 或页面" value="${S.q ?? ""}"><div class="pl">${pal()}</div></div>`,
  pc: () =>
    `<div data-part="dialog" class="dlg" role="dialog" aria-label="连接电脑"><h2 data-part="heading">连接一台电脑</h2><p data-part="prose" class="t3">在那台电脑的终端里粘贴这一行，登录后自动出现在这里。</p><div data-part="command" class="cmd"><code data-part="code-block" class="cut">${S.direct ? "capybara-device login --url https://capy.example.com" : "npx capybara-device connect"}</code>${ib("copy", "toast:已复制", "复制")}</div>${connectionSteps()}${connectionNote()}<div data-part="dialog-actions" class="fa">${connectionActions()}</div></div>`,
  ren: () =>
    `<div data-part="dialog" class="dlg" role="dialog" aria-label="重命名"><h2 data-part="heading">重命名</h2>${inp("ren", "名字", SES[S.id2]?.t)}<div class="fa"><button data-part="button" class="btn" data-a="nodlg">取消</button><button data-part="button" class="btn pri" data-a="doren">保存</button></div></div>`,
  del: () =>
    `<div data-part="dialog" class="dlg" role="dialog" aria-label="删除 Bot"><h2 data-part="heading">删除${BOT[S.id2]?.n}？</h2><p class="t3">它的对话和记忆会一起删掉。已经交出去的文件不受影响。</p><div class="fa"><button data-part="button" class="btn" data-a="nodlg">取消</button><button data-part="button" class="btn dng" data-a="dodel">删除</button></div></div>`,
};
// Rendering and interactions
// Values typed into the reference stay text when a view is redrawn.
const escapeInput = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const $ = (s) => document.querySelector(s);
let last;
const draw = () => {
  const sc = $(".scroll")?.scrollTop,
    th = $(".thread"),
    tt = th?.scrollTop,
    end = th && th.scrollHeight - th.scrollTop - th.clientHeight < 40,
    f = document.activeElement?.tagName === "TEXTAREA",
    pos = f && document.activeElement.selectionStart,
    fa = document.activeElement?.dataset?.a;
  document.documentElement.dataset.theme = S.theme;
  $("#app").innerHTML =
    `<div class="app ${S.fold ? "fold" : ""} ${S.drawer ? "drawer" : ""}">${side()}<div data-part="sidebar-drawer-scrim" class="scrim" data-a="side"></div>${main()}</div>${S.dlg ? `<div data-part="backdrop" class="veil" data-a="nodlg"></div>${DL[S.dlg]()}` : ""}${S.toast ? `<div class="toast" role="status">${S.toast}${S.undo ? `<button data-part="link" class="lk" data-a="undo">撤销</button>` : ""}</div>` : ""}`;
  // Keep the visible boxes fixed. Only the explicit transparent child extends a target.
  const targets =
    ".dlg .cmd button,.dlg .why button,.dlg .fa button,.sent button,.bar button,.top button,.foot button,.ctl button,.strip button,.ft button,.sets nav button,.side .acts button,.cnt,.ask,.tool,.fold-l,.sw,.selb,.side .row";
  for (const control of document.querySelectorAll(targets)) {
    const hit = document.createElement("span");
    hit.dataset.hit = "";
    // Give touch adjustment a clickable target at the actual tap point. Delegating
    // only to document lets Chromium retarget edge taps to the adjacent row.
    hit.addEventListener("click", (event) => {
      event.stopPropagation();
      handleClick(event);
    });
    hit.setAttribute("aria-hidden", "true");
    if (control.matches(".chip,.row")) control.prepend(hit);
    else control.append(hit);
  }
  if (sc) $(".scroll").scrollTop = sc;
  const t = $(".thread");
  const vk = S.view + (PG[S.view] ? (S.id ?? "") : "");
  if (t)
    t.scrollTop = PG[S.view] ? (last === vk ? tt : 0) : last === vk && !end ? tt : t.scrollHeight;
  $(".sn.on")?.scrollIntoView({ block: "nearest", inline: "center" });
  if (f && $("textarea")) {
    $("textarea").focus();
    $("textarea").setSelectionRange(pos, pos);
  } else if (fa)
    document.querySelector(`[data-a="${CSS.escape(fa)}"]`)?.focus({ preventScroll: true });
  last = vk;
  if (S.dlg) {
    const d = $(".dlg");
    (d.querySelector("input") ?? d.querySelector("button"))?.focus();
  }
};
let tt0;
const toast = (t, u) => {
  S.toast = t;
  S.undo = u;
  clearTimeout(tt0);
  tt0 = setTimeout(() => {
    S.toast = S.undo = null;
    $(".toast")?.remove();
  }, 4000);
};
const close = () => {
  $("#pop").innerHTML = "";
  document.querySelectorAll(".mo").forEach((e) => e.classList.remove("mo"));
};
const mi = (ic, t, a, x = "") =>
  `<button data-part="menu-item" class="mi ${x.includes("del") ? "del" : ""}" data-a="${a}">${ic ? i(ic) : ""}<span class="sp cut">${t}</span>${x === "on" ? i("check", "s") : ""}</button>`;
const M = {
  org: () =>
    `<div class="mh">组织</div>${mi("", organization, "noop", "on")}${mi("", "个人空间", "toast:个人空间不在这份样稿里")}<hr>${mi("users", "成员", "open:set:people") + mi("shield", "权限上限", "open:set:limits")}`,
  me: () =>
    mi(S.theme === "dark" ? "sun" : "moon", S.theme === "dark" ? "换成浅色" : "换成深色", "theme") +
    mi("settings", "设置", "open:set:look"),
  dev: () =>
    `<div class="mh">电脑</div>${mi("laptop", computer + " · 在线", "noop", "on")}<hr>${mi("plus", "连接另一台电脑", "dlg:pc")}`,
  plug: () =>
    `<div class="mh">这段对话能用</div>${mi("plug", "群聊", "noop", "on")}${mi("plug", "代码库", "noop", "on")}`,
  add: () =>
    mi("paperclip", "文件和图片", "toast:样稿里不打开系统选择框") +
    mi("at-sign", "提到文件或会话", "dlg:search"),
  mode: () =>
    [["只看不改"], ["先问我"], ["自动"], ["完全访问"]]
      .map((x) => mi("", x[0], "set:mode:" + x[0], S.mode === x[0] ? "on" : ""))
      .join(""),
  model: () =>
    `<div class="mh">模型</div>${["Opus 5.6", "Sonnet 5.6", "6.3 Astra"].map((x) => mi("", x, "set:model:" + x, S.model === x ? "on" : "")).join("")}<hr><div class="mh">思考</div><div data-part="segmented" class="seg" style="margin:2px 4px 4px">${["低", "中", "高"].map((x) => `<button data-part="segment" class="${S.effort === x ? "on" : ""}" data-a="set:effort:${x}">${x}</button>`).join("")}</div>`,
  who: () =>
    mi("message-square", "直接聊", "set:who:直接聊", S.who === "直接聊" ? "on" : "") +
    (S.direct
      ? `<hr><div class="mh">${computer} 上的</div>${direct.tools.map(([name, key]) => `<button data-part="menu-item" class="mi" data-a="set:who:${name}">${g(key, 1)}<span class="sp">${name}</span>${S.who === name ? i("check", "s") : ""}</button>`).join("")}<hr><div class="mh">Bot</div>`
      : "<hr>") +
    Object.values(BOT)
      .map(
        (b) =>
          `<button data-part="menu-item" class="mi" data-a="set:who:${b.n}">${av(b.a, 18)}<span class="sp">${b.n}</span>${S.who === b.n ? i("check", "s") : ""}</button>`,
      )
      .join(""),
  where: () =>
    mi("circle-dashed", "不用电脑", "set:dev:不用电脑", S.dev === "不用电脑" ? "on" : "") +
    mi("laptop", computer, "set:dev:" + computer, S.dev !== "不用电脑" ? "on" : ""),
  bot: (k) =>
    mi("external-link", "打开 Bot 页", "page:" + k) +
    mi("plus", "新对话", "newin:" + k) +
    "<hr>" +
    mi("pin", S.pins.includes(k) ? "取消置顶" : "置顶", "pin:" + k) +
    mi("pencil", "编辑", "open:botf:" + k) +
    "<hr>" +
    mi("pause", S.on["z_" + k] ? "恢复" : "暂停", "pause:" + k) +
    mi("trash-2", "删除", "dlg:del:" + k, "del"),
  ses: (k) =>
    mi("pencil", "重命名", "dlg:ren:" + k) +
    mi("pin", S.pins.includes(k) ? "取消置顶" : "置顶", "pin:" + k) +
    mi("git-branch", "从这里另开", "fork:" + k) +
    "<hr>" +
    mi("archive", "归档", "arch:" + k),
  proj: (k) =>
    mi("external-link", "在电脑上打开", `toast:会在 ${computer} 上打开这个文件夹`) +
    mi("plus", "新会话", "new:" + k),
  pc: () =>
    mi("pause", "暂停接活", "toast:已暂停，正在做的会做完") +
    mi("trash-2", "移除这台电脑", "toast:样稿里不移除", "del"),
  ver: () =>
    `<div class="mh">版本</div>` +
    mi("", ART[S.id][5] + " · 现在", "noop", "on") +
    mi("", "上一版 · 昨天", "toast:正在看上一版"),
  avs: () =>
    `<div class="avg">${AVS.map((a) => `<button data-a="f:bav:${a}" aria-label="${a}">${av(a, 40)}</button>`).join("")}</div>`,
  sel: (k) => {
    const O = k.startsWith("when")
      ? ["每天 9:00", "工作日 9:00", "每天 2:00", "每周五 17:00", "每周一 8:30", "有告警时"]
      : k.startsWith("who_")
        ? Object.values(BOT).map((b) => b.n)
        : k.startsWith("ask")
          ? ["先问我", "直接做"]
          : k.startsWith("quiet_")
            ? ["不打扰", "也说一声"]
            : ({
                lang: ["简体中文", "English"],
                quiet: ["22:00 到 8:00", "不设"],
                dm: ["Opus 5.6", "Sonnet 5.6", "6.3 Astra"],
                cap: ["只看不改", "先问我", "自动", "完全访问"],
                bpc: [computer, "不用电脑"],
                bpj: ["pay-core", "pay-web"],
                bwho: ["只有我", "全部成员"],
              }[k] ?? ["全部成员", "只有管理员"]);
    return O.map((o) =>
      mi(
        "",
        o,
        `f:${k}:${o.replaceAll(":", "：")}`,
        S.f[k] === o.replaceAll(":", "：") ? "on" : "",
      ),
    ).join("");
  },
};
if (S.direct) {
  M.bot = (k) =>
    mi("plus", "新对话", "newin:" + k) +
    mi("pin", S.pins.includes(k) ? "取消置顶" : "置顶", "pin:" + k) +
    mi("pencil", "编辑", "open:botf:" + k);
  M.ses = (k) =>
    mi("pencil", "重命名", "dlg:ren:" + k) +
    mi("pin", S.pins.includes(k) ? "取消置顶" : "置顶", "pin:" + k) +
    "<hr>" +
    mi("archive", "归档", "arch:" + k);
  M.proj = (k) => mi("plus", "新会话", "new:" + k);
  M.org = () =>
    `<div class="mh">组织</div>${mi("", organization, "noop", "on")}<hr>${mi("users", "成员", "open:set:people")}`;
  M.dev = () =>
    `<div class="mh">电脑</div>${mi("laptop", computer + " · " + (S.off ? "离线" : "在线"), "noop", "on")}<hr>${mi("plus", "连接另一台电脑", "dlg:pc")}`;
  M.plug = () =>
    `<div class="mh">这段对话能用</div>${mi("plug", "Slack", "noop", "on")}${mi("plug", "GitHub", "noop", "on")}`;
  M.pj = () =>
    `<div class="mh">${computer} 上的项目</div>` +
    [SES.codex.p, SES.slow.p]
      .map((x) => mi("folder-git-2", x, "set:proj:" + x, (S.proj ?? SES.codex.p) === x ? "on" : ""))
      .join("") +
    "<hr>" +
    mi("plus", "添加文件夹", `toast:会列出 ${computer} 上找到的文件夹，也可以粘贴路径`);
}
const menu = (el, k, arg) => {
  close();
  const r = el.getBoundingClientRect(),
    p = $("#pop");
  p.innerHTML = `<div class="menu" role="menu">${M[k](arg)}</div>`;
  const m = p.firstChild.getBoundingClientRect();
  p.style.left = Math.max(8, Math.min(r.left, innerWidth - m.width - 8)) + "px";
  p.style.top =
    (r.bottom + m.height + 12 > innerHeight ? r.top - m.height - 6 : r.bottom + 6) + "px";
  el.closest(".row,.bot")?.classList.add("mo");
  p.querySelector(".mi")?.focus({ preventScroll: true });
};
const add = (v, h) => (S.extra[v] = (S.extra[v] ?? "") + h),
  later = (f, ms) =>
    setTimeout(() => {
      f();
      draw();
    }, ms);
const finish = () => {
  if (S.code === "done" && S.doc === "done" && S.ti === "queue") S.ti = "wait";
};
const send = () => {
  const v = S.view,
    t = (S.drafts[v] ?? "").trim();
  if (!t) return;
  S.drafts[v] = "";
  const h = t;
  if (v === "new") {
    const id = "n" + Date.now();
    if (S.who !== "直接聊" && !localTool()) {
      const k = Object.keys(BOT).find((k) => BOT[k].n === S.who);
      S.view = k;
      add(k, U(h));
      later(() => add(k, P("收到，我先看一下。")), 900);
    } else {
      let go = 1;
      SES[id] = {
        t: h.slice(0, 18),
        g: localTool() || undefined,
        p: S.direct && S.dev !== "不用电脑" ? (S.proj ?? SES.codex.p) : undefined,
        i: "message-square",
        time: "刚刚",
        st: () => (go ? "run" : ""),
        m: null,
      };
      S.chats.unshift(id);
      S.view = id;
      add(id, U(h));
      later(() => {
        go = 0;
        add(id, P("（样稿里的示意回复）好，我来处理。"));
      }, 1400);
    }
  } else if (
    S.direct ? v === S.qv && !S.halt : v === "xiaoli" && (S.code === "run" || S.doc === "run")
  )
    S.queue.push(h);
  else {
    add(v, U(h));
    later(() => add(v, P("（样稿里的示意回复）收到。")), 900);
  }
  draw();
};
const act = (a, el) => {
  const [k, x, y] = a.split(":");
  if (S.dlg && k === "go") S.dlg = null;
  if (k === "menu") {
    menu(el, x, y);
    return;
  }
  close();
  (
    ({
      go() {
        S.view = x;
        S.drawer = 0;
        if (SES[x]) SES[x].un = 0;
      },
      fold() {
        S.open[x] = !S.open[x];
      },
      side() {
        if (innerWidth <= 760) S.drawer = !S.drawer;
        else S.fold = !S.fold;
      },
      panel() {
        S.panel = !S.panel;
      },
      page() {
        S.view = x;
        S.panel = 1;
        S.drawer = 0;
      },
      new() {
        S.view = "new";
        S.who = "直接聊";
        S.drawer = 0;
        if (x && x !== "direct") {
          S.dev = computer;
          S.proj = x;
        } else S.dev = "不用电脑";
      },
      newin() {
        S.view = "new";
        S.who = BOT[x].n;
        S.drawer = 0;
      },
      tool() {
        S.tools[x] = !S.tools[x];
      },
      tab() {
        S.tab = x;
      },
      theme() {
        S.theme = S.theme === "dark" ? "light" : "dark";
      },
      set() {
        S[x] = y;
        if (x === "who" && localTool()) S.dev = computer;
        if (x === "dev" && y === "不用电脑" && localTool()) S.who = "直接聊";
      },
      full() {
        S.full = 1;
      },
      allow() {
        S.code = "run";
        later(() => {
          S.code = "done";
          later(() => {
            S.doc = "done";
            finish();
          }, 2500);
        }, 3500);
      },
      deny() {
        S.code = "no";
      },
      ti() {
        S.ti = "done";
      },
      duty() {
        S.duty = "ok";
        S.dutyA = ["现在重启", "等凌晨 2 点再重启", "先不动"][x];
      },
      send,
      stop() {
        if (S.direct && S.view === S.qv) S.halt = 1;
        if (S.direct && S.off) toast("已请求停止，电脑上线后先停下");
        S.view === "xiaoli" || S.view === "codex"
          ? (S.code === "run" && (S.code = "no"), S.doc === "run" && (S.doc = "no"))
          : 0;
      },
      now() {
        add(S.direct ? S.qv : "xiaoli", U(S.queue.splice(x, 1)[0]));
      },
      qsave() {
        const text = $(".qed input").value.trim();
        if (text) S.queue[x] = escapeInput(text);
        S.qe = null;
      },
      qcancel() {
        S.qe = null;
      },
      edit() {
        if (S.direct) {
          S.qe = +x;
          later(() => $(".qed input")?.focus(), 0);
        } else S.drafts.xiaoli = S.queue.splice(x, 1)[0];
      },
      unq() {
        const text = S.queue.splice(x, 1)[0];
        if (S.direct && !S.drafts[S.view]) S.drafts[S.view] = text;
      },
      newpc() {
        S.drafts.new = SES[S.view].m[0];
        S.view = "new";
        S.who = "直接聊";
        S.dev = computer;
        S.drawer = 0;
      },
      unarch() {
        S.un = [...(S.un ?? []), +x];
        toast("已放回列表");
      },
      pcok() {
        S.pcs = 2;
        later(() => {
          S.pcs = 3;
        }, 1200);
      },
      pick() {
        S.dlg = null;
        S.dev = computer;
        S.who = x;
        S.empty = 0;
      },
      arch() {
        S.gone[x] = 1;
        S.pins = S.pins.filter((k) => k !== x);
        const v = S.view;
        if (v === x) S.view = "new";
        toast(`已归档“${SES[x].t}”`, () => {
          delete S.gone[x];
          S.view = v;
        });
      },
      undo() {
        S.undo?.();
        S.toast = S.undo = null;
      },
      open() {
        S.view = x;
        S.id = y;
        S.drawer = 0;
        if (x === "botf") {
          delete S.f.bn;
          delete S.f.br;
          delete S.f.bav;
        }
      },
      f() {
        S.f[x] = a.split(":").slice(2).join(":");
      },
      tog() {
        S.on[x] = !S.on[x];
      },
      settheme() {
        S.theme = x;
      },
      toast() {
        toast(a.slice(6));
      },
      dlg() {
        S.dlg = x;
        S.id2 = y;
        S.q = "";
        delete S.f.ren;
      },
      nodlg() {
        S.dlg = null;
      },
      doren() {
        SES[S.id2].t = (S.f.ren ?? SES[S.id2].t).trim() || SES[S.id2].t;
        S.dlg = null;
      },
      dodel() {
        const k = S.id2;
        delete BOT[k];
        S.pins = S.pins.filter((z) => z !== k);
        S.dlg = null;
        if (S.view === k) S.view = "new";
        toast("已删除");
      },
      pin() {
        S.pins = S.pins.includes(x) ? S.pins.filter((k) => k !== x) : [...S.pins, x];
      },
      pause() {
        S.on["z_" + x] = !S.on["z_" + x];
        toast(S.on["z_" + x] ? "已暂停，正在做的会做完" : "恢复了");
      },
      fork() {
        const id = "n" + Date.now();
        SES[id] = {
          ...SES[x],
          t: SES[x].t + "（另开）",
          time: "刚刚",
          st: null,
          p: undefined,
          i: "message-square",
          g: undefined,
        };
        S.chats.unshift(id);
        S.view = id;
      },
      inst() {
        S.on["i_" + x] = !S.on["i_" + x];
      },
      ex() {
        S.id = "new";
        S.view = "autod";
        S.f.au_new = `${x}。`;
        S.f.when_new = y;
      },
      mkauto() {
        AUTO["u" + Date.now()] = [
          (S.f.au_new ?? "").split(/[。\n]/)[0].slice(0, 16) || "新的自动化",
          "xiaoli",
          S.f.when_new ?? "每天 9:00",
          "还没跑过",
          [],
          S.f.au_new ?? "",
        ];
        S.on["a_" + Object.keys(AUTO).at(-1)] = 1;
        delete S.f.au_new;
        S.view = "auto";
        toast("已开始，第一次运行后会告诉你");
      },
      mkbot() {
        const n = (S.f.bn ?? BOT[S.id]?.n ?? "").trim();
        if (!n) {
          toast("先起个名字");
          return;
        }
        if (BOT[S.id])
          Object.assign(BOT[S.id], {
            n,
            a: S.f.bav ?? BOT[S.id].a,
            role: S.f.br ?? BOT[S.id].role,
          });
        else {
          const k = "b" + Date.now();
          BOT[k] = {
            n,
            a: S.f.bav ?? "capybara",
            role: (S.f.br ?? "").trim() || "随时可以开始",
            l: "随时可以开始",
            t: "刚刚",
          };
          V[k] = () => [
            P(`你好，我是${n}。我负责：${BOT[k].role}。先交给我一件事试试？`) + (S.extra[k] ?? ""),
            "",
            { ph: `和${n}说…` },
          ];
          S.empty = 0;
          S.id = k;
        }
        S.view = S.id;
      },
      focus() {
        later(() => $("textarea")?.focus(), 0);
      },
      noop() {},
    })[k] ?? (() => {})
  )();
  draw();
};
function handleClick(e) {
  const el = e.target.closest("[data-a]");
  if (!el) return close();
  act(el.dataset.a, el);
}
document.addEventListener("click", handleClick);
document.addEventListener("input", (e) => {
  const k = e.target.dataset?.f;
  if (k) {
    if (k === "q") {
      S.q = escapeInput(e.target.value);
      $(".pl").innerHTML = pal();
    } else S.f[k] = escapeInput(e.target.value);
    return;
  }
  if (e.target.tagName === "TEXTAREA") {
    const was = !!S.drafts[S.view];
    S.drafts[S.view] = escapeInput(e.target.value);
    if (was !== !!e.target.value) draw();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  const t = e.target,
    p = $("#pop .menu");
  if (e.key === "Escape") {
    if (p) return close();
    if (S.view === "codex" && S.code === "wait") return act("deny");
    if (S.view === "xiaoli" && (S.code === "run" || S.doc === "run")) return act("stop");
  }
  if (p && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    const a = [...p.querySelectorAll(".mi")],
      n = a.indexOf(document.activeElement);
    a[(n + (e.key === "ArrowDown" ? 1 : -1) + a.length) % a.length].focus();
    return e.preventDefault();
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    return act("dlg:search");
  }
  if (S.dlg) {
    if (e.key === "Escape") return act("nodlg");
    if (e.key === "Enter" && t.tagName === "INPUT") {
      const b = S.dlg === "search" ? $(".pl .mi") : $(".dlg .pri");
      if (b) act(b.dataset.a, b);
    }
    if (e.key === "Tab") {
      const a = [...$(".dlg").querySelectorAll("button,input")],
        n = a.indexOf(document.activeElement),
        d = e.shiftKey ? -1 : 1;
      a[(n + d + a.length) % a.length].focus();
      e.preventDefault();
    }
    return;
  }
  if (t.dataset?.f) return;
  if (t.tagName === "TEXTAREA" && e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    return send();
  }
  if (t.getAttribute?.("role") === "button" && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    return act(t.dataset.a, t);
  }
  if (
    S.view === "codex" &&
    S.code === "wait" &&
    e.key === "Enter" &&
    (e.metaKey || e.ctrlKey) &&
    S.ask !== "lost"
  )
    act(S.full ? "allow" : "full");
  if (S.view === "duty" && S.duty === "wait" && t.tagName !== "TEXTAREA" && "123".includes(e.key))
    act("duty:" + (e.key - 1));
});
draw();
document.body.dataset.ready = "1";
