import {
  S,
  BOT,
  SES,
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
  computer,
  direct,
  member,
  organization,
  localTool,
} from "./shared.js";
import { PG, pgt, pright, tabsOf, tab } from "./workspace.js";
// Sidebar
const acts = (v, bot) =>
  `<span class="acts">${ib("ellipsis", `menu:${bot ? "bot" : "ses"}:${v}`, "更多")}${bot ? ib("plus", `newin:${v}`, "新对话", "x1") : ib("archive", `arch:${v}`, "归档", "x")}</span>`;
const row = (v) => {
  if (S.gone[v]) return "";
  const s = SES[v],
    offline = S.direct && S.off && s.g && s.st,
    st = offline ? "" : s.st?.();
  return `<div data-part="conversation-row" class="row sub ${S.view === v ? "on" : ""} ${st === "run" || st === "wait" ? "live" : ""} ${s.un ? "un" : ""}" role="button" tabindex="0" data-a="go:${v}">${s.g ? g(s.g, st === "run" || st === "wait" || s.un) : i(s.i)}<span data-part="label" class="lbl cut">${s.t}</span><span class="end"><span class="rest">${offline ? `<span data-part="offline" class="t3" title="电脑离线" aria-label="电脑离线">${i("laptop", "s")}</span>` : st ? mark(st) : s.time}</span>${acts(v)}</span></div>`;
};
const folder = (ic, n, v) =>
  `<div data-part="group-label" class="row fo" role="button" tabindex="0" data-a="new:${v}">${i(ic)}<span data-part="label" class="lbl cut">${n}</span><span class="end"><span class="acts">${ib("ellipsis", "menu:proj:" + v, "更多")}${ib("plus", "new:" + v, "新会话", "x1")}</span></span></div>`;
const bot = (k) => {
  const b = BOT[k],
    o = S.open[k],
    n = k === "xiaoli" ? (S.direct ? 1 : 5) : 0,
    st = bst(k);
  return `<div data-part="agent-row" class="bot ${S.view === k ? "on" : ""} ${o ? "open" : ""}" role="button" tabindex="0" data-a="${S.direct ? "newin" : "go"}:${k}" aria-label="${b.n}，${bln(k)}">${av(b.a, 38)}<div style="min-width:0"><div data-part="agent-name" class="nm cut">${b.n}</div><div data-part="agent-summary" class="ln cut ${st ? "hot" : ""}">${bln(k)}</div></div><div class="end"><span><span class="rest">${st && !(o && st === "run") ? mark(st) : st ? "" : (b.t ?? "")}</span>${acts(k, 1)}</span>${n ? `<button data-part="agent-toggle" class="cnt" data-a="fold:${k}" aria-expanded="${!!o}" aria-label="${n} 个会话">${n}${i("chevron-right")}</button>` : "<span></span>"}</div></div>${n ? `<div class="tree ${o ? "open" : ""}"><div>${S.direct ? row("limits") : `<div data-part="conversation-row" class="row sub ${S.view === k ? "live" : ""}" role="button" tabindex="0" data-a="go:${k}">${i("house")}<span data-part="label" class="lbl cut">主对话</span></div>${row("limits")}${row("codex")}${row("docs")}<div data-part="conversation-row" class="row sub" role="button" tabindex="0" data-a="go:${k}">${i("send")}<span data-part="label" class="lbl cut">提测给阿叶</span><span class="end">${mark(S.ti)}</span></div>`}</div></div>` : ""}`;
};
const nav = (ic, n, a, e = "") =>
  `<div data-part="nav-item" class="row nav ${S.view === a ? "on" : ""}" role="button" tabindex="0" data-a="go:${a}">${i(ic)}<span data-part="label" class="lbl">${n}</span><span class="end">${e}</span></div>`;
