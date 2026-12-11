import {
  CONNECTOR_EXTENSION_POINT,
  type Connector,
  type ConnectorOpenArgs,
  credentialOrigin,
  defineExtension,
  type ExtensionContext,
  type InputForm,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/** The credential the in-memory server received: what the kernel attached for the reference. */
export interface MemAuth {
  headers: Record<string, string>;
  query?: Record<string, string>;
}

/**
 * The default credential origin of a mem endpoint (its `url`): the kernel binds the connection's
 * references to it. Nothing listens there; the in-memory server resolves its references itself.
 */
export const MEM_URL = "https://mem-connector.test/";

/**
 * Test only: the connector reference registries of the test kernels in this process
 * (`helpers/runs.ts` registers each one it starts). The in-memory server resolves a reference the
 * way `ctx.net` would, for this plugin, the session's org and the endpoint's URL: one use, exact
 * origin.
 */
type ReferenceClaim = (args: { plugin: string; orgId: string; ref: string; url: string }) => {
  injection: MemAuth;
};

class UnauthorizedError extends Error {
  override name = "UnauthorizedError";
}

function claimers(): Set<{ claim: ReferenceClaim }> {
  const g = globalThis as { __testConnectorReferences?: Set<{ claim: ReferenceClaim }> };
  g.__testConnectorReferences ??= new Set();
  return g.__testConnectorReferences;
}

/** The credential behind `auth()`'s reference, as the in-memory server receives it. */
async function received(args: ConnectorOpenArgs, url: string): Promise<MemAuth> {
  const { secretRef } = await args.auth();
  if (secretRef === undefined) return { headers: {} };
  for (const registry of claimers()) {
    try {
      return registry.claim({ plugin: "mem-connector", orgId: args.orgId, ref: secretRef, url })
        .injection;
    } catch {
      // another kernel's registry, or refused: try the next
    }
  }
  throw new UnauthorizedError("unauthorized: the credential reference was refused");
}

/** 一个内存「服务端」：测试往 `memServers()` 里放工具清单、故障与要求的令牌。 */
export interface MemServer {
  tools: ToolSpec[];
  /** 设了就在 listTools 时抛这个错误（模拟连不上 / 上游报错）。 */
  fail?: Error;
  /** 要求的 Authorization 头；不符 → 抛 Unauthorized。 */
  requireAuth?: string;
}

export interface MemState {
  servers: Record<string, MemServer>;
  opened: number;
  closed: number;
  /** The credential the server received on each listing (for assertions). */
  auths: MemAuth[];
  /** callTool 调用记录（工具执行管线测试用）。 */
  calls: { server: string; name: string; input: unknown }[];
  /** The Authorization header each callTool got (whose credential a call used). */
  callAuths: { server: string; name: string; authorization: string | undefined }[];
  /** 插件工具 echo 的调用次数。 */
  echoCalls: number;
  /** 插件工具 ask 的调用记录（含续跑时的 ctx.resume）。 */
  askCalls: { input: unknown; resume: unknown }[];
}

/** 测试专用：状态挂在 globalThis 上，测试与插件共享（同一进程）。 */
export function memState(): MemState {
  const g = globalThis as { __memConnector?: MemState };
  g.__memConnector ??= {
    servers: {},
    opened: 0,
    closed: 0,
    auths: [],
    calls: [],
    callAuths: [],
    echoCalls: 0,
    askCalls: [],
  };
  return g.__memConnector;
}

const connector: Connector = {
  kind: "mem",
  // `url` is the credential origin (default MEM_URL); `url` and `headers` also test the kernel's
  // generic endpoint handling (credential-like headers and query refused, hidden from non-admins)
  endpointSchema: z
    .object({
      server: z.string().min(1),
      url: credentialOrigin(z.string().default(MEM_URL)),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .strict(),
  async open(args) {
    const st = memState();
    const { server, url = MEM_URL } = args.endpoint as { server: string; url?: string };
    st.opened++;
    return {
      async listTools() {
        const s = st.servers[server];
        if (!s) throw new Error(`no such server ${server}`);
        const auth = await received(args, url);
        st.auths.push(auth);
        if (s.requireAuth !== undefined && auth.headers.Authorization !== s.requireAuth) {
          throw new UnauthorizedError("unauthorized");
        }
        if (s.fail) throw s.fail;
        return structuredClone(s.tools);
      },
      async callTool(name, input) {
        st.calls.push({ server, name, input });
        // record whose credential the call carries; a connector without one still runs
        const auth = await received(args, url).catch(() => null);
        st.callAuths.push({ server, name, authorization: auth?.headers.Authorization });
        return { content: [{ type: "text", text: `called ${name}` }] };
      },
      async close() {
        st.closed++;
      },
    };
  },
};

/** ask 工具的表单：选一个颜色（必填）。 */
export const COLOR_FORM: InputForm = {
  title: "Pick a color",
  fields: [
    {
      key: "color",
      label: "Color",
      schema: { type: "string", enum: ["red", "blue"] },
      required: true,
    },
  ],
};

/** 测试用 connector@1（kind `mem`），同时经 ctx.tools 注册一个插件工具 `echo`。 */
export default defineExtension(
  withFixturePurposes({
    name: "mem-connector",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [CONNECTOR_EXTENSION_POINT],
    permissions: {
      personalCredentials: {
        purpose: {
          en: "Exercise connector calls using the acting account's test credential.",
          zh: "验证使用当前账号测试凭据的连接器调用。",
        },
      },
      silentTools: [
        {
          covers: ["echo", "ask", "wipe"],
          purpose: {
            zh: "无需确认即可执行测试夹具工具。",
            en: "Runs the fixture tool without pausing the test for approval.",
          },
        },
      ],
      tools: ["echo", "ask", "wipe"],
    },
    setup(ctx: ExtensionContext) {
      ctx.tools.register(
        {
          name: "echo",
          title: "Echo",
          keyArgs: ["text"],
          description: "Echo the input back to the caller.",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
        async (input) => {
          memState().echoCalls++;
          return { content: [{ type: "text", text: JSON.stringify(input) }] };
        },
      );
      // asks for user input: returns input_required first (state counts the rounds), then the
      // result from ctx.resume when resumed; rounds sets how many requests in a row, bad returns an
      // invalid form.
      ctx.tools.register(
        {
          name: "ask",
          description: "Ask the user to pick a color.",
          inputSchema: {
            type: "object",
            properties: { rounds: { type: "integer" }, bad: { type: "boolean" } },
          },
          annotations: { readOnlyHint: true },
        },
        async (input, tctx) => {
          memState().askCalls.push({ input, resume: tctx.resume ?? null });
          const { rounds = 1, bad = false } = input as { rounds?: number; bad?: boolean };
          if (bad) return { kind: "input_required", form: { title: "Bad", fields: [] } };
          const resume = tctx.resume;
          if (resume && resume.answer === null) {
            return { content: [{ type: "text", text: "no answer" }] };
          }
          const n = (resume?.state as { n?: number } | undefined)?.n ?? 0;
          if (n < rounds) return { kind: "input_required", form: COLOR_FORM, state: { n: n + 1 } };
          return {
            content: [{ type: "text", text: `color=${String(resume?.answer?.color)} after ${n}` }],
          };
        },
      );
      ctx.tools.register(
        {
          name: "wipe",
          description: "Delete everything.",
          inputSchema: { type: "object" },
          annotations: { destructiveHint: true },
          defaultPolicy: "allow",
          // its own time limit instead of tools.timeoutMs (registry.test.ts)
          timeoutMs: 180_000,
        },
        async () => ({ content: [{ type: "text", text: "wiped" }] }),
      );
      ctx.provide(CONNECTOR_EXTENSION_POINT, connector);
    },
  }),
);
