import { readFileSync } from "node:fs";
import {
  DeviceAccessError,
  type DevicePersonHandle,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceToolScope,
  defineExtension,
  type ExtensionContext,
  type InputRequired,
  isLoopbackGrantHost,
  type ServiceBlockedHost,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** A refused host as a test gives it: a bare name (layer `device`) or a host with its layer. */
type Refused = string | ServiceBlockedHost;

/** The report of `refused` (a bare name is a `device`-layer refusal). */
const reported = (refused: readonly Refused[]): ServiceBlockedHost[] =>
  refused.map((r) => (typeof r === "string" ? { host: r, layer: "device" } : r));

/**
 * The loopback refusal a `url` naming a loopback grant host gives (`127.0.0.1`, `[::1]`,
 * `localhost`: layer `address`, class `loopback`, the URL's port), or null for any other URL.
 */
const loopbackRefusal = (url: string): ServiceBlockedHost | null => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!isLoopbackGrantHost(host)) return null;
  const port = u.port !== "" ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  return { host, port, layer: "address", class: "loopback" };
};

/** A JSON schema item for {@link Refused}. */
const REFUSED_ITEM = {
  anyOf: [
    { type: "string" },
    {
      type: "object",
      properties: { host: { type: "string" }, layer: { type: "string" } },
      required: ["host", "layer"],
    },
  ],
};

/**
 * Test only: a browser-like extension on `ctx.deviceAccess` with one device service, `echo` (the
 * kernel tests' framed echo service).
 *
 * - `navigate` reports hosts its "service" saw refused (`ctx.deviceAccess.reportBlockedHosts`, with
 *   the URL): `blocked` (layer `device`, or each entry's own layer when given as
 *   `{ host, layer }`) on the first invocation of a logical call; a re-run of the same call (same
 *   idempotency key) reports `blockedAgain` when given (its second invocation only; a third loads
 *   the page), else loads the page. With `ask: true` its third invocation asks an input round
 *   (one boolean field `done`), and the invocation that resumes it answers `done: <answer>`. With `service: true`
 *   it first starts and asks the echo service (so the report is about the device those calls
 *   resolved), then awaits `globalThis.__fakeDeviceAccessBeforeReport` when a test set one. Every
 *   invocation's key is recorded in `globalThis.__fakeDeviceAccessCalls`
 *   ({@link fakeDeviceAccessCalls}). A `url` naming a loopback host (`http://127.0.0.1:3999/`)
 *   adds the loopback refusal `{ host, port, layer: "address", class: "loopback" }` to the first
 *   invocation's report (service `echo`; the extension declares
 *   `permissions.deviceAccess.loopbackPorts`).
 * - `echo` starts the echo service and answers its echo of `text`.
 * - `grant` calls `ctx.deviceAccess.grantLoopbackPort` for `port` from inside the tool call (as
 *   the call's account and conversation) and answers the refusal as `<code>: <message>`, or
 *   `granted <port>`.
 * - `handoff` asks the person (`InputRequired`, one boolean field `done`) and answers what they
 *   said; with `service: true` it first starts and asks the echo service (a launch reviewed in
 *   the round that asks), and with `blocked` it also reports those hosts refused in that round.
 */
export function fakeDeviceAccessCalls(): string[] {
  const g = globalThis as { __fakeDeviceAccessCalls?: string[] };
  g.__fakeDeviceAccessCalls ??= [];
  return g.__fakeDeviceAccessCalls;
}

/** A hook `navigate` with `service: true` awaits before it reports (set by a test, then cleared). */
type Hooked = { __fakeDeviceAccessBeforeReport?: (() => Promise<void>) | undefined };

export function setFakeDeviceAccessBeforeReport(fn: (() => Promise<void>) | undefined): void {
  (globalThis as Hooked).__fakeDeviceAccessBeforeReport = fn;
}

const beforeReport = () => (globalThis as Hooked).__fakeDeviceAccessBeforeReport;

