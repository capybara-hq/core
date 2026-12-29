// Reference set renderer (docs/design/reference/README.md). Not product code: it draws the target
// design from the shared fixtures so every page uses the same copy and counts.
//
// - `?theme=dark|light` sets <html data-theme>.
// - `<template data-fixture="kind" data-opts='{…}'>` is replaced by the markup RENDER[kind] builds
//   from window.__CB_FIXTURES__ (@capybara-hq/design/fixtures).
// - `<i data-icon="name" data-size="16">` becomes the icon's SVG from window.__CB_ICONS__
//   (ICON_PATHS: the 24-grid child elements; stroke 1.5).
// - Pseudo-states are drawn with data-state="hover|focus|…", never with real hover.
(() => {
  const theme = new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;

  const F = window.__CB_FIXTURES__;
  const ICONS = window.__CB_ICONS__;
  if (!F || !ICONS) {
    document.body.dataset.error = "fixtures or icons were not injected";
    throw new Error("window.__CB_FIXTURES__ / __CB_ICONS__ missing: render through apps/web/reference");
  }

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const icon = (name, size = 16) => `<i data-icon="${name}" data-size="${size}"></i>`;
  const state = (s) => (s ? ` data-state="${s}"` : "");
  /** "2026-10-20T14:32:00+08:00" -> "10-20 14:32" */
  const stamp = (iso) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
  const LOGO =
    '<svg class="r-logo" width="28" height="20" viewBox="0 0 14 10" shape-rendering="crispEdges" aria-hidden="true"><path d="M10 0h1v1h-1zM9 1h3v1h-3zM3 2h11v1h-11zM2 3h9v1h-9zM12 3h2v1h-2zM1 4h13v1h-13zM1 5h13v1h-13zM1 6h12v1h-12zM2 7h10v1h-10zM2 8h2v1h-2zM6 8h1v1h-1zM9 8h2v1h-2zM2 9h2v1h-2zM6 9h1v1h-1zM9 9h2v1h-2z"/></svg>';

  // The `chats` icon joins the icon set with the BottomNav implementation (Lucide messages-square);
  // until then the reference set draws it from here.
  if (!ICONS.chats) {
    ICONS.chats = [
      '<path d="M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
      '<path d="M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1"/>',
    ];
  }

  const VISIBLE = {
    guest: ["all"],
    member: ["all", "member"],
    admin: ["all", "member", "admin"],
    superAdmin: ["all", "member", "admin", "superAdmin"],
  };

  // ── Sidebar (v3: work and admin contexts) ─────────────────────────────────

  function navItem(n, o, extra = "") {
    const current = n.id === o.active ? ' aria-current="page"' : "";
    const st = o.hover === n.id ? "hover" : o.focus === n.id ? "focus" : "";
    const count =
      n.count !== undefined
        ? `<span class="r-nav-count" aria-hidden="true">${n.count}</span>`
        : "";
    const label = n.count !== undefined ? `${n.label}，${n.count} 项待处理` : n.label;
    const size = extra.includes("r-nav-sub") ? 14 : 16;
    if (o.mode === "rail") {
      // The nav badge (spec §6.13): placed from the icon, outside its top-right corner.
      const glyph =
        n.count !== undefined
          ? `<span class="r-badged">${icon(n.icon)}<span class="r-nav-badge" data-part="rail-badge" data-rail="true">${n.count > 9 ? "9+" : n.count}</span></span>`
          : icon(n.icon);
      return `<a class="r-nav-item r-rail-item${extra}" href="#" aria-label="${esc(label)}"${current}${state(st)}>${glyph}</a>`;
    }
    return `<a class="r-nav-item${extra}" href="#" aria-label="${esc(label)}"${current}${state(st)}>${icon(n.icon, size)}<span class="r-ellipsis">${esc(n.label)}</span>${count}</a>`;
  }

  function convRow(c, o) {
    // `activeTitle` renames the current conversation (the B template blocks show their own title).
    const title = c.id === o.activeConversation && o.activeTitle ? o.activeTitle : c.title;
    const untitled = title === null;
    const text = untitled ? `${F.UNTITLED_CONVERSATION} · ${stamp(c.startedAt)}` : title;
    const isCurrent = c.id === o.activeConversation;
    const st = o.hover === c.id ? "hover" : o.focus === c.id ? "focus" : "";
    const dot =
      c.activity && !o.archived
        ? `<span class="r-conv-dot" data-activity="${c.activity}" aria-hidden="true"></span>`
        : "";
    const avatar = `<span class="r-location-avatar" title="${esc(c.agentName)}">${esc(Array.from(c.agentName)[0])}${dot}</span>`;
    const menu = st
      ? `<button class="r-row-menu" aria-label="会话操作">${icon("more-horizontal", 14)}</button>`
      : `<time class="r-location-time">${esc(c.updatedAt.slice(5,10))}</time>`;
    return `<div class="r-conv-row"${isCurrent ? ' data-current="true"' : ""}${state(st)}>${avatar}<a class="r-conv" href="#" title="${esc(text)}"${isCurrent ? ' aria-current="page"' : ""}><span class="r-ellipsis">${esc(text)}</span></a>${menu}</div>`;
  }

  function group(g, o) {
    const collapsed = (o.collapsed || []).includes(g.key);
    const plus = o.archived || g.kind === "unbound"
      ? ""
      : `<button class="r-icon-btn" data-step="dense" aria-label="${esc(F.SIDEBAR_COPY.newConversationIn.replace("{location}", g.title))}">${icon("plus", 14)}</button>`;
    const active = o.hover === g.key || o.focus === g.key;
    const chevron = collapsed ? "chevron-right" : "chevron-down";
    const mark = active
      ? icon(chevron, 12)
      : icon({ folder: "folder", device: "cpu", unbound: "inbox" }[g.kind], 14);
    const head = `<div class="r-group-head"${state(active ? "hover" : "")}>
      <button class="r-group-toggle" aria-expanded="${!collapsed}" title="${esc(g.title)}"><span class="r-group-icon">${mark}</span><span class="r-ellipsis">${esc(g.title)}</span></button>${plus}
    </div>`;
    if (collapsed) return `<div class="r-group">${head}</div>`;
    const more = g.more ? `<button class="r-conv-more">${esc(F.SIDEBAR_COPY.more)}</button>` : "";
    return `<div class="r-group">${head}${g.conversations.map((c) => convRow(c, o)).join("")}${more}</div>`;
  }

  /** The panel empty state (design spec §6.18): the line capybara at scale 4 over the words. */
  function sidebarEmpty(text, action) {
    return `<div class="r-sb-empty" data-part="empty-state" data-size="panel"><span class="r-empty-art" data-part="empty-illustration" aria-hidden="true"><svg class="r-logo-line" width="57" height="41" viewBox="0 0 57 41" shape-rendering="crispEdges" aria-hidden="true"><path d="M40.5 0.5H44.5M40.5 0.5V4.5M44.5 0.5V4.5M36.5 4.5H40.5M36.5 4.5V8.5M44.5 4.5H48.5M48.5 4.5V8.5M12.5 8.5H16.5M12.5 8.5V12.5M16.5 8.5H20.5M20.5 8.5H24.5M24.5 8.5H28.5M28.5 8.5H32.5M32.5 8.5H36.5M44.5 12.5H48.5M48.5 8.5H52.5M52.5 8.5H56.5M56.5 8.5V12.5M8.5 12.5H12.5M8.5 12.5V16.5M44.5 12.5V16.5M48.5 12.5V16.5M56.5 12.5V16.5M4.5 16.5H8.5M4.5 16.5V20.5M44.5 16.5H48.5M56.5 16.5V20.5M4.5 20.5V24.5M52.5 24.5H56.5M56.5 20.5V24.5M4.5 28.5H8.5M4.5 24.5V28.5M48.5 28.5H52.5M52.5 24.5V28.5M8.5 28.5V32.5M16.5 32.5H20.5M20.5 32.5H24.5M28.5 32.5H32.5M32.5 32.5H36.5M44.5 32.5H48.5M48.5 28.5V32.5M8.5 32.5V36.5M16.5 32.5V36.5M24.5 32.5V36.5M28.5 32.5V36.5M36.5 32.5V36.5M44.5 32.5V36.5M8.5 40.5H12.5M8.5 36.5V40.5M12.5 40.5H16.5M16.5 36.5V40.5M24.5 40.5H28.5M24.5 36.5V40.5M28.5 36.5V40.5M36.5 40.5H40.5M36.5 36.5V40.5M40.5 40.5H44.5M44.5 36.5V40.5"/></svg></span><span class="r-empty-words"><p class="r-empty-text" data-part="empty-state-text">${esc(text)}</p></span>${action ? `<span class="r-empty-action">${action}</span>` : ""}</div>`;
  }

  function conversationList(o) {
    if (o.state === "empty")
      return sidebarEmpty(
        F.SIDEBAR_COPY.empty,
        `<a class="r-btn" data-variant="default" data-step="dense" href="#">${esc(F.NEW_CONVERSATION_LABEL)}</a>`,
      );
    if (o.state === "loading") {
      const bars = [64, 88, 72, 0, 56, 80, 0, 60, 76]
        .map((w) =>
          w === 0
            ? '<span class="r-skel-gap"></span>'
            : `<span class="r-skel" style="width:${w}%"></span>`,
        )
        .join("");
      return `<div class="r-sb-loading" aria-busy="true" aria-label="加载中">${bars}</div>`;
    }
    if (o.state === "error") {
      return `<div class="r-sb-error" role="alert"><span class="r-fail-text">${icon("circle-alert", 14)}${esc(F.SIDEBAR_COPY.error)}</span><button class="r-btn" data-variant="ghost" data-step="dense">${icon("refresh", 14)}${esc(F.SIDEBAR_COPY.retry)}</button></div>`;
    }
    let groups = o.archived
      ? F.GROUPS_FIXTURE.slice(1)
      : o.groups === "long"
        ? [F.LONG_TITLE_GROUP_FIXTURE, ...F.GROUPS_FIXTURE.slice(1)]
        : o.groups === "many"
          ? F.MANY_GROUPS_FIXTURE
          : F.GROUPS_FIXTURE;
    if (o.filter && (o.filter !== "all" || o.query)) {
      const q = (o.query ?? "").toLowerCase();
      groups = groups
        .map((g) => ({
          ...g,
          more: false,
          conversations: g.conversations.filter(
            (c) =>
              (o.filter === "all" || c.activity === o.filter) &&
              (c.title ?? "").toLowerCase().includes(q),
          ),
        }))
        .filter((g) => g.conversations.length > 0).map(g => ({...g, count:g.conversations.length}));
      // the panel empty state, as the empty list draws it
      if (groups.length === 0)
        return sidebarEmpty(
          F.SIDEBAR_COPY.noMatch,
          `<button class="r-btn" data-variant="default" data-step="dense">${esc(F.SIDEBAR_COPY.clearFilter)}</button>`,
        );
    }
    const moreGroups =
      o.groups === "many" && F.MANY_GROUPS_MORE
        ? `<button class="r-conv-more">${esc(F.SIDEBAR_COPY.moreGroups)}</button>`
        : "";
    return groups.map((g) => group(g, o)).join("") + moreGroups;
  }

  function conversations(o) {
    const C = F.SIDEBAR_COPY;
    const archive = !o.archived && F.ARCHIVED_COUNT_FIXTURE > 0 && o.state !== "loading" && o.state !== "error"
      ? `<button class="r-icon-btn" data-step="dense" aria-label="${esc(C.archived)}">${icon("archive", 14)}</button>`
      : "";
    const head = `<div class="r-sb-convs-head"><span class="r-sb-section">${esc(C.conversations)}</span>${archive}<button class="r-icon-btn" data-step="dense" aria-label="${esc(C.filter)}"${o.filter ? ' data-active="true"' : ""}>${icon("filter", 14)}</button></div>`;
    const filter = o.filter
      ? `<div class="r-sb-filter"><input class="r-input r-sb-filter-input" placeholder="${esc(C.filterQuery)}" aria-label="${esc(C.filterQuery)}"${o.query ? ` value="${esc(o.query)}"` : ""}><div class="r-seg r-seg-fill r-sb-filter-seg" role="radiogroup" aria-label="会话状态">${C.states
          .map((label, i) => `<button role="radio" aria-checked="${["all", "running", "waiting"][i] === o.filter}">${esc(label)}</button>`)
          .join("")}</div></div>`
      : "";
    const back = o.archived
      ? `<button class="r-sb-archived" data-back="true">${icon("arrow-left", 14)}<span class="r-ellipsis">${esc(C.archived)}</span></button>`
      : "";
    return `<div class="r-sb-convs" aria-label="${esc(C.conversations)}">${head}${filter}${back}${conversationList(o)}</div>`;
  }

  function orgBlock(o) {
    const org = F.ORG_SWITCHER_FIXTURE;
    if (o.mode === "rail") {
      return `<button class="r-sb-org" data-rail="true" aria-label="当前组织：${esc(org.name)}，切换组织"><span class="r-sb-org-initial">${esc(org.initial)}</span></button>`;
    }
    return `<button class="r-sb-org" aria-label="当前组织：${esc(org.name)}，切换组织"><span class="r-sb-org-initial">${esc(org.initial)}</span><span class="r-sb-org-text"><span class="r-sb-org-name">${esc(org.name)}</span></span>${icon("chevrons-up-down", 14)}</button>`;
  }

  function adminBlock(o) {
    const C = F.SIDEBAR_COPY;
    const slug = F.ORG_SWITCHER_FIXTURE.slug;
    if (o.mode === "rail") {
      return `<div class="r-sb-context"><div class="r-sb-org" data-static="true" data-rail="true"><span class="r-sb-org-initial" data-tone="accent">${icon("admin", 14)}</span></div><a class="r-sb-back r-rail-item" href="#" aria-label="${esc(C.back)} ~/${esc(slug)}">${icon("arrow-left", 14)}</a></div>`;
    }
    return `<div class="r-sb-context"><div class="r-sb-org" data-static="true"><span class="r-sb-org-initial" data-tone="accent">${icon("admin", 14)}</span><span class="r-sb-org-text"><span class="r-sb-org-name">${esc(F.ADMIN_LABEL)}</span></span><a class="r-sb-back" href="#" aria-label="${esc(C.back)} ~/${esc(slug)}" title="${esc(C.back)} ~/${esc(slug)}">${icon("arrow-left", 12)}<span class="r-ellipsis">${esc(C.back)}</span></a></div></div>`;
  }

  // The setup context (web-SSR spec §4): the setup home, the steps with their state marks, the
  // 可以稍后再做 label before the optional ones (a divider in the rail).
  function setupNav(o) {
    const S = F.SETUP_COPY;
    const rail = o.mode === "rail";
    const MARK = { done: "check", todo: "circle", waiting: "clock" };
    const home = navItem({ id: "home", label: S.home, icon: "diamond" }, o);
    const step = (s) => {
      const st = o.hover === s.id ? "hover" : o.focus === s.id ? "focus" : "";
      const stateText = s.state === "waiting" ? s.reason || S.waiting : S[s.state];
      const name = `${s.label}，${stateText}`;
      const mark = `<span class="r-step-mark" data-state="${s.state}">${icon(MARK[s.state])}</span>`;
      const reason = !rail && s.state === "waiting" && s.reason;
      const text = rail
        ? ""
        : reason
          ? `<span class="r-step-text"><span class="r-ellipsis">${esc(s.label)}</span><span class="r-step-reason">${esc(s.reason)}</span></span>`
          : `<span class="r-ellipsis">${esc(s.label)}</span>`;
      const cls = `r-nav-item r-step${rail ? " r-rail-item" : ""}`;
      if (s.state === "waiting") {
        return `<span class="${cls}" role="link" aria-disabled="true" aria-label="${esc(name)}"${reason ? ' data-reason="true"' : ""}${state(st)}>${mark}${text}</span>`;
      }
      const current = s.id === o.active ? ' aria-current="page"' : "";
      const pending = o.pending === s.id ? '<span class="r-link-pending" aria-hidden="true"></span>' : "";
      return `<a class="${cls}" href="#" aria-label="${esc(name)}"${current}${state(st)}>${mark}${text}${pending}</a>`;
    };
    const steps = F.SETUP_STEPS_FIXTURE[o.setup || "admin"];
    const required = steps.filter((s) => !s.optional);
    const optional = steps.filter((s) => s.optional);
    const later =
      optional.length === 0
        ? ""
        : rail
          ? `<span class="r-step-divider" aria-hidden="true"></span>${optional.map(step).join("")}`
          : `<div class="r-step-group" role="group" aria-label="${esc(S.later)}"><span class="r-step-group-label">${esc(S.later)}</span>${optional.map(step).join("")}</div>`;
    return `${home}${required.map(step).join("")}${later}`;
  }

  function sidebar(o) {
    const level = o.level || "superAdmin";
    const rail = o.mode === "rail";
    const setup = o.context === "setup";
    const admin = o.context === "admin";
    const C = F.SIDEBAR_COPY;
    // Search and the inbox: brand-row icon buttons (rail icons under the expand button).
    const inboxItem = F.NAV_FIXTURE.find((n) => n.place === "brand");
    const inboxLabel = inboxItem
      ? (o.inboxCount ?? inboxItem.count)
        ? `${inboxItem.label}，${o.inboxCount ?? inboxItem.count} 项待处理`
        : inboxItem.label
      : "";
    // The rail's inbox takes the nav badge outside the icon's corner; the full brand row keeps
    // the inset badge (its icon buttons sit 2 apart, spec §6.13).
    // `inboxCount` overrides the sample count; the rail caps its badge at 9+ (spec §6.13).
    const inboxCount = o.inboxCount ?? inboxItem?.count;
    const railCount = inboxCount > 9 ? "9+" : inboxCount;
    const inboxGlyph = !inboxCount
      ? icon("inbox")
      : rail
        ? `<span class="r-badged">${icon("inbox")}<span class="r-nav-badge" data-part="inbox-badge" data-rail="true">${railCount}</span></span>`
        : `${icon("inbox")}<span class="r-rail-badge" data-part="inbox-badge">${inboxCount}</span>`;
    const tools = admin || setup
      ? ""
      : `<button class="r-icon-btn${rail ? " r-rail-item" : ""}" aria-label="${esc(C.search)} ${esc(C.searchShortcut)}">${icon("search")}</button>${
          inboxItem
            ? `<a class="r-icon-btn r-sb-inbox${rail ? " r-rail-item" : ""}" href="#" aria-label="${esc(inboxLabel)}"${o.active === "inbox" ? ' aria-current="page"' : ""}>${inboxGlyph}</a>`
            : ""
        }`;
    // The collapse toggle (spec §3.3, §6.13): the full sidebar's head ends with it, the collapsed
    // rail starts with its mirror, expand. The medium rail (`o.medium`) has no expand: the full
    // sidebar does not fit there.
    const toggle = rail
      ? o.medium
        ? ""
        : `<button class="r-icon-btn r-rail-item" aria-label="${esc(C.expand)}">${icon("panel-left")}</button>`
      : `<button class="r-icon-btn" aria-label="${esc(C.collapse)}" title="${esc(C.collapse)} ⌘\\">${icon("panel-left")}</button>`;
    const top = rail
      ? `<div class="r-sb-top">${LOGO}</div>
         <div class="r-sb-rail-tools">${toggle}${tools}</div>`
      : `<div class="r-sb-top">${LOGO}<span class="r-wordmark">CAPYBARA</span><span class="r-sb-top-tools">${tools}${toggle}</span></div>`;
    let nav;
    if (setup) {
      nav = setupNav(o);
    } else if (admin) {
      // the platform nav's labelled groups; the rail draws a divider between them
      nav = F.ADMIN_NAV_FIXTURE.map((g, at) => {
        const items = g.items.map((n) => navItem(n, o)).join("");
        if (rail) return `${at > 0 ? '<span class="r-step-divider" aria-hidden="true"></span>' : ""}${items}`;
        return `<div class="r-step-group" role="group" aria-label="${esc(g.label)}"><span class="r-step-group-label">${esc(g.label)}</span>${items}</div>`;
      }).join("");
    } else {
      const visible = F.NAV_FIXTURE.filter((n) => VISIBLE[level].includes(n.audience));
      const primary = visible.filter((n) => n.place === "primary");
      const more = visible.filter((n) => n.place === "more");
      const ext = F.EXTENSION_PAGES_FIXTURE.map((p) => ({ id: p.id, label: p.label }));
      const activeInMore = [...more, ...ext].some((n) => n.id === o.active);
      const newConv = navItem({ id: "new", label: F.NEW_CONVERSATION_LABEL, icon: "plus" }, o);
      const active = activeInMore ? ' data-active="true"' : "";
      const moreToggle = rail
        ? `<button class="r-nav-item r-rail-item r-nav-more" aria-label="${esc(F.MORE_LABEL)}" aria-haspopup="menu"${active}>${icon("more-horizontal")}</button>`
        : `<button class="r-nav-item r-nav-more" aria-haspopup="menu" aria-expanded="${o.moreOpen === true}"${active}>${icon("more-horizontal")}<span class="r-ellipsis">${esc(F.MORE_LABEL)}</span>${icon("chevron-right", 12)}</button>`;
      // More opens a flyout menu to the right of the sidebar, extension pages after a separator.
      const flyItem = (n) =>
        `<a class="r-menu-item" href="#"${n.id === o.active ? ' aria-current="page"' : ""}><span class="r-menu-label">${esc(n.label)}</span></a>`;
      const flyout = o.moreOpen
        ? `<div class="r-menu r-nav-flyout" role="menu" aria-label="${esc(F.MORE_LABEL)}">${more.map(flyItem).join("")}${more.length > 0 && ext.length > 0 ? '<div class="r-menu-sep"></div>' : ""}${ext.map(flyItem).join("")}</div>`
        : "";
      // The rail holds no conversation list: the Conversations button opens it as a side sheet (spec §6.13).
      const chats = rail
        ? navItem({ id: "conversations", label: C.conversations, icon: "chats" }, o)
        : "";
      nav = `${newConv}${chats}${primary.map((n) => navItem(n, o)).join("")}<div class="r-nav-more-wrap">${moreToggle}${flyout}</div>`;
    }
    const navBlock = `<nav class="r-sb-nav" aria-label="主导航">${nav}</nav>`;
    const context = admin ? adminBlock(o) : orgBlock(o);
    const middle = admin || setup || rail ? '<div class="r-sb-fill"></div>' : conversations(o);
    const adminEntry =
      !admin && level === "superAdmin" && (!setup || (o.setup || "admin") === "admin")
        ? rail
          ? `<a class="r-nav-item r-rail-item r-sb-admin" href="#" aria-label="${esc(F.ADMIN_LABEL)}">${icon("admin")}</a>`
          : `<a class="r-nav-item r-sb-admin" href="#">${icon("admin")}<span class="r-ellipsis">${esc(F.ADMIN_LABEL)}</span>${icon("arrow-up-right", 14)}</a>`
        : "";
    const foot = rail
      ? `<div class="r-sb-foot"><span class="r-avatar" data-part="avatar" data-kind="initial" data-shape="circle" data-size="24" aria-hidden="true" title="${esc(C.account)}">${F.FIXTURE_USER.initial}</span></div>`
      : `<div class="r-sb-foot"><span class="r-avatar" data-part="avatar" data-kind="initial" data-shape="circle" data-size="24" aria-hidden="true">${F.FIXTURE_USER.initial}</span><span class="r-ellipsis">${esc(C.account)}</span>${o.accountStatus || o.accountMenu ? '<span class="r-conv-dot" data-part="account-status-dot" data-tone="fail" aria-hidden="true"></span>' : ""}<span class="r-theme">${icon("sun", 12)}${icon("moon", 12)}</span></div>`;
    // The account menu drawn open (status head line, items, foot line), above the account row.
    const accountMenu = o.accountMenu
      ? `<div class="r-menu r-account-menu" role="menu" aria-label="${esc(C.account)}"><div class="r-menu-note r-menu-note-head"><span class="r-conv-dot" data-tone="fail" aria-hidden="true"></span>连接已断开</div><div class="r-menu-item" role="menuitem">个人设置</div><div class="r-menu-item" role="menuitem">退出登录</div><div class="r-menu-note">v0.1.0 · UTC+8</div></div>`
      : "";
    const checklist = F.ONBOARDING_CHECKLIST_FIXTURE;
    const onboarding = o.onboarding && !admin && !setup && !rail
      ? `<button class="r-onboarding-entry" type="button" aria-label="${esc(checklist.title)} ${esc(checklist.progress)}"><span class="r-onboarding-label">${icon("list-checks")}<span>${esc(checklist.title)}</span><span class="r-onboarding-count">${esc(checklist.progress)}</span></span><progress max="${checklist.items.length}" value="${checklist.items.filter((item) => item.done).length}" aria-hidden="true"></progress></button>`
      : "";
    return `<aside class="r-sidebar" data-mode="${o.mode || "full"}"${onboarding ? " data-onboarding" : ""}>${top}${context}${navBlock}${middle}${onboarding}${adminEntry}${foot}${accountMenu}</aside>`;
  }

  // ── Page header, stat cards, action row ──────────────────────

  function pageHeader(o) {
    const L = F.LIST_PAGE_FIXTURE;
    const title = o.fixtureTitle ? F.PAGE_HEADER_FIXTURE.title : o.title || L.title;
    // Loading (spec §4.2): a title-size bar, two action blocks and two tab bars; nothing known yet.
    if (o.loading) {
      // A loading head whose title is unknown keeps a 2-segment path when the page has one
      // (`loading.path`); 1 and 2 segment heads otherwise draw none (spec §3).
      const nPath = typeof o.loading === "object" ? (o.loading.path ?? 0) : 0;
      const loadSegs = F.FORM_PAGE_FIXTURE.path.slice(0, nPath);
      const loadCrumb =
        nPath === 0
          ? ""
          : `<nav class="r-ph-crumb" aria-label="路径">${loadSegs
              .map((c, i) =>
                i < loadSegs.length - 1
                  ? `<a href="#">${esc(c.label)}</a>`
                  : `<span class="r-ink">${esc(c.label)}</span>`,
              )
              .join('<span aria-hidden="true">/</span>')}</nav>`;
      // `o.loading` is true (two actions, two tabs) or { actions, tabs } counts.
      const nActions = typeof o.loading === "object" ? (o.loading.actions ?? 0) : 2;
      const nTabs = typeof o.loading === "object" ? (o.loading.tabs ?? 0) : 2;
      const loadBox = (i) =>
        `<div class="r-skel-box"${i === 0 ? ' data-part="skeleton-box"' : ""} data-box="default" style="width:72px"></div>`;
      const loadActions =
        nActions > 0
          ? `<div class="r-ph-actions">${Array.from({ length: nActions }, (_, i) => loadBox(i)).join("")}</div>`
          : "";
      // `tabItems`: the page's static tabs, drawn for real while the data loads (a detail page's
      // in-page tabs are the head's tab row, spec §4.2, §5.2).
      const tabItems = typeof o.loading === "object" ? o.loading.tabItems : undefined;
      const loadTabs = tabItems
        ? `<div class="r-ph-tabs"><div class="r-ph-tablist" role="tablist">${tabItems
            .map((t, i) => `<span role="tab" aria-selected="${i === 0}">${esc(t)}</span>`)
            .join("")}</div></div>`
        : nTabs > 0
          ? `<div class="r-ph-tabs r-ph-tabs-loading"><div class="r-ph-tab-slots" data-part="page-header-tab-slots">${Array.from({ length: nTabs }, () => '<div class="r-skel-text" data-size="body" style="width:56px"><span class="r-skel-bar"></span></div>').join("")}</div></div>`
          : "";
      return `<header class="r-ph"${o.narrow ? " data-narrow" : ""} aria-busy="true">${o.narrow ? "" : loadCrumb}<div class="r-ph-row"><div class="r-ph-text"><div class="r-skel-text" data-part="skeleton-text" data-size="title" style="width:30%"><span class="r-skel-bar" data-part="skeleton-bar"></span></div></div>${loadActions}</div>${loadTabs}</header>`;
    }
    const segs = o.path ? F.FORM_PAGE_FIXTURE.path : F.FORM_PAGE_FIXTURE.path.slice(0, 1);
    // A first-level page draws no path row (spec §3); deeper pages keep it.
    const crumb = segs.length <= 2 ? "" : `<nav class="r-ph-crumb" aria-label="路径">${segs
      .map((c, i) =>
        c.href && i < segs.length - 1
          ? `<a href="#">${esc(c.label)}</a>`
          : `<span${i === segs.length - 1 ? ' class="r-ink"' : ""}>${esc(c.label)}</span>`,
      )
      .join('<span aria-hidden="true">/</span>')}</nav>`;
    const desc = o.description ? `<p class="r-ph-desc">${esc(L.description)}</p>` : "";
    const secondary = o.narrow
      ? `<button class="r-icon-btn" data-variant="default" aria-label="更多操作">${icon("more-horizontal", 16)}</button>`
      : `<button class="r-btn" data-variant="default">${esc(L.secondaryAction)}</button>`;
    const actions = o.actions
      ? `<div class="r-ph-actions">${secondary}<button class="r-btn" data-variant="primary">${icon("plus", 14)}${esc(L.primaryAction)}</button></div>`
      : "";
    // Phones (spec §4.2): the search on its own line above the tabs, which scroll on theirs.
    const P = F.PAGE_HEADER_FIXTURE;
    const tabs = o.tabs
      ? `<div class="r-ph-tabs"><label class="r-search">${icon("search", 14)}<span class="r-sr">${esc(P.search)}</span><input placeholder="${esc(P.search)}"></label><div class="r-ph-tablist" role="tablist">${P.tabs
          .map(
            (t, i) =>
              `<span role="tab" aria-selected="${i === 0}">${esc(t.label)}${o.pending ? '<span class="r-ph-count" data-pending="true">–</span>' : `<span class="r-ph-count">${t.count}</span>`}</span>`,
          )
          .join("")}</div></div>`
      : "";
    // A title-less head (spec §4.2): the page draws its own name band as the first block; the path
    // and the actions share one row and the name stays an h1 for assistive tech.
    if (o.titleHidden) {
      return `<header class="r-ph"><div class="r-ph-titleless"><h1 class="r-sr">${esc(title)}</h1>${crumb || '<span class="r-grow"></span>'}${actions}</div></header>`;
    }
    // The 40 px capybara preset uses a centred 12-cell grid at 3 px per cell (§6.30).
    const avatar = o.avatar
      ? `<span class="r-avatar" data-part="avatar" data-kind="preset" data-preset="capybara" data-size="40" aria-hidden="true"><svg width="40" height="40" viewBox="-2 -2 40 40" shape-rendering="crispEdges"><path fill="var(--cb-accent)" d="M24 3h3v3h-3zM21 6h9v3h-9zM6 9h30v3H6zM3 12h24v3H3zM30 12h6v3h-6zM3 15h33v6H3zM3 21h30v3H3zM6 24h24v3H6zM6 27h6v6H6zM15 27h3v6h-3zM24 27h6v6h-6z"/></svg></span>`
      : "";
    // Compact (spec §4.2 "Compact head"): no path row; the large title with its count (the first
    // tab's) beside it in muted mono; the secondary actions are the head's ⋯ (outside a shell).
    const count = o.narrow && o.tabs ? `<span class="r-ph-count-mono">${P.tabs[0].count}</span>` : "";
    return `<header class="r-ph"${o.narrow ? " data-narrow" : ""}>${o.narrow ? "" : crumb}<div class="r-ph-row">${avatar}<div class="r-ph-text"><h1 class="r-ph-title" title="${esc(title)}">${esc(title)}</h1>${count}${desc}</div>${actions}</div>${tabs}</header>`;
  }

  function stats(o) {
    const metrics = o.five ? F.LIST_PAGE_FIXTURE.metricsFive : F.LIST_PAGE_FIXTURE.metrics;
    return `<div class="r-stats"${o.narrow ? " data-narrow" : ""}>${metrics
      .map(
        (m, i) =>
          `<div class="r-stat"${o.linkState && i === 0 ? ` data-state="${o.linkState}"` : ""}><div class="r-stat-label">${esc(m.label)}</div><div class="r-stat-value"${m.tone ? ` data-tone="${m.tone}"` : ""}>${esc(m.value)}</div></div>`,
      )
      .join("")}</div>`;
  }

  function actionRow(o) {
    const A = F.FORM_PAGE_FIXTURE.actionRow;
    // Loading (spec §5.3): the row stays, nothing to count, the buttons disabled.
    if (o.loading) {
      return `<div class="r-actionrow"><span class="r-actionrow-text"></span><button class="r-btn" data-variant="default" disabled>${esc(A.discard)}</button><button class="r-btn" data-variant="primary" disabled>${esc(A.save)}</button></div>`;
    }
    // Compact (spec §4.4): the unsaved line, the one secondary alone on its full-width line, the
    // primary alone on the bottom line.
    if (o.compact) {
      return `<div class="r-actionrow" data-part="action-row" data-compact><span class="r-actionrow-text"><span class="r-dot" aria-hidden="true"></span> ${esc(A.unsaved)}</span><div class="r-actionrow-line"><button class="r-btn" data-variant="default" data-part="action-secondary">${esc(A.discard)}</button></div><div class="r-actionrow-line"><button class="r-btn" data-variant="primary" data-part="action-primary">${esc(A.save)}</button></div></div>`;
    }
    // Consent (spec §4.4): the acknowledgement checkbox in ink in the info slot, the row growing
    // only when the sentence wraps; Cancel · the primary (disabled until it is checked).
    if (o.consent) {
      return `<div class="r-actionrow" data-part="action-row" data-consent><span class="r-actionrow-consent" data-part="action-row-consent"><span class="r-tp-check"><span class="r-tp-box" data-state="unchecked"></span><span>${esc(A.consent)}</span></span></span><button class="r-btn" data-variant="default" data-part="action-secondary">${esc(A.cancel)}</button><button class="r-btn" data-variant="primary" data-part="action-primary" disabled>${esc(A.approve)}</button></div>`;
    }
    if (o.clean) {
      return `<div class="r-actionrow"><span class="r-actionrow-text">${esc(A.clean)}</span><button class="r-btn" data-variant="primary" disabled>${esc(A.save)}</button></div>`;
    }
    return `<div class="r-actionrow"><span class="r-dot" aria-hidden="true"></span><span class="r-actionrow-text">${esc(A.unsaved)} · <span class="r-fail-text">${esc(A.errors)}</span></span><button class="r-btn" data-variant="default">${esc(A.discard)}</button><button class="r-btn" data-variant="primary">${esc(A.save)}</button></div>`;
  }

  // ── Table ────────────────────────────────────────────────────────────────

  const STATUS_ICON = { "needs-auth": "circle-alert", error: "circle-x", disabled: "ban" };

  function statusCell(s) {
    const label = F.CONNECTOR_STATUS_LABEL[s];
    const ic = STATUS_ICON[s] ? icon(STATUS_ICON[s], 12) : "";
    return `<span class="r-cell-status" data-status="${s}">${ic}${esc(label)}</span>`;
  }

  function table(o) {
    const L = F.LIST_PAGE_FIXTURE;
    const C = L.columns;
    const head = `<thead><tr><th>${esc(C.name)}</th><th>${esc(C.type)}</th><th>${esc(C.status)}</th><th class="r-num">${esc(C.tools)}</th><th class="r-num">${esc(C.calls7d)}</th><th>${esc(C.owner)}</th><th class="r-col-act"><span class="r-sr">${esc(L.rowActions)}</span></th></tr></thead>`;
    let body;
    if (o.state === "loading") {
      body = [52, 40, 60, 44, 36]
        .map(
          (w) =>
            `<tr class="r-row-skel"><td colspan="7"><span class="r-skel" style="width:${w}%"></span></td></tr>`,
        )
        .join("");
      return `<div class="r-table" aria-busy="true"><table>${head}<tbody>${body}</tbody></table></div>`;
    }
    if (o.state === "empty") {
      body = `<tr><td colspan="7" class="r-table-empty"><div><span>${esc(L.empty.title)}</span><button class="r-btn" data-variant="default">${esc(L.empty.action)}</button></div></td></tr>`;
      return `<div class="r-table"><table>${head}<tbody>${body}</tbody></table></div>`;
    }
    if (o.narrow) {
      // Phones (spec §6.6): stacked rows; the name is the card's title line, then label: value.
      const line = (label, value, cls = "") =>
        `<div class="r-stack-line"><span class="r-stack-label">${esc(label)}</span><span class="r-ellipsis${cls}">${value}</span></div>`;
      const cards = (o.rows ? L.rows.slice(0, o.rows) : L.rows).map(
        (r) =>
          `<div class="r-stack-row"><div class="r-stack-title"><div class="r-cell-name"><span class="r-initial" aria-hidden="true">${esc(r.name.slice(0, 1))}</span><div class="r-min0"><div class="r-ellipsis">${esc(r.name)}</div><div class="r-cell-desc r-ellipsis">${esc(r.description)}</div></div></div><button class="r-icon-btn" data-step="dense" aria-label="${esc(L.rowActions)}">${icon("more-horizontal", 14)}</button></div>${line(C.type, esc(r.type), " r-muted")}${line(C.status, statusCell(r.status))}${line(C.tools, esc(String(r.tools)))}${line(C.calls7d, esc(r.calls7d), " r-muted")}${line(C.owner, esc(r.owner), " r-muted")}</div>`,
      );
      return `<div class="r-table r-stacked">${cards.join("")}</div>`;
    }
    const rows = (o.rows ? L.rows.slice(0, o.rows) : L.rows).map((r) => {
      const st =
        o.hoverRow && r.id === F.TABLE_HOVER_ROW
          ? ' data-state="hover"'
          : o.selectedRow && r.id === F.TABLE_SELECTED_ROW
            ? ' aria-selected="true"'
            : "";
      return `<tr${st}><td><div class="r-cell-name"><span class="r-initial" aria-hidden="true">${esc(r.name.slice(0, 1))}</span><div class="r-min0"><div class="r-ellipsis">${esc(r.name)}</div><div class="r-cell-desc r-ellipsis">${esc(r.description)}</div></div></div></td><td class="r-muted">${r.type}</td><td>${statusCell(r.status)}</td><td class="r-num">${r.tools}</td><td class="r-num r-muted">${esc(r.calls7d)}</td><td class="r-muted">${esc(r.owner)}</td><td class="r-col-act"><button class="r-icon-btn" data-step="dense" aria-label="${esc(L.rowActions)}">${icon("more-horizontal", 14)}</button></td></tr>`;
    });
    return `<div class="r-table"><table>${head}<tbody>${rows.join("")}</tbody></table></div>`;
  }

  function toolbar() {
    const L = F.LIST_PAGE_FIXTURE;
    const chips = L.chips
      .map(
        (c, i) =>
          `<button class="r-chip" aria-pressed="${i === 0}">${esc(c.label)}<span class="r-chip-count">${c.count}</span></button>`,
      )
      .join("");
    return `<div class="r-toolbar"><label class="r-search">${icon("search", 14)}<span class="r-sr">${esc(L.searchPlaceholder)}</span><input placeholder="${esc(L.searchPlaceholder)}"></label>${chips}<span class="r-toolbar-sort">${esc(L.sort)}</span></div>`;
  }

  // A table read page by page (§6.6 "Pages"): the rows, then Pagination with the per-page select;
  // `capped` the count past its cap, `loading` the rows dimmed under the 2px loading bar.
  function tablePaged(o) {
    const P = F.PAGED_TABLE_FIXTURE;
    const capped = o.variant === "capped";
    const loading = o.variant === "loading";
    const summary = capped ? P.capped.summary : P.summary;
    const bar = loading ? '<span class="r-table-loading-bar" data-part="table-loading-bar"></span>' : "";
    const select = `<button class="r-input r-select-field r-pagination-size" data-part="select" role="combobox" aria-haspopup="listbox" aria-expanded="false"><span class="r-select-value" data-part="input-control"><span class="r-ellipsis" data-part="select-label">${esc(P.perPage)}</span></span>${icon("chevron-down", 14)}</button>`;
    const nav = `<nav class="r-pagination" data-part="pagination" aria-label="分页"><span data-part="pagination-info">${esc(summary)}</span>${select}<button class="r-icon-btn" data-part="icon-button" data-variant="default" data-step="dense" aria-label="上一页">${icon("chevron-left", 14)}</button><button class="r-icon-btn" data-part="icon-button" data-variant="default" data-step="dense" aria-label="下一页">${icon("chevron-right", 14)}</button></nav>`;
    return `<div class="r-table-paged"${loading ? ' data-loading="true"' : ""}><div class="r-table-paged-panel">${bar}${table({ rows: 5 })}</div>${nav}</div>`;
  }

  function pagination() {
    return `<div class="r-pagination"><span>${esc(F.LIST_PAGE_FIXTURE.pagination)}</span><button class="r-icon-btn" data-variant="default" data-step="dense" aria-label="上一页" disabled>${icon("chevron-left", 14)}</button><button class="r-icon-btn" data-variant="default" data-step="dense" aria-label="下一页">${icon("chevron-right", 14)}</button></div>`;
  }

  // ── Form ─────────────────────────────────────────────────────────────────

  function field(f) {
    const opt = f.optional ? ' <span class="r-faint">选填</span>' : "";
    switch (f.kind) {
      case "input":
        return `<div class="r-field"><label class="r-label" for="f-${f.id}">${esc(f.label)}${opt}</label><input class="r-input" id="f-${f.id}" value="${esc(f.value)}"${f.error ? ' aria-invalid="true" data-state="error"' : ""}>${f.error ? `<span class="r-field-error">${icon("circle-alert", 12)}${esc(f.error)}</span>` : ""}</div>`;
      case "textarea":
        return `<div class="r-field"><label class="r-label" for="f-${f.id}">${esc(f.label)}${opt}</label><div class="r-input r-textarea"${f.focus ? ' data-state="focus"' : ""}><textarea id="f-${f.id}" rows="${f.mono ? 4 : 2}">${esc(f.value)}</textarea></div>${f.counter ? `<span class="r-field-counter">${esc(f.counter)}</span>` : ""}</div>`;
      case "select":
        return `<div class="r-field"><label class="r-label" for="f-${f.id}">${esc(f.label)}</label><div class="r-select"><select class="r-input" id="f-${f.id}"><option>${esc(f.value)}</option></select>${icon("chevron-down", 14)}</div></div>`;
      case "segmented":
        return `<div class="r-field"><span class="r-label">${esc(f.label)}</span><div class="r-seg r-seg-fill" role="radiogroup" aria-label="${esc(f.label)}">${f.options
          .map((x, i) => `<button role="radio" aria-checked="${i === f.selected}">${esc(x)}</button>`)
          .join("")}</div></div>`;
      case "switches":
        return `<div class="r-switch-list">${f.rows
          .map(
            (r) =>
              `<div class="r-switch-row"><div class="r-min0"><div class="r-ellipsis">${esc(r.name)}</div><div class="r-cell-desc">${esc(r.description)}</div></div><span class="r-muted r-small">${esc(r.policy)}</span><button class="r-switch" role="switch" aria-checked="${r.on}" aria-label="${esc(r.name)}"><span></span></button></div>`,
          )
          .join("")}</div>`;
    }
    return "";
  }

  /** The placeholder keeps the loaded control height and any error or counter line (§5.3). */
  function loadingField(f) {
    const help = f.error || f.counter ? skelText("55%", "small") : "";
    const rows = f.kind === "textarea" ? (f.mono ? 4 : 2) : 0;
    const shape = rows ? ` data-lines="${rows}"` : "";
    return `<div class="r-field" data-part="loading-field"><div class="r-field-head">${skelText("30%")}</div><div class="r-skel-box" data-part="skeleton-box" data-box="default"${shape}></div>${help}</div>`;
  }

  /** A loading switch row (spec §5.3): name and description slots, a 32 x 20 box. */
  function loadingSwitchRow() {
    return '<div class="r-switch-row" data-part="loading-switch-row"><div class="r-min0"><div class="r-skel-text" data-part="skeleton-text" data-size="body" style="width:30%"><span class="r-skel-bar" data-part="skeleton-bar"></span></div><div class="r-skel-text" data-part="skeleton-text" data-size="small" style="width:55%"><span class="r-skel-bar" data-part="skeleton-bar"></span></div></div><div class="r-skel-box" data-part="skeleton-box" style="width:32px;height:20px"></div></div>';
  }

  function formSections(o = {}) {
    return F.FORM_PAGE_FIXTURE.sections
      .map((s) => {
        const pairs = [];
        const fields = s.fields.map((f) => {
          if (!o.loading) return field(f);
          if (f.kind === "switches") {
            return `<div class="r-switch-list">${f.rows.map(loadingSwitchRow).join("")}</div>`;
          }
          return loadingField(f);
        });
        // The model select and the effort control share a row (canvas FormPage).
        if (s.fields[0]?.kind === "select" && s.fields[1]?.kind === "segmented") {
          pairs.push(`<div class="r-field-pair">${fields[0]}${fields[1]}</div>`, ...fields.slice(2));
        } else pairs.push(...fields);
        const flush = s.fields[0]?.kind === "switches" ? " r-form-card-flush" : "";
        return `<section class="r-form-section"><div class="r-form-intro"><h2 class="r-h2">${esc(s.title)}</h2><p class="r-prose-small r-muted">${esc(s.description)}</p></div><div class="r-form-card${flush}">${pairs.join("")}</div></section>`;
      })
      .join("");
  }

  // ── Templates ────────────────────────────────────────────────────────────

  function listPage() {
    return `<div class="r-app">${sidebar({ active: "connectors", activeConversation: null })}<main class="r-main"><div class="r-main-scroll"><div class="r-content" data-width="content">${pageHeader({ description: true, actions: true })}${stats({})}<div class="r-records">${toolbar()}${table({})}${pagination()}</div></div></div></main></div>`;
  }

  function formPage(o = {}) {
    const P = F.FORM_PAGE_FIXTURE;
    const head = o.loading
      ? pageHeader({ loading: { actions: 0, tabs: 0, path: 2 } })
      : pageHeader({ path: true, title: P.title });
    return `<div class="r-app">${sidebar({ active: "agents", activeConversation: null })}<main class="r-main"><div class="r-main-scroll"><div class="r-content" data-width="content">${head}${formSections(o)}</div></div>${actionRow(o)}</main></div>`;
  }

  // ── List and trace loading states (spec §5.1, §5.11) ──────────────────────

  const skelText = (w, size = "body") =>
    `<div class="r-skel-text" data-part="skeleton-text" data-size="${size}" style="width:${w}"><span class="r-skel-bar" data-part="skeleton-bar"></span></div>`;

  function listObjects(loading) {
    const rows = ["研究助手", "周报助手", "客服助手"].map((name) => {
      const mark = loading
        ? '<div class="r-skel-box" data-part="skeleton-box" data-box="mark"></div>'
        : name[0];
      const text = loading
        ? skelText("30%") + skelText("55%")
        : `<span class="r-list-name">${esc(name)}</span><span class="r-list-description">检索资料并整理</span>`;
      return `<li class="r-lrow" data-part="${loading ? "loading-row" : "object-row"}"><span class="r-lrow-mark" data-part="object-row-mark">${mark}</span><div class="r-lrow-text">${text}</div></li>`;
    });
    return `<ul class="r-llist" data-part="${loading ? "loading-list" : "object-list"}">${rows.join("")}</ul>`;
  }

  function listContent({ variant, loading }) {
    const P = F.PAGE_HEADER_FIXTURE;
    const head = pageHeader({ title: P.title, actions: true });
    const tabs = P.tabs.map((t, i) =>
      `<span role="tab" aria-selected="${i === 0}">${esc(t.label)}<span class="r-ph-count" data-pending="${loading}">${loading ? "–" : t.count}</span></span>`,
    ).join("");
    const search = `<label class="r-search">${icon("search", 14)}<span class="r-sr">${esc(P.search)}</span><input placeholder="${esc(P.search)}"></label>`;
    let body;
    if (variant === "keep") {
      const address = { kind: "input", id: "address", label: "地址", value: "https://example.com" };
      const control = loading ? loadingField(address) : field(address);
      body = `<section class="r-form-section r-form-section-stacked"><div class="r-form-intro"><h2 class="r-h2">内置市场</h2><p class="r-prose-small r-muted">官方市场</p></div><div class="r-form-card">${control}</div></section>`;
    } else if (variant === "cards") {
      body = document.getElementById(loading ? "cards-loading" : "cards-default").innerHTML;
    } else {
      body = listObjects(loading);
    }
    return `<div class="r-tpl r-list-content" aria-busy="${loading}"><div class="r-tpl-head">${head}<div class="r-ph-tabs"><div class="r-ph-tablist" role="tablist">${tabs}</div></div></div><div class="r-tpl-body"><div class="r-tpl-main" data-part="content">${search}${body}</div></div></div>`;
  }

  // Loaded trace from the catalog example. Keep the timeline independent of the live renderer.
  function traceDefault() {
    const metrics = [
      ["总 TOKEN", "12,408"], ["成本（估算）", "0.0412 USD"], ["调用数", "6"], ["耗时", "6.8s"],
    ];
    const properties = [["创建者", "grant"], ["模型", "claude-sonnet"], ["版本", "v12"], ["可见性", "组织"]];
    const states = {
      running: ["spinner", "运行中"], success: ["check", "成功"],
      failed: ["circle-x", "失败"], waiting: ["pause", "待审批"],
    };
    // Depth, type, caption, start, end, duration, state and optional usage. The range is 6.4 s.
    const spans = [
      [0, "运行", "run · v12", 0, 6400, "—", "running"],
      [1, "步骤", "step 0", 200, 5400, "5.2s", "success"],
      [2, "模型", "anthropic/claude-opus-5-5", 200, 1100, "900ms", "failed"],
      [2, "模型", "model-fake/fake-1", 1100, 2900, "1.8s", "success", "↑9,214 ↓312"],
      [2, "工具", "mcp__kb__search", 2900, 3212, "312ms", "success"],
      [2, "工具", "mcp__crm__refund_order", 3300, 5400, "2.1s", "success"],
      [3, "等待", "approval", 3300, 5100, "1.8s", "success"],
      [1, "步骤", "step 1", 5500, 6400, "—", "running"],
      [2, "模型", "model-fake/fake-1", 5500, 6400, "—", "running"],
      [2, "工具", "mcp__ticket__reply", 6400, 6400, "—", "running"],
      [3, "等待", "approval", 6400, 6400, "—", "waiting"],
    ];
    const rows = spans.map(([depth, kind, label, start, end, duration, state, usage], i) => {
      const [glyph, status] = states[state];
      return `<div class="r-wf-row" data-depth="${depth}" data-result="${state}" data-selected="${i === 1}">
        <div class="r-wf-name" style="padding-left:${16 * depth}px"><span>${kind}</span><span>${label}</span>${usage ? `<span>${usage}</span>` : ""}</div>
        <div class="r-wf-track"><span style="left:${start / 64}%;width:${(end - start) / 64}%"></span></div>
        <div><span class="r-wf-status">${icon(glyph, 12)}${status}</span></div><div class="r-wf-ms">${duration}</div></div>`;
    }).join("");
    const stats = metrics.map(([key, value]) =>
      `<div class="r-stat"><div class="r-stat-label">${key}</div><div class="r-stat-value">${value}</div></div>`).join("");
    const fields = properties.map(([key, value]) => `<dt>${key}</dt><dd>${value}</dd>`).join("");
    const head = `<header class="r-ph"><div class="r-ph-row"><div class="r-ph-text"><h1 class="r-ph-title">退款工单 A1043</h1></div><div class="r-ph-actions"><button class="r-btn" data-variant="default">编辑</button></div></div></header>`;
    return `<div class="r-tpl"><div class="r-tpl-head" data-stats>${head}<div class="r-stats">${stats}</div></div>
      <div class="r-tpl-body"><div class="r-trace"><div class="r-trace-wf"><div class="r-wf">${rows}</div></div>
      <div class="r-trace-detail"><section class="r-boxcard"><header class="r-boxcard-head">工具调用 · mcp__crm__refund_order</header><div class="r-boxcard-body"><dl class="r-wf-fields">${fields}</dl></div></section></div></div></div></div>`;
  }

  /** The trace page while loading: stat slots, 11 waterfall rows (the loaded fixture's spans), a card. */
  function traceLoading() {
    const stat = `<div class="r-stat r-lstat" data-part="stat-card"><div class="r-stat-label">${skelText("55%", "small")}</div><div class="r-stat-value">${skelText("45%", "metric")}</div></div>`;
    const row = (i) =>
      `<div class="r-wf-row" data-part="loading-span-row"><div class="r-wf-name">${skelText(i % 2 === 0 ? "70%" : "55%")}</div><div class="r-wf-track"></div><div class="r-wf-status"></div><div class="r-wf-ms">${skelText("100%")}</div></div>`;
    const card = `<section class="r-lcard" data-part="loading-card"><header class="r-lcard-head">${skelText("30%")}</header><div class="r-lcard-body">${skelText("100%")}${skelText("70%")}${skelText("55%")}</div></section>`;
    const head = pageHeader({ loading: { actions: 1, tabs: 0 } });
    return `<div class="r-tpl" aria-busy="true"><div class="r-tpl-head" data-stats>${head}<div class="r-stats">${stat.repeat(4)}</div></div><div class="r-tpl-body"><div class="r-trace"><div class="r-trace-wf"><div class="r-wf">${Array.from({ length: 11 }, (_, i) => row(i)).join("")}</div></div><div class="r-trace-detail">${card}</div></div></div></div>`;
  }

  function rail(o) {
    const tip = o.tooltip
      ? `<span class="r-tooltip" role="tooltip" style="top:${o.tooltipTop}px">${esc(o.tooltip)}</span>`
      : "";
    return `<div class="r-rail-stage">${sidebar({ ...o, mode: "rail" })}${tip}</div>`;
  }

  function iconGrid(o) {
    return `<div class="r-icon-grid">${Object.keys(ICONS)
      .map((n) => `<div class="r-icon-cell">${icon(n, o.size)}<span>${n}</span></div>`)
      .join("")}</div>`;
  }

  // ── Select (§6.2): a field-like button opening the anchored listbox (§6.16.3) ──

  // Option groups (§6.2): each group's title in the menu-label look over its options, open
  function selectGroups() {
    const G = F.SELECT_GROUPS_FIXTURE;
    const all = G.options.flatMap((x) => (x.group ? x.options : [x]));
    const chosen = all.find((x) => x.value === G.value);
    const opt = (x) => {
      const sel = x.value === G.value;
      return `<div class="r-menu-item" data-part="menu-item" role="option" aria-selected="${sel}"><span class="r-ellipsis">${esc(x.label)}</span><span class="r-grow"></span>${sel ? icon("check", 14) : ""}</div>`;
    };
    const rows = G.options
      .map((x) =>
        x.group
          ? `<div role="group" aria-label="${esc(x.group)}"><div class="r-menu-label" data-part="menu-label">${esc(x.group)}</div>${x.options.map(opt).join("")}</div>`
          : opt(x),
      )
      .join("");
    const field = `<button class="r-input r-select-field" data-part="select" role="combobox" aria-haspopup="listbox" aria-expanded="true" data-state="focus"><span class="r-select-value" data-part="input-control"><span class="r-ellipsis" data-part="select-label">${esc(chosen.label)}</span></span>${icon("chevron-down", 14)}</button>`;
    const list = `<div class="r-menu r-select-list" data-part="menu" role="listbox"><div class="r-menu-list">${rows}</div></div>`;
    return `<div class="r-field"><label class="r-label">${esc(G.label)}</label><div class="r-select-stage">${field}${list}</div></div>`;
  }

  function selectField(o) {
    if (o.state === "groups") return selectGroups();
    const S = F.SELECT_FIXTURE;
    const person = o.state === "person";
    // an option with a person (spec §6.2): the 16 circle before the label, in the field and the list
    const circle = (label) =>
      `<span class="r-avatar" data-part="avatar" data-kind="initial" data-shape="circle" data-size="16" aria-hidden="true">${esc([...label][0].toUpperCase())}</span>`;
    const L = F.LONG_MODELS_FIXTURE;
    const long = o.state === "long";
    const open = long || o.state === "open" || person;
    const options = long
      ? L.groups.flatMap((g) => g.models.map((m) => ({ value: m.id, label: m.label })))
      : person
        ? F.SELECT_PERSON_FIXTURE.options
        : S.options;
    const value = long
      ? L.selected
      : person
        ? F.SELECT_PERSON_FIXTURE.value
        : o.state === "placeholder"
          ? ""
          : S.value;
    const chosen = options.find((x) => x.value === value);
    const shown = chosen
      ? person
        ? `<span class="r-select-label-person" data-part="select-label">${circle(chosen.label)}<span class="r-ellipsis">${esc(chosen.label)}</span></span>`
        : `<span class="r-ellipsis" data-part="select-label">${esc(chosen.label)}</span>`
      : `<span class="r-ellipsis r-faint" data-part="select-label" data-placeholder="true">${esc(S.placeholder)}</span>`;
    const st = o.state === "error" ? ' data-state="error"' : open ? ' data-state="focus"' : "";
    const field = `<button class="r-input r-select-field" data-part="select" role="combobox" aria-haspopup="listbox" aria-expanded="${open}"${st}${o.state === "disabled" ? " disabled" : ""}><span class="r-select-value" data-part="input-control">${shown}</span>${icon("chevron-down", 14)}</button>`;
    const error = o.state === "error" ? `<span class="r-field-error">${icon("circle-alert", 12)}${esc(S.error)}</span>` : "";
    let list = "";
    if (open) {
      // the long list is scrolled to the selected option: the rows in view end on it
      const at = options.findIndex((x) => x.value === value);
      const view = long ? options.slice(Math.max(0, at - 8), at + 1) : options;
      const rows = view
        .map((x) => {
          const sel = x.value === value;
          return `<div class="r-menu-item" data-part="menu-item" role="option" aria-selected="${sel}">${person ? circle(x.label) : ""}<span class="r-ellipsis">${esc(x.label)}</span><span class="r-grow"></span>${sel ? icon("check", 14) : ""}</div>`;
        })
        .join("");
      const filter = long ? '<input class="r-menu-filter" data-part="menu-filter" placeholder="筛选" aria-label="筛选">' : "";
      list = `<div class="r-menu r-select-list${long ? " r-menu-capped" : ""}" data-part="menu" role="listbox">${filter}<div class="r-menu-list">${rows}</div></div>`;
    }
    return `<div class="r-field"><label class="r-label">${esc(long ? S.longLabel : person ? F.SELECT_PERSON_FIXTURE.label : S.label)}</label><div class="r-select-stage">${field}${list}</div>${error}</div>`;
  }

  const RENDER = {
    sidebar,
    rail,
    "page-header": pageHeader,
    stats,
    "action-row": actionRow,
    table,
    toolbar,
    pagination,
    "table-paged": tablePaged,
    "form-sections": formSections,
    "list-page": listPage,
    "list-content": listContent,
    "trace-default": traceDefault,
    "trace-loading": traceLoading,
    "form-page": formPage,
    "icon-grid": iconGrid,
    select: selectField,
  };

  // The conversation-page renderers (conversation.js, UI refresh B) when the page loads them.
  if (window.__CB_EXTRA__) {
    Object.assign(
      RENDER,
      window.__CB_EXTRA__({ F, esc, icon, state, stamp, sidebar, table, emptyPanel: sidebarEmpty }),
    );
  }

  for (const t of document.querySelectorAll("template[data-fixture]")) {
    const kind = t.dataset.fixture;
    if (!RENDER[kind]) throw new Error(`unknown fixture kind ${kind}`);
    const opts = t.dataset.opts ? JSON.parse(t.dataset.opts) : {};
    const box = document.createElement("div");
    box.innerHTML = RENDER[kind](opts);
    t.replaceWith(...box.childNodes);
  }

  for (const el of document.querySelectorAll("i[data-icon]")) {
    const name = el.dataset.icon;
    const size = Number(el.dataset.size || 16);
    const paths = ICONS[name];
    if (!paths) throw new Error(`unknown icon ${name}`);
    const svg = `<svg class="cb-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${size === 20 ? 1.2 : 1.5}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.join("")}</svg>`;
    el.insertAdjacentHTML("afterend", svg);
    el.remove();
  }

  // Block captions (outside the screenshotted section) for people browsing the page.
  for (const b of document.querySelectorAll("[data-ref-block]")) {
    const fig = document.createElement("figure");
    fig.className = "r-figure";
    const cap = document.createElement("figcaption");
    cap.textContent = b.dataset.refBlock;
    b.before(fig);
    fig.append(cap, b);
  }
  document.body.dataset.ready = "1";
})();
