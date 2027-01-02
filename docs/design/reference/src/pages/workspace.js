import {
  computer,
  direct,
  g,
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
  ib,
  mark,
  waits,
} from "./shared.js";
// Workspace views
const sw = (k, l) =>
  `<button data-part="switch" class="sw" role="switch" aria-checked="${!!S.on[k]}" aria-label="${l}" data-a="tog:${k}"><i></i></button>`;
const lr = (ic, t, d, end, a) =>
  `<div data-part="list-row" class="lr" ${a ? `role="button" tabindex="0" data-a="${a}"` : ""}>${ic}<span data-part="item-title" class="lt cut"><b>${t}</b><span class="t3">${d}</span></span><span class="le">${end}</span></div>`;
const tile = (n, c = "") => `<span class="tile ${c}">${i(n)}</span>`,
  sec = (t, h, x = "") =>
    `<section class="sx"><div data-part="section-head" class="sh"><b>${t}</b>${x}</div>${h}</section>`,
  box = (h) => `<div data-part="box" class="bx">${h}</div>`;
const fr = (t, d, c) =>
  `<div data-part="field-row" class="fr"><span class="sp"><span class="ft1">${t}</span>${d ? `<span class="t3 fd">${d}</span>` : ""}</span>${c}</div>`;
const sel = (k, v) =>
  `<button data-part="select" class="selb" data-a="menu:sel:${k}"><span class="cut">${S.f[k] ?? v}</span>${i("chevron-down", "s")}</button>`;
const inp = (k, ph, v = "") =>
  `<input class="inp" data-f="${k}" aria-label="${ph}" placeholder="${ph}" value="${S.f[k] ?? v}">`;

const pv = (k) =>
  k === "表格"
    ? `<div class="pv tb">${"<i></i>".repeat(20)}</div>`
    : k === "网页"
      ? `<div class="pv wb"><i style="height:78%"></i><i style="height:41%"></i><i style="height:64%"></i><i style="height:22%"></i></div>`
      : `<div class="pv dc"><b></b><i></i><i></i><i style="width:62%"></i><i></i><i style="width:44%"></i></div>`;

const PC = () =>
  box(
    lr(
      tile("laptop"),
      computer,
      "3 个项目 · Codex、Claude Code",
      `<span class="t3">在线</span>${ib("ellipsis", "menu:pc", "更多")}`,
    ) +
      lr(
        tile("monitor-smartphone"),
        "公司台式机",
        "上次在线：昨天 19:20",
        `<span class="t3">离线</span>${ib("ellipsis", "menu:pc", "更多")}`,
      ),
  );