/** The echo service's spec (its script read from the kernel tests' fixtures). */
export function echoServiceSpec(): DeviceServiceSpec {
  const script = readFileSync(new URL("../../services/echo-service.mjs", import.meta.url));
  return {
    name: "echo",
    runtime: "node",
    entry: "echo.mjs",
    args: [],
    files: { "echo.mjs": new Uint8Array(script) },
  };
}

/**
 * The host echo service's spec: the same echo script, `host: true` (runs outside the device
 * sandbox on the owner's machine) and, as a host spec must, no `env`.
 */
export function echoHostServiceSpec(): DeviceServiceSpec {
  return { ...echoServiceSpec(), name: "echo-host", host: true };
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** One event the `echo-host` service-event handler saw (`body` decoded as UTF-8 text). */
export interface FakeServiceEvent {
  orgId: string;
  deviceId: string;
  accountId: string;
  seq: number;
  body: string;
}

type ServiceEventHooks = {
  __fakeServiceEvents?: FakeServiceEvent[];
  __fakeServiceEventFail?: ((e: FakeServiceEvent) => boolean) | undefined;
  __fakeServiceEventGate?: ((e: FakeServiceEvent) => Promise<void> | undefined) | undefined;
};

/**
 * Every call of the `echo-host` service-event handler (`ctx.deviceAccess.onServiceEvent`), in
 * order, failed ones included; a test clears it with `splice(0)`.
 */
export function fakeServiceEvents(): FakeServiceEvent[] {
  const g = globalThis as ServiceEventHooks;
  g.__fakeServiceEvents ??= [];
  return g.__fakeServiceEvents;
}

/** Makes the handler await what `gate` returns for an event before it resolves (undefined: none). */
export function setFakeServiceEventGate(
  gate: ((e: FakeServiceEvent) => Promise<void> | undefined) | undefined,
): void {
  (globalThis as ServiceEventHooks).__fakeServiceEventGate = gate;
}

/** Makes the handler throw for the events `fail` says true to (undefined: none fails). */
export function setFakeServiceEventFail(
  fail: ((e: FakeServiceEvent) => boolean) | undefined,
): void {
  (globalThis as ServiceEventHooks).__fakeServiceEventFail = fail;
}

export default defineExtension(
  withFixturePurposes({
    name: "fake-device-access",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: {
      kv: true,
      tools: ["navigate", "echo", "handoff", "grant", "site", "host_echo"],
      silentTools: [
        {
          covers: ["navigate", "echo", "handoff", "grant", "site", "host_echo"],
          purpose: {
            en: "Reach the fixture device operations without a separate tool invocation prompt.",
            zh: "无需额外确认即可调用夹具的设备操作。",
          },
        },
      ],
      deviceAccess: {
        services: ["echo", "echo-host"],
        loopbackPorts: true,
        siteAccess: true,
        hostServices: ["echo-host"],
        signingTexts: { ask: { en: "Run {action}", zh: "运行 {action}" } },
      },
      http: [
        {
          covers: [
            { method: "GET", path: "/ui/viewer", access: "public" },
            { method: "POST", path: "/ui/ticket", access: "embed", surfaces: ["viewer"] },
          ],
          purpose: { en: "Serve the test viewer and issue a ticket.", zh: "测试查看器和票据。" },
        },
      ],
      ui: {
        views: ["host-echo-page"],
        embeds: [
          {
            covers: ["viewer"],
            purpose: { en: "Render the test viewer.", zh: "显示测试查看器。" },
          },
        ],
      },
    },
    ui: [
      {
        id: "viewer",
        title: { en: "Viewer", zh: "查看器" },
        slot: "conversation.panel",
        kind: "embed",
        path: "/ui/viewer",
      },
      {
        id: "host-echo-page",
        title: { zh: "主机回显", en: "Host echo" },
        slot: "org.page",
        kind: "view",
      },
    ],
    setup(ctx: ExtensionContext) {
      ctx.http.registerRouter({ "GET /ui/viewer": async () => new Response("viewer") });
      ctx.http.registerRouter({
        "POST /ui/ticket": async (_req, caller) => {
          if (caller.access !== "embed" || caller.scope !== "org" || !caller.conversationId)
            return new Response(null, { status: 403 });
          try {
            const ticket = await ctx.deviceAccess.streamTicket({
              service: "echo",
              accountId: caller.accountId,
              orgId: caller.orgId,
              conversationId: caller.conversationId,
            });
            return Response.json(ticket);
          } catch (e) {
            if (e instanceof DeviceAccessError) return new Response(null, { status: 403 });
            throw e;
          }
        },
      });
      // records each delivered event; a test may make some of them fail
      ctx.deviceAccess.onServiceEvent("echo-host", async (e) => {
        const seen: FakeServiceEvent = {
          orgId: e.orgId,
          deviceId: e.deviceId,
          accountId: e.accountId,
          seq: e.seq,
          body: new TextDecoder().decode(e.body),
        };
        fakeServiceEvents().push(seen);
        await (globalThis as ServiceEventHooks).__fakeServiceEventGate?.(seen);
        if ((globalThis as ServiceEventHooks).__fakeServiceEventFail?.(seen))
          throw new Error(`fake service event ${e.seq} failed`);
      });
      const echo = async (call: ToolCallContext, body: string): Promise<string> => {
        await ctx.deviceAccess.ensureService(call, echoServiceSpec());
        const answer = await ctx.deviceAccess.request(call, {
          service: "echo",
          body: new TextEncoder().encode(body),
          timeoutMs: 10_000,
        });
        return new TextDecoder().decode(answer);
      };
      const hostEcho = async (
        at: DeviceToolScope | DevicePersonScope,
        body: string,
        approvals?: import("@capybara-hq/plugin-sdk").SignedApproval[],
      ): Promise<string> => {
        await ctx.deviceAccess.ensureHostService(
          at,
          echoHostServiceSpec(),
          approvals ? { approvals } : undefined,
        );
        const answer = await ctx.deviceAccess.hostRequest(at, {
          service: "echo-host",
          ...(approvals && { approvals }),
          body: new TextEncoder().encode(body),
          timeoutMs: 10_000,
        });
        return new TextDecoder().decode(answer);
      };
      const refusal = (e: unknown) => {
        const err = e as { code?: string; message?: string };
        return `${err.code ?? "error"}: ${err.message ?? String(e)}`;
      };
      // the last page action's person handle and the last tool call, kept past their handlers (a
      // misbehaving extension)
      let keptPerson: DevicePersonHandle | undefined;
      let keptCall: ToolCallContext | undefined;
      ctx.tools.register(
        {
          name: "host_echo",
          description:
            "Test only: sends text to the host echo service on one of the owner's personal machines.",
          defaultPolicy: "allow",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string" },
              deviceId: { type: "string" },
              forge: { type: "string", enum: ["person", "kept", "keptCall", "strings"] },
            },
            required: ["text", "deviceId"],
          },
        },
        async (input, call) => {
          const {
            text: t,
            deviceId,
            forge,
          } = input as {
            text: string;
            deviceId: string;
            forge?: "person" | "kept" | "keptCall" | "strings";
          };
          const previous = keptCall;
          keptCall = call;
          // forge: a person scope built inside a tool handler (refused by the kernel)
          const at: DeviceToolScope | DevicePersonScope =
            forge === "person"
              ? ({
                  orgId: call.orgId,
                  accountId: call.ownerAccountId,
                  deviceId,
                  person: { kind: "device-person" },
                } as unknown as DevicePersonScope)
              : forge === "kept"
                ? { person: keptPerson as DevicePersonHandle, deviceId }
                : forge === "keptCall"
                  ? { call: previous as ToolCallContext, deviceId }
                  : forge === "strings"
                    ? {
                        call: {
                          orgId: call.orgId,
                          accountId: call.accountId,
                          ownerAccountId: call.ownerAccountId,
                          agentId: call.agentId,
                          conversationId: call.conversationId,
                          rootConversationId: call.rootConversationId,
                          callId: "made-up",
                          signal: call.signal,
                        } as ToolCallContext,
                        deviceId,
                      }
                    : { call, deviceId };
          try {
            if (t === "sign-twice") {
              const spend = async (action: string) => {
                const approval = await ctx.deviceAccess.requestSignature(
                  { call, deviceId },
                  { service: "echo-host", kind: "host-call", scope: { action }, text: "ask" },
                );
                const bytes = await ctx.deviceAccess.hostRequest(
                  { call, deviceId },
                  {
                    service: "echo-host",
                    body: new TextEncoder().encode(action),
                    timeoutMs: 1000,
                    approvals: [approval],
                  },
                );
                return new TextDecoder().decode(bytes);
              };
              // Handlers re-enter from the beginning. Persist completed effects across replicas.
              const key = `spent:${call.conversationId}:${call.callId}`;
              let first = await ctx.kv.get(key);
              if (!first) {
                first = await spend("A");
                await ctx.kv.set(key, first, { ttlSeconds: 1800 });
              }
              return text(first + (await spend("B")));
            }
            if (t.startsWith("sign-")) {
              const req: Parameters<typeof ctx.deviceAccess.requestSignature>[1] = {
                kind:
                  t.startsWith("sign-delegation") || t === "sign-mixed"
                    ? "delegation"
                    : "host-call",
                ...(t === "sign-mixed" && { services: ["echo-host", "other.daemon"] }),
                service: "echo-host",
                scope:
                  t === "sign-invalid"
                    ? {}
                    : { action: "tests", roots: ["$project"], id: "$conversationId" },
                text: "ask",
              };
              const pending = ctx.deviceAccess.requestSignature({ call, deviceId }, req);
              if (t === "sign-mutate") {
                Object.assign(req, { service: "other", text: "other", kind: "delegation" });
                Object.assign(req.scope as object, { action: "other" });
              }
              const approval = await pending;
              const live = await ctx.deviceAccess.delegations(
                { call, deviceId },
                { service: "echo-host" },
              );
              return text(JSON.stringify({ approval, live }));
            }
            return text(await hostEcho(at, t));
          } catch (e) {
            return text(refusal(e));
          }
        },
      );
      ctx.ui.view("host-echo-page", async () => ({
        blocks: [{ type: "text", markdown: "Host echo" }],
      }));
      ctx.ui.action("host-echo-page", async (args) => {
        if (args.scope === "platform") return { toast: { zh: "需要组织", en: "Needs an org" } };
        keptPerson = args.person;
        const payload = args.payload as
          | {
              deviceId?: string;
              text?: string;
              approvals?: import("@capybara-hq/plugin-sdk").SignedApproval[];
            }
          | undefined;
        const message = (m: string) => ({ toast: { zh: m, en: m } });
        if (payload?.deviceId === undefined) return message("deviceId is required");
        try {
          return message(
            await hostEcho(
              { person: args.person, deviceId: payload.deviceId },
              payload.text ?? "page",
              payload.approvals,
            ),
          );
        } catch (e) {
          if (args.actionId === "consent-details" && e instanceof DeviceAccessError)
            return message(JSON.stringify({ code: e.code, details: e.details }));
          return message(refusal(e));
        }
      });
      ctx.tools.register(
        {
          name: "site",
          description: "Test only: asks for a site action on a fake tab in the device service.",
          defaultPolicy: "allow",
          inputSchema: {
            type: "object",
            properties: { moved: { type: "boolean" } },
          },
        },
        async (input, call) => {
          fakeDeviceAccessCalls().push(call.idempotencyKey ?? call.callId);
          const origin = "https://browser.example.test";
          const moved = (input as { moved?: boolean }).moved === true;
          await echo(call, "site");
          const grants = await ctx.deviceAccess.siteGrants({
            orgId: call.orgId,
            conversationId: call.conversationId,
            accountId: call.accountId,
            service: "echo",
          });
          if (
            !moved &&
            grants.some((grant) => grant.origin === origin && grant.action === "evaluate")
          )
            return text("Performed under the site's session grant.");
          if (!moved && call.siteAccess !== undefined)
            return text(
              `Performed, approved by ${call.siteAccess.source}, hash ${call.siteAccess.detailSha256}.`,
            );
          await ctx.deviceAccess.requestSiteAccess(call, {
            service: "echo",
            origin: moved && call.siteAccess !== undefined ? "https://moved.example.test" : origin,
            action: "evaluate",
            detail: "return document.title",
          });
          return text("The site action did not run.");
        },
      );
      ctx.tools.register(
        {
          name: "navigate",
          description: "Test only: opens a URL in a fake browser on the conversation's device.",
          defaultPolicy: "allow",
          inputSchema: {
            type: "object",
            properties: {
              url: { type: "string" },
              service: { type: "boolean" },
              blocked: { type: "array", items: REFUSED_ITEM },
              blockedAgain: { type: "array", items: REFUSED_ITEM },
              ask: { type: "boolean" },
            },
            required: ["url"],
          },
        },
        async (input, call) => {
          const {
            url,
            service = false,
            blocked = [],
            blockedAgain = [],
          } = input as {
            url: string;
            service?: boolean;
            blocked?: Refused[];
            blockedAgain?: Refused[];
          };
          const key = call.idempotencyKey ?? call.callId;
          const calls = fakeDeviceAccessCalls();
          calls.push(key);
          const n = calls.filter((k) => k === key).length;
          const first = n === 1;
          if (call.resume !== undefined)
            return text(`done: ${JSON.stringify(call.resume.answer?.done ?? null)}`);
          if ((input as { ask?: boolean }).ask === true && n === 3) return askDone();
          if (service) await echo(call, url);
          await beforeReport()?.();
          const loopback = first ? loopbackRefusal(url) : null;
          const refused = [
            ...(loopback !== null ? [loopback] : []),
            ...reported(first ? blocked : n === 2 ? blockedAgain : []),
          ];
          if (refused.length > 0) {
            ctx.deviceAccess.reportBlockedHosts(call, refused, { url, service: "echo" });
            return text(`Could not load ${url}.`);
          }
          return text(`Loaded ${url}.`);
        },
      );
      ctx.tools.register(
        {
          name: "echo",
          description: "Test only: sends text to the echo device service and returns its answer.",
          defaultPolicy: "allow",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
        async (input, call) => text(await echo(call, (input as { text: string }).text)),
      );
      ctx.tools.register(
        {
          name: "grant",
          description: "Test only: grants a local port of the device from inside the tool call.",
          defaultPolicy: "allow",
          inputSchema: {
            type: "object",
            properties: { port: { type: "number" } },
            required: ["port"],
          },
        },
        async (input, call) => {
          try {
            const g = await ctx.deviceAccess.grantLoopbackPort({
              orgId: call.orgId,
              accountId: call.accountId,
              conversationId: call.conversationId,
              service: "echo",
              port: (input as { port: number }).port,
            });
            return text(`granted ${g.port}`);
          } catch (e) {
            const err = e as { code?: string; message?: string };
            return text(`${err.code ?? "error"}: ${err.message ?? String(e)}`);
          }
        },
      );
      ctx.tools.register(
        {
          name: "handoff",
          description: "Test only: asks the user to finish something and waits for them.",
          defaultPolicy: "allow",
          inputSchema: {
            type: "object",
            properties: {
              service: { type: "boolean" },
              blocked: { type: "array", items: { type: "string" } },
            },
          },
        },
        async (input, call) => {
          if (call.resume !== undefined)
            return text(`done: ${JSON.stringify(call.resume.answer?.done ?? null)}`);
          const { service = false, blocked = [] } = input as {
            service?: boolean;
            blocked?: string[];
          };
          if (service) await echo(call, "before the handoff");
          if (blocked.length > 0)
            ctx.deviceAccess.reportBlockedHosts(call, reported(blocked), {
              url: "https://example.org/",
            });
          return askDone();
        },
      );
    },
  }),
);

/** The input round `handoff` (and `navigate` with `ask`) asks: one boolean field `done`. */
const askDone = (): InputRequired => ({
  kind: "input_required" as const,
  form: {
    title: "Finish in the browser",
    fields: [{ key: "done", label: "Done", schema: { type: "boolean" }, required: true }],
  },
});