const side = () => {
  const w = S.empty ? [] : waits();
  return `<aside data-part="sidebar" class="side"><div data-part="brand-row" class="top"><button data-part="organization" class="org" data-a="menu:org"><svg class="logo" viewBox="0 0 14 10" shape-rendering="crispEdges"><path d="${logo}"/></svg>${organization}${i("chevron-down", "s")}</button><span class="sp"></span>${ib("search", "dlg:search", "搜索 ⌘K")}${ib("panel-left", "side", "收起侧栏")}</div>
${nav("square-pen", "新会话", "new", S.direct ? "" : "⌘N")}${nav(S.direct ? "inbox" : "layout-dashboard", S.direct ? "收件箱" : "总览", "over", w.length ? `<span data-part="nav-count" class="num">${w.length}</span>` : "")}${S.direct ? "" : nav("layers", "产物", "art")}${nav("clock-3", "自动化", "auto")}${nav("blocks", "插件", "plug")}
<div data-part="sidebar-scroll" class="scroll">${S.pins.length ? `<div data-part="convlist-section-label" class="sec">置顶 <i>${S.pins.length}</i></div>${S.pins.map((k) => (BOT[k] ? bot(k) : row(k))).join("")}` : ""}<div data-part="convlist-section-label" class="sec">Bot ${S.empty ? "" : `<i>${Object.keys(BOT).length}</i>`}<span class="sp"></span><span class="acts">${ib("plus", "open:botf:new", "新建 Bot")}</span></div>${S.empty ? `<div data-part="agent-row" class="bot" role="button" tabindex="0" data-a="open:botf:new"><span class="slot">${i("plus")}</span><div><div data-part="agent-name" class="nm">新建 Bot</div><div data-part="agent-summary" class="ln">常驻的帮手，会记得你</div></div></div>` : Object.keys(BOT).map(bot).join("")}
<div data-part="convlist-section-label" class="sec">会话 ${S.empty ? "" : `<i>${[...(S.direct ? ["codex"] : []), "note", "build", "flag", "slow", "icon", ...S.chats].filter((k) => !S.gone[k]).length}</i>`}<span class="sp"></span><span class="acts">${ib("plus", "new:", "新会话")}</span></div>${S.empty ? `<p data-part="empty" class="t3" style="padding:4px 16px">聊过的会出现在这里</p>` : `${folder("folder-dashed", "直接聊", "direct")}${S.chats.map(row).join("")}${row("note")}${folder("folder-git-2", "pay-core", "pay-core")}${S.direct ? row("codex") : ""}${row("build")}${row("flag")}${folder("folder-git-2", "pay-web", "pay-web")}${row("slow")}${row("icon")}${S.direct ? `<div data-part="group-label" class="row fo" role="button" tabindex="0" data-a="open:arch">${i("archive")}<span data-part="label" class="lbl">已归档</span><span class="end"><span data-part="archive-count" class="rest">${direct.archived.length - (S.un ?? []).length + Object.values(S.gone).filter(Boolean).length}</span></span></div>` : ""}`}</div>
${w.length && !w.some((x) => x[0] === S.view && w.length === 1) ? `<button data-part="pending" class="ask" data-a="go:${w[0][0]}">${dot}<b>${w.length} 件等你</b><span class="t3 cut">${w[0][1]}</span><span class="sp"></span><span class="t3">${i("chevron-right", "s")}</span></button>` : ""}
<div data-part="account" class="foot"><button data-part="organization" class="org" data-a="menu:me" style="font-weight:400"><span class="me" style="margin-left:-3px">${member[0]}</span>${member}</button><span class="sp"></span>${ib("monitor-smartphone", "menu:dev", "电脑")}${ib("settings", "open:set:look", "设置")}</div></aside>`;
};
// Composer
const queueRow = (t, n) => {
  if (S.direct && S.qe === n)
    return `<div data-part="queue-row" class="qed"><em>${n + 1}</em><input data-part="input" class="sp" aria-label="改这条" value="${t}">${ib("check", "qsave:" + n, "保存")}${ib("x", "qcancel", "不改了")}</div>`;
  return `<div data-part="queue-row"><em>${n + 1}</em><span data-part="label" class="cut sp">${t}</span>${ib("corner-down-left", "now:" + n, "现在就说")}${ib("pencil", "edit:" + n, "改一下")}${ib("x", "unq:" + n, S.direct ? "取回" : "不发了")}</div>`;
};
const modelChip = (tool, locked) => {
  if (S.nomodel) return `<span data-part="chip" class="chip t3">没有模型</span>`;
  return `<button data-part="chip" class="chip" ${locked ? "disabled" : 'data-a="menu:model"'}>${tool ? g(tool, 1) : ""}<span class="cut" style="color:var(--t1)">${tool === "codex" ? "6.3 Astra" : S.model}</span><span class="t3 hide">${S.effort}</span>${locked ? "" : i("chevron-down", "s")}</button>`;
};
const extras = (s) => {
  if (s?.p)
    return `<button data-part="chip" class="chip" data-a="menu:dev">${i("laptop", "s")}<span class="hide">${computer}</span></button><button data-part="chip" class="chip">${i("folder-git-2", "s")}${s.p}</button>${S.direct ? "" : `<button data-part="chip" class="chip hide">${i("git-branch", "s")}${s.b ?? "main"}</button>`}`;
  return `<button data-part="chip" class="chip" data-a="menu:dev">${i(S.direct ? "circle-dashed" : "laptop", "s")}${S.direct ? "不用电脑" : "用 " + computer}</button><button data-part="chip" class="chip hide" data-a="menu:plug">${i("plug", "s")}${S.direct ? "Slack、GitHub" : "群聊、代码库"}</button>`;
};
const stopIcon =
  '<svg width="10" height="10"><rect width="10" height="10" rx="2" fill="currentColor"/></svg>';