const SET = {
  look: () =>
    sec(
      "外观",
      box(
        fr(
          "主题",
          "",
          `<span data-part="segmented" class="seg in"><button data-part="segment" class="${S.theme === "dark" ? "on" : ""}" data-a="settheme:dark">深色</button><button data-part="segment" class="${S.theme === "light" ? "on" : ""}" data-a="settheme:light">浅色</button></span>`,
        ) +
          fr("语言", "", sel("lang", "简体中文")) +
          fr("首页湖景", "只在新会话页出现", sw("lake", "首页湖景")) +
          fr("减少动态效果", "", sw("calm", "减少动态效果")),
      ),
    ),
  notify: () =>
    sec(
      "什么时候叫我",
      box(
        fr("等我决定时", "审批、提问、提测前确认", sw("n1", "等我决定时")) +
          fr("做完时", "离开页面后才提醒", sw("n2", "做完时")) +
          fr("失败时", "", sw("n3", "失败时")),
      ),
    ) +
    sec(
      "发到哪",
      box(
        fr("浏览器", "", sw("n4", "浏览器")) +
          fr("群聊私信", "", sw("n5", "群聊私信")) +
          fr("安静时段", "只留等我决定的", sel("quiet", "22:00 到 8:00")),
      ),
    ),
  pc: () =>
    sec(
      "我的电脑",
      PC(),
      `<button data-part="button" class="btn" data-a="dlg:pc">${i("plus", "s")}连接电脑</button>`,
    ) + `<p class="t3 note">只有你能用自己登记的电脑。同事交活给你，要你同意后才会在这里运行。</p>`,
  people: () =>
    sec(
      "成员 4",
      `<div class="tbl"><div class="th"><span>名字</span><span>角色</span><span class="hide">能用的 Bot</span><span class="hide">最近活动</span></div>${members.map((r) => `<div data-part="row" class="tr"><span class="cut"><span class="me">${r[0][0]}</span>${r[0]}</span><span>${r[1]}</span><span class="t3 cut hide">${r[2]}</span><span class="t3 hide">${r[3]}</span></div>`).join("")}</div>`,
      `<button data-part="button" class="btn" data-a="toast:邀请链接已复制，7 天内有效">${i("plus", "s")}邀请</button>`,
    ),
  models: () =>
    sec(
      "可以选的模型",
      box(
        [
          ["Opus 5.6", "m1", "复杂的活"],
          ["Sonnet 5.6", "m2", "日常对话"],
          ["6.3 Astra", "m3", "写代码"],
        ]
          .map((m) => fr(m[0], m[2], sw(m[1], m[0])))
          .join(""),
      ),
    ) +
    sec(
      "默认",
      box(
        fr("新会话用", "每个人可以随时换", sel("dm", "Opus 5.6")) +
          fr("每月预算", "用到八成提醒管理员", inp("bud", "金额", "¥ 20,000")),
      ),
    ),
  limits: () =>
    sec(
      "本地智能体最多能做到",
      box(
        fr("电脑上的权限", "成员只能选更严的，不能更松", sel("cap", "自动")) +
          fr("本地会话能用连接器", "群聊、代码库等", sw("l1", "本地会话能用连接器")) +
          fr("跨人交活", "首次要对方同意", sw("l2", "跨人交活")),
      ),
    ) +
    sec(
      "任何人都要先问",
      box(
        fr("发布到线上", "", `<span class="t3">固定</span>`) +
          fr("删除数据", "", `<span class="t3">固定</span>`),
      ),
    ),
  log: () =>
    sec(
      "操作记录",
      `<div class="tbl log"><div class="th"><span>做了什么</span><span>谁</span><span class="hide">在哪</span><span>时间</span></div>${[
        ["批准运行测试命令", "小舟", "pay-core", "刚刚"],
        ["把提测交给阿叶", "小栗", "群聊", "5 分钟前"],
        ["打开“本地智能体”插件", "小舟", "插件", "昨天"],
        ["拒绝重启网关", "小舟", "值班助手", "周三"],
      ]
        .map(
          (r) =>
            `<div data-part="row" class="tr"><span class="cut">${r[0]}</span><span>${r[1]}</span><span class="t3 hide">${r[2]}</span><span class="t3">${r[3]}</span></div>`,
        )
        .join("")}</div>`,
    ),
};
const AVS = [
  "owl",
  "capybara",
  "fox",
  "panda",
  "penguin",
  "whale",
  "turtle",
  "rabbit",
  "elephant",
  "black-bear",
];
const tabsOf = (v) =>
  ({
    over: ["全部", "会话", "Bot"],
    art: ["全部", "文档", "表格", "网页"],
    plug: ["已装", "发现"],
  })[v];
