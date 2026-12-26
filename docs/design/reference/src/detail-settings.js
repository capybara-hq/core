// Desktop reference drawings for §5.2 and §5.8. The copy and counts are the fixed examples
// in the catalog's template-loading-blocks. Only the data-dependent regions become placeholders.
window.__CB_EXTRA__ = () => {
  const bar = (width, size = "body") =>
    `<span class="r-skel-text" data-part="skeleton-text" data-size="${size}" style="width:${width}%"><span class="r-skel-bar" data-part="skeleton-bar"></span></span>`;
  const box = (width) =>
    `<span class="r-skel-box" data-part="skeleton-box" data-box="default"${width ? ` style="width:${width}px"` : ""}></span>`;
  const button = (label, variant = "default", disabled = false) =>
    `<button class="r-btn" data-variant="${variant}"${disabled ? " disabled" : ""}>${label}</button>`;
  const hint = (text) => `<span class="r-small r-muted">${text}</span>`;
  const card = (title, content, action = "", part = "card") =>
    `<section class="r-lcard" data-part="${part}">
      <header class="r-lcard-head"><div class="r-paper-fill">${title}</div>${action}</header>
      <div class="r-lcard-body">${content}</div>
    </section>`;

  function paper(loading, head, body, footer = "") {
    return `<div class="r-tpl" aria-busy="${loading}">
      <div class="r-paper-band"><header class="r-tpl-head r-ph">${head}</header></div>
      <div class="r-paper-band r-paper-scroll"><div class="r-tpl-main" data-part="content">${body}</div></div>
      ${footer}
    </div>`;
  }

  function title(loading, label, actions = "") {
    return `<div class="r-ph-row">
      <div class="r-ph-text">${loading ? bar(30, "title") : `<h1 class="r-ph-title">${label}</h1>`}</div>
      ${actions ? `<div class="r-ph-actions">${actions}</div>` : ""}
    </div>`;
  }

  function facts(loading, rows, paired = false, width = 8) {
    const pairs = rows.map(([key, value]) => {
      const size = paired && !loading ? "" : ` style="width:${width}ch"`;
      return `<div class="r-lkv-row" data-part="key-value-row">
        <dt class="r-muted"${size}>${loading ? bar(100) : key}</dt>
        <dd class="r-lkv-value">${loading ? bar(55) : value}</dd>
      </div>`;
    });
    return `<dl class="r-lkv${paired ? " r-paper-pairs" : ""}">${pairs.join("")}</dl>`;
  }

  function replicas(loading) {
    const rows = loading
      ? [52, 40, 60, 44, 36]
          .map(
            (w) =>
              `<tr class="r-row-skel"><td><span class="r-skel" style="width:${w}%"></span></td></tr>`,
          )
          .join("")
      : "<tr><td>api-1</td></tr>";
    return `<div class="r-lstack">${hint("副本")}
      <div class="r-table"><table><thead><tr><th>副本</th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>`;
  }

  function detail({ state }) {
    const loading = state.startsWith("loading");
    const content = state.endsWith("content");
    const actions = loading ? box(72).repeat(2) : button("编辑") + button("试运行", "secondary");
    const path = loading
      ? '<span class="r-ink">agents</span>'
      : '<a href="#">agents</a><span>/</span><span class="r-ink">研究助手</span>';
    const head = `<nav class="r-ph-crumb"><a href="#">capybara</a><span>/</span>${path}</nav>
      ${title(loading, "研究助手", actions)}
      <div class="r-ph-tabs"><div class="r-ph-tablist" role="tablist">
        <span role="tab" aria-selected="true">概要</span><span role="tab">运行</span><span role="tab">配置</span>
      </div></div>`;
    const values = facts(
      loading,
      [
        ["创建者", "grant"],
        ["模型", "claude-sonnet"],
        ["版本", "v12"],
        ["可见性", "组织"],
      ],
      content,
    );
    if (content) {
      const commands = loading ? box(88).repeat(2) : button("停用") + button("升级", "secondary");
      return paper(
        loading,
        head,
        `<div class="r-paper-stack">${values}
        <div class="r-paper-actions">${commands}</div>${replicas(loading)}</div>`,
      );
    }
    const sections = loading
      ? card(bar(30), bar(100) + bar(70) + bar(55), "", "loading-card").repeat(2)
      : card(
          "概要",
          '<span>研究助手负责检索资料并整理成带出处的摘要。</span><span class="r-muted">最近一次发布在三天前。</span>',
        ) + card("最近运行", "128 次运行，3 次失败。");
    return paper(loading, head, `<div data-part="detail-facts">${values}</div>${sections}`);
  }

  function section(name, description, controls, flush = false) {
    const intro = name
      ? `<h2 class="r-h2">${name}</h2><p class="r-prose-small r-muted">${description}</p>`
      : bar(45, "heading") + bar(70);
    return `<section class="r-form-section r-form-section-stacked">
      <div class="r-form-intro">${intro}</div>
      <div class="r-form-card${flush ? " r-form-card-flush" : ""}">${controls}</div>
    </section>`;
  }

  function field(loading, label, value) {
    const control = value
      ? `<input class="r-input" value="${value}">`
      : `<button class="r-input r-select-field"><span class="r-select-value">使用默认</span><i data-icon="chevron-down" data-size="14"></i></button>`;
    return `<label class="r-field">${loading ? bar(30) + box() : `<span>${label}</span>${control}`}</label>`;
  }

  function organisation(loading) {
    const info = field(loading, "组织名称", "示例组织") + field(loading, "时区", "UTC+8 北京");
    return (
      section(!loading && "组织信息", "名称显示在顶栏与邀请邮件中。", info) +
      section(!loading && "安全", "登录与会话的规则。", field(loading, "会话时长", "12 小时"))
    );
  }

  function footer(loading) {
    return `<footer class="r-paper-band r-paper-footer" data-part="action-row"><div class="r-actionrow">
      ${loading ? "" : '<span class="r-dot"></span>'}
      <span class="r-actionrow-text">${loading ? "" : "1 处未保存的修改"}</span>
      ${button("取消", "default", loading)}${button("保存", "primary", loading)}
    </div></footer>`;
  }

  function plugins(loading) {
    const list = loading
      ? bar(30, "small") + bar(55, "small").repeat(2)
      : hint("组件") +
        "<span>· 连接器 crm — 由安装创建</span><span>· 技能 notes — 由安装创建</span>";
    const detail = loading ? bar(70) : '<span class="r-muted">已安装 · 2026-10-20 09:00</span>';
    const cards = ["crm 1.2.0", "todo 0.3.0", "board 2.0.0"].map((name) =>
      card(
        loading ? bar(45) : name,
        `${detail}<div class="r-paper-lines r-small">${list}</div>`,
        loading ? box(88) : button("卸载", "danger"),
      ),
    );
    return `<div class="r-paper-stack">${cards.join("")}</div>`;
  }

  function item(loading, name, lines, code = "") {
    const id = code ? `<span class="r-item-code">${code}</span>` : "";
    const label = loading ? bar(code ? 45 : 30) : `<span class="r-item-title">${name}</span>${id}`;
    const meta = lines
      .map((line, i) => (loading ? bar(code && !i ? 70 : 55, "small") : `<span>${line}</span>`))
      .join("");
    return `<li class="r-item-row" data-shape="item" data-part="${loading ? "loading-item-row" : "item-list-row"}">
      <div class="r-item-head"><div class="r-item-titles">${label}</div></div>
      <div class="r-item-lines">${meta}</div>
      ${code ? `<div class="r-item-body" data-part="item-list-body">${field(loading, "审批")}</div>` : ""}
    </li>`;
  }

  function tools(loading) {
    return section(
      "工具策略",
      "每个工具的默认审批方式。",
      `<ul class="r-item-list" data-inset="flush">
        ${item(loading, "网页搜索", ["内置工具"], "WebSearch")}
        ${item(loading, "命令", ["内置工具", "平台默认：询问"], "Bash")}
      </ul>`,
      true,
    );
  }

  function policies(loading) {
    const choice = (
      label,
      desc,
      selected,
    ) => `<div class="r-policy-choice" role="radio" aria-checked="${!loading && selected}">
      ${loading ? '<span class="r-skel-box" style="width:14px;height:14px"></span>' : '<span class="r-radio"></span>'}
      <div class="r-paper-fill">${loading ? bar(30) + bar(70, "small") : `<div>${label}</div><div class="r-small r-muted">${desc}</div>`}</div>
    </div>`;
    const help = (text) => (loading ? bar(55, "small") : hint(text));
    const policy = section(
      "沙箱工具",
      "沙箱工具的默认策略。",
      `<div class="r-lstack">
      ${choice("直接运行", "沙箱里的命令直接执行。", true)}
      ${choice("需要审批", "除只读工具外都要审批。", false)}
      ${help("只有管理员可以修改。")}
    </div>`,
    );
    const values = facts(
      loading,
      [
        ["CPU", "2 核"],
        ["内存", "4096 MB"],
        ["来源", "部署默认"],
      ],
      false,
      10,
    );
    const limits = section(
      "沙箱资源",
      "每个沙箱的 CPU 与内存。",
      `<div class="r-lstack">${values}${help("只对新建的沙箱生效。")}</div>`,
    );
    const status = loading
      ? `<span class="r-skel-box" style="width:32px;height:20px"></span><div style="width:64px">${bar(100)}</div>`
      : '<button class="r-switch" aria-checked="true"><span></span></button>已启用';
    const permissions = ["存储", "网络"]
      .map((name) => item(loading, name, ["· read", "· write"]))
      .join("");
    const extension = section(
      !loading && "待办",
      "1.0.0",
      `<div class="r-policy-status">${status}</div>
      ${loading ? bar(70) : '<p class="r-muted r-prose-small">必需插件：每个组织都已启用，不能停用。</p>'}
      <div class="r-lstack">${loading ? bar(30, "small") : hint("权限")}<ul class="r-item-list">${permissions}</ul></div>`,
    );
    return policy + limits + extension;
  }

  function settings({ state }) {
    const loading = state.startsWith("loading");
    const view = state.replace(/^loading-?/, "") || "default";
    const draw = { default: organisation, "radio-cards": policies, cards: plugins, items: tools }[
      view
    ];
    const grid = `<div class="r-set-grid">
      <nav class="r-set-nav" data-part="settings-nav" aria-label="设置导航">
        <div class="r-set-section"><span class="r-set-group">组织</span>
          <a class="r-set-item" data-current="true" href="#">组织</a>
          <a class="r-set-item" href="#">环境</a>
          <a class="r-set-item" href="#">成员<span class="r-set-count">5</span></a>
        </div>
        <div class="r-set-section"><span class="r-set-group">计费</span><a class="r-set-item" href="#">计费</a></div>
      </nav>
      <div class="r-set-content">${draw(loading)}</div>
    </div>`;
    return paper(loading, title(loading, "设置"), grid, view === "default" ? footer(loading) : "");
  }

  return { detail, settings };
};