const comp = (o = {}) => {
  const v = S.view,
    d = S.drafts[v] ?? "",
    s = SES[v],
    q = v === "xiaoli" || (S.direct && v === S.qv) ? S.queue : [],
    tool = s?.g || (o.home && localTool()),
    stop = o.run && !d;
  const queue = q.length
    ? `<div data-part="queue" class="q">${q.map(queueRow).join("")}</div>`
    : "";
  const offline =
    S.off && s?.p
      ? `<div data-part="offline-notice" class="q"><div>${i("laptop", "s")}<span class="cut sp">${computer} 离线${S.direct ? "，消息最多等 10 分钟" : "。现在发的先留着，上线就送到"}</span>${S.direct ? "" : `<button data-part="button" class="btn" data-a="menu:dev">换台电脑</button>`}</div></div>`
      : "";
  const bar = `<div data-part="composer-bar" class="ctl">${S.direct && tool ? "" : ib("plus", "menu:add", "添加")}<button data-part="chip" class="chip" data-a="menu:mode" title="权限">${i("shield", "s")}<span class="hide">${S.mode}</span></button><span class="sp"></span>${modelChip(tool, S.direct && s?.g)}${S.direct && o.run && d ? `<button data-part="icon-button" class="ib" data-a="stop" aria-label="停止" title="停止">${stopIcon}</button>` : ""}<button data-part="send" class="send ${d || stop ? "go" : ""}" data-a="${stop ? "stop" : "send"}" aria-label="${stop ? "停止" : "发送"}">${stop ? stopIcon : i("arrow-up")}</button></div>`;
  const hideContext = o.home || (S.direct && (s?.g === "cc" || o.run || o.nx));
  return `<div class="dock"><div class="col">${queue}${offline}<div data-part="composer" class="comp"><div data-part="composer-field" class="field"><textarea data-part="composer-input" aria-label="消息" placeholder="${o.ph ?? "继续说…"}">${d}</textarea>${bar}</div><div data-part="composer-extras" class="strip">${o.strip ?? extras(s)}<span class="sp"></span>${hideContext ? "" : `<span data-part="context" style="display:flex;gap:6px;align-items:center" title="上下文">${ring(38)}38%</span>`}</div></div></div></div>`;
};
// Conversation
const P = (t) => `<p data-part="prose" class="p">${t.replace(/`(.+?)`/g, "<code>$1</code>")}</p>`,
  U = (t) => `<div data-part="bubble" class="u">${t}</div>`;
