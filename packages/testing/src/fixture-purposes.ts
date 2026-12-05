/**
 * Purposes for test fixture extensions (extension permission model plan task 1.5a). A revision
 * grant needs a purpose for every permission key, and `extensionPermissions.autoApprove` grants a
 * test deployment's revisions only when they have them. Fixture extensions defined in tests get
 * them here instead of hand-written text: {@link withFixturePurposes} returns the
 * `defineExtension` input with a purpose that says what the fixture does ("Test fixture: registers
 * the tool `x`") on every declaration that has none. Declarations that carry a purpose keep it.
 *
 * Test code only: production code, plugins and the plugin toolchain never import
 * `@capybara-hq/testing` (`pnpm check:test-plugins`, rule `testing-import-in-source`), and a
 * published plugin whose purpose starts with "Test fixture:" fails the plugin pack check. A test
 * that checks how missing purposes are handled simply does not call it.
 *
 * The function is checked in as plain JavaScript ({@link FIXTURE_PURPOSES_SOURCE}: no imports, no
 * template literals; a backtick is written ```) and {@link withFixturePurposes} is evaluated
 * from that same text, so a packed fixture's entry can embed it and its manifest matches the
 * static manifest built with it in the test process. Not `Function.prototype.toString()`: a
 * transpiler (esbuild's `keepNames`) or coverage instrumentation puts helpers into that text that
 * the embedding module lacks.
 */
