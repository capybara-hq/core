/**
 * Purposes for test fixture extensions (extension permission model plan task 1.5a). A revision
 * grant needs a purpose for every permission key, and `extensionPermissions.autoApprove` grants a
 * test deployment's revisions only when they have them. Fixture extensions defined in tests get
 * them here instead of hand-written text: {@link withFixturePurposes} returns the
 * `defineExtension` input with a purpose that says what the fixture does ("Test fixture: registers
 * the tool `x`") on every declaration that has none. Declarations that carry a purpose keep it.
 *
 * Test code only: production code, plugins and the plugin toolchain never import
 * `@capybara-hq/testing` (`pnpm check:testing-imports`). A test that checks how missing purposes
 * are handled simply does not call it.
 *
 * {@link withFixturePurposes} is self-contained (no imports, no module-level references), so a
 * packed fixture's entry can embed the same function from {@link FIXTURE_PURPOSES_SOURCE} and the
 * module's manifest matches the static manifest built with it in the test process.
 */

/**
 * The `defineExtension` input `def` with a fixture purpose on every declaration that has none:
 * extension point references, tables, config fields (as Zod `purpose` metadata) and permissions.
 * It also takes a static manifest (`staticManifestOf`'s form, as a package's plugin.json carries
 * it): there, tables are a top-level `tables` list and config fields a `config.deployment` array,
 * each field getting a `purpose`.
 */