const tool = (k, t, m, steps) =>
  `<button data-part="tool-row" class="tool" data-a="tool:${k}" aria-expanded="${!!S.tools[k]}">${i("chevron-right", "s")}<span class="cut">${t}</span><span class="hide">· ${m}</span></button>${S.tools[k] ? `<div class="steps">${steps.map(([a, b, c]) => `<div>${i(a, "s")}<code class="cut">${b}</code><span class="hide">${c}</span></div>`).join("")}</div>` : ""}`;
const ma = (t) =>
  `<div class="ma">${ib("copy", "toast:已复制", "复制")}${S.direct ? "" : ib("git-branch", "toast:会从这里开一段新对话", "从这里另开")}<span style="margin-left:4px">${t}</span></div>`;
const status = (s, t) =>
  `<div data-part="status" class="status">${s === "wait" ? dot : wave}${t}</div>`;
const wr = (st, t, who, tm, v) =>
  `<div data-part="task-row" class="wr" role="button" tabindex="0" data-a="go:${v}"><span class="st">${mark(st)}</span><span class="cut sp">${t}</span><span class="who">${who}</span><span class="tm">${tm}</span></div>`;
const word = { run: "在做", wait: "等你", done: "完成", queue: "排队", no: "已停" };
const TI = () =>
  S.ti === "wait"
    ? `<div data-part="inline-card" class="card"><div class="hd">${dot}<b data-part="card-title" class="sp cut">提测给阿叶</b><span class="t3">先给你看一眼</span></div><div class="bd p" style="font-size:13px;line-height:22px">退款接口支持重复请求只退一次。<br><span class="t2">重点测：超时后重试、同一单并发两次、线下退款单。<br>版本 a41c9e2 · 42 项测试通过 · 文档已更新</span></div><div class="ft"><button data-part="button" class="btn" data-a="focus">改一下</button><button data-part="button" class="btn pri" data-a="ti">发给阿叶</button></div></div>`
    : S.ti === "done"
      ? P("已发给阿叶，也在群聊#pay-release 说了一声。有结论我告诉你。")
      : "";