export const FIXTURE_PURPOSES_SOURCE = String.raw`function withFixturePurposes(def) {
  const both = (en, zh) => ({ en: "Test fixture: " + en, zh: "测试夹具：" + zh });
  const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  const hasPurpose = (v) => isObj(v) && Object.hasOwn(v, "purpose");
  const name = (v) => (typeof v === "string" ? v : JSON.stringify(v));
  const code = (v) => "\u0060" + name(v) + "\u0060";
  const list = (rows, text) => {
    if (!Array.isArray(rows)) return rows;
    return rows.map((row) => {
      if (isObj(row) && (Object.hasOwn(row, "value") || Object.hasOwn(row, "covers"))) return row;
      return { value: row, purpose: text(row) };
    });
  };
  const flag = (v, en, zh) => (v === true ? { purpose: both(en, zh) } : v);
  const src = def;
  const out = { ...src };
  out.provides = list(src.provides, (r) =>
    both("provides the " + code(r) + " extension point", "提供扩展点 " + code(r)),
  );
  if (src.requires !== undefined) {
    out.requires = list(src.requires, (r) =>
      both("requires the " + code(r) + " extension point", "依赖扩展点 " + code(r)),
    );
  }
  if (src.optional !== undefined) {
    out.optional = list(src.optional, (r) =>
      both("optionally uses the " + code(r) + " extension point", "可选使用扩展点 " + code(r)),
    );
  }
  const table = (t) => both("creates the table " + code(t), "创建数据表 " + code(t));
  if (Array.isArray(src.tables)) out.tables = list(src.tables, table);
  if (isObj(src.migrations) && Array.isArray(src.migrations.tables)) {
    out.migrations = { ...src.migrations, tables: list(src.migrations.tables, table) };
  }
  const field = (label) => both("reads the config field " + code(label), "读取配置字段 " + code(label));
  // a Zod schema: a purpose in each leaf field's metadata (default, prefault, optional and nullable
  // wrappers are kept; any other schema is left as it is)
  const WRAPPERS = ["default", "prefault", "optional", "nullable"];
  const withConfigPurposes = (schema, path) => {
    const zdef = schema._zod && schema._zod.def;
    if (zdef === undefined) return schema;
    if (WRAPPERS.includes(zdef.type)) {
      const inner = zdef.innerType;
      const next = withConfigPurposes(inner, path);
      if (next === inner) return schema;
      const meta = schema.meta() || {};
      const wrapped =
        zdef.type === "default"
          ? next.default(zdef.defaultValue)
          : zdef.type === "prefault"
            ? next.prefault(zdef.defaultValue)
            : zdef.type === "optional"
            ? next.optional()
            : next.nullable();
      return Object.keys(meta).length > 0 ? wrapped.meta(meta) : wrapped;
    }
    if (zdef.type === "object" && zdef.shape && schema.extend) {
      const shape = {};
      let changed = false;
      for (const [key, f] of Object.entries(zdef.shape)) {
        const next = withConfigPurposes(f, path ? path + "." + key : key);
        shape[key] = next;
        if (next !== f) changed = true;
      }
      if (!changed) return schema;
      // safeExtend keeps an object's refinements (extend refuses an object that has them) but not
      // its metadata (platformOnly, hot, ...): it is put back as it was
      const extended = (schema.safeExtend || schema.extend).call(schema, shape);
      const objectMeta = schema.meta() || {};
      return Object.keys(objectMeta).length > 0 ? extended.meta(objectMeta) : extended;
    }
    // a leaf: its purpose may sit on any wrapper of the chain, read merged like the SDK does
    const meta = schema.meta() || {};
    if (Object.hasOwn(meta, "purpose")) return schema;
    return schema.meta({ ...meta, purpose: field(path || "<root>") });
  };
  const hasChainPurpose = (schema) => {
    for (let s = schema; s; s = s._zod && s._zod.def && s._zod.def.innerType) {
      const meta = s.meta();
      if (meta && Object.hasOwn(meta, "purpose")) return true;
      const t = s._zod && s._zod.def && s._zod.def.type;
      if (!WRAPPERS.includes(t)) break;
    }
    return false;
  };
  if (isObj(src.config) && Array.isArray(src.config.deployment)) {
    // a static manifest's config fields
    out.config = {
      ...src.config,
      deployment: src.config.deployment.map((f) => {
        if (!isObj(f) || hasPurpose(f)) return f;
        const label = typeof f.path === "string" && f.path !== "" ? f.path : "<root>";
        return { ...f, purpose: field(label) };
      }),
    };
  } else if (isObj(src.config) && src.config.deployment !== undefined) {
    const deployment = src.config.deployment;
    out.config = {
      ...src.config,
      deployment: hasChainPurpose(deployment) ? deployment : withConfigPurposes(deployment, ""),
    };
  }
  if (isObj(src.permissions)) {
    const p = src.permissions;
    const q = { ...p };
    q.tools = list(p.tools, (t) => both("registers the tool " + code(t), "注册工具 " + code(t)));
    q.hooks = list(p.hooks, (h) => both("observes the hook " + code(h), "监听 hook " + code(h)));
    q.policyHooks = list(p.policyHooks, (h) =>
      both("may deny at the hook " + code(h), "可在 hook " + code(h) + " 处拒绝"),
    );
    q.network = list(p.network, (d) => both("reaches " + code(d), "访问 " + code(d)));
    q.setupChecks = list(p.setupChecks, (c) =>
      both("runs the setup check " + code(c), "运行配置检查 " + code(c)),
    );
    if (Array.isArray(p.http)) {
      q.http = p.http.map((r) => {
        if (!isObj(r) || hasPurpose(r) || Object.hasOwn(r, "value") || Object.hasOwn(r, "covers"))
          return r;
        const route = String(r.method) + " " + String(r.path);
        return { ...r, purpose: both("serves the route " + code(route), "提供路由 " + code(route)) };
      });
    }
    q.models = list(p.models, (m) => {
      const purpose = isObj(m) ? String(m.purpose) : name(m);
      return both("calls the model of the purpose " + code(purpose), "调用用途 " + code(purpose) + " 的模型");
    });
    for (const k of ["secrets", "storage", "client", "inbox", "kv", "lock", "bus", "queue", "outbox"]) {
      q[k] = flag(p[k], "uses " + k, "使用 " + k);
    }
    if (isObj(p.ui)) {
      const ui = p.ui;
      q.ui = {
        ...ui,
        views: list(ui.views, (v) => both("renders the view " + code(v), "渲染视图 " + code(v))),
        embeds: list(ui.embeds, (v) => both("serves the embedded page " + code(v), "提供嵌入页面 " + code(v))),
        components: list(ui.components, (v) => both("renders the component " + code(v), "渲染组件 " + code(v))),
        queries: list(ui.queries, (v) => both("answers the UI query " + code(v), "响应界面查询 " + code(v))),
        actions: list(ui.actions, (v) => both("handles the UI action " + code(v), "处理界面操作 " + code(v))),
      };
      for (const k of Object.keys(q.ui)) if (q.ui[k] === undefined) delete q.ui[k];
    }
    if (isObj(p.deviceAccess)) {
      const d = p.deviceAccess;
      q.deviceAccess = {
        ...d,
        services: list(d.services, (s) => both("runs the device service " + code(s), "运行设备服务 " + code(s))),
        ...(d.hostServices !== undefined && {
          hostServices: list(d.hostServices, (s) =>
            both("runs " + code(s) + " on the person's machine", "在本人电脑上运行 " + code(s)),
          ),
        }),
        ...(d.loopbackPorts !== undefined && {
          loopbackPorts: flag(d.loopbackPorts, "asks for device loopback ports", "申请设备回环端口"),
        }),
        ...(d.siteAccess !== undefined && {
          siteAccess: flag(d.siteAccess, "asks for website actions", "申请网站操作"),
        }),
      };
    }
    if (isObj(p.triggers)) {
      q.triggers = {
        ...p.triggers,
        emit: list(p.triggers.emit, (t) => both("emits the event " + code(t), "发出事件 " + code(t))),
      };
    }
    if (isObj(p.dialIn) && !hasPurpose(p.dialIn)) {
      const protocol = String(p.dialIn.protocol);
      q.dialIn = {
        ...p.dialIn,
        purpose: both("accepts machines speaking " + code(protocol), "接入使用 " + code(protocol) + " 的机器"),
      };
    }
    if (isObj(p.agents) && !hasPurpose(p.agents)) {
      q.agents = { ...p.agents, purpose: both("reads the agents a member may use", "读取成员可用的智能体") };
    }
    if (isObj(p.people) && !hasPurpose(p.people)) {
      q.people = { ...p.people, purpose: both("reads members' names and avatars", "读取成员的姓名与头像") };
    }
    if (isObj(p.conversations) && !hasPurpose(p.conversations)) {
      q.conversations = {
        ...p.conversations,
        purpose: both("reads its own subjects' conversations", "读取自有主题的对话"),
      };
    }
    for (const k of Object.keys(q)) if (q[k] === undefined) delete q[k];
    out.permissions = q;
  }
  return out;
}`;

/**
 * The `defineExtension` input `def` with a fixture purpose on every declaration that has none:
 * extension point references, tables, config fields (as Zod `purpose` metadata) and permissions.
 * It also takes a static manifest (`staticManifestOf`'s form, as a package's plugin.json carries
 * it): there, tables are a top-level `tables` list and config fields a `config.deployment` array,
 * each field getting a `purpose`. Evaluated from {@link FIXTURE_PURPOSES_SOURCE}.
 */
export const withFixturePurposes = new Function(
  `${FIXTURE_PURPOSES_SOURCE}\nreturn withFixturePurposes;`,
)() as <T extends object>(def: T) => T;