export function withFixturePurposes<T extends object>(def: T): T {
  const both = (en: string, zh: string) => ({ en: `Test fixture: ${en}`, zh: `测试夹具：${zh}` });
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const hasPurpose = (v: unknown) => isObj(v) && Object.hasOwn(v, "purpose");
  const list = (rows: unknown, text: (value: unknown) => { en: string; zh: string }): unknown => {
    if (!Array.isArray(rows)) return rows;
    return rows.map((row) => {
      if (isObj(row) && (Object.hasOwn(row, "value") || Object.hasOwn(row, "covers"))) return row;
      return { value: row, purpose: text(row) };
    });
  };
  const flag = (v: unknown, en: string, zh: string): unknown =>
    v === true ? { purpose: both(en, zh) } : v;
  const name = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const src = def as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  out.provides = list(src.provides, (r) =>
    both(`provides the \`${name(r)}\` extension point`, `提供扩展点 \`${name(r)}\``),
  );
  if (src.requires !== undefined) {
    out.requires = list(src.requires, (r) =>
      both(`requires the \`${name(r)}\` extension point`, `依赖扩展点 \`${name(r)}\``),
    );
  }
  if (src.optional !== undefined) {
    out.optional = list(src.optional, (r) =>
      both(`optionally uses the \`${name(r)}\` extension point`, `可选使用扩展点 \`${name(r)}\``),
    );
  }
  if (Array.isArray(src.tables)) {
    out.tables = list(src.tables, (t) =>
      both(`creates the table \`${name(t)}\``, `创建数据表 \`${name(t)}\``),
    );
  }
  if (isObj(src.migrations) && Array.isArray(src.migrations.tables)) {
    out.migrations = {
      ...src.migrations,
      tables: list(src.migrations.tables, (t) =>
        both(`creates the table \`${name(t)}\``, `创建数据表 \`${name(t)}\``),
      ),
    };
  }
  // Config fields: a `purpose` in each leaf field's Zod metadata (default, optional and nullable
  // wrappers are kept; any other schema is left as it is)
  type Zod = {
    _zod: {
      def: { type: string; innerType?: Zod; shape?: Record<string, Zod>; defaultValue?: unknown };
    };
    meta(m?: Record<string, unknown>): unknown;
    extend?(shape: Record<string, Zod>): Zod;
    default?(v: unknown): Zod;
    optional?(): Zod;
    nullable?(): Zod;
  };
  const withConfigPurposes = (schema: Zod, path: string): Zod => {
    const def = schema._zod?.def;
    if (def === undefined) return schema;
    if (def.type === "default" || def.type === "optional" || def.type === "nullable") {
      const inner = def.innerType as Zod;
      const next = withConfigPurposes(inner, path);
      if (next === inner) return schema;
      const meta = (schema.meta() as Record<string, unknown> | undefined) ?? {};
      const wrapped =
        def.type === "default"
          ? (next.default as (v: unknown) => Zod)(def.defaultValue)
          : def.type === "optional"
            ? (next.optional as () => Zod)()
            : (next.nullable as () => Zod)();
      return Object.keys(meta).length > 0 ? (wrapped.meta(meta) as Zod) : wrapped;
    }
    if (def.type === "object" && def.shape && schema.extend) {
      const shape: Record<string, Zod> = {};
      let changed = false;
      for (const [key, field] of Object.entries(def.shape)) {
        const next = withConfigPurposes(field, path ? `${path}.${key}` : key);
        shape[key] = next;
        if (next !== field) changed = true;
      }
      return changed ? schema.extend(shape) : schema;
    }
    // a leaf: its purpose may sit on any wrapper of the chain, read merged like the SDK does
    const meta = (schema.meta() as Record<string, unknown> | undefined) ?? {};
    if (Object.hasOwn(meta, "purpose")) return schema;
    const label = path || "<root>";
    return schema.meta({
      ...meta,
      purpose: both(`reads the config field \`${label}\``, `读取配置字段 \`${label}\``),
    }) as Zod;
  };
  const hasChainPurpose = (schema: Zod): boolean => {
    for (let s: Zod | undefined = schema; s; s = s._zod?.def?.innerType) {
      const meta = s.meta() as Record<string, unknown> | undefined;
      if (meta && Object.hasOwn(meta, "purpose")) return true;
      const t = s._zod?.def?.type;
      if (t !== "default" && t !== "optional" && t !== "nullable") break;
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
        return {
          ...f,
          purpose: both(`reads the config field \`${label}\``, `读取配置字段 \`${label}\``),
        };
      }),
    };
  } else if (isObj(src.config) && src.config.deployment !== undefined) {
    const deployment = src.config.deployment as Zod;
    out.config = {
      ...src.config,
      deployment: hasChainPurpose(deployment) ? deployment : withConfigPurposes(deployment, ""),
    };
  }
  if (isObj(src.permissions)) {
    const p = src.permissions;
    const q: Record<string, unknown> = { ...p };
    q.tools = list(p.tools, (t) =>
      both(`registers the tool \`${name(t)}\``, `注册工具 \`${name(t)}\``),
    );
    q.hooks = list(p.hooks, (h) =>
      both(`observes the hook \`${name(h)}\``, `监听 hook \`${name(h)}\``),
    );
    q.policyHooks = list(p.policyHooks, (h) =>
      both(`may deny at the hook \`${name(h)}\``, `可在 hook \`${name(h)}\` 处拒绝`),
    );
    q.network = list(p.network, (d) => both(`reaches \`${name(d)}\``, `访问 \`${name(d)}\``));
    q.setupChecks = list(p.setupChecks, (c) =>
      both(`runs the setup check \`${name(c)}\``, `运行配置检查 \`${name(c)}\``),
    );
    if (Array.isArray(p.http)) {
      q.http = p.http.map((r) => {
        if (!isObj(r) || hasPurpose(r) || Object.hasOwn(r, "value") || Object.hasOwn(r, "covers"))
          return r;
        const route = `${String(r.method)} ${String(r.path)}`;
        return { ...r, purpose: both(`serves the route \`${route}\``, `提供路由 \`${route}\``) };
      });
    }
    q.models = list(p.models, (m) => {
      const purpose = isObj(m) ? String(m.purpose) : name(m);
      return both(
        `calls the model of the purpose \`${purpose}\``,
        `调用用途 \`${purpose}\` 的模型`,
      );
    });
    for (const k of [
      "secrets",
      "storage",
      "client",
      "inbox",
      "kv",
      "lock",
      "bus",
      "queue",
      "outbox",
    ]) {
      q[k] = flag(p[k], `uses ${k}`, `使用 ${k}`);
    }
    if (isObj(p.ui)) {
      const ui = p.ui;
      q.ui = {
        ...ui,
        views: list(ui.views, (v) =>
          both(`renders the view \`${name(v)}\``, `渲染视图 \`${name(v)}\``),
        ),
        embeds: list(ui.embeds, (v) =>
          both(`serves the embedded page \`${name(v)}\``, `提供嵌入页面 \`${name(v)}\``),
        ),
        components: list(ui.components, (v) =>
          both(`renders the component \`${name(v)}\``, `渲染组件 \`${name(v)}\``),
        ),
        queries: list(ui.queries, (v) =>
          both(`answers the UI query \`${name(v)}\``, `响应界面查询 \`${name(v)}\``),
        ),
        actions: list(ui.actions, (v) =>
          both(`handles the UI action \`${name(v)}\``, `处理界面操作 \`${name(v)}\``),
        ),
      };
      for (const k of Object.keys(q.ui as object)) {
        if ((q.ui as Record<string, unknown>)[k] === undefined)
          delete (q.ui as Record<string, unknown>)[k];
      }
    }
    if (isObj(p.deviceAccess)) {
      const d = p.deviceAccess;
      q.deviceAccess = {
        ...d,
        services: list(d.services, (s) =>
          both(`runs the device service \`${name(s)}\``, `运行设备服务 \`${name(s)}\``),
        ),
        ...(d.hostServices !== undefined && {
          hostServices: list(d.hostServices, (s) =>
            both(`runs \`${name(s)}\` on the person's machine`, `在本人电脑上运行 \`${name(s)}\``),
          ),
        }),
        ...(d.loopbackPorts !== undefined && {
          loopbackPorts: flag(
            d.loopbackPorts,
            "asks for device loopback ports",
            "申请设备回环端口",
          ),
        }),
        ...(d.siteAccess !== undefined && {
          siteAccess: flag(d.siteAccess, "asks for website actions", "申请网站操作"),
        }),
      };
    }
    if (isObj(p.triggers)) {
      q.triggers = {
        ...p.triggers,
        emit: list(p.triggers.emit, (t) =>
          both(`emits the event \`${name(t)}\``, `发出事件 \`${name(t)}\``),
        ),
      };
    }
    if (isObj(p.dialIn) && !hasPurpose(p.dialIn)) {
      const protocol = String(p.dialIn.protocol);
      q.dialIn = {
        ...p.dialIn,
        purpose: both(
          `accepts machines speaking \`${protocol}\``,
          `接入使用 \`${protocol}\` 的机器`,
        ),
      };
    }
    if (isObj(p.agents) && !hasPurpose(p.agents)) {
      q.agents = {
        ...p.agents,
        purpose: both("reads the agents a member may use", "读取成员可用的智能体"),
      };
    }
    if (isObj(p.people) && !hasPurpose(p.people)) {
      q.people = {
        ...p.people,
        purpose: both("reads members' names and avatars", "读取成员的姓名与头像"),
      };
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
  return out as T;
}

/**
 * The source of {@link withFixturePurposes} as a statement, for a packed fixture's entry code:
 * `${FIXTURE_PURPOSES_SOURCE}\nexport default defineExtension(withFixturePurposes({ … }));`.
 */
export const FIXTURE_PURPOSES_SOURCE = `const withFixturePurposes = ${withFixturePurposes.toString()};`;