const askCard = () => {
  const lost = S.ask === "lost";
  const body = lost ? "" : `<pre data-part="code-block">~/code/${SES.codex.p}/reports</pre>`;
  const note = lost
    ? "改动太长，没有收全，不能允许。拒绝后可以让它分几次改。"
    : "Codex 没给出改动内容，所以只能允许这一次。";
  const allow = lost
    ? ""
    : `<button data-part="button" class="btn pri" data-a="allow">允许一次 <kbd class="hide">⌘↵</kbd></button>`;
  return `<div data-part="inline-card" class="card"><div class="hd">${g("codex", 1)}<b data-part="card-title" class="sp cut">${lost ? "想修改一批文件" : "想修改文件"}</b></div><div class="bd">${body}<div data-part="approval-note" class="why${lost ? " solo" : ""}">${i("triangle-alert", "s")}<span>${note}</span></div></div><div class="ft"><span data-part="command-location" class="t3 cut">${computer} · ${SES.codex.p}</span><span class="sp"></span><button data-part="button" class="btn" data-a="deny">拒绝 <kbd class="hide">Esc</kbd></button>${allow}</div></div>`;
};
const codexToolLabel = () => {
  if (S.code === "run") {
    if (S.ask) return "正在修改文件";
    return S.direct ? "正在运行命令" : "正在运行测试，清空测试库";
  }
  if (S.code === "no") return S.ask ? "没有修改：你拒绝了" : "没有运行：你拒绝了这条命令";
  if (S.ask) return "修改了文件";
  return S.direct ? "运行了命令" : "运行了测试，42 项通过";
};
const V = {
  xiaoli() {
    const allDone = S.code === "done";
    return [
      U("退款接口加上幂等，重复请求别退两次。改完提测给阿叶，群聊里说一声。") +
        tool("a", "读了 4 个文件，在群聊找到 2 条讨论", "48 秒", [
          ["file-text", "refund/service.ts", "2 秒"],
          ["search", "idempotency", "5 处"],
          ["message-square", "#pay-release", "2 条"],
        ]) +
        P(
          "现在只按请求号去重，10 分钟就过期，超时后再重试还是会退两次。我改成存进数据库，同一个退款单只成功一次。",
        ) +
        P("代码交给你电脑上的 Codex，文档同时改：") +
        `<div data-part="task-list" class="work">${wr(S.code, "退款接口加幂等", g("codex", S.code !== "done") + "<span>Codex</span>", S.code === "run" ? "6 分 12 秒" : word[S.code], "codex")}${wr(S.doc, "更新接口文档", g("cc", S.doc !== "done") + "<span>Claude Code</span>", S.doc === "run" ? "2 分 05 秒" : word[S.doc], "docs")}${wr(S.ti, "提测给阿叶", "<span>小栗</span>", S.ti === "queue" ? "测试通过后" : word[S.ti], "xiaoli")}</div>` +
        (allDone && S.ti !== "queue" ? P("两件都做完了，42 项测试通过。提测内容写好了：") : "") +
        TI() +
        (S.extra.xiaoli ?? ""),
      S.ti === "wait"
        ? status("wait", "等你看一眼提测内容")
        : S.code === "wait"
          ? status("wait", "Codex 在等你批准一条命令")
          : S.code === "run" || S.doc === "run"
            ? status("run", S.code === "run" ? "等 Codex 跑完测试 · 1 分 42 秒" : "等文档改完")
            : ma("刚刚 · 用时 8 分钟"),
      {
        run: S.code === "run" || S.doc === "run",
        ph: S.code === "run" || S.doc === "run" ? "再说一句，会排到下一轮" : "和小栗说…",
      },
    ];
  },
  codex() {
    const A1 =
        "pnpm --filter pay-core test -- refund/service.test.ts \\\n  refund/retry.test.ts --reporter=dot \\",
      A2 =
        "  --env DATABASE_URL=postgres://" +
        (S.direct ? direct.database : "db.invalid") +
        "/pay_test \\\n  --env REFUND_TIMEOUT_MS=3000 --env REFUND_RETRY=5 \\\n  --coverage --coverage.include='src/refund/**' \\\n  --coverage.thresholds.lines=90 \\\n  --outputFile=reports/refund.xml \\",
      A3 = "  && node scripts/reset-test-db.mjs --db pay_test";
    const w = S.code === "wait";
    const commandCard = () =>
      `<div data-part="inline-card" class="card"><div class="hd">${g("codex", 1)}<b data-part="card-title" class="sp cut">想运行一条命令</b>${S.direct ? "" : `<span class="risk">${i("triangle-alert", "s")}会清空测试库</span>`}</div><div class="bd"><pre data-part="code-block">${A1}${S.full ? "\n" + A2 : `<button data-part="code-expand" class="fold-l" data-a="full">中间还有 5 行</button>`}${S.full ? "\n" : ""}${A3}</pre></div><div class="ft"><span data-part="command-location" class="t3 cut ${S.direct ? "" : "hide"}">${computer} · ${SES.codex.p}</span><span class="sp"></span><button data-part="button" class="btn" data-a="deny">拒绝 <kbd class="hide">Esc</kbd></button>${S.full ? `<button data-part="button" class="btn pri" data-a="allow">允许一次 <kbd class="hide">⌘↵</kbd></button>` : `<button data-part="button" class="btn pri" data-a="full">看完整命令</button>`}</div></div>`;
    const approval = (() => {
      if (w) return S.ask ? askCard() : commandCard();
      return tool("c2", codexToolLabel(), S.code === "run" ? "你刚才允许的" : "51 秒", [
        ["terminal", "pnpm --filter pay-core test", "42 项"],
        ["terminal", "node scripts/reset-test-db.mjs", "测试库"],
      ]);
    })();
    return [
      U("给退款接口加幂等：同一个退款单只成功一次，超时重试返回第一次的结果。加测试。") +
        tool("c1", S.direct ? "做了 9 步" : "读了 6 个文件，改了 3 个", "2 分 31 秒", [
          ["file-text", "refund/service.ts", "读"],
          ["file-pen", "refund/service.ts", "+48 −12"],
          ["file-pen", "refund/idempotency.ts", "新建"],
          ["file-pen", "refund/retry.test.ts", "+86"],
        ]) +
        P(
          "改好了：退款前先写一条幂等记录，写不进去就说明退过，直接返回上次的结果。接下来跑测试。",
        ) +
        approval +
        (S.code === "done"
          ? P(
              "全部通过。改动在 `feat/refund-idem`，" +
                (S.direct ? "还没合并。" : "还没合并，等小栗提测。"),
            )
          : S.code === "no"
            ? P("好，不跑。要我只跑测试、不清测试库吗？")
            : "") +
        (S.extra.codex ?? ""),
      w
        ? status("wait", "等你决定")
        : S.code === "run"
          ? status("run", S.direct ? "正在运行 · 12 秒" : "正在跑测试 · 12 秒")
          : ma("刚刚 · 改了 3 个文件"),
      {
        nx: S.direct && w,
        run: S.code === "run",
        ph: w
          ? "等你决定，也可以直接说怎么改"
          : S.code === "run"
            ? S.direct
              ? "补充一句，能插进这一轮就插，不能就排到下一轮"
              : "再说一句，会排到下一轮"
            : "继续说…",
      },
    ];
  },
  duty() {
    const w = S.duty === "wait";
    return [
      P(
        "2:14 支付网关 3 号机内存到了 91%，还没影响下单。查下来是日志缓冲没释放，重启能好，大约断 8 秒。",
      ) +
        (w
          ? `<div data-part="inline-card" class="card"><div class="hd">${dot}<b>现在重启吗？</b></div><div class="bd" style="padding:0 6px 6px">${["现在重启，断 8 秒", "等凌晨 2 点没人时再重启", "先不动，到 95% 再叫我"].map((t, n) => `<div data-part="task-row" class="wr" role="button" tabindex="0" data-a="duty:${n}"><kbd style="width:16px;text-align:center">${n + 1}</kbd><span class="sp cut">${t}</span>${n === 1 ? `<span class="t3">建议</span>` : ""}</div>`).join("")}</div></div>`
          : U(S.dutyA) + P("好，照这个办。做完我回一句。")) +
        (S.extra.duty ?? ""),
      w ? status("wait", "等你决定") : ma("刚刚"),
      { ph: "和值班助手说…" },
    ];
  },
  recon() {
    return [
      P("昨天的账对平了：渠道甲、乙方、丙方共 18,204 笔，差 0 笔。") +
        P("有 2 笔渠道晚到账，今早已经补上，不用处理。") +
        (S.extra.recon ?? ""),
      ma("9:00 · 每天自动"),
      { ph: "和对账助手说…" },
    ];
  },
};
const offlineStatus = () => {
  if (!S.direct)
    return `<div data-part="status" class="status">${i("laptop", "s")}等 ${computer} 上线后接着做</div>`;
  return `<div data-part="status" class="status">${i("laptop", "s")}联系不上 ${computer}，暂时不知道它做到哪了</div><div data-part="bubble" class="u" style="margin-top:20px">顺便看看图片有没有压缩。</div><div data-part="delivery-status" class="sent">等电脑上线 · 还能等 8 分钟<button data-part="link" class="lk" data-a="toast:已撤回">撤回</button></div>`;
};
const generic = (v) => {
  const s = SES[v],
    running = s.st?.() === "run";
  const steps = s.k
    ? tool("k", "在 Slack 找到 2 条讨论", "3 秒", [["message-square", "#pay-release", "2 条"]])
    : "";
  const newChat =
    S.np && v === "n2"
      ? `<div><button data-part="button" class="btn out" data-a="newpc">${i("laptop", "s")}用电脑新开一段</button></div>`
      : "";
  return [
    (s.m ? U(s.m[0]) + steps + P(s.m[1]) + newChat : "") + (S.extra[v] ?? ""),
    running ? (S.off ? offlineStatus() : status("run", "正在处理")) : ma(s.time ?? "刚刚"),
    {
      run: running && (!S.off || S.direct),
      ph: S.direct && running && !S.off ? "再说一句，会排到下一轮" : "继续说…",
    },
  ];
};
const info = (k) => {
  const b = BOT[k],
    x = k === "xiaoli",
    r = (st, t, tm, v) =>
      `<div data-part="item-row" class="rr" role="button" tabindex="0" data-a="go:${v}"><span style="width:16px;display:grid;place-items:center;color:var(--t3)">${mark(st)}</span><span class="cut sp">${t}</span><span class="t3" style="font-size:12px">${tm}</span></div>`;
  const L = [
    ["codex", "退款接口加幂等", S.code],
    ["docs", "更新接口文档", S.doc],
    ["xiaoli", "提测给阿叶", S.ti],
  ];
  const sec = (h, f, tm) => {
    const a = x ? L.filter((l) => f.includes(l[2])) : [];
    return a.length
      ? `<div data-part="section-title" class="h2">${h}</div>${a.map((l) => r(l[2], l[1], tm, l[0])).join("")}`
      : "";
  };
  const body =
    S.tab === "任务"
      ? x
        ? sec("等你", ["wait"], "") +
          sec("在做", ["run"], computer) +
          sec("排队", ["queue"], "测试通过后") +
          sec("今天完成", ["done"], "刚刚") +
          `<div data-part="section-title" class="h2">昨天</div>${r("done", "查清重复退款的 3 笔", "16:20", "limits")}`
        : `<div data-part="section-title" class="h2">最近</div>${r("done", k === "recon" ? "核对昨天的账单" : "处理 2 条告警", "今天", k)}`
      : S.tab === "记忆"
        ? `<div data-part="section-title" class="h2">只记和你有关的，别人看不到</div><div class="kv">提测前先给你看一眼，再发给测试。</div><div class="kv">pay-core 的改动先跑 refund 测试。</div><div class="kv">阿叶负责支付测试，用群聊找。</div>`
        : `<div data-part="section-title" class="h2">它用得上的文件</div>${[
            ["退款流程.md", "docs"],
            ["提测模板.md", "docs"],
          ]
            .map(
              (f) =>
                `<div data-part="item-row" class="rr">${i("file-text")}<span class="sp cut">${f[0]}</span></div>`,
            )
            .join("")}`;
  return `<aside data-part="right-panel" class="info"><div class="who">${av(b.a, 64)}<b>${b.n}</b><span>${bst(k) ? mark(bst(k)) : ""}${bln(k)}</span><span>${b.role}</span></div><div data-part="segmented" class="seg">${["任务", "记忆", "文件"].map((t) => `<button data-part="segment" class="${S.tab === t ? "on" : ""}" data-a="tab:${t}">${t}</button>`).join("")}</div>${body}</aside>`;
};
const modelNotice = () => {
  if (!S.nomodel) return "";
  const memberOnly = S.nomodel === 2;
  return `<div class="col"><div data-part="model-notice" class="tip">${i("triangle-alert", "s")}<span class="sp">组织还没有可用的模型，${memberOnly ? "请联系管理员" + direct.admin : "暂时发不出去"}</span>${memberOnly ? "" : `<button data-part="button" class="btn" data-a="open:set:models">去添加</button>`}</div></div>`;
};
const home = () => {
  const none = S.dev === "不用电脑";
  return `${S.on.lake ? `<div data-part="lake" class="lake${S.direct ? " direct" : ""}"></div>` : ""}<div data-part="greeting" class="home"><h1 data-part="heading">晚上好，${member}</h1>${comp({ home: 1, ph: S.who === "直接聊" ? "想做什么？" : `交给${S.direct && /^[A-Z]/.test(S.who) ? " " : ""}${S.who}…`, strip: `<button data-part="chip" class="chip" data-a="menu:who">${S.who === "直接聊" ? i("message-square", "s") : localTool() ? g(localTool(), 1) : av(Object.values(BOT).find((b) => b.n === S.who).a, 14)}${S.who}</button><button data-part="chip" class="chip" data-a="menu:where">${i(none ? "circle-dashed" : "laptop", "s")}${S.dev}</button>${none ? "" : `<button data-part="chip" class="chip"${S.direct ? ' data-a="menu:pj"' : ""}>${i("folder-git-2", "s")}${S.proj ?? "pay-core"}</button>`}` })}${modelNotice()}<div class="col"><div class="rec">${
    S.empty
      ? ""
      : `<div data-part="section-title" class="h2">接着上次</div>${["codex", "icon", "build"]
          .map((v) => {
            const s = SES[v],
              st = s.st?.();
            return `<div data-part="item-row" class="rr" role="button" tabindex="0" data-a="go:${v}">${g(s.g, st === "run" || s.un)}<span class="cut">${s.t}</span><span class="sp"></span><span class="t3">${st ? word[st] : s.time}</span></div>`;
          })
          .join("")}`
  }${
    S.empty
      ? `<div class="grid three">${[
          ["message-square", "先聊一句", "什么都不用装", "focus"],
          ["laptop", "连上电脑", "让 Codex、Claude Code 动手", "dlg:pc"],
          ["plus", "建一个 Bot", "长期帮你管一件事", "open:botf:new"],
        ]
          .map(
            (x) =>
              `<div data-part="card" class="ec" role="button" tabindex="0" data-a="${x[3]}"><b>${x[1]}</b><span class="t3">${x[2]}</span></div>`,
          )
          .join("")}</div>`
      : ""
  }</div></div></div>`;
};
const ttl = () => {
  const v = S.view,
    b = BOT[v],
    s = SES[v];
  if (b)
    return `<button data-part="title" class="ttl" data-a="panel">${av(b.a, 22)}<span class="cut">${b.n}</span></button>`;
  if (s)
    return `<button data-part="title" class="ttl" data-a="menu:ses:${v}">${s.g ? g(s.g, 1) : i(s.i)}<span class="cut">${s.t}</span>${i("chevron-down", "s")}</button>`;
  const p = pgt[v];
  if (!p) return "";
  const n = typeof p[0] === "function" ? p[0]() : p[0],
    T = tabsOf(v);
  return (
    (p[1]
      ? `<button data-part="title" class="ttl t2" style="font-weight:400" data-a="go:${p[1]}">${p[2]}</button><span class="t3">/</span>`
      : "") +
    `<span data-part="title" class="ttl"><span class="cut">${n}</span></span>` +
    (T
      ? `<span data-part="segmented" class="seg in">${T.map((t) => `<button data-part="segment" class="${tab(v) === t ? "on" : ""}" data-a="f:t${v}:${t}">${t}</button>`).join("")}</span>`
      : "")
  );
};
const main = () => {
  const v = S.view,
    b = BOT[v],
    n = [S.code, S.doc, S.ti].filter((x) => x === "done").length;
  let c;
  if (v === "new") c = home();
  else if (PG[v])
    c = `<div data-part="thread" class="thread"><div class="pgc ${v}">${PG[v]()}</div></div>`;
  else {
    const [h, st, o] = V[v] ? V[v]() : generic(v);
    const nu = (h.match(/class="u"/g) ?? []).length;
    c = `${nu > 1 ? `<div class="ticks">${"<i></i>".repeat(nu)}</div>` : ""}<div data-part="thread" class="thread"><div class="col">${h}${st}</div></div>${comp(o)}`;
  }
  return `<div data-part="panel" class="main"><header data-part="title-bar" class="bar">${ib("panel-left", "side", "侧栏", "only")}${ttl()}<span class="sp"></span>${v === "xiaoli" ? `<button data-part="progress" class="ghost" data-a="panel" title="进度">${ring((n / 3) * 100)}<span class="hide">${n === 3 ? "都做完了" : S.ti === "wait" ? "提测给阿叶" : S.code === "done" ? "更新接口文档" : "退款接口加幂等"}</span><span class="t3">${n}/3</span></button>` : ""}${b ? ib("plus", "newin:" + v, "新对话") + ib("panel-right", "panel", "详情") : ""}${pright(v)}</header><div data-part="panel-body" class="panel"><section class="conv">${c}</section>${b && S.panel ? info(v) : ""}</div></div>`;
};
export { side, main, P, U, V };