const tab = (v) => S.f["t" + v] ?? tabsOf(v)?.[0];
const PG = {
  arch: () =>
    sec(
      "已归档",
      direct.archived
        .map(([tool, title, project, date], n) => {
          if (S.un?.includes(n)) return "";
          return lr(
            `<span class="st">${g(tool)}</span>`,
            title,
            project,
            `<span data-part="date" class="t3">${date}</span><button data-part="button" class="btn" data-a="unarch:${n}">放回列表</button>`,
          );
        })
        .join(""),
    ),
  over() {
    const t = tab("over"),
      w = waits(),
      r = (st, n, d, tm, v) => ({
        b: !!BOT[v],
        h: lr(
          `<span class="st">${mark(st)}</span>`,
          n,
          d,
          `<span class="t3">${tm}</span>`,
          "go:" + v,
        ),
      }),
      F = (a) =>
        a
          .filter((x) => t === "全部" || (t === "Bot") === x.b)
          .map((x) => x.h)
          .join("");
    const run = [
      ["codex", S.code, "正在跑测试"],
      ["docs", S.doc, "错误码表还差两行"],
      ["slow", "run", "先出页面，再补优惠券"],
    ].filter((x) => x[1] === "run");
    const A = [
      [
        "等你",
        F(
          w.map((x) => r("wait", x[0] === "codex" ? SES.codex.t : BOT[x[0]].n, x[1], "刚刚", x[0])),
        ),
      ],
      ["在做", F(run.map((x) => r("run", SES[x[0]].t, x[2], SES[x[0]].p, x[0])))],
      [
        "今天完成",
        F([
          r("done", "对账助手", "昨天的账对平了，差 0 笔", "9:00", "recon"),
          r("done", "升级构建脚本", "构建从 74 秒降到 31 秒", "2 小时", "build"),
        ]),
      ],
    ].filter((x) => x[1]);
    return A.map((x) => sec(x[0], x[1])).join("");
  },
  art() {
    const t = tab("art");
    return `<div class="grid">${Object.entries(ART)
      .filter(([, a]) => t === "全部" || a[1] === t)
      .map(
        ([k, a]) =>
          `<div data-part="card" class="ac" role="button" tabindex="0" data-a="open:artd:${k}">${pv(a[1])}<div class="am"><b class="cut">${a[0]}</b><span class="t3 cut">${a[2]} · ${a[5]} · ${a[4]}</span></div></div>`,
      )
      .join("")}</div>`;
  },
  artd() {
    const a = ART[S.id];
    return `<article data-part="document" class="doc"><h1 data-part="heading">${a[0]}</h1><p class="t3">${a[2]}写于${a[4]} · <button data-part="link" class="lk" data-a="go:${a[3]}">看是哪次对话做的</button></p>${
      a[1] === "表格"
        ? `<div class="tbl log"><div class="th"><span>渠道</span><span>笔数</span><span class="hide">金额</span><span>差额</span></div>${[
            ["渠道甲", "9,412", "¥ 1,204,331"],
            ["乙方", "7,980", "¥ 866,120"],
            ["丙方", "812", "¥ 430,905"],
          ]
            .map(
              (r) =>
                `<div data-part="row" class="tr"><span>${r[0]}</span><span>${r[1]}</span><span class="hide">${r[2]}</span><span>0</span></div>`,
            )
            .join("")}</div>`
        : a[1] === "网页"
          ? `<div class="pv wb big"><i style="height:78%"></i><i style="height:41%"></i><i style="height:64%"></i><i style="height:22%"></i></div><p>首屏从 2.9 秒降到 1.4 秒，优惠券晚 0.3 秒补上。</p>`
          : `<h2 data-part="heading">变了什么</h2><p>同一个退款单只会成功一次。超时后再请求，直接返回第一次的结果。</p><h2 data-part="heading">怎么调用</h2><p>带上 <code>Idempotency-Key</code>，线下退款用退款单号。</p><pre data-part="code-block">POST /refunds\nIdempotency-Key: refund_example_0001</pre><h2 data-part="heading">重试</h2><p>收到 409 说明上一次还没结束，等 2 秒再查。</p>`
    }</article>`;
  },
  auto() {
    return (
      sec(
        "正在用",
        Object.entries(AUTO)
          .map(([k, a]) =>
            lr(
              av(BOT[a[1]]?.a ?? "owl", 28),
              a[0],
              `${BOT[a[1]]?.n ?? "小栗"} · ${a[3]}`,
              `<span class="t3 hide">${a[2]}</span>${sw("a_" + k, a[0])}`,
              "open:autod:" + k,
            ),
          )
          .join(""),
      ) +
      sec(
        "从例子开始",
        `<div class="grid three">${[
          ["早上整理", "汇总昨晚的新消息和要你处理的事", "工作日 9:00"],
          ["夜间测试", "跑完整的测试，说明失败原因", "每天 2:00"],
          ["合同到期提醒", "到期前 30 天列出来", "每周一"],
        ]
          .map(
            (x) =>
              `<div data-part="card" class="ec" role="button" tabindex="0" data-a="ex:${x[0]}:${x[2].replace(":", "：")}"><b>${x[0]}</b><span class="t3">${x[1]}</span><span class="t3 tm1">${x[2]}</span></div>`,
          )
          .join("")}</div>`,
      )
    );
  },
  autod() {
    const a = AUTO[S.id] ?? ["", "recon", "每天 9:00", "", [], ""],
      nw = !AUTO[S.id];
    return (
      sec(
        "做什么",
        box(
          `<textarea data-part="textarea" class="ta" data-f="au_${S.id}" aria-label="做什么" placeholder="像跟同事交代一样写：看什么、怎么算做完、什么情况要问你">${S.f["au_" + S.id] ?? a[5]}</textarea>`,
        ),
      ) +
      sec(
        "什么时候、谁来做",
        box(
          fr("时间", "", sel("when_" + S.id, a[2])) +
            fr("交给", "", sel("who_" + S.id, BOT[a[1]].n)) +
            fr("要动线上时", "", sel("ask_" + S.id, "先问我")) +
            fr("没有新情况时", "", sel("quiet_" + S.id, "不打扰")),
        ),
      ) +
      (a[4].length
        ? sec(
            "最近几次",
            a[4]
              .map((x) => {
                const [q, w, e] = x.split("|");
                return lr(
                  `<span class="st">${mark(w.includes("等你决定") ? (S.duty === "wait" ? "wait" : "done") : "done")}</span>`,
                  q,
                  w,
                  `<span class="t3">${e}</span>`,
                  "go:" + a[1],
                );
              })
              .join(""),
          )
        : "") +
      (nw
        ? `<div class="fa"><button data-part="button" class="btn" data-a="go:auto">取消</button><button data-part="button" class="btn pri" data-a="mkauto">开始使用</button></div>`
        : "")
    );
  },
  plug() {
    const t = tab("plug");
    return t === "已装"
      ? sec(
          "官方",
          ["local", "mem", "collab", "flow"]
            .map((k) =>
              lr(
                tile(PLUG[k][0]),
                PLUG[k][1],
                PLUG[k][2],
                sw("p_" + k, PLUG[k][1]),
                "open:plugd:" + k,
              ),
            )
            .join(""),
        ) +
          sec(
            "连接器",
            ["chat", "gh"]
              .map((k) =>
                lr(
                  tile(PLUG[k][0]),
                  PLUG[k][1],
                  PLUG[k][2],
                  sw("p_" + k, PLUG[k][1]),
                  "open:plugd:" + k,
                ),
              )
              .join(""),
          )
      : sec(
          "组织可以装",
          [
            ["layers", "共享文档", "读写你有权限的文档", "fs"],
            ["clock-3", "值班表", "知道现在该找谁", "ro"],
            ["book-open", "合同助手", "比对条款，标出改动", "ct"],
          ]
            .map((x) =>
              lr(
                tile(x[0]),
                x[1],
                x[2],
                `<button data-part="button" class="btn" data-a="inst:${x[3]}">${S.on["i_" + x[3]] ? `${i("check", "s")}已装` : "安装"}</button>`,
              ),
            )
            .join(""),
        );
  },
  plugd() {
    const k = S.id,
      p = PLUG[k];
    return `<div data-part="page-header" class="ph">${tile(p[0], "xl")}<div class="sp"><h1 data-part="heading">${p[1]}</h1><p class="t3">${p[2]}</p></div>${sw("p_" + k, p[1])}</div>${sec("装上后能做", box(p[4].map((x) => `<div class="li">${i("check", "s")}${x}</div>`).join("")))}${sec("它会用到", box(p[5].map((x) => `<div class="li">${i("shield", "s")}${x}</div>`).join("")))}${sec("谁能用", box(fr("范围", "管理员决定", sel("pr_" + k, "全部成员"))))}`;
  },
  set() {
    const c = S.id ?? "look";
    return `<div class="sets"><nav aria-label="设置">${SETS.map((s) => (s.length === 1 ? `<div data-part="section-title" class="h2">${s[0]}</div>` : `<button data-part="settings-nav" class="sn ${c === s[0] ? "on" : ""}" data-a="open:set:${s[0]}">${i(s[2])}${s[1]}</button>`)).join("")}</nav><div class="sb">${SET[c]()}</div></div>`;
  },
  botf() {
    const e = BOT[S.id],
      a = S.f.bav ?? e?.a ?? "capybara";
    return `<div data-part="page-header" class="ph"><button data-part="avatar-button" class="avb" data-a="menu:avs" aria-label="换头像">${av(a, 64)}</button><div class="sp"><input data-part="input" class="nmi" data-f="bn" aria-label="名字" placeholder="给它起个名字" value="${S.f.bn ?? e?.n ?? ""}"><p class="t3">点头像可以换</p></div></div>${sec("负责什么", box(`<textarea data-part="textarea" class="ta" data-f="br" aria-label="负责什么" placeholder="它管什么、不管什么、做完怎么交给你">${S.f.br ?? e?.role ?? ""}</textarea>`))}${sec("能用什么", box(["local", "mem", "collab", "chat", "gh"].map((k) => fr(PLUG[k][1], PLUG[k][2], sw("b_" + k, PLUG[k][1]))).join("")))}${sec("在哪干活", box(fr("电脑", "不选也能聊天和用连接器", sel("bpc", computer)) + fr("项目", "", sel("bpj", "pay-core"))))}${sec("谁能用", box(fr("范围", "每个人和它的对话、记忆互相看不到", sel("bwho", "只有我")) + fr("主动找我", "有结果或要决定时才说话", sw("bpro", "主动找我"))))}<div class="fa"><button data-part="button" class="btn" data-a="go:${e ? S.id : "new"}">取消</button><button data-part="button" class="btn pri" data-a="mkbot">${e ? "保存" : "创建"}</button></div>`;
  },
};
const pgt = {
  arch: ["已归档"],
  over: [S.direct ? "收件箱" : "总览"],
  art: ["产物"],
  artd: [() => ART[S.id][0], "art", "产物"],
  auto: ["自动化"],
  autod: [() => AUTO[S.id]?.[0] ?? "新的自动化", "auto", "自动化"],
  plug: ["插件"],
  plugd: [() => PLUG[S.id][1], "plug", "插件"],
  set: ["设置"],
  botf: [() => (BOT[S.id] ? `编辑${BOT[S.id].n}` : "新建 Bot")],
};
const pright = (v) =>
  ({
    auto: `<button data-part="button" class="btn" data-a="open:autod:new">${i("plus", "s")}新建</button>`,
    artd: `<button data-part="button" class="btn hide" data-a="menu:ver">${ART[S.id]?.[5]}${i("chevron-down", "s")}</button><button data-part="button" class="btn" data-a="toast:链接已复制，组织里的人能打开">分享</button>`,
    autod: AUTO[S.id]
      ? `<button data-part="button" class="btn" data-a="toast:开始跑了，结果会出现在“最近几次”">跑一次</button>`
      : "",
  })[v] ?? "";
export { PG, pgt, pright, tabsOf, tab, AVS, inp };
