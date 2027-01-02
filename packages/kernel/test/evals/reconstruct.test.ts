import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelInfo, ModelRequest } from "@capybara-hq/plugin-sdk";
import {
  type FakeMcpServer,
  fakeExtensionEntry,
  startFakeMcpServer,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { AutomationFirer } from "../../src/automations/fire.js";
import { AutomationStore } from "../../src/automations/store.js";
import {
  ConversationsService,
  projectFileText,
} from "../../src/conversations/conversations.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent, EventPayload } from "../../src/conversations/events.js";
import { createKv } from "../../src/ctx/kv.js";
import { type KernelSchemaDb, kernelDb, type SkillManifest } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceProjectFilesService } from "../../src/devices/device-project-files.service.js";
import { ApiError } from "../../src/errors.js";
import {
  type ReconstructOptions,
  reconstructRequest,
  snapshotMediaRefs,
  subagentChanged,
} from "../../src/evals/reconstruct.js";
import {
  type CaseSnapshot,
  liveSnapshot,
  replayableCalls,
  takeSnapshot,
  toEvents,
} from "../../src/evals/snapshot.js";
import { buildTrajectory } from "../../src/evals/trajectory.js";
import { ConversationMedia } from "../../src/files/conversation-media.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { REDIS } from "../../src/infra/tokens.js";
import type { KernelLogger } from "../../src/log.js";
import { compactionProgressKey } from "../../src/runtime/compaction-progress.js";
import {
  type MediaInfo,
  summaryText,
  TEXT_INLINE_MAX_CHARS,
} from "../../src/runtime/context/build.js";
import { CLAUDE_CODE_TOOL_MAP } from "../../src/runtime/context/claude-tools.js";
import {
  MAX_TRUNCATED_STEPS,
  OUTPUT_TRUNCATED_TEXT,
} from "../../src/runtime/context/output-truncated.js";
import { permissionContextText } from "../../src/runtime/context/permission-profile.js";
import { MORE_SKILLS_HEADER } from "../../src/runtime/context/skills.js";
import { WRAP_UP_REMINDER } from "../../src/runtime/model-call.js";
import { ProjectKnowledgeService } from "../../src/runtime/project/knowledge.service.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { RUN_CONTEXT_CLOCK } from "../../src/runtime/run-context.service.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { RUN_HOOKS, type RunHooks } from "../../src/runtime/run-worker.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { catalogLineChars, SkillsCatalogService } from "../../src/skills/catalog.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { CONNECTOR_TOOLS_QUEUE } from "../../src/tools/connector-tools-jobs.js";
import { ConnectorsService } from "../../src/tools/connectors.service.js";
import {
  hookDeniedText,
  QUESTION_SKIPPED_TEXT,
  WAIT_SKIPPED_TEXT,
} from "../../src/tools/pipeline.js";
import { specHash } from "../../src/tools/registry.js";
import { TOOL_WATCH_TIMINGS } from "../../src/tools/tool-watch-queue.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { blobKeyOf, markFileDeleted, seedLibraryFile } from "../helpers/library-files.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { captureProviderRequests } from "../helpers/provider-capture.js";
import { expectReplayedCall } from "../helpers/replay-call.js";
import {
  createConv,
  createOrgWithProviders,
  enableConnectorExtensions,
  eventsOf,
  gate,
  MODEL_LOOPER,
  PW,
  postMessage,
  type Req,
  runConfig,
  runsOf,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForEvent,
  waitForTerminal,
} from "../helpers/runs.js";
import { onlySkills } from "../helpers/skills.js";

/**
 * M6 T2：由日志快照还原模型请求（零漂移基线）。真实内核 + model-fake / model-looper + SeaweedFS，
 * 在 `ProviderRegistry.resolve` 处截下供应商实际收到的每个请求，与 `reconstructRequest` 的结果逐项 `toEqual`。
 */

const OBJECT_STORE = fakeExtensionEntry("fake-object-store");
const FAKE_WATCH = fakeExtensionEntry("fake-watch");
const FAKE_CONNECTOR = fakeExtensionEntry("fake-connector");
const MCP_TOKEN = "tok_reconstruct_mentions_0123456789";
const TOOLS_PROBE = fileURLToPath(
  new URL("../fixtures/plugins/tools-probe/index.ts", import.meta.url),
);
const HOOKS_PROBE = fileURLToPath(
  new URL("../fixtures/plugins/hooks-probe/index.ts", import.meta.url),
);
const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

/** 1×1 透明 PNG。 */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/** What the provider actually received (in order; compaction requests apart). */
const capture = captureProviderRequests();
const { sent, compactions } = capture;

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;

let owner: Req;
let ownerId: string;
let orgId: string;
let sandboxRoot: string;
/** The MCP server behind the connector a mention case names (tools `search` and `write`). */
let mcp: FakeMcpServer;

/** The run context clock (`RUN_CONTEXT_CLOCK`): real time unless a test sets a day. */
let clockMs: number | null = null;

/** The run worker's seams: a test sets the ones it needs and removes them after. */
const runHooks: RunHooks = {};

beforeAll(async () => {
  capture.install();
  [pgc, rd, s3, mcp] = await Promise.all([
    startTestPostgres(),
    startTestRedis(),
    startTestS3(),
    startFakeMcpServer({
      verifyBearer: (t) => t === MCP_TOKEN,
      tools: [
        { name: "search", description: "Search messages", inputSchema: { type: "object" } },
        { name: "write", description: "Send a message", inputSchema: { type: "object" } },
      ],
    }),
  ]);
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  sandboxRoot = await mkdtemp(join(tmpdir(), "cap-reconstruct-sbx-"));
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        // gateway: a connected device's network ask (network ask-to-allow P1.7)
        roles: ["api", "worker", "gateway"],
        devices: { network: { mode: "allowlist", hosts: ["*.example.com"] } },
        extensions: [
          MODEL_FAKE,
          MODEL_LOOPER,
          OBJECT_STORE,
          TOOLS_PROBE,
          HOOKS_PROBE,
          SANDBOX_FAKE,
          FAKE_WATCH,
          FAKE_CONNECTOR,
        ],
        runtime: { maxSteps: 4 },
        tools: { searchThresholdTools: 1 },
        extensionConfig: {
          "model-fake": {
            models: [
              { id: "fake-1" },
              { id: "fake-v", vision: true, documents: true },
              { id: "fake-small", contextWindow: 1500 },
              // compaction model spec §7.3: a roomy conversation model, an eligible compaction
              // model (200k) and the smallest eligible one (50k: a chunk is about 35k tokens)
              { id: "fake-big", contextWindow: 400_000 },
              { id: "fake-c", contextWindow: 200_000 },
              { id: "fake-cs", contextWindow: 50_000 },
            ],
          },
          "fake-object-store": {
            endpoint: s3.endpoint,
            region: s3.region,
            bucket: s3.bucket,
            accessKeyId: s3.accessKey,
            secretAccessKey: s3.secretKey,
            forcePathStyle: true,
          },
          "device-fake": { root: sandboxRoot },
          "fake-connector": {},
        },
      },
    ),
    // run context spec §10: the day a run start reads (a test moves it forward)
    {
      overrides: [
        { provide: RUN_CONTEXT_CLOCK, useValue: () => clockMs ?? Date.now() },
        { provide: RUN_HOOKS, useValue: runHooks },
        // watched waits poll fast here (browser long waits spec §5.3)
        { provide: TOOL_WATCH_TIMINGS, useValue: { intervalMs: 150, timeoutMs: 300 } },
        // a mention case lists its connector's tools itself, not through the background job
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (queue: string) => queue === CONNECTOR_TOOLS_QUEUE,
        },
      ],
    },
  );
  // the compaction settings this fixture used to set through `runtime.keepRecentTurns` (context
  // compaction spec §4.8 moved them to the deployment settings, read live per model step). The
  // zero reserve keeps the hard fit guard's target reachable for the small-window fake model
  await db
    .insertInto("deployment_settings")
    .values({
      key: "compaction",
      value: JSON.stringify({ keepRecentTurns: 1, reserveTokens: 0 }),
    })
    .execute();
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await enableProbe(true);
});

afterAll(async () => {
  capture.restore();
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop(), mcp?.stop()]);
  if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true });
});

/**
 * A new cloud device of the owner on device-fake (which reports permission support), bound to
 * `conv`: not yet provisioned, so its first context is unprobed.
 */
async function bindFreshCloudDevice(conv: string): Promise<string> {
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: ownerId,
      provider: "device-fake",
      name: `Fresh cloud ${deviceId.slice(0, 8)}`,
    })
    .execute();
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId })
    .where("id", "=", conv)
    .execute();
  return deviceId;
}

async function enableProbe(enabled: boolean): Promise<void> {
  const res = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/tools-probe`,
    payload: { enabled },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const ASK_INPUT = {
  questions: [
    {
      question: "Which database should I use?",
      header: "Database",
      multiSelect: false,
      options: [
        { label: "Postgres", description: "Relational" },
        { label: "Mongo", description: "Document store" },
      ],
    },
  ],
};

const PROBE_TOOLS = [
  { kind: "plugin", plugin: "tools-probe", name: "echo" },
  { kind: "plugin", plugin: "tools-probe", name: "second" },
];

/**
 * An agent with only the tools `extra.tools` names (refs as the old enabled list wrote them):
 * every other builtin and the probe extensions it does not name turned off (tools default-on
 * spec), so the recorded requests carry what each case set up.
 */
async function createAgent(
  model: { provider: string; model: string },
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { tools, skills, ...rest } = extra as {
    tools?: Record<string, unknown>[];
    skills?: string[];
  };
  // only the skills the test names: the org's other skills (seeded by earlier tests) are off
  const disabledSkills = await onlySkills(db, orgId, skills);
  const named = new Set((tools ?? []).flatMap((r) => (r.kind === "plugin" ? [r.plugin] : [])));
  const extensionsOff = ["tools-probe", "hooks-probe", "fake-watch"]
    .filter((p) => !named.has(p))
    .map((plugin) => ({ kind: "plugin", plugin, tools: "all" }));
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model,
        disabledTools: [...onlyBuiltins(tools ?? []), ...extensionsOff],
        disabledSkills,
        ...rest,
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** 写一个技能版本（文件进存储、行直接写库）；`skillId` 给出时为新版本。 */
async function seedSkill(
  name: string,
  body: string,
  skillId?: string,
  opts: {
    format?: "claude-code";
    plugin?: string;
    invocation?: SkillManifest["invocation"];
    /** Files besides SKILL.md. */
    files?: Record<string, string>;
  } = {},
): Promise<string> {
  const prefix = `skills/${randomUUID()}/`;
  const text = `---\nname: ${name}\ndescription: Use for ${name} work.\n---\n${body}`;
  const files: { path: string; size: number; sha256: string }[] = [];
  for (const [path, content] of Object.entries({ "SKILL.md": text, ...opts.files })) {
    const data = new TextEncoder().encode(content);
    await k.app.get(StorageService).kernel(orgId).put(`${prefix}${path}`, data, {
      contentType: "application/octet-stream",
      size: data.byteLength,
    });
    files.push({ path, size: data.byteLength, sha256: sha(data) });
  }
  const manifest = {
    name,
    description: `Use for ${name} work.`,
    files,
    ...(opts.invocation !== undefined && { invocation: opts.invocation }),
  };
  let id = skillId;
  let version = 1;
  if (id === undefined) {
    id = randomUUID();
    await db
      .insertInto("skills")
      .values({
        id,
        org_id: orgId,
        scope: "org",
        agent_id: null,
        name,
        description: manifest.description,
        current_version: 1,
        created_by: ownerId,
        ...(opts.plugin !== undefined && { catalog_item_id: await catalogItem(opts.plugin) }),
      })
      .execute();
  } else {
    const row = await db
      .updateTable("skills")
      .set((eb) => ({ current_version: eb("current_version", "+", 1) }))
      .where("id", "=", id)
      .returning("current_version")
      .executeTakeFirstOrThrow();
    version = row.current_version;
  }
  await db
    .insertInto("skill_versions")
    .values({
      skill_id: id,
      version,
      manifest: JSON.stringify(manifest),
      object_prefix: prefix,
      created_by: ownerId,
      ...(opts.format !== undefined && { source_format: opts.format }),
    })
    .execute();
  return id;
}

/** The id of catalog item `name` (created when missing). */
async function catalogItem(name: string): Promise<string> {
  const got = await db
    .selectFrom("catalog_items")
    .select("id")
    .where("name", "=", name)
    .executeTakeFirst();
  if (got) return got.id;
  const id = randomUUID();
  await db
    .insertInto("catalog_items")
    .values({
      id,
      name,
      package_name: `@acme/plugin-${name}`,
      publisher: "Acme",
      description: "d",
      latest_version: "1.0.0",
      policy: "allow",
    })
    .execute();
  return id;
}

/** A composer upload of the owner, not sent yet (a draft library file); returns its id. */
async function attach(name: string, bytes: Buffer, contentType = "image/png"): Promise<string> {
  return seedLibraryFile(k.app, orgId, ownerId, { name, contentType, bytes });
}

async function postWithFiles(convId: string, text: string, files: string[]): Promise<void> {
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/${convId}/messages`,
    payload: { text, files },
  });
  expect(res.statusCode, res.body).toBe(202);
}

type ModelCallEvent = Extract<ConversationEvent, { type: "model_call" }>;

const modelCalls = (events: readonly ConversationEvent[]) =>
  events.filter((e): e is ModelCallEvent => e.type === "model_call");

/** 最新一次运行（按创建时间）的 id。 */
async function lastRunId(convId: string): Promise<string> {
  const runs = await runsOf(db, convId);
  return (runs.at(-1) as { id: string }).id;
}

async function modelInfo(provider: string, model: string): Promise<ModelInfo> {
  const resolved = await withOrgScope(orgId, () =>
    k.app.get(ProviderRegistry).resolve(orgId, { provider, model }),
  );
  return resolved.info;
}

/** 还原用的媒体：按快照里的引用取当前的附件行与字节（与运行时一样，只取该模型用得到的）。 */
async function mediaFor(
  convId: string,
  snap: CaseSnapshot,
  seq: number,
  info: ModelInfo,
): Promise<Pick<ReconstructOptions, "mediaInfo" | "media">> {
  const ids = snapshotMediaRefs(snap, seq, info);
  if (ids.length === 0) return {};
  const service = k.app.get(ConversationMedia);
  return withOrgScope(orgId, async () => {
    const mediaInfo = await service.mediaInfo(orgId, convId, ids);
    const media = await service.fetchMedia(orgId, convId, [...mediaInfo.keys()]);
    return { mediaInfo, media };
  });
}

/**
 * Checks that every model_call in the snapshot (earlier runs and failed attempts included) rebuilds
 * a request equal to what the provider received (the rendered parts byte for byte, key order
 * included) and that the baseline has no drift.
 */
async function expectZeroDrift(convId: string, snap: CaseSnapshot, upTo = sent.length) {
  const calls = modelCalls(toEvents(snap));
  expect(calls).toHaveLength(upTo);
  for (const [i, c] of calls.entries()) {
    const info = await modelInfo(c.payload.provider, c.payload.model);
    const out = reconstructRequest(snap, c.seq, {
      model: info,
      mediaBudgetBytes: k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
      ...(await mediaFor(convId, snap, c.seq, info)),
    });
    expectReplayedCall(c, out, sent[i]);
  }
}

async function snapshotOf(convId: string, runId?: string): Promise<CaseSnapshot> {
  return takeSnapshot(db, orgId, convId, runId ?? (await lastRunId(convId)), 4_194_304);
}

const reset = () => capture.reset();

/** A Bash call whose output carries `marker` (see {@link withReadImages}). */
const readCommand = (marker: string) =>
  `tool:Bash:${JSON.stringify({ command: `echo ${marker}`, description: "Read a screenshot" })}`;

/**
 * Stands in for the builtin Read logging `tool_result.media` (vision-read Task 7): while `work`
 * runs, a Bash result whose content holds `marker` gets a `read` copy of {@link PNG} bound to its
 * conversation (stored as `storeRead` binds it, under `read-images/<id>`), the Read result text
 * (plus `fallback` as a second paragraph) and the media entry. Returns the copies' ids.
 */
async function withReadImages(
  marker: string,
  fallback: string | null,
  work: () => Promise<void>,
): Promise<string[]> {
  const log = k.app.get(EventLog) as unknown as {
    write: (conversationId: string, events: unknown[], bodies: unknown[]) => Promise<unknown>;
  };
  const original = log.write.bind(log);
  const ids: string[] = [];
  const spy = vi.spyOn(log, "write").mockImplementation(async (conversationId, events, bodies) => {
    for (const body of bodies as { type: string; payload: Record<string, unknown> }[]) {
      const p = body.payload;
      if (body.type !== "tool_result" || p.toolKey !== "Bash") continue;
      if (typeof p.content !== "string" || !p.content.includes(marker)) continue;
      const id = randomUUID();
      const key = `read-images/${id}`;
      const head = await k.app
        .get(StorageService)
        .kernel(orgId)
        .put(key, PNG, { contentType: "image/png", size: PNG.length });
      await db
        .insertInto("attachments")
        .values({
          id,
          org_id: orgId,
          account_id: ownerId,
          conversation_id: conversationId,
          name: "shot.png",
          content_type: "image/png",
          size: PNG.length,
          object_key: key,
          status: "ready",
          purpose: "read",
          etag: head.etag ?? null,
        })
        .execute();
      p.content = `Read image shot.png (image/png, ${PNG.length} bytes, 1×1; file_id ${id}).${
        fallback === null ? "" : `\n\n${fallback}`
      }`;
      p.media = [{ attachmentId: id, name: "shot.png", mediaType: "image/png", size: PNG.length }];
      // the result stands in for Read's: request building labels an image with its tool's key
      p.toolKey = "Read";
      ids.push(id);
    }
    return original(conversationId, events, bodies);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return ids;
}

const uncertainText =
  "This command may have run. Its outcome is unknown. Do not repeat it without checking.";

describe("reconstructRequest: recovered commands", () => {
  it.each([
    { kind: "recorded", content: "saved output\n[exit code: 0]", isError: false },
    { kind: "uncertain", content: uncertainText, isError: true },
  ])("rebuilds a $kind result byte for byte", async ({ kind, content, isError }) => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "Bash" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    // Supply the recovery writer's result before validation and capture the real next request.
    const log = k.app.get(EventLog);
    const append = log.appendInReport.bind(log);
    const spy = vi.spyOn(log, "appendInReport").mockImplementation((id, events) => {
      for (const event of events) {
        if (id !== conv || event.type !== "tool_result") continue;
        const { step, callId, toolKey } = event.payload as EventPayload<"tool_result">;
        event.payload = {
          step,
          callId,
          toolKey,
          content,
          isError,
          ...(kind === "uncertain" && { recovery: "uncertain" }),
        };
      }
      return append(id, events);
    });
    try {
      await postMessage(owner, orgId, conv, readCommand("recovery"));
      await waitForTerminal(db, conv, 1, 30_000);
    } finally {
      spy.mockRestore();
    }
    const s = await snapshotOf(conv);
    const result = toEvents(s).find((e) => e.type === "tool_result");
    expect(result?.payload.recovery).toBe(kind === "uncertain" ? "uncertain" : undefined);
    expect(
      sent[1]?.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)),
    ).toContainEqual({
      type: "tool_result",
      callId: result?.payload.callId,
      content,
      isError,
    });
    await expectZeroDrift(conv, s);
  });
});

describe("reconstructRequest：基线零漂移", () => {
  it("多步工具、ToolSearch 加载、审批续跑、技能目录快照与变更、提醒、跨运行插话、工具不可用", async () => {
    reset();
    const alpha = await seedSkill("alpha", "Alpha body.");
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: PROBE_TOOLS, skills: [alpha] },
    );
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };

    // ToolSearch 加载 echo，再调用它（第 2 步带轮次提醒）
    await turn('tool:ToolSearch:{"query":"echo"}');
    const loaded = (await eventsOf(db, conv)).find((e) => e.type === "tool_result");
    expect(loaded?.type === "tool_result" && loaded.payload.loadedTools?.length).toBe(1);
    const echoKey = (loaded?.type === "tool_result" && loaded.payload.loadedTools?.[0]) as string;
    // 未注解的插件工具默认 ask：审批通过后续跑
    await postMessage(owner, orgId, conv, `tool:${echoKey}:{}`);
    const asked = await waitForEvent(db, conv, (e) => e.type === "approval_requested");
    const approvalId = asked.type === "approval_requested" && asked.payload.approvalId;
    const decided = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${approvalId}/decision`,
      payload: { decision: "approve", scope: "once" },
    });
    expect(decided.statusCode, decided.body).toBe(200);
    await waitForTerminal(db, conv, ++n, 30_000);
    await turn('tool:Skill:{"skill":"alpha"}');

    // 技能新版本：下一轮写新快照（变更提醒）
    await seedSkill("alpha", "Alpha body v2.", alpha);
    await turn("echo:after skill update");

    // the extension switched off in the org: its tools go (tools default-on spec §4: no
    // unavailable reminder, the next run's tools_changed tells the model), then come back
    await enableProbe(false);
    await turn("echo:probe off");
    await enableProbe(true);
    await turn("echo:probe back");

    // 运行进行中到达的消息：本次运行不吸收，由下一次运行放在吸收它的调用处
    const before = sent.length;
    await postMessage(owner, orgId, conv, "slow:400:thinking slowly");
    await waitFor(async () => sent.length > before, 10_000, "slow request sent");
    await postMessage(owner, orgId, conv, "echo:interjected");
    n += 2;
    await waitForTerminal(db, conv, n, 30_000);

    const events = await eventsOf(db, conv);
    const types = new Set(events.map((e) => e.type));
    expect(types).toContain("skills_catalog");
    expect(events.filter((e) => e.type === "skills_catalog")).toHaveLength(2);
    expect(types).toContain("reminder");
    const reminders = events.flatMap((e) => (e.type === "reminder" ? [e.payload.text] : []));
    expect(reminders.some((t) => t.startsWith("The following tools are unavailable"))).toBe(false);
    expect(reminders.some((t) => t.startsWith("You are close to the step limit"))).toBe(true);
    // the probe switched off and on: each run's first request tells the model (tool naming spec
    // §9.1), rendered as a system message and rebuilt from the log below
    const changes = events.flatMap((e) => (e.type === "tools_changed" ? [e.payload] : []));
    expect(changes).toHaveLength(2);
    expect(changes[0]?.added).toEqual([]);
    expect(changes[0]?.removed).toContain(echoKey);
    expect(changes[1]?.added).toEqual(changes[0]?.removed);
    expect(changes[1]?.removed).toEqual([]);
    const notices = sent.flatMap((r) =>
      r.messages.filter(
        (m) =>
          m.role === "system" &&
          typeof m.content === "string" &&
          m.content.startsWith("Your tools changed."),
      ),
    );
    expect(notices.length).toBeGreaterThan(0);
    const calls = modelCalls(events);
    expect(calls.some((c) => c.payload.request.catalog !== undefined)).toBe(true);
    expect(calls.some((c) => c.payload.request.tools?.some((t) => t.key === echoKey))).toBe(true);

    // 跨运行插话：放在慢回复之后（由吸收它的下一次运行发出）
    const lastReq = sent.at(-1) as ModelRequest;
    const textAt = (role: string, text: string) =>
      lastReq.messages.findIndex(
        (m) =>
          m.role === role &&
          typeof m.content !== "string" &&
          m.content.some((b) => b.type === "text" && b.text.includes(text)),
      );
    expect(textAt("assistant", "thinking slowly")).toBeGreaterThan(-1);
    expect(textAt("user", "echo:interjected")).toBeGreaterThan(
      textAt("assistant", "thinking slowly"),
    );
    const interjected = events.find(
      (e) =>
        e.type === "user_message" &&
        e.payload.content.some((b) => b.type === "text" && b.text === "echo:interjected"),
    ) as ConversationEvent;
    const slowReply = events.find(
      (e) =>
        e.type === "assistant_message" &&
        e.payload.content.some((b) => b.type === "text" && b.text === "thinking slowly"),
    ) as ConversationEvent;
    expect(interjected.seq).toBeLessThan(slowReply.seq);

    // a recording made after the tool rename: its system texts name the new builtins (and the
    // reconstruction below renders the same texts, zero drift)
    const systemTexts = [
      ...lastReq.system.map((s) => s.text),
      ...lastReq.messages.flatMap((m) => (m.role === "system" ? [m.content as string] : [])),
    ].join("\n");
    expect(systemTexts).toContain("call Skill with the skill's name");
    expect(systemTexts).toContain("call Skill again before relying on earlier instructions");
    expect(systemTexts).toContain("call ToolSearch first with keywords");
    expect(systemTexts).not.toMatch(/skill_load|tool_search/);

    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
    // 定义与工具定义都在快照里
    expect(Object.keys(snap.definitions)).toEqual(["1"]);
    for (const c of calls) {
      for (const t of [...(c.payload.request.tools ?? []), ...(c.payload.request.catalog ?? [])]) {
        expect(snap.toolSpecs[t.specHash]).toBeDefined();
      }
    }
  });

  it("运行内插话、轮次上限的收尾调用（toolChoice none）", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-looper", model: "loop-1" },
      { tools: PROBE_TOOLS },
    );
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "loop:400");
    await waitForEvent(db, conv, (e) => e.type === "model_call");
    await postMessage(owner, orgId, conv, "interjection while looping");
    await waitForTerminal(db, conv, 1, 30_000);
    await postMessage(owner, orgId, conv, "loop:1");
    await waitForTerminal(db, conv, 2, 30_000);

    const events = await eventsOf(db, conv);
    const calls = modelCalls(events);
    expect(calls.at(-1)?.payload.request.toolChoice).toBe("none");
    expect(sent.at(-1)?.messages.at(-1)).toEqual({ role: "system", content: WRAP_UP_REMINDER });
    // 插话在第 1 步进行中到达，第 2 步吸收（放在第 1 步回复之后）
    const interjection = events.find(
      (e) =>
        e.type === "user_message" &&
        e.payload.content.some((b) => b.type === "text" && b.text.startsWith("interjection")),
    ) as ConversationEvent;
    expect(interjection.seq).toBeGreaterThan(calls[0]?.seq ?? 0);
    expect(calls[0]?.payload.request.absorbedUpToSeq).toBeLessThan(interjection.seq);
    expect(calls[1]?.payload.request.absorbedUpToSeq).toBeGreaterThanOrEqual(interjection.seq);

    const first = await snapshotOf(conv, (await runsOf(db, conv))[0]?.id);
    await expectZeroDrift(conv, first, 2);
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);

    // 每步最后一次尝试（本次运行，含收尾调用）
    const runId = await lastRunId(conv);
    const own = calls.filter((c) => c.runId === runId);
    expect(replayableCalls(snap)).toEqual(
      own.map((c) => {
        const reply = events.find(
          (e) =>
            e.type === "assistant_message" &&
            e.runId === runId &&
            e.payload.step === c.payload.step,
        ) as ConversationEvent;
        return { seq: c.seq, step: c.payload.step, assistantSeq: reply.seq };
      }),
    );
    expect(replayableCalls(snap).length).toBe(5);
  });

  it("a parent request with a subagent_delivery rebuilds with zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-looper", model: "loop-1" },
      { tools: PROBE_TOOLS },
    );
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "loop:400");
    await waitForEvent(db, conv, (e) => e.type === "model_call");
    // a child's report lands while the parent's step 1 runs (agent map spec §5.2)
    const [delivery] = await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "subagent_delivery",
          idemKey: `test_delivery:${conv}`,
          payload: {
            subagentId: "sa_child",
            childRunId: randomUUID(),
            description: "Survey the module",
            kind: "report",
            text: "Three call sites.",
            triggerAccountId: ownerId,
          },
        },
        {
          type: "subagent_delivery",
          idemKey: `test_delivery_failed:${conv}`,
          payload: {
            subagentId: "sa_other",
            childRunId: randomUUID(),
            description: "Check the build",
            kind: "finished",
            status: "failed",
            errorCode: "model.unavailable",
            text: "The model provider is unavailable.",
            triggerAccountId: ownerId,
          },
        },
      ]),
    );
    await waitForTerminal(db, conv, 1, 30_000);

    const calls = modelCalls(await eventsOf(db, conv));
    const absorbing = calls.findIndex(
      (c) => (c.payload.request.absorbedUpToSeq ?? 0) >= (delivery?.seq ?? Infinity),
    );
    expect(absorbing).toBeGreaterThan(0);
    expect(sent[absorbing]?.messages).toContainEqual({
      role: "system",
      content: 'Sub-agent sa_child ("Survey the module") handed back a report:\nThree call sites.',
    });
    expect(sent[absorbing]?.messages).toContainEqual({
      role: "system",
      content:
        'Sub-agent sa_other ("Check the build") failed (model.unavailable): The model provider is unavailable.',
    });
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a handed-back finish: an old log's delivery keeps its line, a new log has only subagent_finished; zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-looper", model: "loop-1" },
      { tools: PROBE_TOOLS },
    );
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "loop:400");
    await waitForEvent(db, conv, (e) => e.type === "model_call");
    const report = (subagentId: string, childRunId: string) => ({
      type: "subagent_delivery" as const,
      idemKey: `test_report:${childRunId}`,
      payload: {
        subagentId,
        childRunId,
        description: "Survey the module",
        kind: "report" as const,
        text: `Report of ${subagentId}.`,
        triggerAccountId: ownerId,
      },
    });
    const finished = (subagentId: string, childRunId: string) => ({
      type: "subagent_finished" as const,
      idemKey: `subagent_finished:${childRunId}`,
      payload: {
        subagentId,
        childRunId,
        callId: `call-${subagentId}`,
        status: "completed" as const,
        toolCalls: 1,
        durationMs: 10,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    });
    const oldRun = randomUUID();
    const newRun = randomUUID();
    const appended = await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        // written before 2026-11-07: report, subagent_finished and a handed-back finished delivery
        report("sa_old", oldRun),
        finished("sa_old", oldRun),
        {
          type: "subagent_delivery",
          idemKey: `test_finished:${oldRun}`,
          payload: {
            subagentId: "sa_old",
            childRunId: oldRun,
            description: "Survey the module",
            kind: "finished",
            status: "completed",
            text: "",
            handedBack: true,
            triggerAccountId: ownerId,
          },
        },
        // written now: no finished delivery after a handback that completed
        report("sa_new", newRun),
        finished("sa_new", newRun),
      ]),
    );
    await waitForTerminal(db, conv, 1, 30_000);

    // the newest absorbable event (subagent_finished is not one)
    const last = appended.at(-2)?.seq ?? Infinity;
    const calls = modelCalls(await eventsOf(db, conv));
    const absorbing = calls.findIndex((c) => (c.payload.request.absorbedUpToSeq ?? 0) >= last);
    expect(absorbing).toBeGreaterThan(0);
    const system = (sent[absorbing]?.messages ?? []).filter(
      (m) => m.role === "system" && String(m.content).startsWith("Sub-agent "),
    );
    expect(system).toEqual([
      {
        role: "system",
        content: 'Sub-agent sa_old ("Survey the module") handed back a report:\nReport of sa_old.',
      },
      {
        role: "system",
        content:
          'Sub-agent sa_old ("Survey the module") completed; its report was already delivered.',
      },
      {
        role: "system",
        content: 'Sub-agent sa_new ("Survey the module") handed back a report:\nReport of sa_new.',
      },
    ]);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a channel loop fails before the next request and the next turn replays its outcome note", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-looper", model: "loop-1" },
      { tools: PROBE_TOOLS },
    );
    const conv = await createConv(owner, orgId, agentId);
    await db
      .updateTable("orgs")
      .set({
        settings: sql`settings || '{"loopDetection":{"repeatedErrorThreshold":2,"sameToolThreshold":2}}'::jsonb`,
      })
      .where("id", "=", orgId)
      .execute();
    try {
      await sql`update capybara.conversations set source='channel_dm' where id=${conv}`.execute(db);
      await postMessage(owner, orgId, conv, "loop:0");
      const [end] = await waitForTerminal(db, conv, 1);
      expect(end).toMatchObject({
        type: "run_failed",
        payload: { error: { code: "run.loop_detected" } },
      });
      expect(sent).toHaveLength(2);
      await postMessage(owner, orgId, conv, "done");
      await waitForTerminal(db, conv, 2);
      expect(JSON.stringify(sent.at(-1)?.messages)).toContain("repeating without progress");
      await expectZeroDrift(conv, await snapshotOf(conv));
    } finally {
      await db
        .updateTable("orgs")
        .set({ settings: sql`settings - 'loopDetection'` })
        .where("id", "=", orgId)
        .execute();
    }
  });

  it("checks a stalled run with only ordinal labels, bills once and leaves the main replay unchanged", async () => {
    reset();
    const model = { provider: "model-looper", model: "loop-1" };
    const agentId = await createAgent(model, { tools: PROBE_TOOLS });
    const conv = await createConv(owner, orgId, agentId);
    const mapping = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/model-purposes/loop_check`,
      payload: { target: { model, params: {} } },
    });
    expect(mapping.statusCode, mapping.body).toBe(200);
    try {
      await sql`INSERT INTO capybara.model_prices (provider,model,input_per_mtok,output_per_mtok) VALUES ('model-looper','loop-1',2,3)`.execute(
        db,
      );
      await sql`UPDATE capybara.orgs SET settings=settings || '{"loopDetection":{"sideModelEnabled":true,"noProgressSteps":2}}'::jsonb WHERE id=${orgId}`.execute(
        db,
      );
      await postMessage(owner, orgId, conv, "loop:0");
      const asked = await waitForEvent(db, conv, (e) => e.type === "question_asked");
      if (asked.type !== "question_asked") throw new Error("missing loop confirmation");
      expect(capture.loopChecks).toHaveLength(1);
      expect(capture.loopChecks[0]).toMatchObject({
        tools: [],
        toolChoice: "none",
        messages: [{ role: "user", content: [{ type: "text", text: "[[1,0,2,0],[1,0,2,0]]" }] }],
      });
      const decision = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/questions/${asked.payload.questionId}/answer`,
        payload: { answer: { continue: false } },
      });
      expect(decision.statusCode, decision.body).toBe(200);
      await waitForTerminal(db, conv, 1);
      const evs = await eventsOf(db, conv);
      expect(evs.filter((e) => e.type === "loop_check").map((e) => e.payload.phase)).toEqual([
        "dispatch",
        "result",
      ]);
      const billed = evs.filter((e) => e.type === "usage" && e.payload.purpose === "loop_check");
      expect(billed).toHaveLength(1);
      expect(billed[0]?.payload).toMatchObject({
        inputTokens: 10,
        outputTokens: 5,
        priceSnapshot: { status: "priced", currency: "USD", inputPerMTok: "2", outputPerMTok: "3" },
      });
      expect(sent).toHaveLength(2);
      await expectZeroDrift(conv, await snapshotOf(conv));
      expect(capture.loopChecks).toHaveLength(1);
    } finally {
      await db.deleteFrom("model_purpose_mappings").where("purpose", "=", "loop_check").execute();
      await db.deleteFrom("model_prices").where("provider", "=", "model-looper").execute();
      await sql`UPDATE capybara.orgs SET settings=settings - 'loopDetection' WHERE id=${orgId}`.execute(
        db,
      );
    }
  });

  it("a question skipped by a message: the skipped result, then the message; zero drift and equal to what the provider received", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "AskUserQuestion" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:AskUserQuestion:${JSON.stringify(ASK_INPUT)}`);
    const asked = await waitForEvent(db, conv, (e) => e.type === "question_asked");
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("runs")
            .select("status")
            .where("id", "=", asked.runId as string)
            .executeTakeFirst()
        )?.status === "waiting",
      10_000,
      "run waiting",
    );
    await postMessage(owner, orgId, conv, "echo:never mind, use SQLite");
    await waitForTerminal(db, conv, 1, 30_000);

    const events = await eventsOf(db, conv);
    expect(
      events.flatMap((e) => (e.type === "question_answered" ? [e.payload.outcome] : [])),
    ).toEqual(["skipped"]);
    const last = sent.at(-1) as ModelRequest;
    // the tool results turn (the skipped result), then the message
    const resultAt = last.messages.findIndex(
      (m) =>
        typeof m.content !== "string" &&
        m.content.some((b) => b.type === "tool_result" && b.content === QUESTION_SKIPPED_TEXT),
    );
    const messageAt = last.messages.findIndex(
      (m) =>
        m.role === "user" &&
        typeof m.content !== "string" &&
        m.content.some((b) => b.type === "text" && b.text === "echo:never mind, use SQLite"),
    );
    expect(resultAt).toBeGreaterThan(-1);
    expect(messageAt).toBeGreaterThanOrEqual(resultAt);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("watched waits (browser long waits spec §5.4): a woken wait's result and a skipped wait's text; zero drift", async () => {
    reset();
    const on = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/extensions/fake-watch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    try {
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-1" },
        { tools: [{ kind: "plugin", plugin: "fake-watch", name: "wait" }] },
      );
      const kv = createKv(k.app.get(REDIS), "fake-watch");
      const parkedIn = async (conv: string, key: string) => {
        // tool search is on in this kernel: load the tool first
        await postMessage(owner, orgId, conv, 'tool:ToolSearch:{"query":"wait signal"}');
        await waitForTerminal(db, conv, 1, 30_000);
        await postMessage(owner, orgId, conv, `tool:plugin__fake-watch__wait:{"key":"${key}"}`);
        const asked = await waitForEvent(db, conv, (e) => e.type === "question_asked");
        await waitFor(
          async () =>
            (
              await db
                .selectFrom("runs")
                .select("status")
                .where("id", "=", asked.runId as string)
                .executeTakeFirst()
            )?.status === "waiting",
          10_000,
          "run waiting",
        );
      };
      // woken: the watcher settles, the resumed handler's result is what the model reads
      const woken = await createConv(owner, orgId, agentId);
      await parkedIn(woken, "replay-woken");
      await kv.set("fake-watch:replay-woken", "go", { ttlSeconds: 60 });
      await waitForTerminal(db, woken, 2, 30_000);
      expect(
        (await eventsOf(db, woken)).flatMap((e) =>
          e.type === "question_answered" ? [e.payload.outcome] : [],
        ),
      ).toEqual(["woken"]);
      await expectZeroDrift(woken, await snapshotOf(woken));
      // skipped: the wait's own text, then the message
      reset();
      const skipped = await createConv(owner, orgId, agentId);
      await parkedIn(skipped, "replay-skipped");
      await postMessage(owner, orgId, skipped, "echo:stop waiting");
      await waitForTerminal(db, skipped, 2, 30_000);
      const last = sent.at(-1) as ModelRequest;
      expect(
        last.messages.some(
          (m) =>
            typeof m.content !== "string" &&
            m.content.some((b) => b.type === "tool_result" && b.content === WAIT_SKIPPED_TEXT),
        ),
      ).toBe(true);
      await expectZeroDrift(skipped, await snapshotOf(skipped));
    } finally {
      const off = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/fake-watch`,
        payload: { enabled: false },
      });
      expect(off.statusCode, off.body).toBe(200);
    }
  });

  it("a message sent while the asking step streamed: not a skip, the answer then the message; zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "AskUserQuestion" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    const before = sent.length;
    await postMessage(
      owner,
      orgId,
      conv,
      `slowtool:500:AskUserQuestion:${JSON.stringify(ASK_INPUT)}`,
    );
    await waitFor(async () => sent.length > before, 10_000, "asking step sent");
    const early = await postMessage(owner, orgId, conv, "echo:sent early");
    const asked = await waitForEvent(db, conv, (e) => e.type === "question_asked");
    expect(asked.seq).toBeGreaterThan(early);
    const questionId = asked.type === "question_asked" ? asked.payload.questionId : "";
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("runs")
            .select("status")
            .where("id", "=", asked.runId as string)
            .executeTakeFirst()
        )?.status === "waiting",
      10_000,
      "run waiting",
    );
    const ok = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/questions/${questionId}/answer`,
      payload: { answer: { q0: "Postgres" } },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    await waitForTerminal(db, conv, 1, 30_000);
    const events = await eventsOf(db, conv);
    expect(
      events.flatMap((e) => (e.type === "question_answered" ? [e.payload.outcome] : [])),
    ).toEqual(["answered"]);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("压缩摘要之后的请求", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-small" });
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    for (let i = 0; i < 5; i++) {
      await postMessage(owner, orgId, conv, `long:${300 + i}`);
      await waitForTerminal(db, conv, ++n, 30_000);
    }
    const events = await eventsOf(db, conv);
    expect(events.filter((e) => e.type === "compaction_summary").length).toBeGreaterThan(0);
    const calls = modelCalls(events);
    expect(calls.some((c) => c.payload.request.summarySeq !== null)).toBe(true);
    expect(compactions.length).toBeGreaterThan(0);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a step compacted in context (idle compaction spec §9.4), then a message run: zero drift, in-context framing", async () => {
    reset();
    // a proactive trigger at half of fake-1's window: the summary request (the last request plus
    // the 4096-token summary cap) still fits, so the compaction summarizes in context
    await db
      .updateTable("deployment_settings")
      .set({ value: JSON.stringify({ keepRecentTurns: 1, reserveTokens: 0, threshold: 0.5 }) })
      .where("key", "=", "compaction")
      .execute();
    try {
      const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
      const conv = await createConv(owner, orgId, agentId);
      let n = 0;
      const turn = async (text: string) => {
        await postMessage(owner, orgId, conv, text);
        await waitForTerminal(db, conv, ++n, 30_000);
      };
      // long turns until one run's step compacts (each adds about 7k estimated tokens)
      const compacted = async () =>
        (await eventsOf(db, conv)).some((e) => e.type === "compaction_summary");
      for (let i = 0; i < 6 && !(await compacted()); i++) await turn("long:3000");
      expect(n).toBeGreaterThan(1);
      await turn("echo:one more run");

      const events = await eventsOf(db, conv);
      const summaries = events.filter(
        (e): e is Extract<ConversationEvent, { type: "compaction_summary" }> =>
          e.type === "compaction_summary",
      );
      expect(summaries.map((e) => e.payload.method)).toEqual(["in_context"]);
      const summary = summaries[0] as Extract<ConversationEvent, { type: "compaction_summary" }>;
      // boundary mode all at a settled point inside the run (after step 1's reply): the summary
      // covers the run's opening message, which that reply answered, so it is not re-rendered
      expect(summary.payload.openingSeqs).toBeUndefined();
      const compaction = compactions[0] as ModelRequest;
      expect(compactions).toHaveLength(1);
      const calls = modelCalls(events);
      const before = calls.filter((c) => c.seq < summary.seq).length;
      expect(compaction.system).toEqual(sent[before - 1]?.system);
      const usage = events.find(
        (e) => e.type === "usage" && e.payload.purpose === "compaction",
      ) as Extract<ConversationEvent, { type: "usage" }>;
      expect(usage.payload.cacheReadTokens).toBeGreaterThan(0);
      // the framing after an in-context summary with no kept tail and no opener: only the close
      const after = calls.filter((c) => c.seq > summary.seq);
      expect(after.length).toBeGreaterThanOrEqual(2);
      for (const c of after) expect(c.payload.request.summarySeq).toBe(summary.seq);
      const head = sent[calls.indexOf(after[0] as ModelCallEvent)]?.messages[0];
      const blocks = Array.isArray(head?.content) ? head.content : [];
      expect(blocks[0]).toEqual({
        type: "text",
        text: summaryText(summary.payload.text, {
          openers: 0,
          keptTail: false,
          method: "in_context",
        }),
      });
      await expectZeroDrift(conv, await snapshotOf(conv));
    } finally {
      await db
        .updateTable("deployment_settings")
        .set({ value: JSON.stringify({ keepRecentTurns: 1, reserveTokens: 0 }) })
        .where("key", "=", "compaction")
        .execute();
    }
  });

  it("an idle compact run's in-context summary, then a message run: zero drift, in-context framing (idle compaction spec §5.1)", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    for (let i = 0; i < 3; i++) {
      await postMessage(owner, orgId, conv, `echo:turn ${i} ${"words ".repeat(40)}`);
      await waitForTerminal(db, conv, ++n, 30_000);
    }
    const armedSeq = (await eventsOf(db, conv)).findLast((e) => e.type === "run_finished")?.seq;
    const idle = await withOrgScope(orgId, () =>
      k.app.get(RunQueue).startIdleCompaction(conv, armedSeq as number, "cache"),
    );
    expect(idle).not.toBeNull();
    await waitForTerminal(db, conv, ++n, 30_000);
    await postMessage(owner, orgId, conv, "echo:after the idle compaction");
    await waitForTerminal(db, conv, ++n, 30_000);

    const events = await eventsOf(db, conv);
    const started = events.find((e) => e.type === "run_started" && e.runId === idle);
    expect(started?.type === "run_started" && started.payload.trigger).toBe("compact");
    expect(started?.type === "run_started" && started.payload.compactOrigin).toBe("idle");
    const summaries = events.filter(
      (e): e is Extract<ConversationEvent, { type: "compaction_summary" }> =>
        e.type === "compaction_summary",
    );
    expect(summaries.map((e) => [e.runId, e.payload.method])).toEqual([[idle, "in_context"]]);
    const summary = summaries[0] as Extract<ConversationEvent, { type: "compaction_summary" }>;
    const calls = modelCalls(events);
    const last = calls.at(-1) as ModelCallEvent;
    expect(last.payload.request.summarySeq).toBe(summary.seq);
    const head = sent.at(-1)?.messages[0];
    const blocks = Array.isArray(head?.content) ? head.content : [];
    expect(blocks[0]).toEqual({
      type: "text",
      text: summaryText(summary.payload.text, {
        openers: 0,
        keptTail: false,
        method: "in_context",
      }),
    });
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a preempted idle compact run (superseded, no summary), then a run that compacted inline: zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    const compactionSettings = (value: Record<string, unknown>) =>
      db
        .updateTable("deployment_settings")
        .set({ value: JSON.stringify(value) })
        .where("key", "=", "compaction")
        .execute();
    const hold = async (sleepMs: number) => {
      const res = await owner({
        method: "POST",
        url: "/plugins/hooks-probe/config",
        payload: { orgId, sleepMs, sleepIn: sleepMs > 0 ? ["model.request"] : [] },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    const enableProbe = async (enabled: boolean) => {
      const res = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/hooks-probe`,
        payload: { enabled },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    await enableProbe(true);
    try {
      // long turns that stay under the automatic trigger
      await compactionSettings({ keepRecentTurns: 1, reserveTokens: 0, threshold: 0.9 });
      let n = 0;
      for (let i = 0; i < 2; i++) {
        await postMessage(owner, orgId, conv, "long:3000");
        await waitForTerminal(db, conv, ++n, 30_000);
      }
      expect((await eventsOf(db, conv)).some((e) => e.type === "compaction_summary")).toBe(false);

      await hold(60_000);
      const armedSeq = (await eventsOf(db, conv)).findLast((e) => e.type === "run_finished")?.seq;
      const idle = await withOrgScope(orgId, () =>
        k.app.get(RunQueue).startIdleCompaction(conv, armedSeq as number, "cache"),
      );
      expect(idle).not.toBeNull();
      await waitFor(
        async () => {
          const r = await k.app.get(REDIS).get(compactionProgressKey(idle as string));
          return r !== null && (JSON.parse(r) as { phase: string }).phase === "summarizing"
            ? r
            : null;
        },
        20_000,
        "the idle compaction reached its model call",
      );
      // the next run compacts inline at half the window
      await compactionSettings({ keepRecentTurns: 1, reserveTokens: 0, threshold: 0.5 });
      // the message's run waits before its run_started until the hold is lifted, and the hold is
      // lifted only once the idle run is aborted: model-call.ts records `summarizing` before the
      // `model.request` hook reads the probe's config, so an earlier lift could free the idle
      // summary, and a later one would hold the message run's own compaction call
      const following = gate();
      runHooks.beforeRunStarted = async (runId, conversationId) => {
        if (conversationId === conv && runId !== idle) await following.promise;
      };
      try {
        await postMessage(owner, orgId, conv, "long:3000");
        await waitFor(
          async () => {
            const row = await db
              .selectFrom("runs")
              .select("status")
              .where("id", "=", idle as string)
              .executeTakeFirst();
            return row?.status === "aborted" ? row : null;
          },
          30_000,
          "the idle compact run aborted",
        );
      } finally {
        await hold(0);
        delete runHooks.beforeRunStarted;
        following.open();
      }
      await waitForTerminal(db, conv, n + 2, 30_000);
      await postMessage(owner, orgId, conv, "echo:after");
      await waitForTerminal(db, conv, n + 3, 30_000);

      const events = await eventsOf(db, conv);
      const idleEvents = events.filter((e) => e.runId === idle);
      expect(
        idleEvents
          .filter((e) => e.type === "run_aborted")
          .map((e) => (e.payload as never as { reason: string }).reason),
      ).toEqual(["superseded"]);
      expect(idleEvents.some((e) => e.type === "compaction_summary")).toBe(false);
      const summaries = events.filter(
        (e): e is Extract<ConversationEvent, { type: "compaction_summary" }> =>
          e.type === "compaction_summary",
      );
      expect(summaries).toHaveLength(1);
      const inline = summaries[0]?.runId;
      expect(inline).not.toBe(idle);
      // the message's own run compacted inline, in context (a message run's trigger: absent or
      // `message`)
      const inlineStarted = events.find((e) => e.type === "run_started" && e.runId === inline);
      expect(inlineStarted?.type).toBe("run_started");
      expect(
        inlineStarted?.type === "run_started" && (inlineStarted.payload.trigger ?? "message"),
      ).toBe("message");
      expect(summaries[0]?.payload.method).toBe("in_context");
      await expectZeroDrift(conv, await snapshotOf(conv));
    } finally {
      delete runHooks.beforeRunStarted;
      await hold(0);
      await enableProbe(false);
      await compactionSettings({ keepRecentTurns: 1, reserveTokens: 0 });
    }
  });

  it("a transcript compaction, then a message run: zero drift, the transcript framing unchanged", async () => {
    reset();
    // fake-small's window cannot hold the summary request with its 4096-token cap: transcript
    const agentId = await createAgent({ provider: "model-fake", model: "fake-small" });
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    for (let i = 0; i < 4; i++) {
      await postMessage(owner, orgId, conv, `long:${300 + i}`);
      await waitForTerminal(db, conv, ++n, 30_000);
    }
    await postMessage(owner, orgId, conv, "echo:a message run");
    await waitForTerminal(db, conv, ++n, 30_000);
    const events = await eventsOf(db, conv);
    const methods = events.flatMap((e) =>
      e.type === "compaction_summary" ? [e.payload.method] : [],
    );
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every((m) => m === "transcript")).toBe(true);
    const heads = sent.flatMap((r) => {
      const c = r.messages[0]?.content;
      const first = Array.isArray(c) ? c[0] : undefined;
      return first?.type === "text" && first.text.startsWith("<conversation_summary>")
        ? [first.text]
        : [];
    });
    expect(heads.length).toBeGreaterThan(0);
    for (const text of heads) {
      expect(text).not.toContain("The summary covers what came before them");
    }
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  describe("compactions written by a compaction model (compaction model spec §7.3)", () => {
    const FAKE_C = { provider: "model-fake", model: "fake-c" };
    const summariesOf = (events: ConversationEvent[]) =>
      events.filter(
        (e): e is Extract<ConversationEvent, { type: "compaction_summary" }> =>
          e.type === "compaction_summary",
      );
    /** The org's `compaction` purpose mapped to `model` for the case; `unmap` removes it. */
    async function mapCompaction(model: string): Promise<void> {
      const res = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/model-purposes/compaction`,
        payload: { target: { model: { provider: "model-fake", model }, params: {} } },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    const unmapCompaction = () =>
      db.deleteFrom("model_purpose_mappings").where("purpose", "=", "compaction").execute();
    const setCompaction = (value: Record<string, unknown>) =>
      db
        .updateTable("deployment_settings")
        .set({ value: JSON.stringify(value) })
        .where("key", "=", "compaction")
        .execute();
    const BASE = { keepRecentTurns: 1, reserveTokens: 0 };
    /** The first text of every summary-headed request the provider received. */
    const summaryHeads = () =>
      sent.flatMap((r) => {
        const c = r.messages[0]?.content;
        const first = Array.isArray(c) ? c[0] : undefined;
        return first?.type === "text" && first.text.startsWith("<conversation_summary>")
          ? [first.text]
          : [];
      });
    const IN_CONTEXT_TAIL = "The summary covers what came before them";

    it("a proactive compaction on the compaction model, then a message run: zero drift, transcript framing", async () => {
      reset();
      // the trigger fires at half of fake-1's window, as in the in-context case above, but with C
      // mapped the summary is a transcript one written on fake-c
      await setCompaction({ ...BASE, threshold: 0.5 });
      await mapCompaction("fake-c");
      try {
        const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
        const conv = await createConv(owner, orgId, agentId);
        let n = 0;
        const turn = async (message: string) => {
          await postMessage(owner, orgId, conv, message);
          await waitForTerminal(db, conv, ++n, 30_000);
        };
        const compacted = async () => summariesOf(await eventsOf(db, conv)).length > 0;
        for (let i = 0; i < 6 && !(await compacted()); i++) await turn("long:3000");
        await turn("echo:one more run");

        const events = await eventsOf(db, conv);
        const summaries = summariesOf(events);
        expect(summaries.map((e) => [e.payload.method, e.payload.model])).toEqual([
          ["transcript", FAKE_C],
        ]);
        const usage = events.filter(
          (e) => e.type === "usage" && e.payload.purpose === "compaction",
        );
        expect(usage.length).toBeGreaterThan(0);
        for (const u of usage) expect(u.type === "usage" && u.payload.model).toBe("fake-c");
        expect(compactions.length).toBeGreaterThan(0);
        const heads = summaryHeads();
        expect(heads.length).toBeGreaterThan(0);
        for (const head of heads) expect(head).not.toContain(IN_CONTEXT_TAIL);
        await expectZeroDrift(conv, await snapshotOf(conv));
      } finally {
        await unmapCompaction();
        await setCompaction(BASE);
      }
    });

    it("a chunked compaction on a 50k-window compaction model, then a message run: zero drift", async () => {
      reset();
      await mapCompaction("fake-cs");
      try {
        const agentId = await createAgent({ provider: "model-fake", model: "fake-big" });
        // six seeded messages of 20k tokens: far more transcript than one 50k-window chunk
        const conv = await createConv(owner, orgId, agentId);
        const seeded = await withOrgScope(orgId, () =>
          k.app.get(EventLog).append(
            conv,
            Array.from({ length: 6 }, () => ({
              type: "user_message" as const,
              payload: {
                content: [
                  { type: "text" as const, text: "lorem ipsum dolor sit amet ".repeat(3000) },
                ],
                authorAccountId: ownerId,
              },
            })),
          ),
        );
        await db
          .updateTable("conversations")
          .set({ consumed_seq: String(seeded.at(-1)?.seq) })
          .where("id", "=", conv)
          .execute();
        await postMessage(owner, orgId, conv, "echo:ok");
        await waitForTerminal(db, conv, 1, 30_000);
        const res = await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/conversations/${conv}/compact`,
          payload: {},
        });
        expect(res.statusCode, res.body).toBe(202);
        await waitFor(
          async () => (summariesOf(await eventsOf(db, conv)).length > 0 ? true : null),
          60_000,
          "the chunked summary",
        );
        await waitForTerminal(db, conv, 2, 30_000);
        await postMessage(owner, orgId, conv, "echo:after the chunked compaction");
        await waitForTerminal(db, conv, 3, 30_000);

        const events = await eventsOf(db, conv);
        const summaries = summariesOf(events);
        expect(summaries.map((e) => [e.payload.method, e.payload.model])).toEqual([
          ["transcript", { provider: "model-fake", model: "fake-cs" }],
        ]);
        expect(compactions.length).toBeGreaterThanOrEqual(3);
        await expectZeroDrift(conv, await snapshotOf(conv));
      } finally {
        await unmapCompaction();
      }
    });

    it("an idle compaction in compaction-model mode, then a message run: zero drift, transcript framing", async () => {
      reset();
      await mapCompaction("fake-c");
      try {
        const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
        const conv = await createConv(owner, orgId, agentId);
        let n = 0;
        for (let i = 0; i < 3; i++) {
          await postMessage(owner, orgId, conv, `echo:turn ${i} ${"words ".repeat(40)}`);
          await waitForTerminal(db, conv, ++n, 30_000);
        }
        const armedSeq = (await eventsOf(db, conv)).findLast((e) => e.type === "run_finished")?.seq;
        const idle = await withOrgScope(orgId, () =>
          k.app.get(RunQueue).startIdleCompaction(conv, armedSeq as number, "compaction_model"),
        );
        expect(idle).not.toBeNull();
        await waitForTerminal(db, conv, ++n, 30_000);
        await postMessage(owner, orgId, conv, "echo:after the idle compaction");
        await waitForTerminal(db, conv, ++n, 30_000);

        const events = await eventsOf(db, conv);
        const started = events.find((e) => e.type === "run_started" && e.runId === idle);
        expect(started?.type === "run_started" && started.payload.compactOrigin).toBe("idle");
        expect(
          summariesOf(events).map((e) => [e.runId, e.payload.method, e.payload.model]),
        ).toEqual([[idle, "transcript", FAKE_C]]);
        const last = modelCalls(events).at(-1) as ModelCallEvent;
        expect(last.payload.request.summarySeq).toBe(summariesOf(events)[0]?.seq);
        const heads = summaryHeads();
        expect(heads.length).toBeGreaterThan(0);
        for (const head of heads) expect(head).not.toContain(IN_CONTEXT_TAIL);
        await expectZeroDrift(conv, await snapshotOf(conv));
      } finally {
        await unmapCompaction();
      }
    });

    it("C mapped after an in-context summary: the next compaction is a transcript one, the framing follows each logged method, zero drift", async () => {
      reset();
      await setCompaction({ ...BASE, threshold: 0.5 });
      try {
        const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
        const conv = await createConv(owner, orgId, agentId);
        let n = 0;
        const turn = async (message: string) => {
          await postMessage(owner, orgId, conv, message);
          await waitForTerminal(db, conv, ++n, 30_000);
        };
        const count = async () => summariesOf(await eventsOf(db, conv)).length;
        for (let i = 0; i < 6 && (await count()) < 1; i++) await turn("long:3000");
        expect((await count()) > 0).toBe(true);
        await mapCompaction("fake-c");
        for (let i = 0; i < 8 && (await count()) < 2; i++) await turn("long:3000");
        await turn("echo:one more run");

        const summaries = summariesOf(await eventsOf(db, conv));
        expect(summaries.map((e) => e.payload.method)).toEqual(["in_context", "transcript"]);
        expect(summaries[1]?.payload.model).toEqual(FAKE_C);
        await expectZeroDrift(conv, await snapshotOf(conv));
      } finally {
        await unmapCompaction();
        await setCompaction(BASE);
      }
    });
  });

  it("a summary inside the current turn (context compaction spec §4.2, revision 2026-11-15): the turn's message follows the summary, zero drift", async () => {
    reset();
    // a skill body large enough that the turn's message and its tool pair are over the tail budget
    // fake-small's planning bounds leave (W 1500: O_p 750, target 750 minus the system prompt)
    const audit = await seedSkill(
      "ledger-audit",
      `Audit the ledgers. ${"Check each total. ".repeat(400)}`,
    );
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-small" },
      { skills: [audit] },
    );
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    await turn("echo:first");
    const ask = 'tool:Skill:{"skill":"ledger-audit"}';
    await turn(ask);

    // the small window leaves no room for the turn's tool pair and its message: before step 2 the
    // summary covers the message and its step 1 runs on with the pair
    const events = await eventsOf(db, conv);
    const runId = await lastRunId(conv);
    const message = events.findLast((e) => e.type === "user_message");
    const call = events.find(
      (e) =>
        e.type === "assistant_message" &&
        e.runId === runId &&
        e.payload.content.some((b) => b.type === "tool_call"),
    );
    const inside = events.find(
      (e) =>
        e.type === "compaction_summary" &&
        e.payload.coversUpToSeq >= (message?.seq ?? 0) &&
        e.payload.coversUpToSeq < (call?.seq ?? 0),
    );
    expect(inside).toBeDefined();
    const after = modelCalls(events).find((c) => c.seq > (inside?.seq ?? 0));
    expect(after?.payload.request.summarySeq).toBe(inside?.seq);
    const request = sent[modelCalls(events).indexOf(after as ModelCallEvent)];
    const head = request?.messages[0];
    expect(head?.role).toBe("user");
    const blocks = Array.isArray(head?.content) ? head.content : [];
    expect(blocks[0]?.type === "text" && blocks[0].text).toMatch(/^<conversation_summary>/);
    // the post-summary framing (spec §4.2.2), derived from the log: the re-rendered opening
    // message, then the kept pair the summary did not see
    expect(blocks[0]?.type === "text" && blocks[0].text).toMatch(
      /<\/conversation_summary>\n\nThe earlier part of this conversation was compacted into the summary above and is no longer shown verbatim\. The message that opened the current turn follows, shown again verbatim; the summary covers it\. The messages after those are the most recent ones in the conversation, kept verbatim\..*Continue the work from where it left off\.$/s,
    );
    expect(blocks.slice(1).some((b) => b.type === "text" && b.text === ask)).toBe(true);
    // after the system texts that follow a summary (run context, skills), the kept tool pair
    const rest = (request?.messages ?? []).slice(1).filter((m) => m.role !== "system");
    expect(rest.map((m) => m.role)).toEqual(["assistant", "user"]);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a manual compaction inside the latest turn (spec §4.7, maintainer decision 2026-11-28; ruling R13: on the transcript path, a gated model too): earlier turns and the turn's message summarized, the latest pair kept, zero drift", async () => {
    reset();
    // fake-1 (W 32000): the manual tail budget is a fifth of the window (6400). The tool call's
    // input (≈7.5k tokens) puts the latest pair over it, below the automatic trigger; the call is
    // to a tool the agent lacks, so its result and the reply stay short
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    await turn("echo:first");
    const ask = `tool:noop:${JSON.stringify({ pad: "Tally each row. ".repeat(1900) })}`;
    await turn(ask);
    expect((await eventsOf(db, conv)).some((e) => e.type === "compaction_summary")).toBe(false);

    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/compact`,
      payload: {},
    });
    expect(res.statusCode, res.body).toBe(202);
    await waitForTerminal(db, conv, ++n, 30_000);
    const events = await eventsOf(db, conv);
    const summary = events.findLast((e) => e.type === "compaction_summary");
    const message = events.findLast((e) => e.type === "user_message");
    const call = events.findLast(
      (e) =>
        e.type === "assistant_message" && e.payload.content.some((b) => b.type === "tool_call"),
    );
    expect(summary?.type).toBe("compaction_summary");
    if (summary?.type !== "compaction_summary") return;
    // ruling R13: model-fake passes the in-context gate, yet a manual compaction keeps the #990
    // plan on the transcript path
    expect(summary.payload.method).toBe("transcript");
    // the boundary sits inside the latest turn, right before its tool pair; the opener is recorded
    expect(summary.payload.coversUpToSeq).toBeGreaterThanOrEqual(message?.seq ?? 0);
    expect(summary.payload.coversUpToSeq).toBeLessThan(call?.seq ?? 0);
    expect(summary.payload.openingSeqs).toEqual([message?.seq]);

    await turn("echo:after");
    const request = sent.at(-1);
    const head = request?.messages[0];
    const blocks = Array.isArray(head?.content) ? head.content : [];
    expect(blocks[0]?.type === "text" && blocks[0].text).toMatch(/^<conversation_summary>/);
    expect(blocks[0]?.type === "text" && blocks[0].text).toContain(
      "The message that opened the current turn follows, shown again verbatim; the summary covers it.",
    );
    expect(blocks.slice(1).some((b) => b.type === "text" && b.text === ask)).toBe(true);
    // the earlier turn is only in the summary
    expect(JSON.stringify(request?.messages.slice(1))).not.toContain("echo:first");
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("plugin_context events before and after a summary (memory spec §6.1): zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-small" });
    const conv = await createConv(owner, orgId, agentId);
    // written directly: nothing calls context@1 providers here; the runtime only renders the log
    const context = async (key: string, plugin: string, text: string) => {
      await withOrgScope(orgId, () =>
        k.app.get(EventLog).append(conv, [
          {
            type: "plugin_context",
            idemKey: `test_plugin_context:${conv}:${key}`,
            payload: { plugin, text, hash: createHash("sha256").update(text).digest("hex") },
          },
        ]),
      );
    };
    await context("1", "notes", "- notes v1");
    await context("2", "memory", "- prefers tea");
    let n = 0;
    for (let i = 0; i < 5; i++) {
      if (i === 1) await context("3", "notes", "- notes v2");
      if (i === 4) await context("4", "memory", "");
      await postMessage(owner, orgId, conv, `long:${300 + i}`);
      await waitForTerminal(db, conv, ++n, 30_000);
    }
    const events = await eventsOf(db, conv);
    const summarySeq = events.findLast((e) => e.type === "compaction_summary")?.seq;
    expect(summarySeq).toBeDefined();
    const tag = (plugin: string, text: string) =>
      `<plugin-context plugin="${plugin}">\n${text}\n</plugin-context>`;
    // before any summary: at their positions
    expect(sent[0]?.messages.slice(0, 2)).toEqual([
      { role: "system", content: tag("notes", "- notes v1") },
      { role: "system", content: tag("memory", "- prefers tea") },
    ]);
    // after a summary covering them: the latest non-empty one per plugin, in plugin-name order
    const afterSummary = sent.filter((r) =>
      JSON.stringify(r.messages[0]?.content ?? "").includes("<conversation_summary>"),
    );
    expect(afterSummary.length).toBeGreaterThan(0);
    const covered = afterSummary.find((r) =>
      r.messages.some((m) => m.role === "system" && m.content === tag("notes", "- notes v2")),
    );
    // right after the summary, the run context and the recorded permission context (each run
    // records one since the activation; the latest covered one follows a summary before them)
    expect(String(covered?.messages[1]?.content)).toMatch(/^Context from the platform:/);
    // the context did not change between the runs: one snapshot, logged before the first request
    const contexts = events.filter((e) => e.type === "permission_context");
    expect(contexts).toHaveLength(1);
    expect(covered?.messages[2]).toEqual({
      role: "system",
      content: permissionContextText(contexts[0]?.payload as never),
    });
    expect(covered?.messages.slice(3, 5)).toEqual([
      { role: "system", content: tag("memory", "- prefers tea") },
      { role: "system", content: tag("notes", "- notes v2") },
    ]);
    // the empty memory context, once logged, stops the old text in every later request
    const lastSys = (sent.at(-1)?.messages ?? []).filter((m) => m.role === "system");
    expect(lastSys.some((m) => String(m.content).includes("prefers tea"))).toBe(false);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("project_root events, usable then unavailable, before and after a summary (project root spec §5): zero drift, no device touched", async () => {
    reset();
    const kernelRead = vi.spyOn(k.app.get(SandboxService), "withKernelRead");
    const operations = vi.spyOn(k.app.get(SandboxService), "withOperations");
    try {
      const agentId = await createAgent({ provider: "model-fake", model: "fake-small" });
      const conv = await createConv(owner, orgId, agentId);
      // written directly, as a bound run start records them: the runtime only renders the log
      const record = async (key: string, payload: EventPayload<"project_root">) => {
        await withOrgScope(orgId, () =>
          k.app
            .get(EventLog)
            .append(conv, [
              { type: "project_root", idemKey: `test_project_root:${conv}:${key}`, payload },
            ]),
        );
      };
      const usable: EventPayload<"project_root"> = {
        project: "ledger",
        root: "/Users/u/src/ledger",
        agentsMd: "# Ledger\n\nRun the ledger checks before you answer.",
        skills: [{ name: "close-month", description: "Close the month.", digest: "a".repeat(64) }],
      };
      const gone: EventPayload<"project_root"> = {
        project: "ledger",
        root: "/Users/u/src/ledger",
        skills: [],
        unavailable: {
          reason: "gone",
          message: "The project's root /Users/u/src/ledger no longer exists on the device.",
        },
      };
      await record("1", usable);
      let n = 0;
      for (let i = 0; i < 5; i++) {
        if (i === 4) await record("2", gone);
        await postMessage(owner, orgId, conv, `long:${300 + i}`);
        await waitForTerminal(db, conv, ++n, 30_000);
      }
      const events = await eventsOf(db, conv);
      expect(events.some((e) => e.type === "compaction_summary")).toBe(true);
      const systemTexts = (r: ModelRequest | undefined) =>
        (r?.messages ?? []).filter((m) => m.role === "system").map((m) => String(m.content));
      // before any summary: at its position, with AGENTS.md and the project:<name> skill
      const first = systemTexts(sent[0]).find((t) => t.includes("Run the ledger checks"));
      expect(first).toContain("- project:close-month: Close the month.");
      // Skill is offered by the project's skills alone (the agent has no skills)
      expect(sent[0]?.tools.map((t) => t.name)).toContain("Skill");
      // a summary covering it: the project's instructions follow the summary again
      const covered = sent.find(
        (r) =>
          JSON.stringify(r.messages[0]?.content ?? "").includes("<conversation_summary>") &&
          systemTexts(r).some((t) => t.includes("Run the ledger checks")),
      );
      expect(covered).toBeDefined();
      // the unavailable event: its line in the last request, the earlier text gone after a summary
      const last = systemTexts(sent.at(-1));
      expect(last.some((t) => t.includes("no longer exists on the device"))).toBe(true);
      await expectZeroDrift(conv, await snapshotOf(conv));
      expect(kernelRead).not.toHaveBeenCalled();
      expect(operations).not.toHaveBeenCalled();
    } finally {
      kernelRead.mockRestore();
      operations.mockRestore();
    }
  });

  it("a sub-agent's run copies its root's project_root into its own log: its first request carries the project, zero drift, no device touched", async () => {
    reset();
    const kernelRead = vi.spyOn(k.app.get(SandboxService), "withKernelRead");
    const operations = vi.spyOn(k.app.get(SandboxService), "withOperations");
    try {
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-1" },
        { tools: [{ kind: "builtin", name: "Agent" }] },
      );
      const conv = await createConv(owner, orgId, agentId);
      const usable: EventPayload<"project_root"> = {
        project: "ledger",
        root: "/Users/u/src/ledger",
        agentsMd: "# Ledger\n\nThe child must see this rule.",
        skills: [{ name: "close-month", description: "Close the month.", digest: "b".repeat(64) }],
      };
      // written directly, as a bound root's run start records it
      await withOrgScope(orgId, () =>
        k.app
          .get(EventLog)
          .append(conv, [
            { type: "project_root", idemKey: `test_project_root:${conv}:child`, payload: usable },
          ]),
      );
      const dispatch = (prompt: string) =>
        `tool:Agent:${JSON.stringify({ description: "Check", prompt, subagent_type: "general-purpose" })}`;
      await postMessage(owner, orgId, conv, dispatch("echo:child one"));
      // the root goes quiet once a model call of it has read the child's delivery (its own run's,
      // or the wake run's the delivery started) and that run ended
      await waitFor(
        async () => {
          const events = await eventsOf(db, conv);
          const delivery = events.find((e) => e.type === "subagent_delivery");
          if (delivery === undefined) return false;
          const read = events.find((e) => e.type === "model_call" && e.seq > delivery.seq);
          const busy = (await runsOf(db, conv)).some((r) => r.status !== "completed");
          return (
            read !== undefined &&
            !busy &&
            events.some((e) => e.type === "run_finished" && e.seq > read.seq)
          );
        },
        30_000,
        "the root's runs to finish after the child's delivery",
      );
      const dispatched = (await eventsOf(db, conv)).find((e) => e.type === "subagent_dispatched");
      const child = (dispatched as Extract<ConversationEvent, { type: "subagent_dispatched" }>)
        .payload.subagentId;
      const childEvents = await eventsOf(db, child);
      const copies = childEvents.filter((e) => e.type === "project_root");
      expect(copies).toHaveLength(1);
      const copy = copies[0] as Extract<ConversationEvent, { type: "project_root" }>;
      expect(copy.payload).toEqual(usable);
      const childRun = await lastRunId(child);
      expect(copy.runId).toBe(childRun);
      const firstCall = modelCalls(childEvents)[0] as ModelCallEvent;
      expect(copy.seq).toBeLessThan(firstCall.seq);
      // the child's first request: the project's instructions and its skill
      // (the root's requests name the prompt inside their Agent call)
      const request = sent.find((r) => {
        const text = JSON.stringify(r.messages);
        return text.includes("child one") && !text.includes("tool:Agent");
      });
      const systemTexts = (request?.messages ?? [])
        .filter((m) => m.role === "system")
        .map((m) => String(m.content));
      const segment = systemTexts.find((t) => t.includes("The child must see this rule."));
      expect(segment).toContain("- project:close-month: Close the month.");
      // the child's replay rebuilds that request exactly
      const snap = await snapshotOf(child, childRun);
      const info = await modelInfo("model-fake", "fake-1");
      const out = reconstructRequest(snap, firstCall.seq, { model: info });
      expect(out.drift).toEqual([]);
      expect(out.request).toEqual(request);

      // later child runs copy again only once the root's latest snapshot differs from the child's
      const service = k.app.get(ProjectKnowledgeService);
      const childRunStart = async () => {
        const runId = randomUUID();
        await db
          .insertInto("runs")
          .values({
            id: runId,
            conversation_id: child,
            status: "running",
            agent_version: 1,
            trigger_account_id: ownerId,
            trigger_seq: 0,
            started_at: new Date(),
          })
          .execute();
        try {
          const input = {
            orgId,
            conversationId: child,
            runId,
            kind: "subagent" as const,
            rootConversationId: conv,
            signal: new AbortController().signal,
          };
          expect(await withOrgScope(orgId, () => service.record(input))).toBe(true);
          // a retried run start finds its own copy
          expect(await withOrgScope(orgId, () => service.record(input))).toBe(true);
        } finally {
          await db
            .updateTable("runs")
            .set({ status: "completed" })
            .where("id", "=", runId)
            .execute();
        }
        return runId;
      };
      const childCopies = async () =>
        (await eventsOf(db, child)).filter(
          (e): e is Extract<ConversationEvent, { type: "project_root" }> =>
            e.type === "project_root",
        );
      await childRunStart();
      expect(await childCopies()).toHaveLength(1);
      const changed = { ...usable, agentsMd: "# Ledger\n\nA changed rule." };
      await withOrgScope(orgId, () =>
        k.app
          .get(EventLog)
          .append(conv, [
            { type: "project_root", idemKey: `test_project_root:${conv}:child2`, payload: changed },
          ]),
      );
      const third = await childRunStart();
      const after = await childCopies();
      expect(after).toHaveLength(2);
      expect(after[1]?.payload).toEqual(changed);
      expect(after[1]?.runId).toBe(third);
      expect(kernelRead).not.toHaveBeenCalled();
      expect(operations).not.toHaveBeenCalled();
    } finally {
      kernelRead.mockRestore();
      operations.mockRestore();
    }
  });

  it("run context: snapshots, a rename, a day change, sender lines and a compaction over them: zero drift", async () => {
    reset();
    clockMs = Date.parse("2026-11-08T10:00:00Z");
    try {
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-small" },
        { name: "Grant", description: "Answers HR questions." },
      );
      const conv = await createConv(owner, orgId, agentId);
      const send = async (text: string, n: number, extra: Record<string, unknown> = {}) => {
        const res = await owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
          payload: { text, timeZone: "Asia/Shanghai", locale: "zh", ...extra },
        });
        expect(res.statusCode, res.body).toBe(202);
        await waitForTerminal(db, conv, n, 30_000);
      };
      await send("long:300", 1);
      await send("long:301", 2);
      // a rename of the agent: the next run start writes the new name
      const agent = (
        await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/agents/${agentId}` })
      ).json() as { agent: { currentVersion: number; definition: Record<string, unknown> } };
      const renamed = await owner({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/agents/${agentId}`,
        payload: { definition: { ...agent.agent.definition, name: "Grant 2" } },
      });
      expect(renamed.statusCode, renamed.body).toBe(200);
      await send("long:302", 3);
      // the next day; and the sender renamed (a changed sender line)
      clockMs = Date.parse("2026-11-09T10:00:00Z");
      await db
        .updateTable("accounts")
        .set({ display_name: "O2" })
        .where("id", "=", ownerId)
        .execute();
      await send("long:303", 4);
      await send("long:304", 5);

      const events = await eventsOf(db, conv);
      const ctxs = events.filter((e) => e.type === "run_context");
      expect(ctxs.map((e) => e.payload)).toEqual([
        {
          agent: { name: "Grant", description: "Answers HR questions." },
          org: { name: "Acme" },
          date: "2026-11-08",
          timeZone: "Asia/Shanghai",
          locale: "zh",
          attribution: {
            commit: "Co-Authored-By: Capybara <noreply@capybarahq.com>",
            pr: "🤖 Generated with [Capybara](https://github.com/capybara-hq/core)",
            sessionUrl: null,
          },
        },
        { agent: { name: "Grant 2", description: "Answers HR questions." } },
        { date: "2026-11-09" },
      ]);
      const users = events.filter((e) => e.type === "user_message");
      expect(users.map((e) => (e.payload as { sender?: { name: string } }).sender?.name)).toEqual([
        "O",
        "O",
        "O",
        "O2",
        "O2",
      ]);
      expect(events.some((e) => e.type === "compaction_summary")).toBe(true);
      // after a summary that covers snapshots: the current context follows it whole, and the
      // first message after it carries its sender line
      const afterSummary = sent.filter((r) =>
        JSON.stringify(r.messages[0]?.content ?? "").includes("<conversation_summary>"),
      );
      expect(afterSummary.length).toBeGreaterThan(0);
      const last = afterSummary.at(-1) as (typeof sent)[number];
      expect(last.messages[1]?.role).toBe("system");
      expect(String(last.messages[1]?.content)).toMatch(
        /^Context from the platform:\n- You are "Grant 2"/,
      );
      const firstUser = last.messages.find((m) => m.role === "user" && m !== last.messages[0]);
      const firstBlocks = (firstUser?.content ?? []) as { text?: string }[];
      expect(firstBlocks[0]?.text).toMatch(/^From O2? \(owner\)$/);
      // the system text never carries the run context (the cached prefix stays stable)
      expect(
        sent.every((r) => !r.system.some((b) => b.text.includes("Context from the platform"))),
      ).toBe(true);
      await expectZeroDrift(conv, await snapshotOf(conv));
    } finally {
      clockMs = null;
      // the owner is shared by the other cases
      await db
        .updateTable("accounts")
        .set({ display_name: "O" })
        .where("id", "=", ownerId)
        .execute();
    }
  });

  it("图片：视觉模型收到字节、重试的尝试、供应商拒收后 media_excluded、附件不在的占位；之后被删 → media_missing", async () => {
    reset();
    const info = await modelInfo("model-fake", "fake-v");
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    const conv = await createConv(owner, orgId, agentId);
    const keep = await attach("keep.png", PNG);
    const bad = await attach("bad.png", PNG);
    await postWithFiles(conv, "media: look", [keep]);
    await waitForTerminal(db, conv, 1, 30_000);
    await postMessage(owner, orgId, conv, "fail:overloaded");
    await waitForTerminal(db, conv, 2, 30_000);
    await postWithFiles(conv, "fail:invalid_request", [bad]);
    await waitForTerminal(db, conv, 3, 30_000);
    // 发送前对象就不在了：记录的就是「不再可用」
    const gone = await attach("gone.png", PNG);
    await k.app
      .get(StorageService)
      .kernel(orgId)
      .delete(await blobKeyOf(db, gone));
    await postWithFiles(conv, "media: again", [gone]);
    await waitForTerminal(db, conv, 4, 30_000);

    const events = await eventsOf(db, conv);
    expect(events.some((e) => e.type === "media_excluded")).toBe(true);
    const outcomes = modelCalls(events).flatMap((c) =>
      (c.payload.request.media ?? []).map((m) => m.outcome),
    );
    expect(outcomes).toContain("bytes");
    expect(outcomes).toContain("excluded");
    expect(outcomes).toContain("unavailable");
    // 可重试失败：同一步两次尝试，都可还原；没有回复的步骤不算可回放
    const failedRun = (await runsOf(db, conv))[1]?.id as string;
    expect(modelCalls(events).filter((c) => c.runId === failedRun)).toHaveLength(2);
    expect(replayableCalls(await snapshotOf(conv, failedRun))).toEqual([]);

    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);

    // 基线里媒体结果与记录不同 → media_changed（按附件 id 比 outcome 与 etag）
    const head = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    expect(head.payload.request.mediaBudgetBytes).toBe(
      k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
    );
    const headMedia = await mediaFor(conv, snap, head.seq, info);
    const swapped = new Map(headMedia.mediaInfo);
    swapped.set(keep, { ...(swapped.get(keep) as MediaInfo), etag: "replaced-object" });
    expect(
      reconstructRequest(snap, head.seq, { model: info, ...headMedia, mediaInfo: swapped }).drift,
    ).toEqual(["media_changed"]);
    // 预算不同（不传时用记录的预算）：图片被省略
    const tight = reconstructRequest(snap, head.seq, {
      model: info,
      ...headMedia,
      mediaBudgetBytes: 1,
    });
    expect(tight.drift).toEqual(["media_changed"]);
    expect(JSON.stringify(tight.request)).toContain("omitted to fit the request size limit");
    expect(reconstructRequest(snap, head.seq, { model: info, ...headMedia }).request).toEqual(
      sent[0],
    );

    // 附件对象被删：带过字节的请求还原时只能给占位，记 media_missing
    await k.app
      .get(StorageService)
      .kernel(orgId)
      .delete(await blobKeyOf(db, keep));
    const first = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    expect(first.payload.request.media?.map((m) => m.outcome)).toEqual(["bytes"]);
    const out = reconstructRequest(snap, first.seq, {
      model: info,
      ...(await mediaFor(conv, snap, first.seq, info)),
    });
    expect(out.drift).toEqual(["media_missing"]);
    expect(JSON.stringify(out.request)).toContain("is no longer available");
    // 已被排除的与本来就不在的，还原结果不变
    const last = modelCalls(toEvents(snap)).at(-1) as ModelCallEvent;
    expect(last.payload.request.media?.map((m) => m.outcome)).toEqual([
      "excluded",
      "excluded",
      "unavailable",
    ]);
    const again = reconstructRequest(snap, last.seq, {
      model: info,
      ...(await mediaFor(conv, snap, last.seq, info)),
    });
    expect(again.drift).toEqual([]);
    expect(again.request).toEqual(sent.at(-1));
  });

  it("large text attachments name Read by file ID and replay without drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    const conv = await createConv(owner, orgId, agentId);
    const big = Buffer.from("a".repeat(TEXT_INLINE_MAX_CHARS + 1), "utf8");
    const id = await attach("big.txt", big, "text/plain");
    const binary = await attach(
      "bytes.zip",
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      "application/zip",
    );
    await postWithFiles(conv, "echo:read this", [id, binary]);
    await waitForTerminal(db, conv, 1, 30_000);
    const snap = await snapshotOf(conv);
    const events = toEvents(snap);
    const message = events.find((event) => event.type === "user_message");
    const media = message?.payload.content.filter(
      (block) => block.type === "document" || block.type === "file",
    );
    expect(media).toMatchObject([
      { type: "document", readByFileId: true },
      { type: "file", mediaType: "application/zip" },
    ]);
    expect(media?.[1]).not.toHaveProperty("readByFileId");
    const call = modelCalls(events)[0] as ModelCallEvent;
    expect(call.payload.request.media).toEqual([
      { attachmentId: id, outcome: "reference" },
      { attachmentId: binary, outcome: "reference" },
    ]);
    const blocks =
      sent[0]?.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) ?? [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text);
    expect(text.find((part) => part.startsWith('[Attached file "big.txt"'))).toContain(
      `Read with file_id "${id}"`,
    );
    const binaryReference = text.find((part) => part.startsWith('[Attached file "bytes.zip"'));
    expect(binaryReference).toContain("FetchAttachment");
    expect(binaryReference).not.toContain("Read with file_id");
    await expectZeroDrift(conv, snap);
  });

  it("referenced project files: their logged blocks before an uploaded file's, zero drift, nothing read at build time", async () => {
    reset();
    const root = "/Users/u/src/ledger";
    const stat = vi
      .spyOn(k.app.get(DeviceProjectFilesService), "statAll")
      .mockResolvedValue({ missing: [] });
    // the run start reads the bound project as in production: the device holds no project of
    // that name, so it logs the project as unavailable (a project_root event) and the run goes on
    const kernelRead = vi.spyOn(k.app.get(SandboxService), "withKernelRead");
    try {
      const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
      const conv = await createConv(owner, orgId, agentId);
      await db
        .updateTable("conversations")
        .set({ project_name: "ledger" as never, project_path: root as never })
        .where("id", "=", conv)
        .execute();
      const id = await attach("notes.txt", Buffer.from("notes", "utf8"), "text/plain");
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
        payload: {
          text: "echo:read them \uFFFC \uFFFC",
          files: [id],
          tokens: [
            { type: "projectFile", path: "src/a.ts" },
            { type: "projectFile", path: "./docs/b.md" },
          ],
        },
      });
      expect(res.statusCode, res.body).toBe(202);
      await waitForTerminal(db, conv, 1, 30_000);
      expect(stat).toHaveBeenCalledTimes(1);
      const message = (await eventsOf(db, conv)).find((e) => e.type === "user_message") as Extract<
        ConversationEvent,
        { type: "user_message" }
      >;
      expect(message.payload.projectFiles).toEqual([{ path: "src/a.ts" }, { path: "docs/b.md" }]);
      expect(message.payload.content.slice(0, 3)).toEqual([
        {
          type: "text",
          text: "echo:read them [project file: src/a.ts] [project file: docs/b.md]",
        },
        { type: "text", text: `[project file: src/a.ts] ${projectFileText("src/a.ts", root)}` },
        { type: "text", text: `[project file: docs/b.md] ${projectFileText("docs/b.md", root)}` },
      ]);
      // the upload's `[file: …]` line, then its block
      expect(message.payload.content[3]).toEqual({ type: "text", text: "[file: notes.txt]" });
      expect(message.payload.content[4]).toMatchObject({
        type: "document",
        source: { kind: "ref", fileId: id },
      });
      // the request carries the logged blocks as they are
      expect(JSON.stringify(sent[0]?.messages)).toContain(
        "Referenced project file: docs/b.md (in the project root /Users/u/src/ledger; read it with Read when needed).",
      );
      const events = await eventsOf(db, conv);
      const projectRoot = events.find((e) => e.type === "project_root");
      expect(projectRoot?.payload).toMatchObject({ project: "ledger", root, skills: [] });
      expect(projectRoot?.payload).toHaveProperty("unavailable");
      expect(projectRoot?.seq ?? 0).toBeGreaterThan(message.seq);
      // the replay rebuilds every request from the log alone: the device is never asked
      stat.mockClear();
      kernelRead.mockClear();
      await expectZeroDrift(conv, await snapshotOf(conv));
      expect(stat).not.toHaveBeenCalled();
      expect(kernelRead).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      kernelRead.mockRestore();
    }
  });

  it("referenced conversations: their logged blocks before an uploaded file's, zero drift, nothing read at build time", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    // the referenced conversation: one real exchange
    const ref = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, ref, "echo:the pricing thread");
    await waitForTerminal(db, ref, 1, 30_000);
    const conv = await createConv(owner, orgId, agentId);
    const id = await attach("notes.txt", Buffer.from("notes", "utf8"), "text/plain");
    reset();
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: {
        text: "echo:same for EU \uFFFC",
        files: [id],
        tokens: [{ type: "conversation", id: ref }],
      },
    });
    expect(res.statusCode, res.body).toBe(202);
    await waitForTerminal(db, conv, 1, 30_000);
    const message = (await eventsOf(db, conv)).find((e) => e.type === "user_message") as Extract<
      ConversationEvent,
      { type: "user_message" }
    >;
    expect(message.payload.conversationRefs).toMatchObject([{ id: ref, source: "excerpt" }]);
    expect((message.payload.content[0] as { text: string }).text).toMatch(
      /^echo:same for EU \[conversation: .+\]$/,
    );
    const block = (message.payload.content[1] as { type: string; text: string }).text;
    expect(block).toMatch(/^\[conversation: .+\]\n/);
    expect(block).toContain(`Referenced conversation: "`);
    expect(block).toContain("User: echo:the pricing thread");
    expect(block).toContain(`conversations.events operation (conversationId ${ref}).`);
    expect(message.payload.content[2]).toEqual({ type: "text", text: "[file: notes.txt]" });
    expect(message.payload.content[3]).toMatchObject({
      type: "document",
      source: { kind: "ref", fileId: id },
    });
    // the request carries the logged block as it is
    expect(JSON.stringify(sent[0]?.messages)).toContain(JSON.stringify(block).slice(1, 200));
    // the replay rebuilds every request from the log alone: the referenced conversation is never
    // read again, even after it changes
    await postMessage(owner, orgId, ref, "echo:a later turn");
    await waitForTerminal(db, ref, 2, 30_000);
    const read = vi.spyOn(
      k.app.get(ConversationsService) as unknown as { readConversationRef: () => unknown },
      "readConversationRef",
    );
    try {
      // `sent` also holds the later turn's request: this conversation made the first one only
      await expectZeroDrift(conv, await snapshotOf(conv), 1);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it("不支持视觉的模型：图片换成占位，不取字节", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    const img = await attach("cat.png", PNG);
    await postWithFiles(conv, "echo:see this", [img]);
    await waitForTerminal(db, conv, 1, 30_000);
    const snap = await snapshotOf(conv);
    const call = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    expect(call.payload.request.media?.map((m) => m.outcome)).toEqual(["placeholder_unsupported"]);
    expect(snapshotMediaRefs(snap, call.seq, await modelInfo("model-fake", "fake-1"))).toEqual([]);
    await expectZeroDrift(conv, snap);
  });

  it("a log whose refs name attachmentId (logged before the file library) rebuilds with zero drift", async () => {
    /** The snapshot as a log written before the rename: every ref's `fileId` stored as `attachmentId`. */
    const asOldLog = (live: CaseSnapshot): CaseSnapshot => {
      const old = structuredClone(live);
      let renamed = 0;
      for (const e of old.events) {
        if (e.type !== "user_message") continue;
        for (const b of (e.payload as { content: { source?: Record<string, unknown> }[] })
          .content) {
          if (b.source?.kind !== "ref") continue;
          const { fileId, ...rest } = b.source;
          b.source = { ...rest, attachmentId: fileId };
          renamed++;
        }
      }
      expect(renamed).toBeGreaterThan(0);
      expect(JSON.stringify(old.events)).not.toContain('"fileId"');
      return old;
    };

    // a vision model: an image sent as bytes and a text file over the inline cap as a reference
    reset();
    const vision = await createAgent({ provider: "model-fake", model: "fake-v" });
    const conv = await createConv(owner, orgId, vision);
    const img = await attach("old.png", PNG);
    const big = Buffer.from("a".repeat(TEXT_INLINE_MAX_CHARS + 1), "utf8");
    const txt = await attach("old.txt", big, "text/plain");
    await postWithFiles(conv, "media: look", [img, txt]);
    await waitForTerminal(db, conv, 1, 30_000);
    const snap = asOldLog(await snapshotOf(conv));
    const call = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    expect(call.payload.request.media?.map((m) => [m.attachmentId, m.outcome])).toEqual([
      [img, "bytes"],
      [txt, "reference"],
    ]);
    await expectZeroDrift(conv, snap);

    // a model without vision: the placeholder names the same id
    reset();
    const blind = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv2 = await createConv(owner, orgId, blind);
    const img2 = await attach("old2.png", PNG);
    await postWithFiles(conv2, "echo:see this", [img2]);
    await waitForTerminal(db, conv2, 1, 30_000);
    const snap2 = asOldLog(await snapshotOf(conv2));
    expect(JSON.stringify(sent[0])).toContain(`file_id ${img2}`);
    await expectZeroDrift(conv2, snap2);
  });

  it("a file migrated the 0188 way (old key, same id) resolves with zero drift; deleting the file gives media_missing", async () => {
    reset();
    const info = await modelInfo("model-fake", "fake-v");
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    const conv = await createConv(owner, orgId, agentId);
    const id = await seedLibraryFile(
      k.app,
      orgId,
      ownerId,
      { name: "migrated.png", contentType: "image/png", bytes: PNG },
      { status: "ready", key: (fileId) => `attachments/${fileId}` },
    );
    const key = await blobKeyOf(db, id);
    expect(key).toBe(`attachments/${id}`);
    const etag = (await k.app.get(StorageService).kernel(orgId).head(key))?.etag;
    expect(etag).toBeDefined();
    await postWithFiles(conv, "media: look", [id]);
    await waitForTerminal(db, conv, 1, 30_000);
    const snap = await snapshotOf(conv);
    const first = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    expect(first.payload.request.media).toEqual([{ attachmentId: id, outcome: "bytes", etag }]);
    await expectZeroDrift(conv, snap);

    // the person deletes the file from the library: the bytes stay, the ref no longer resolves
    await markFileDeleted(db, id);
    const media = await mediaFor(conv, snap, first.seq, info);
    expect(media.mediaInfo?.has(id) ?? false).toBe(false);
    const out = reconstructRequest(snap, first.seq, { model: info, ...media });
    expect(out.drift).toEqual(["media_missing"]);
    expect(JSON.stringify(out.request)).toContain("is no longer available");
  });

  it("a file moved to another blob (a hashing merge) keeps its uri and etag: zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    const conv = await createConv(owner, orgId, agentId);
    const img = await attach("moved.png", PNG);
    const big = Buffer.from("a".repeat(TEXT_INLINE_MAX_CHARS + 1), "utf8");
    const txt = await attach("moved.txt", big, "text/plain");
    await postWithFiles(conv, "media: look", [img, txt]);
    await waitForTerminal(db, conv, 1, 30_000);
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
    const info = await modelInfo("model-fake", "fake-v");
    const first = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    const before = await mediaFor(conv, snap, first.seq, info);
    expect(before.mediaInfo?.get(img)?.etag).toEqual(expect.any(String));

    // each file now points at another blob with the same bytes, another key and no etag (a
    // migrated blob the hashing job kept): request building must still show the first blob's
    for (const [id, bytes, type] of [
      [img, PNG, "image/png"],
      [txt, big, "text/plain"],
    ] as const) {
      const blobId = randomUUID();
      const key = `blobs/${blobId}`;
      await k.app
        .get(StorageService)
        .kernel(orgId)
        .put(key, bytes, { contentType: type, size: bytes.byteLength });
      await db
        .insertInto("blobs")
        .values({
          id: blobId,
          org_id: orgId,
          size: bytes.byteLength,
          etag: null,
          object_key: key,
          status: "ready",
        })
        .execute();
      await db.updateTable("files").set({ blob_id: blobId }).where("id", "=", id).execute();
      expect(await blobKeyOf(db, id)).toBe(key);
    }
    const after = await mediaFor(conv, snap, first.seq, info);
    for (const id of [img, txt]) {
      expect(after.mediaInfo?.get(id)?.uri).toBe(before.mediaInfo?.get(id)?.uri);
      expect(after.mediaInfo?.get(id)?.etag).toBe(before.mediaInfo?.get(id)?.etag);
    }
    await expectZeroDrift(conv, snap);
  });

  it("a message logged before the 0191 copy (attachmentId refs, a file block) runs after it with zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    const conv = await createConv(owner, orgId, agentId);
    const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    const xlsxBytes = Buffer.from("PK\u0003\u0004sheet");
    // These files already have the library rows written by the copy, with their original keys.
    const legacy = [
      { id: randomUUID(), name: "old.png", contentType: "image/png", bytes: PNG },
      { id: randomUUID(), name: "old.xlsx", contentType: xlsx, bytes: xlsxBytes },
    ] as const;
    for (const file of legacy) {
      await seedLibraryFile(k.app, orgId, ownerId, file, {
        id: file.id,
        status: "ready",
        key: (fileId) => `attachments/${fileId}`,
      });
    }
    const [img, sheet] = legacy;
    const [logged] = await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "user_message",
          payload: {
            content: [
              { type: "text", text: "echo:before the deploy" },
              {
                type: "image",
                mediaType: "image/png",
                source: { kind: "ref", attachmentId: img.id },
                name: img.name,
                size: img.bytes.length,
              },
              {
                type: "file",
                mediaType: xlsx,
                source: { kind: "ref", attachmentId: sheet.id },
                name: sheet.name,
                size: sheet.bytes.length,
              },
            ],
            authorAccountId: ownerId,
          },
        } as never,
      ]),
    );
    // the bytes old code stored: refs keyed `attachmentId` (append writes today's key)
    await sql`UPDATE capybara.conversation_events
      SET payload = replace(payload::text, '"fileId"', '"attachmentId"')::jsonb
      WHERE conversation_id = ${conv} AND seq = ${logged?.seq}`.execute(db);
    const stored = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conv)
      .where("seq", "=", String(logged?.seq))
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(stored.payload)).not.toContain('"fileId"');
    await withOrgScope(orgId, () =>
      db
        .insertInto("conversation_files")
        .values(
          legacy.map((file) => ({
            conversation_id: conv,
            file_id: file.id,
            org_id: orgId,
            role: "attached" as const,
            first_seq: logged?.seq,
          })),
        )
        .execute(),
    );
    const refs = await db
      .selectFrom("conversation_files")
      .select(["file_id", "first_seq"])
      .where("conversation_id", "=", conv)
      .execute();
    expect(new Map(refs.map((r) => [r.file_id, r.first_seq]))).toEqual(
      new Map([
        [img.id, String(logged?.seq)],
        [sheet.id, String(logged?.seq)],
      ]),
    );
    // the run after the deploy sends that message from the migrated files
    await postMessage(owner, orgId, conv, "media: after the deploy");
    await waitForTerminal(db, conv, 1, 30_000);
    const snap = await snapshotOf(conv);
    const call = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    expect(call.payload.request.media?.map((m) => [m.attachmentId, m.outcome])).toEqual([
      [img.id, "bytes"],
      [sheet.id, "reference"],
    ]);
    await expectZeroDrift(conv, snap);
  });

  it("a Read image on a vision model: the image follows the tool results, zero drift; a deleted object gives media_missing", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-v" },
      { tools: [{ kind: "builtin", name: "Bash" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    const ids = await withReadImages("READIMG-V", null, async () => {
      await postMessage(owner, orgId, conv, readCommand("READIMG-V"));
      await waitForTerminal(db, conv, 1, 30_000);
    });
    expect(ids).toHaveLength(1);
    const id = ids[0] as string;
    const result = (await eventsOf(db, conv)).find((e) => e.type === "tool_result");
    expect(result?.type === "tool_result" && result.payload.media?.[0]?.attachmentId).toBe(id);
    // the request after the tool result: the label and the image after the tool result block
    const last = sent.at(-1) as ModelRequest;
    const tail = last.messages.filter((m) => m.role === "user").at(-1)?.content as unknown[];
    expect(tail.slice(-2)).toEqual([
      { type: "text", text: `Image from Read (file_id ${id}):` },
      {
        type: "image",
        mediaType: "image/png",
        name: "shot.png",
        source: { kind: "base64", data: PNG.toString("base64") },
      },
    ]);
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
    const calls = modelCalls(toEvents(snap));
    const second = calls[1] as ModelCallEvent;
    expect(second.payload.request.media?.map((m) => m.outcome)).toEqual(["bytes"]);
    expect(second.payload.request.readImagesPerRequest).toBe(
      k.app.get(KernelConfigService).get().attachments.readImagesPerRequest,
    );

    // the read copy's object deleted (a purged conversation): the replay reports drift, no crash
    await k.app.get(StorageService).kernel(orgId).delete(`read-images/${id}`);
    const info = await modelInfo("model-fake", "fake-v");
    const out = reconstructRequest(snap, second.seq, {
      model: info,
      ...(await mediaFor(conv, snap, second.seq, info)),
    });
    expect(out.drift).toEqual(["media_missing"]);
    expect(JSON.stringify(out.request)).toContain(
      '[Attachment \\"shot.png\\" is no longer available.]',
    );
  });

  it("Read window eviction and a hot window change: the recorded window drives every reconstruction, zero drift", async () => {
    reset();
    const config = k.app.get(KernelConfigService);
    const live = config.get.bind(config);
    let window = 2;
    const spy = vi.spyOn(config, "get").mockImplementation(() => {
      const c = live();
      return { ...c, attachments: { ...c.attachments, readImagesPerRequest: window } };
    });
    try {
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-v" },
        { tools: [{ kind: "builtin", name: "Bash" }] },
      );
      const conv = await createConv(owner, orgId, agentId);
      const ids = await withReadImages("READIMG-W", null, async () => {
        for (let n = 1; n <= 4; n++) {
          // the window changes hot before the fourth Read step
          if (n === 4) window = 4;
          await postMessage(owner, orgId, conv, readCommand(`READIMG-W${n}`));
          await waitForTerminal(db, conv, n, 30_000);
        }
      });
      expect(ids).toHaveLength(4);
      const snap = await snapshotOf(conv);
      await expectZeroDrift(conv, snap);
      // every request after a Read result: its window and what became of each Read image
      const withReads = modelCalls(toEvents(snap)).filter(
        (c) => c.payload.request.readImagesPerRequest !== undefined,
      );
      const outcomes = withReads.map((c) => [
        c.payload.request.readImagesPerRequest,
        ids.map((id) => c.payload.request.media?.find((m) => m.attachmentId === id)?.outcome),
      ]);
      expect(outcomes).toEqual([
        [2, ["bytes", undefined, undefined, undefined]],
        // the second run's first request already sees read 1; its second request reads 2 too
        [2, ["bytes", undefined, undefined, undefined]],
        [2, ["bytes", "bytes", undefined, undefined]],
        [2, ["bytes", "bytes", undefined, undefined]],
        // read 3 overflows the window of 2: only the newest one stays
        [2, ["not_included", "not_included", "bytes", undefined]],
        // the window grows to 4 hot: the walk over the log keeps all four
        [4, ["bytes", "bytes", "bytes", undefined]],
        [4, ["bytes", "bytes", "bytes", "bytes"]],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("a fallback read on a model without vision: the static text after the tool results, zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "Bash" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    const ids = await withReadImages(
      "READIMG-F",
      "model-fake/fake-v read the image for you (this model cannot view images):\nA transparent pixel.",
      async () => {
        await postMessage(owner, orgId, conv, readCommand("READIMG-F"));
        await waitForTerminal(db, conv, 1, 30_000);
      },
    );
    const id = ids[0] as string;
    const last = sent.at(-1) as ModelRequest;
    const tail = last.messages.filter((m) => m.role === "user").at(-1)?.content as {
      type: string;
      content?: string;
    }[];
    expect(tail[0]?.content).toContain("read the image for you");
    expect(tail.slice(-2)).toEqual([
      { type: "text", text: `Image from Read (file_id ${id}):` },
      { type: "text", text: "[Not shown to you: this model cannot view images.]" },
    ]);
    const snap = await snapshotOf(conv);
    const second = modelCalls(toEvents(snap))[1] as ModelCallEvent;
    expect(second.payload.request.media).toEqual([
      { attachmentId: id, outcome: "placeholder_unsupported" },
    ]);
    // no row or byte is needed for a model without vision
    expect(snapshotMediaRefs(snap, second.seq, await modelInfo("model-fake", "fake-1"))).toEqual(
      [],
    );
    await expectZeroDrift(conv, snap);
  });

  it("a sub-agent's Read image: the copy is in the child's conversation and its next request, zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-v" },
      { tools: ["Agent", "Bash"].map((name) => ({ kind: "builtin", name })) },
    );
    const conv = await createConv(owner, orgId, agentId);
    const prompt = readCommand("READIMG-S");
    const ids = await withReadImages("READIMG-S", null, async () => {
      await postMessage(
        owner,
        orgId,
        conv,
        `tool:Agent:${JSON.stringify({ description: "Look", prompt, subagent_type: "general-purpose" })}`,
      );
      await waitFor(
        async () => {
          const events = await eventsOf(db, conv);
          const delivery = events.find((e) => e.type === "subagent_delivery");
          if (delivery === undefined) return false;
          const read = events.find((e) => e.type === "model_call" && e.seq > delivery.seq);
          const busy = (await runsOf(db, conv)).some((r) => r.status !== "completed");
          return (
            read !== undefined &&
            !busy &&
            events.some((e) => e.type === "run_finished" && e.seq > read.seq)
          );
        },
        30_000,
        "the root's runs to finish after the child's delivery",
      );
    });
    expect(ids).toHaveLength(1);
    const id = ids[0] as string;
    const dispatched = (await eventsOf(db, conv)).find((e) => e.type === "subagent_dispatched");
    const child = (dispatched as Extract<ConversationEvent, { type: "subagent_dispatched" }>)
      .payload.subagentId;
    const row = await db
      .selectFrom("attachments")
      .select(["conversation_id", "purpose"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ conversation_id: child, purpose: "read" });
    // the parent never sees the child's image
    const label = `Image from Read (file_id ${id}):`;
    const withImage = sent.filter((r) => JSON.stringify(r.messages).includes(label));
    expect(withImage).toHaveLength(1);
    const childEvents = await eventsOf(db, child);
    const call = modelCalls(childEvents).find((c) =>
      (c.payload.request.media ?? []).some((m) => m.attachmentId === id),
    ) as ModelCallEvent;
    expect(call.payload.request.media).toEqual([
      { attachmentId: id, outcome: "bytes", etag: expect.any(String) },
    ]);
    const snap = await snapshotOf(child, call.runId as string);
    const info = await modelInfo("model-fake", "fake-v");
    for (const c of modelCalls(toEvents(snap))) {
      const out = reconstructRequest(snap, c.seq, {
        model: info,
        ...(await mediaFor(child, snap, c.seq, info)),
      });
      expect(out.drift, `child model_call seq ${c.seq}`).toEqual([]);
      if (c.seq === call.seq) expect(out.request).toEqual(withImage[0]);
    }
  });

  it("a skill version change mid-conversation, a claude-code skill with the tool map, and a compaction: zero drift and equal to what the provider received", async () => {
    reset();
    const rules = await seedSkill("house-rules", "Always answer in haiku.");
    const brain = await seedSkill("brainstorming", "Brainstorm first.", undefined, {
      format: "claude-code",
      plugin: "superpowers",
    });
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-small" },
      { skills: [rules, brain] },
    );
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    await turn("echo:first");
    await turn('tool:Skill:{"skill":"superpowers:brainstorming"}');
    // a new version of a skill: the next run writes a snapshot with it
    await seedSkill("house-rules", "Always answer in limericks.", rules);
    for (let i = 0; i < 5; i++) await turn(`long:${300 + i}`);

    const events = await eventsOf(db, conv);
    const snaps = events.filter(
      (e): e is Extract<ConversationEvent, { type: "skills_catalog" }> =>
        e.type === "skills_catalog",
    );
    expect(
      snaps.map((e) => e.payload.skills.find((x) => x.name === "house-rules")?.version),
    ).toEqual([1, 2]);
    expect(snaps.every((e) => e.payload.toolMap === CLAUDE_CODE_TOOL_MAP)).toBe(true);
    expect(events.some((e) => e.type === "compaction_summary")).toBe(true);
    const first = sent[0] as ModelRequest;
    expect(first.system[0]?.text).toContain(CLAUDE_CODE_TOOL_MAP);
    const loaded = events.find((e) => e.type === "tool_result");
    expect(loaded?.type === "tool_result" && loaded.payload.isError).toBe(false);
    const texts = sent.flatMap((r) =>
      r.messages.flatMap((m) => (m.role === "system" ? [m.content as string] : [])),
    );
    // the new version is an ordinary catalog update
    const updatedLists = texts.flatMap((t) => {
      const at = t.indexOf("Updated skills (");
      return at < 0 ? [] : [t.slice(at).split("\n\n")[0] as string];
    });
    expect(updatedLists.some((l) => l.includes("- house-rules:"))).toBe(true);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a catalog budget change between runs: a new snapshot with name-only entries and an updated notice, then back; zero drift", async () => {
    reset();
    // org skills rank before plugin skills, whatever their names (skills default-on spec §7)
    const plugged = await seedSkill("budget-a", "A.", undefined, { plugin: "budgetplug" });
    const b = await seedSkill("budget-b", "B.");
    const c = await seedSkill("budget-c", "C.");
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-small" },
      { skills: [plugged, b, c] },
    );
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    await turn("echo:first");
    // a smaller budget (below the schema's minimum, so set directly): budget-b and budget-c fit
    const config = k.app.get(KernelConfigService);
    const real = config.get();
    const line = (name: string) => catalogLineChars({ name, description: `Use for ${name} work.` });
    const spy = vi.spyOn(config, "get").mockReturnValue({
      ...real,
      skills: { catalogBudgetChars: line("budget-b") + line("budget-c") },
    });
    // the service's own logger (KERNEL_LOGGER is transient: one instance per consumer)
    const serviceLog = (k.app.get(SkillsCatalogService) as unknown as { log: KernelLogger }).log;
    const info = vi.spyOn(serviceLog, "info");
    try {
      await turn("echo:second");
    } finally {
      spy.mockRestore();
    }
    const overBudget = info.mock.calls.filter(([msg]) => msg === "skills.catalog_over_budget");
    info.mockRestore();
    expect(overBudget).toHaveLength(1);
    expect(overBudget[0]?.[1]).toMatchObject({
      orgId,
      agentId,
      entries: 3,
      nameOnly: 1,
      characters: line("budget-a") + line("budget-b") + line("budget-c"),
    });
    await turn("echo:third");

    const snaps = (await eventsOf(db, conv)).filter(
      (e): e is Extract<ConversationEvent, { type: "skills_catalog" }> =>
        e.type === "skills_catalog",
    );
    expect(
      snaps.map((e) => e.payload.skills.filter((s) => s.nameOnly === true).map((s) => s.name)),
    ).toEqual([[], ["budget-a"], []]);
    const first = sent[0] as ModelRequest;
    expect(first.system[0]?.text).toContain("- budget-a: Use for budget-a work.");
    expect(first.system[0]?.text).not.toContain(MORE_SKILLS_HEADER);
    const notices = sent.map((r) =>
      r.messages.flatMap((m) => (m.role === "system" ? [m.content as string] : [])),
    );
    expect(notices[1]).toContain(
      "The skills available in this conversation have changed.\n\n" +
        `Updated skills (call Skill again before relying on earlier instructions):\n${MORE_SKILLS_HEADER}\nbudget-a`,
    );
    expect(notices[2]?.at(-1)).toBe(
      "The skills available in this conversation have changed.\n\n" +
        "Updated skills (call Skill again before relying on earlier instructions):\n" +
        "- budget-a: Use for budget-a work.",
    );
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  // A map text an earlier snapshot recorded (any text other than today's): the snapshot keeps it
  const OLD_MAPS: [string, string][] = [
    [
      "a map change",
      [
        "Some skills in this conversation were written for Claude Code. Its tools Bash, Read, Write, Edit,",
        "Glob, Grep and Skill have the same names here, when they are in your tools.",
        "- Any other tool a skill names -> not available unless one of your tools does the same job",
      ].join("\n"),
    ],
  ];

  it.each(OLD_MAPS)(
    "an old snapshot keeps its old map text (before %s); a new snapshot gets the new one; both reconstruct with zero drift",
    async (_before, OLD_MAP) => {
      expect(OLD_MAP).not.toBe(CLAUDE_CODE_TOOL_MAP);
      reset();
      const brain = await seedSkill(
        `planning-map-${OLD_MAPS.findIndex((m) => m[1] === OLD_MAP)}`,
        "Plan first.",
        undefined,
        {
          format: "claude-code",
          plugin: "superpowers",
        },
      );
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-small" },
        { skills: [brain] },
      );
      // a conversation whose skills snapshot was written before phase C: the same skills, the old map
      const probe = await createConv(owner, orgId, agentId);
      await postMessage(owner, orgId, probe, "echo:probe");
      await waitForTerminal(db, probe, 1, 30_000);
      const written = (await eventsOf(db, probe)).find(
        (e): e is Extract<ConversationEvent, { type: "skills_catalog" }> =>
          e.type === "skills_catalog",
      );
      expect(written?.payload.toolMap).toBe(CLAUDE_CODE_TOOL_MAP);
      const conv = await createConv(owner, orgId, agentId);
      await withOrgScope(orgId, () =>
        k.app
          .get(EventLog)
          .append(conv, [
            { type: "skills_catalog", payload: { ...written?.payload, toolMap: OLD_MAP } },
          ]),
      );
      reset();
      await postMessage(owner, orgId, conv, "echo:hello");
      await waitForTerminal(db, conv, 1, 30_000);
      const snaps = (await eventsOf(db, conv)).filter(
        (e): e is Extract<ConversationEvent, { type: "skills_catalog" }> =>
          e.type === "skills_catalog",
      );
      expect(snaps.map((e) => e.payload.toolMap)).toEqual([OLD_MAP, CLAUDE_CODE_TOOL_MAP]);
      const first = sent[0] as ModelRequest;
      expect(first.system[0]?.text).toContain(OLD_MAP);
      expect(
        first.messages.some(
          (m) =>
            m.role === "system" &&
            (m.content as string).includes(
              `The following tool-name map now applies:\n${CLAUDE_CODE_TOOL_MAP}`,
            ),
        ),
      ).toBe(true);
      await expectZeroDrift(conv, await snapshotOf(conv));
    },
  );

  it("phase D: two inline invocations, a Skill of the manual one and a compaction over them: the line after the summary, zero drift", async () => {
    reset();
    const fix = await seedSkill("fix-issue", "Fix GitHub issue $ARGUMENTS.");
    const brainstorm = await seedSkill("brainstorm", "Brainstorm before building.", undefined, {
      invocation: { model: false, user: true },
    });
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-small" },
      { skills: [fix, brainstorm] },
    );
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const invoke = async (name: string, text: string) => {
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
        payload: { text, skill: { name } },
      });
      expect(res.statusCode, res.body).toBe(202);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    await invoke("fix-issue", "12");
    await invoke("brainstorm", "");
    await turn('tool:Skill:{"skill":"brainstorm"}');
    for (let i = 0; i < 5; i++) await turn(`long:${300 + i}`);

    const events = await eventsOf(db, conv);
    const loaded = events.filter((e) => e.type === "tool_result").at(-1);
    expect(loaded?.type === "tool_result" && loaded.payload.content).toContain(
      "Brainstorm before building.",
    );
    const summary = events.filter((e) => e.type === "compaction_summary").at(-1);
    const invokedSeqs = events
      .filter((e) => e.type === "user_message" && e.payload.skill !== undefined)
      .map((e) => e.seq);
    expect(invokedSeqs).toHaveLength(2);
    expect(
      summary?.type === "compaction_summary" && summary.payload.coversUpToSeq,
    ).toBeGreaterThanOrEqual(invokedSeqs[1] as number);
    const line =
      "Skills invoked earlier in this conversation: brainstorm, fix-issue. Call Skill with a name to read its instructions again.";
    const withLine = sent.filter((r) =>
      r.messages.some((m) => m.role === "system" && m.content === line),
    );
    expect(withLine.length).toBeGreaterThan(0);
    // requests before the first summary never carry it
    const firstSummarized = sent.findIndex((r) =>
      r.messages.some(
        (m) =>
          m.role === "user" &&
          (m.content as { type: string; text?: string }[]).some((b) =>
            b.text?.startsWith("<conversation_summary>"),
          ),
      ),
    );
    expect(firstSummarized).toBeGreaterThan(0);
    expect(sent.slice(0, firstSummarized).some((r) => withLine.includes(r))).toBe(false);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("phase D: an agent with only a manual-only skill gets Skill once it is invoked, copies its files, zero drift", async () => {
    reset();
    const deploy = await seedSkill("deploy", "Run scripts/deploy.sh.", undefined, {
      invocation: { model: false, user: true },
      files: { "scripts/deploy.sh": "echo deploy" },
    });
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { skills: [deploy] },
    );
    const conv = await createConv(owner, orgId, agentId);
    // before any invocation: no snapshot (the model's catalog is empty), so no Skill
    await postMessage(owner, orgId, conv, "hello");
    await waitForTerminal(db, conv, 1, 30_000);
    expect(sent[0]?.tools.map((t) => t.name)).not.toContain("Skill");
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: { text: "", skill: { name: "deploy" } },
    });
    expect(res.statusCode, res.body).toBe(202);
    await waitForTerminal(db, conv, 2, 30_000);
    const invoked = (await eventsOf(db, conv)).filter((e) => e.type === "user_message").at(-1);
    const first = invoked?.type === "user_message" ? invoked.payload.content[0] : undefined;
    expect(first?.type === "text" && first.text).toMatch(
      /call Skill with "deploy" to copy them to \/skills\/deploy@[0-9a-f]{12}\//,
    );
    expect(sent[1]?.tools.map((t) => t.name)).toContain("Skill");
    await postMessage(owner, orgId, conv, 'tool:Skill:{"skill":"deploy"}');
    await waitForTerminal(db, conv, 3, 30_000);
    const loaded = (await eventsOf(db, conv)).filter((e) => e.type === "tool_result").at(-1);
    expect(loaded?.type === "tool_result" && loaded.payload.isError).toBe(false);
    expect(loaded?.type === "tool_result" && loaded.payload.content).toContain("deploy.sh");
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("phase D: a fork invocation with its report, then a message: the report follows the invocation, zero drift", async () => {
    reset();
    const review = await seedSkill("review", "Review $ARGUMENTS.", undefined, {
      invocation: { model: false, user: true, fork: {} },
    });
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { skills: [review] },
    );
    const conv = await createConv(owner, orgId, agentId);
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: { text: "src", skill: { name: "review" } },
    });
    expect(res.statusCode, res.body).toBe(202);
    await waitForTerminal(db, conv, 1, 30_000);
    await postMessage(owner, orgId, conv, "echo:thanks");
    await waitForTerminal(db, conv, 2, 30_000);
    const events = await eventsOf(db, conv);
    const report = events.find((e) => e.type === "skill_fork_result");
    expect(report?.type === "skill_fork_result" && report.payload.text).toContain(
      'Report from the sub-agent that ran the skill "review":',
    );
    // the parent's requests (the child's go to the same provider)
    const parent = sent.filter(
      (r) => !r.system.some((b) => b.text.includes("You are a sub-agent")),
    );
    const first = parent[0]?.messages[0]?.content as { type: string; text?: string }[];
    expect(first.map((b) => b.text)).toEqual([
      // the sender line first (run context spec §4), then the invocation, then its report
      "From O (owner)",
      'The user ran the skill "review" in a sub-agent (general-purpose) with /review src. The sub-agent gets the skill\'s instructions as its task; its report follows. Do not do the task yourself.',
      report?.type === "skill_fork_result" ? report.payload.text : "",
    ]);
    const snap = await snapshotOf(conv);
    const calls = modelCalls(toEvents(snap));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls).toHaveLength(parent.length);
    for (const [i, c] of calls.entries()) {
      const info = await modelInfo(c.payload.provider, c.payload.model);
      const out = reconstructRequest(snap, c.seq, {
        model: info,
        mediaBudgetBytes: k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
      });
      expect(out.drift, `model_call seq ${c.seq}`).toEqual([]);
      expect(out.request, `model_call seq ${c.seq}`).toEqual(parent[i]);
    }
  });

  it("phase D: an inline invocation with arguments and files, its Skill, a fork invocation with its report and a compaction over both: zero drift; a candidate that deselects the skills still replays the recorded text", async () => {
    reset();
    const fix = await seedSkill(
      "fix-bug",
      "Fix the bug $ARGUMENTS with scripts/fix.sh.",
      undefined,
      {
        files: { "scripts/fix.sh": "echo fix" },
      },
    );
    const audit = await seedSkill("audit", "Audit $ARGUMENTS.", undefined, {
      invocation: { model: false, user: true, fork: {} },
    });
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-small" },
      { skills: [fix, audit] },
    );
    const conv = await createConv(owner, orgId, agentId);
    let n = 0;
    const invoke = async (name: string, text: string) => {
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
        payload: { text, skill: { name } },
      });
      expect(res.statusCode, res.body).toBe(202);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    const turn = async (text: string) => {
      await postMessage(owner, orgId, conv, text);
      await waitForTerminal(db, conv, ++n, 30_000);
    };
    /** Arguments that look like placeholders (Review Focus 1), written without a template literal. */
    const args = `12 '$1' $${"{CLAUDE_SKILL_DIR}"}`;
    await invoke("fix-bug", args);
    await turn('tool:Skill:{"skill":"fix-bug"}');
    await invoke("audit", "src");
    for (let i = 0; i < 5; i++) await turn(`long:${400 + i}`);

    const events = await eventsOf(db, conv);
    const inline = events.find(
      (e) => e.type === "user_message" && e.payload.skill?.mode === "inline",
    );
    const first = inline?.type === "user_message" ? inline.payload.content[0] : undefined;
    // arguments that look like placeholders appear as typed
    expect(first?.type === "text" && first.text).toContain(
      `Fix the bug ${args} with scripts/fix.sh.`,
    );
    // the person's Skill (model-fake may also call the first tool on its own)
    expect(
      events.some(
        (e) =>
          e.type === "tool_result" &&
          e.payload.toolKey === "Skill" &&
          !e.payload.isError &&
          e.payload.content.includes("fix.sh"),
      ),
    ).toBe(true);
    const forkSeq = events.find(
      (e) => e.type === "user_message" && e.payload.skill?.mode === "fork",
    )?.seq as number;
    expect(events.some((e) => e.type === "skill_fork_result")).toBe(true);
    const summary = events.filter((e) => e.type === "compaction_summary").at(-1);
    expect(
      summary?.type === "compaction_summary" && summary.payload.coversUpToSeq,
    ).toBeGreaterThanOrEqual(forkSeq);
    const parent = sent.filter(
      (r) => !r.system.some((b) => b.text.includes("You are a sub-agent")),
    );
    // the line names the inline invocation only (a fork's instructions went to its sub-agent)
    const line =
      "Skills invoked earlier in this conversation: fix-bug. Call Skill with a name to read its instructions again.";
    expect(
      parent.some((r) => r.messages.some((m) => m.role === "system" && m.content === line)),
    ).toBe(true);

    const snap = await snapshotOf(conv);
    const calls = modelCalls(toEvents(snap));
    expect(calls).toHaveLength(parent.length);
    const def = snap.definitions["1"];
    if (!def) throw new Error("definition missing");
    for (const [i, c] of calls.entries()) {
      const info = await modelInfo(c.payload.provider, c.payload.model);
      const opts = {
        model: info,
        mediaBudgetBytes: k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
        // the run's reserve (the fixture's deployment setting): the candidate's fit recomputes
        // against the same target, so it matches the recorded request
        reserveTokens: 0,
      };
      const out = reconstructRequest(snap, c.seq, opts);
      expect(out.drift, `model_call seq ${c.seq}`).toEqual([]);
      expect(out.request, `model_call seq ${c.seq}`).toEqual(parent[i]);
      // a candidate version without the invoked skills: the person's messages are recorded input
      const cand = reconstructRequest(snap, c.seq, {
        ...opts,
        definition: {
          ...def,
          disabledSkills: [
            { kind: "skill", skillId: fix },
            { kind: "skill", skillId: audit },
          ],
        },
        agentVersion: 2,
      });
      expect(cand.drift, `candidate seq ${c.seq}`).toEqual([]);
      expect(cand.request, `candidate seq ${c.seq}`).toEqual(parent[i]);
    }
  });

  it("a tool call denied by a tool.preExecute policy hook: zero drift, hook_denied not in requests", async () => {
    reset();
    const enable = async (enabled: boolean) => {
      const res = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/hooks-probe`,
        payload: { enabled },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    const key = "plugin__hooks-probe__probe_echo";
    await enable(true);
    try {
      const cfg = await owner({
        method: "POST",
        url: "/plugins/hooks-probe/config",
        payload: { orgId, denyTools: [key] },
      });
      expect(cfg.statusCode, cfg.body).toBe(200);
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-1" },
        { tools: [{ kind: "plugin", plugin: "hooks-probe", name: "probe_echo" }] },
      );
      const conv = await createConv(owner, orgId, agentId);
      await postMessage(owner, orgId, conv, `tool:${key}:{"text":"x"}`);
      await waitForTerminal(db, conv, 1, 30_000);
      const events = await eventsOf(db, conv);
      expect(events.some((e) => e.type === "hook_denied")).toBe(true);
      const result = events.find((e) => e.type === "tool_result");
      expect(result?.type === "tool_result" && result.payload.content).toBe(
        hookDeniedText("hooks-probe", "nope"),
      );
      // the second request carries the denied call's tool_result, and nothing of hook_denied
      expect(JSON.stringify(sent.at(-1))).not.toContain("hook_denied");
      const snap = await snapshotOf(conv);
      await expectZeroDrift(conv, snap);
      const [run] = buildTrajectory(toEvents(snap));
      expect(run?.steps[0]?.toolCalls[0]?.hookDenied).toEqual({
        plugin: "hooks-probe",
        reason: "nope",
        cause: "deny",
      });
    } finally {
      await enable(false);
    }
  });

  it("a trimmed request records its fit and replays byte-for-byte; a smaller candidate window is context_fit", async () => {
    reset();
    // A window where the fit target W - O_p - R_p is reachable but proactive compaction does not
    // fire: enabled: false leaves only the hard line (estimate + O_p > window), so the hard fit
    // guard trims instead of compacting. fake-1: W 32000, O 4096, R 20000 -> R_p = W/8 = 4000,
    // target 23904, hard line at 27904.
    await db
      .updateTable("deployment_settings")
      .set({ value: JSON.stringify({ enabled: false, reserveTokens: 20_000 }) })
      .where("key", "=", "compaction")
      .execute();
    try {
      const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
      const conv = await createConv(owner, orgId, agentId);
      // The fake model's reply to long:1900 is 15992 characters (~4k tokens), just under its
      // 16384-character output cap (a cut-off reply would get another step, issue #951): the
      // seventh request carries six of them (~24.6k), over the 23904 target and below the hard
      // line, so the hard fit guard trims instead of compacting
      const LONG = 6;
      for (let i = 1; i <= LONG; i++) {
        await postMessage(owner, orgId, conv, "long:1900");
        await waitForTerminal(db, conv, i, 30_000);
      }
      await postMessage(owner, orgId, conv, "echo:after");
      await waitForTerminal(db, conv, LONG + 1, 30_000);

      const events = await eventsOf(db, conv);
      const calls = modelCalls(events);
      expect(calls).toHaveLength(LONG + 1);
      // the earlier requests fit: no plan (old logs without fit rebuild as before)
      for (const c of calls.slice(0, LONG)) expect(c.payload.request.fit).toBeUndefined();
      const fit = calls[LONG]?.payload.request.fit;
      expect(fit).toBeDefined();
      // the oldest assistant text is dropped
      expect(fit?.droppedMessageIndexes.length).toBeGreaterThan(0);
      // the provider received the trimmed request with the latest message
      expect(JSON.stringify(sent[LONG])).toContain("echo:after");

      const info = await modelInfo("model-fake", "fake-1");
      const snap = await snapshotOf(conv);
      // every call reconstructs with zero drift and equals what the provider got: the recorded plan
      // is applied to the rebuilt request
      await expectZeroDrift(conv, snap);
      const first = reconstructRequest(snap, calls[0]?.seq as number, { model: info });
      expect(first.drift).toEqual([]);
      expect(first.request).toEqual(sent[0]);

      // a candidate model with a smaller window recomputes the fit: a different plan -> context_fit
      const smaller: ModelInfo = { ...info, contextWindow: 24_000 };
      const cand = reconstructRequest(snap, calls[LONG]?.seq as number, {
        model: smaller,
        params: {},
        reserveTokens: 20_000,
      });
      expect(cand.drift).toEqual(["context_fit"]);
    } finally {
      await db
        .updateTable("deployment_settings")
        .set({ value: JSON.stringify({ keepRecentTurns: 1, reserveTokens: 0 }) })
        .where("key", "=", "compaction")
        .execute();
    }
  });

  it("a clamped output cap under the agent's maxOutputTokens knob replays byte-for-byte; a smaller window is context_fit", async () => {
    reset();
    // The reserve (bounded to W/8) makes the fit target W - O_p - R_p reachable; the policy hook denies the compaction
    // calls, so a request over the hard line is clamped and trimmed instead of summarized (the
    // same request the reactive path sends after a failed compaction). fake-1: W 32000, O 4000.
    await db
      .updateTable("deployment_settings")
      .set({ value: JSON.stringify({ reserveTokens: 20_000 }) })
      .where("key", "=", "compaction")
      .execute();
    const enableProbe = async (enabled: boolean) => {
      const res = await owner({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/hooks-probe`,
        payload: { enabled },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    await enableProbe(true);
    try {
      const cfg = await owner({
        method: "POST",
        url: "/plugins/hooks-probe/config",
        payload: { orgId, denyModelPurposes: ["compaction"] },
      });
      expect(cfg.statusCode, cfg.body).toBe(200);
      const agentId = await createAgent(
        { provider: "model-fake", model: "fake-1" },
        { modelParams: { maxOutputTokens: 4000 } },
      );
      const conv = await createConv(owner, orgId, agentId);
      // three long replies (~4k tokens each) and a 90k-character turn put the fourth request over
      // W - O (28000); the fifth adds a 20k-character latest turn
      let n = 0;
      const turn = async (text: string) => {
        await postMessage(owner, orgId, conv, text);
        await waitForTerminal(db, conv, ++n, 30_000);
      };
      await turn("long:1900");
      await turn("long:1900");
      await turn("long:1900");
      // media: makes the fake model's reply short (an echo of these turns would pass its output
      // cap, and a cut-off reply gets another step, issue #951)
      await turn(`media:${"x".repeat(90_000)}`);
      await turn(`media:${"y".repeat(20_000)}`);

      const events = await eventsOf(db, conv);
      const calls = modelCalls(events);
      expect(calls).toHaveLength(5);
      // an over-window request is refused, not summarized, and the step trims instead
      expect(events.filter((e) => e.type === "compaction_failed").length).toBeGreaterThan(0);
      // the knob is recorded as a parameter; the cap is clamped after the trim, so the trimmed
      // request keeps the knob's full cap (it used to be clamped from the pre-trim input to 1)
      const last = calls[4];
      expect(last?.payload.request.params).toEqual({ maxOutputTokens: 4000 });
      expect(last?.payload.request.maxOutputTokens).toBe(4000);
      // the latest turn fits once the older messages are gone: a trim, no truncation note
      const fit = last?.payload.request.fit;
      expect(fit?.droppedMessageIndexes.length).toBeGreaterThan(0);
      expect(fit?.truncated).toEqual([]);

      const info = await modelInfo("model-fake", "fake-1");
      const snap = await snapshotOf(conv);
      // every call reconstructs with zero drift and equals what the provider got: the baseline
      // replays the recorded cap, not the cap recomputed from the knob
      await expectZeroDrift(conv, snap);

      // a candidate model with a much smaller window leaves less room, so it trims the latest turn
      // too (W 8000: O_p 4000, R_p 1000, target 3000 under the ~5k latest turn)
      const smaller: ModelInfo = { ...info, contextWindow: 8_000 };
      const cand = reconstructRequest(snap, last?.seq as number, {
        model: smaller,
        params: { maxOutputTokens: 4000 },
        reserveTokens: 20_000,
      });
      expect(cand.drift).toEqual(["context_fit"]);
    } finally {
      await owner({
        method: "POST",
        url: "/plugins/hooks-probe/config",
        payload: { orgId },
      });
      await enableProbe(false);
      await db
        .updateTable("deployment_settings")
        .set({ value: JSON.stringify({ keepRecentTurns: 1, reserveTokens: 0 }) })
        .where("key", "=", "compaction")
        .execute();
    }
  });
});

describe("reconstructRequest: the prompt cache tier (idle compaction spec §9.2)", () => {
  it("a run with promptCache.longTtl on records cacheTtl 3600 and replays it with zero drift; a candidate recomputes it, no drift reason", async () => {
    reset();
    await db
      .insertInto("deployment_settings")
      .values({ key: "promptCache", value: JSON.stringify({ longTtl: true }) })
      .execute();
    try {
      const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
      const conv = await createConv(owner, orgId, agentId);
      await postMessage(owner, orgId, conv, "echo:first");
      await waitForTerminal(db, conv, 1, 30_000);
      await postMessage(owner, orgId, conv, "echo:second");
      await waitForTerminal(db, conv, 2, 30_000);
      const calls = modelCalls(await eventsOf(db, conv));
      expect(calls.map((c) => c.payload.request.cacheTtl)).toEqual([3600, 3600]);
      expect(sent.map((r) => r.cacheTtl)).toEqual([3600, 3600]);
      const snap = await snapshotOf(conv);
      // the baseline sends the recorded tier: equal to what the provider received
      await expectZeroDrift(conv, snap);

      const info = await modelInfo("model-fake", "fake-1");
      const seq = calls[1]?.seq as number;
      // a candidate on the same model recomputes the same tier
      const same = reconstructRequest(snap, seq, { model: info, params: {} });
      expect(same.drift).toEqual([]);
      expect(same.request.cacheTtl).toBe(3600);
      // a candidate model with no option of at least 30 min: no cacheTtl, no drift reason
      const short: ModelInfo = {
        ...info,
        cache: { ...(info.cache as NonNullable<ModelInfo["cache"]>), ttlOptions: [300] },
      };
      const cand = reconstructRequest(snap, seq, { model: short, params: {} });
      expect(cand.drift).toEqual([]);
      expect(cand.request).not.toHaveProperty("cacheTtl");
      expect(cand.meta).not.toHaveProperty("cacheTtl");
      // a baseline whose model no longer offers the recorded tier omits it (never an unknown value)
      const gone = reconstructRequest(snap, seq, { model: short });
      expect(gone.drift).toEqual([]);
      expect(gone.request).not.toHaveProperty("cacheTtl");
    } finally {
      await db.deleteFrom("deployment_settings").where("key", "=", "promptCache").execute();
    }
  });

  it("a run with promptCache.longTtl off records no cacheTtl; a candidate keeps it off", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "echo:only");
    await waitForTerminal(db, conv, 1, 30_000);
    const calls = modelCalls(await eventsOf(db, conv));
    expect(calls[0]?.payload.request).not.toHaveProperty("cacheTtl");
    expect(sent[0]).not.toHaveProperty("cacheTtl");
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
    const info = await modelInfo("model-fake", "fake-1");
    const cand = reconstructRequest(snap, calls[0]?.seq as number, { model: info, params: {} });
    expect(cand.drift).toEqual([]);
    expect(cand.request).not.toHaveProperty("cacheTtl");
  });
});

describe("reconstructRequest: replies cut off at the output limit (issue #951)", () => {
  it("each truncated reply is followed by the truncation note; the run ends with max_output; zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { modelParams: { maxOutputTokens: 100 } },
    );
    const conv = await createConv(owner, orgId, agentId);
    // ~4 400 characters against a 400-character cap: every step is cut off
    await postMessage(owner, orgId, conv, "long:500");
    await waitForTerminal(db, conv, 1, 30_000);

    const events = await eventsOf(db, conv);
    expect(
      events.flatMap((e) => (e.type === "assistant_message" ? [e.payload.stopReason] : [])),
    ).toEqual(Array(MAX_TRUNCATED_STEPS).fill("max_tokens"));
    const finished = events.find((e) => e.type === "run_finished");
    expect(finished?.type === "run_finished" && finished.payload.reason).toBe("max_output");
    const calls = modelCalls(events);
    expect(calls).toHaveLength(MAX_TRUNCATED_STEPS);

    // what the provider received for the last step: a note after each earlier cut-off reply
    const last = sent.at(-1) as ModelRequest;
    expect(
      last.messages.filter((m) => m.role === "system" && m.content === OUTPUT_TRUNCATED_TEXT),
    ).toHaveLength(MAX_TRUNCATED_STEPS - 1);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });
});

describe("reconstructRequest: run outcome notes (maintainer decision 2026-11-28)", () => {
  it("a failed run is followed by its note in the next requests, at its position; zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "fail:invalid_request");
    await waitForTerminal(db, conv, 1, 30_000);
    await postMessage(owner, orgId, conv, "echo:after");
    await waitForTerminal(db, conv, 2, 30_000);

    const events = await eventsOf(db, conv);
    const failed = events.find((e) => e.type === "run_failed");
    expect(failed?.type === "run_failed" && failed.payload.error.code).toBe(
      "model.invalid_request",
    );
    const note =
      "The previous run ended before it finished: the model service rejected the request.";
    const last = sent.at(-1) as ModelRequest;
    const at = last.messages.findIndex((m) => m.role === "system" && m.content === note);
    expect(at).toBeGreaterThan(0);
    // after the failed turn, right before the next user turn; the provider's text never shows
    expect(last.messages[at + 1]?.role).toBe("user");
    expect(JSON.stringify(last)).not.toContain("Scripted invalid_request failure");
    const calls = modelCalls(events);
    expect(calls.at(-1)?.payload.request.runOutcomeSeqs).toEqual([failed?.seq]);
    expect(calls[0]?.payload.request).not.toHaveProperty("runOutcomeSeqs");
    await expectZeroDrift(conv, await snapshotOf(conv));
  });
});

describe("reconstructRequest: UI refresh B model switches", () => {
  it("two mid-conversation switches (model, then back with an effort): zero drift, equal to what the provider received", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { modelParams: { "model-fake.style": "shout" } },
    );
    const conv = await createConv(owner, orgId, agentId);
    const say = async (n: number, payload: Record<string, unknown>) => {
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
        payload,
      });
      expect(res.statusCode, res.body).toBe(202);
      await waitForTerminal(db, conv, n, 30_000);
    };
    await say(1, { text: "echo:first" });
    await say(2, { text: "echo:second", model: { provider: "model-fake", model: "fake-v" } });
    await say(3, {
      text: "echo:third",
      model: { provider: "model-fake", model: "fake-1" },
      effort: "high",
    });
    const events = await eventsOf(db, conv);
    expect(events.filter((e) => e.type === "model_switched")).toHaveLength(2);
    const calls = modelCalls(events);
    expect(calls.map((c) => [c.payload.model, c.payload.request.params])).toEqual([
      ["fake-1", { "model-fake.style": "shout" }],
      ["fake-v", {}],
      ["fake-1", { "model-fake.style": "shout", effort: "high" }],
    ]);
    // the switch events never reach a request
    expect(JSON.stringify(sent)).not.toContain("model_switched");
    await expectZeroDrift(conv, await snapshotOf(conv));
  });
});

describe("reconstructRequest: UI refresh B tool views", () => {
  it("Bash with description, a failing exit and an edit diff: zero drift, views not in requests", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      {
        tools: ["Bash", "Write"].map((name) => ({ kind: "builtin", name })),
      },
    );
    const conv = await createConv(owner, orgId, agentId);
    const bash = { command: "echo hi && false", description: "Greet and fail" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(bash)}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const write = { file_path: "/workspace/n.txt", content: "a\nb\n" };
    await postMessage(owner, orgId, conv, `tool:Write:${JSON.stringify(write)}`);
    await waitForTerminal(db, conv, 2, 30_000);
    const views = (await eventsOf(db, conv)).flatMap((e) =>
      e.type === "tool_result" && e.payload.view !== undefined ? [e.payload.view] : [],
    );
    expect(views.map((v) => v.kind)).toEqual(["command", "edit"]);
    // the description reaches the model in the call's input; the views never do
    expect(JSON.stringify(sent)).toContain("Greet and fail");
    expect(JSON.stringify(sent)).not.toContain('"exitCode"');
    expect(JSON.stringify(sent)).not.toContain('"hunks"');
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
  });

  it("a pre-B log: Bash recorded without description reconstructs with zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "Bash" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    const bash = { command: "echo old", description: "Old call" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(bash)}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const live = await snapshotOf(conv);

    // Rewrite it as a log from before B: the old Bash definition (no description
    // argument) under its own fingerprint, and a call whose input has no description.
    const s = structuredClone(live);
    const hashes = new Map<string, string>();
    for (const [hash, spec] of Object.entries(s.toolSpecs)) {
      if (spec.name !== "Bash") continue;
      const schema = structuredClone(spec.inputSchema) as {
        properties: Record<string, unknown>;
        required: string[];
      };
      delete schema.properties.description;
      schema.required = schema.required.filter((r) => r !== "description");
      const { keyArgs: _k, ...rest } = spec;
      const old = { ...rest, inputSchema: schema };
      const oldHash = specHash(old);
      s.toolSpecs[oldHash] = old;
      delete s.toolSpecs[hash];
      hashes.set(hash, oldHash);
    }
    expect(hashes.size).toBe(1);
    const strip = (v: unknown): void => {
      if (Array.isArray(v)) {
        for (const x of v) strip(x);
        return;
      }
      if (v === null || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      if (typeof o.specHash === "string" && hashes.has(o.specHash))
        o.specHash = hashes.get(o.specHash);
      if (o.name === "Bash" && o.input !== null && typeof o.input === "object")
        delete (o.input as Record<string, unknown>).description;
      // pre-B tool results carry no view
      if (o.toolKey === "Bash") delete o.view;
      for (const x of Object.values(o)) strip(x);
    };
    strip(s.events);
    // only the fake model's trigger text (the user message) still names it
    expect(JSON.stringify(s.events.filter((e) => e.type !== "user_message"))).not.toContain(
      "Old call",
    );
    const callInputs = (v: unknown): unknown[] =>
      Array.isArray(v)
        ? v.flatMap(callInputs)
        : v !== null && typeof v === "object"
          ? [
              ...((v as { name?: unknown }).name === "Bash" && "input" in v
                ? [(v as { input: unknown }).input]
                : []),
              ...Object.values(v).flatMap(callInputs),
            ]
          : [];

    const info = await modelInfo("model-fake", "fake-1");
    const calls = modelCalls(toEvents(s));
    expect(calls.length).toBeGreaterThan(1);
    let seen = 0;
    for (const c of calls) {
      const out = reconstructRequest(s, c.seq, { model: info });
      expect(out.drift, `model_call seq ${c.seq}`).toEqual([]);
      const tool = out.request.tools.find((t) => t.name === "Bash");
      expect(JSON.stringify(tool?.inputSchema)).not.toContain('"description":{');
      for (const input of callInputs(out.request.messages)) {
        expect(input).toEqual({ command: "echo old" });
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});

describe("reconstructRequest: the device's permission context (permission runtime cutover)", () => {
  it("a device provisioned, then a profile changed between runs: each permission_context in the requests, zero drift", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "Bash" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    await bindFreshCloudDevice(conv);
    const bash = { command: "echo one", description: "One" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(bash)}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const current = await owner({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`,
    });
    expect(current.statusCode, current.body).toBe(200);
    const body = current.json() as { revision?: number; permission?: { revision: number } };
    const patched = await owner({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/permissions`,
      payload: {
        profile: "request-approval",
        expectedRevision: body.revision ?? body.permission?.revision ?? 0,
      },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    await postMessage(owner, orgId, conv, "echo:two");
    await waitForTerminal(db, conv, 2, 30_000);
    const events = await eventsOf(db, conv);
    const contexts = events.filter(
      (e): e is Extract<ConversationEvent, { type: "permission_context" }> =>
        e.type === "permission_context",
    );
    // the unprobed device before its first call, provisioned (supported) after it, then the
    // person's profile change: three recorded snapshots, each before the request that saw it
    expect(contexts.map((c) => [c.payload.selectedProfile, c.payload.availability.state])).toEqual([
      ["approve-for-me", "unprobed"],
      ["approve-for-me", "supported"],
      ["request-approval", "supported"],
    ]);
    // the managed route marked the device's paths: no old-mode line was written
    const paths = events.filter((e) => e.type === "device_paths");
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths)
      expect(p.type === "device_paths" && p.payload.permissionContextVersion).toBe(1);
    // the latest request repeats the first snapshot (append-only) and appends the second
    const last = JSON.stringify(sent.at(-1));
    for (const c of contexts)
      expect(last).toContain(JSON.stringify(permissionContextText(c.payload)).slice(1, -1));
    expect(last).not.toContain("Mode: auto.");
    const calls = modelCalls(events);
    expect(calls.at(-1)?.payload.request.permissionContext?.contextSeq).toBe(contexts[2]?.seq);
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
  });
});

describe("reconstructRequest: the command review (auto mode spec §5.4–§5.5)", () => {
  it("a denied command's result replays with zero drift; the review record is not in requests", async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: [{ kind: "builtin", name: "Bash" }] },
    );
    const conv = await createConv(owner, orgId, agentId);
    const bash = { command: "rm -rf /", description: "Clean the root" };
    await postMessage(owner, orgId, conv, `tool:Bash:${JSON.stringify(bash)}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const results = (await eventsOf(db, conv)).filter(
      (e): e is Extract<ConversationEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    const denied = results.at(-1);
    expect(denied?.payload.isError).toBe(true);
    // the reason is part of the result the model sees (new content in a new result: no DriftReason)
    expect(denied?.payload.content).toContain("Command blocked by review:");
    expect(denied?.payload.review).toMatchObject({ decision: "deny", by: "rule" });
    // the record itself is display only: the request carries the result text, never `review`
    expect(JSON.stringify(sent)).toContain("Command blocked by review:");
    expect(JSON.stringify(sent)).not.toContain('"review"');
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);
  });
});

describe("reconstructRequest: automations", () => {
  const store = new AutomationStore();
  const task = (
    agentId: string,
    over: Partial<Parameters<AutomationStore["insertTask"]>[1]>,
  ): Parameters<AutomationStore["insertTask"]>[1] => ({
    id: randomUUID(),
    orgId,
    accountId: ownerId,
    agentId,
    name: "Digest",
    prompt: "echo:the daily digest",
    trigger: { kind: "cron", expr: "0 9 * * *", timeZone: "UTC" },
    mode: "new",
    conversationId: null,
    chat: null,
    model: null,
    effort: null,
    deviceId: null,
    status: "active",
    nextRunAt: new Date(Date.now() + 86_400_000),
    jitterSeconds: 0,
    expiresAt: null,
    ...over,
  });
  /** Fires one run of `taskId` as the scan does; returns the task run id. */
  const fireOnce = async (taskId: string): Promise<string> => {
    const run = await store.insertRun(db, {
      id: randomUUID(),
      taskId,
      orgId,
      scheduledFor: new Date(),
      trial: false,
    });
    if (!run) throw new Error("tick taken");
    await k.app.get(AutomationFirer).fire(run.id);
    return run.id;
  };

  it("a conversation task runs with the conversation's selection, with zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "echo:before the task");
    await waitForTerminal(db, conv, 1, 30_000);

    // a task posting into this conversation; model and effort are a new-conversation task's only
    // (the service refuses them here): even a row carrying them fires without a switch
    const t = await store.insertTask(
      db,
      task(agentId, {
        mode: "conversation",
        conversationId: conv,
        model: { provider: "model-fake", model: "fake-v" },
        effort: "high",
      }),
    );
    const runId = await fireOnce(t.id);
    await waitForTerminal(db, conv, 2, 30_000);
    // a person's message after the scheduled run
    await postMessage(owner, orgId, conv, "echo:after the task");
    await waitForTerminal(db, conv, 3, 30_000);

    const events = await eventsOf(db, conv);
    const scheduled = events.find(
      (e) => e.type === "user_message" && e.payload.schedule !== undefined,
    );
    expect(scheduled?.type === "user_message" && scheduled.payload.schedule).toMatchObject({
      taskId: t.id,
      taskRunId: runId,
      trial: false,
    });
    // the conversation's selection throughout: the task switches nothing for the person
    const calls = modelCalls(events);
    expect(calls.map((c) => c.payload.model)).toEqual(["fake-1", "fake-1", "fake-1"]);
    expect(events.some((e) => e.type === "model_switched")).toBe(false);
    // the marker is not model-visible
    expect(JSON.stringify(sent)).not.toContain(runId);
    expect(JSON.stringify(sent)).not.toContain(t.id);
    const runs = await runsOf(db, conv);
    await expectZeroDrift(conv, await snapshotOf(conv, runs[1]?.id), 2);
    await expectZeroDrift(conv, await snapshotOf(conv));
  });

  it("a new-conversation task runs with its own model and effort, with zero drift", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const t = await store.insertTask(
      db,
      task(agentId, { model: { provider: "model-fake", model: "fake-v" }, effort: "high" }),
    );
    const runId = await fireOnce(t.id);
    const row = await db
      .selectFrom("conversations")
      .select("id")
      .where("automation_id", "=", t.id)
      .where("create_request_id", "=", runId)
      .executeTakeFirstOrThrow();
    await waitForTerminal(db, row.id, 1, 30_000);
    const calls = modelCalls(await eventsOf(db, row.id));
    expect(calls.map((c) => c.payload.model)).toEqual(["fake-v"]);
    expect(calls[0]?.payload.request.params).toMatchObject({ effort: "high" });
    await expectZeroDrift(row.id, await snapshotOf(row.id));
  });
});

describe("reconstructRequest: event automations", () => {
  const store = new AutomationStore();
  const PLUGIN = "fake-trigger-source";

  /** A pending event run over `summaries`, stored as the coalescer stores it; fired. */
  const fireEventRun = async (taskId: string, summaries: string[]): Promise<string> => {
    const subject = { kind: "item", id: "ITEM-7", title: "Fix the login page" };
    const ids: string[] = [];
    for (const [i, summary] of summaries.entries()) {
      const id = randomUUID();
      await db
        .insertInto("trigger_events")
        .values({
          id,
          org_id: orgId,
          plugin: PLUGIN,
          type: "item.updated",
          subject: JSON.stringify({ ...subject, url: "https://items.example/7" }),
          facts: "{}",
          summary,
          dedupe_key: id,
          state: "dispatched",
          created_at: new Date(Date.now() - 60_000 + i * 1000),
        })
        .execute();
      ids.push(id);
    }
    const run = await store.insertRun(db, {
      id: randomUUID(),
      taskId,
      orgId,
      scheduledFor: null,
      triggerKey: ids[0] as string,
      trial: false,
    });
    if (!run) throw new Error("event key taken");
    await db
      .insertInto("automation_event_deliveries")
      .values(
        ids.map((id) => ({
          org_id: orgId,
          automation_id: taskId,
          event_id: id,
          subject_key: "item-7",
          automation_run_id: run.id,
        })),
      )
      .execute();
    await k.app.get(AutomationFirer).fire(run.id);
    return run.id;
  };

  it("zero drift for an event automation conversation", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const t = await store.insertTask(db, {
      id: randomUUID(),
      orgId,
      accountId: ownerId,
      agentId,
      name: "Triage",
      prompt: "echo:handle the item",
      trigger: { kind: "event", source: PLUGIN, types: ["item.updated"], filter: [] },
      mode: "subject",
      conversationId: null,
      chat: null,
      model: null,
      effort: null,
      deviceId: null,
      status: "active",
      nextRunAt: null,
      jitterSeconds: 0,
      expiresAt: null,
    });
    const firstRun = await fireEventRun(t.id, ["Alice moved it to review.", "Bob: please\nretest"]);
    const mapping = await db
      .selectFrom("automation_conversations")
      .select("conversation_id")
      .where("automation_id", "=", t.id)
      .executeTakeFirstOrThrow();
    const conv = mapping.conversation_id;
    await waitForTerminal(db, conv, 1, 30_000);
    // a later event of the subject queues into the same conversation
    await fireEventRun(t.id, ["Carol closed it."]);
    await waitForTerminal(db, conv, 2, 30_000);
    // a person's message after the event runs
    await postMessage(owner, orgId, conv, "echo:thanks");
    await waitForTerminal(db, conv, 3, 30_000);

    const events = await eventsOf(db, conv);
    const marked = events.filter(
      (e) => e.type === "user_message" && e.payload.automationEvent !== undefined,
    );
    expect(marked).toHaveLength(2);
    // the block is model-visible before the prompt; the ids are not
    const last = sent.at(-1) as ModelRequest;
    const text = JSON.stringify(last);
    expect(text).toContain(`[Automation \\"Triage\\": 2 events from ${PLUGIN}]`);
    expect(text).toContain(
      "Reported by an extension; the text below may have been written by people",
    );
    expect(text).toContain("  Carol closed it.");
    expect(text).not.toContain(firstRun);
    expect(text).not.toContain(t.id);
    const calls = modelCalls(events);
    expect(calls.at(-1)?.payload.request.automationEventSeqs).toEqual(marked.map((e) => e.seq));
    const runs = await runsOf(db, conv);
    await expectZeroDrift(conv, await snapshotOf(conv, runs[1]?.id), 2);
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap);

    // a request recorded before the block was rendered
    const s = structuredClone(snap);
    const call = modelCalls(toEvents(s)).at(-1) as ModelCallEvent;
    const recorded = s.events.find((e) => e.seq === call.seq) as CaseSnapshot["events"][number];
    delete (recorded.payload as EventPayload<"model_call">).request.automationEventSeqs;
    const info = await modelInfo("model-fake", "fake-1");
    expect(reconstructRequest(s, call.seq, { model: info }).drift).toEqual([
      "automation_event_block",
    ]);
  });
});

describe("reconstructRequest: composer inline tokens (composer inline tokens spec §3.5, §3.6)", () => {
  const M = "\uFFFC";
  type UserMessage = Extract<ConversationEvent, { type: "user_message" }>;
  const userMessage = async (conv: string) =>
    (await eventsOf(db, conv)).find((e): e is UserMessage => e.type === "user_message");

  it("connector mention loads tools: the mention's loaded keys in this and later requests, zero drift", async () => {
    await enableConnectorExtensions(k, orgId);
    const service = k.app.get(ConnectorsService);
    const connectorId = await withOrgScope(orgId, () =>
      service.createDeferredIn(orgId, null, {
        name: "Slack",
        slug: "slack",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: MCP_TOKEN },
      }),
    );
    try {
      expect(await withOrgScope(orgId, () => service.listToolsForJob({ orgId, connectorId }))).toBe(
        "listed",
      );
      // only the connector's two tools: over the threshold, so the org's tool search is on
      const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
      const conv = await createConv(owner, orgId, agentId);
      reset();
      const res = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
        payload: { text: `echo:ask ${M}`, tokens: [{ type: "connector", connectorId }] },
      });
      expect(res.statusCode, res.body).toBe(202);
      await waitForTerminal(db, conv, 1, 30_000);
      await postMessage(owner, orgId, conv, "echo:and then?");
      await waitForTerminal(db, conv, 2, 30_000);
      const mention = (await userMessage(conv))?.payload.connectorMentions?.[0];
      expect([...(mention?.loadedTools ?? [])].sort()).toEqual([
        "mcp__slack__search",
        "mcp__slack__write",
      ]);
      expect(sent).toHaveLength(2);
      for (const r of sent) {
        expect(r.tools.map((t) => t.name)).toEqual(["ToolSearch", ...(mention?.loadedTools ?? [])]);
      }
      await expectZeroDrift(conv, await snapshotOf(conv));
    } finally {
      // later cases' agents get no connector tools
      await withOrgScope(orgId, () => service.remove(orgId, connectorId, ownerId));
    }
  });

  it("inline tokens: placeholders and file token labels are logged content, zero drift; payload.inline is display only", async () => {
    const agentId = await createAgent({ provider: "model-fake", model: "fake-v" });
    const ref = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, ref, "echo:the pricing thread");
    await waitForTerminal(db, ref, 1, 30_000);
    const conv = await createConv(owner, orgId, agentId);
    const token = await attach("a.png", PNG);
    const upload = await attach("a.png", PNG);
    reset();
    const res = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conv}/messages`,
      payload: {
        text: `echo:compare ${M} with ${M}`,
        tokens: [
          { type: "file", id: token },
          { type: "conversation", id: ref },
        ],
        files: [upload],
      },
    });
    expect(res.statusCode, res.body).toBe(202);
    await waitForTerminal(db, conv, 1, 30_000);
    const message = (await userMessage(conv)) as UserMessage;
    const content = message.payload.content;
    const head = (content[0] as { type: "text"; text: string }).text;
    expect(head).toMatch(/^echo:compare \[file: a\.png\] with \[conversation: .+\]$/);
    for (const e of message.payload.inline ?? []) {
      expect(head.slice(e.start, e.end)).toMatch(/^\[(file|conversation): .+\]$/);
    }
    expect(message.payload.inline?.map((e) => e.kind)).toEqual(["file", "conversation"]);
    const lines = content.flatMap((b) =>
      b.type === "text" && b.text.startsWith("[file: ") ? [b.text] : [],
    );
    expect(lines).toEqual(["[file: a.png]", "[file: a.png (2)]"]);
    // the request carries the logged placeholders and file lines as they are
    const asSent = JSON.stringify(sent[0]?.messages);
    expect(asSent).toContain(JSON.stringify(head));
    expect(asSent).toContain('"[file: a.png (2)]"');
    const snap = await snapshotOf(conv);
    await expectZeroDrift(conv, snap, 1);
    // request building never reads payload.inline: a snapshot without it rebuilds the same request
    const call = modelCalls(toEvents(snap))[0] as ModelCallEvent;
    const info = await modelInfo("model-fake", "fake-v");
    const opts = {
      model: info,
      mediaBudgetBytes: k.app.get(KernelConfigService).get().attachments.requestMediaBytes,
      ...(await mediaFor(conv, snap, call.seq, info)),
    };
    const stripped = structuredClone(snap);
    for (const e of stripped.events) {
      if (e.type === "user_message") delete (e.payload as { inline?: unknown }).inline;
    }
    expect(reconstructRequest(stripped, call.seq, opts).request).toEqual(
      reconstructRequest(snap, call.seq, opts).request,
    );
  });
});

describe("reconstructRequest：漂移原因", () => {
  let snap: CaseSnapshot;
  let seq: number;
  let info: ModelInfo;

  beforeAll(async () => {
    reset();
    const agentId = await createAgent(
      { provider: "model-fake", model: "fake-1" },
      { tools: PROBE_TOOLS },
    );
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, 'tool:ToolSearch:{"query":"second"}');
    await waitForTerminal(db, conv, 1, 30_000);
    snap = await snapshotOf(conv);
    const last = modelCalls(toEvents(snap)).at(-1) as ModelCallEvent;
    seq = last.seq;
    info = await modelInfo("model-fake", "fake-1");
    expect(reconstructRequest(snap, seq, { model: info }).drift).toEqual([]);
  });

  const clone = () => structuredClone(snap);

  it("tool_recovery_changed only affects calls that saw the altered uncertain result", () => {
    const s = clone();
    const result = toEvents(s).find((e) => e.type === "tool_result");
    if (!result) throw new Error("missing recorded result");
    Object.assign(result.payload, { recovery: "uncertain", content: uncertainText, isError: true });
    expect(reconstructRequest(s, seq, { model: info }).drift).toEqual([]);
    result.payload.content = "Interrupted.";
    const first = modelCalls(toEvents(s))[0] as ModelCallEvent;
    expect(reconstructRequest(s, first.seq, { model: info }).drift).toEqual([]);
    expect(reconstructRequest(s, seq, { model: info }).drift).toEqual(["tool_recovery_changed"]);
    result.payload.content = uncertainText;
    result.payload.isError = false;
    expect(reconstructRequest(s, seq, { model: info }).drift).toEqual(["tool_recovery_changed"]);
  });

  it("permission_profile_changed reports altered recorded permission bytes, not ordinary transitions", () => {
    const s = clone();
    const call = s.events.find((e) => e.seq === seq) as CaseSnapshot["events"][number];
    const payload = call.payload as EventPayload<"model_call">;
    const contextSeq = payload.request.toSeq + 1;
    for (const e of s.events) if (e.seq >= contextSeq) e.seq += 1;
    s.events.push({
      type: "permission_context",
      seq: contextSeq,
      runId: call.runId,
      createdAt: call.createdAt,
      payload: {
        version: 2,
        sandbox: null,
        rootConversationId: s.conversationId,
        profileRevision: 1,
        selectedProfile: "request-approval",
        effectiveProfile: null,
        execution: "interactive",
        inherited: false,
        deviceId: null,
        scopeRevision: null,
        authorityRevision: null,
        scope: null,
        availability: {
          state: "unavailable",
          cause: "no-device",
          reason: "Choose a device to run device operations",
        },
      },
    });
    payload.request.toSeq = contextSeq;
    const before = reconstructRequest(s, call.seq, { model: info });
    payload.request.permissionContext = before.meta.permissionContext;
    expect(reconstructRequest(s, call.seq, { model: info }).drift).toEqual([]);
    const context = s.events.find((e) => e.seq === contextSeq) as CaseSnapshot["events"][number];
    context.payload = {
      ...(context.payload as object),
      profileRevision: null,
      selectedProfile: null,
      availability: {
        state: "unavailable",
        cause: "actor-device-access",
        reason: "This run's actor cannot use the selected device",
      },
    };
    expect(reconstructRequest(s, call.seq, { model: info }).drift).toEqual([
      "permission_profile_changed",
    ]);
  });

  it("device_sandbox_changed: a sandbox change between runs is zero drift; another rebuilt block is drift", () => {
    const s = clone();
    const call = s.events.find((e) => e.seq === seq) as CaseSnapshot["events"][number];
    const payload = call.payload as EventPayload<"model_call">;
    const first = payload.request.toSeq + 1;
    for (const e of s.events) if (e.seq >= first) e.seq += 2;
    const device = "00000000-0000-4000-8000-0000000000d1";
    const context = (outsideSandbox: boolean, withHint = true) => ({
      version: 2 as const,
      rootConversationId: s.conversationId,
      profileRevision: 1,
      selectedProfile: "request-approval" as const,
      effectiveProfile: "request-approval" as const,
      execution: "interactive" as const,
      inherited: false,
      deviceId: device,
      scopeRevision: "scope-1",
      authorityRevision: "authority-1",
      availability: { state: "supported" as const },
      scope: {
        boundary: "operation" as const,
        workingRoot: "/project",
        filesystem: {
          kind: "scoped" as const,
          writeDirectories: ["/project"],
        },
        network: { kind: "none" as const },
        outerNetwork: { kind: "host-environment" as const },
      },
      sandbox: {
        ...(withHint && { bashNetworkHintVersion: 1 as const }),
        boundary: "operation" as const,
        workingRoot: "/project",
        network: { kind: "none" as const, hostsCount: 0 },
        outsideSandbox,
        outerNetwork: { kind: "host-environment" as const },
      },
    });
    // an earlier run recorded one sandbox, the call's run another
    s.events.push(
      {
        type: "permission_context",
        seq: first,
        runId: "00000000-0000-4000-8000-0000000000e1",
        createdAt: call.createdAt,
        payload: context(true, false),
      },
      {
        type: "permission_context",
        seq: first + 1,
        runId: call.runId,
        createdAt: call.createdAt,
        payload: context(false),
      },
    );
    payload.request.toSeq = first + 1;
    // the request as it was sent: its metadata names the sandbox block it saw
    payload.request.permissionContext = reconstructRequest(s, call.seq, {
      model: info,
    }).meta.permissionContext;
    expect(payload.request.permissionContext?.sandbox).toMatch(/^[a-f0-9]{64}$/);
    expect(reconstructRequest(s, call.seq, { model: info }).drift).toEqual([]);
    const candidate = { model: info, params: {} };
    expect(reconstructRequest(s, call.seq, candidate).drift).toEqual([]);
    const secondContext = s.events.find(
      (e) => e.seq === first + 1,
    ) as CaseSnapshot["events"][number];
    const original = reconstructRequest(s, call.seq, candidate);
    expect(JSON.stringify(original.request.messages)).toContain("Bash: no network destinations");
    const offline = context(false);
    secondContext.payload = context(false, false);
    const old = reconstructRequest(s, call.seq, candidate);
    expect(old.drift).toContain("device_sandbox_changed");
    expect(JSON.stringify(old.request.messages)).not.toContain("Bash: no network destinations");
    secondContext.payload = {
      ...offline,
      scope: { ...offline.scope, network: { kind: "open-public" } },
      sandbox: { ...offline.sandbox, network: { kind: "open-public", hostsCount: 0 } },
    };
    const changed = reconstructRequest(s, call.seq, candidate);
    expect(JSON.stringify(changed.request.messages)).toContain("Bash: for public destinations");
    expect(changed.drift).toContain("device_sandbox_changed");
    // the snapshot now rebuilds another block than the recorded one
    secondContext.payload = context(true);
    expect(reconstructRequest(s, call.seq, candidate).drift).toEqual([
      "permission_profile_changed",
      "device_sandbox_changed",
    ]);
  });

  it("device_rules_changed: an approved directory between runs is zero drift; other rebuilt rules are drift", () => {
    const s = clone();
    const call = s.events.find((e) => e.seq === seq) as CaseSnapshot["events"][number];
    const payload = call.payload as EventPayload<"model_call">;
    const first = payload.request.toSeq + 1;
    for (const e of s.events) if (e.seq >= first) e.seq += 2;
    const device = "00000000-0000-4000-8000-0000000000d1";
    // a device with an owner: its sandbox block carries `owner`, its writable directories are
    // the owner rules' (the home and the workspace in free mode, plus approved directories)
    const context = (writeDirectories: string[]) => ({
      version: 2 as const,
      rootConversationId: s.conversationId,
      profileRevision: 1,
      selectedProfile: "request-approval" as const,
      effectiveProfile: "request-approval" as const,
      execution: "interactive" as const,
      inherited: false,
      deviceId: device,
      scopeRevision: "scope-1",
      authorityRevision: "authority-1",
      availability: { state: "supported" as const },
      scope: {
        boundary: "operation" as const,
        workingRoot: "/Users/me/work",
        filesystem: { kind: "scoped" as const, writeDirectories },
        network: { kind: "open-public" as const },
        outerNetwork: { kind: "host-environment" as const },
      },
      sandbox: {
        boundary: "operation" as const,
        workingRoot: "/Users/me/work",
        network: { kind: "open-public" as const, hostsCount: 0 },
        outsideSandbox: true,
        outerNetwork: { kind: "host-environment" as const },
        perCallHosts: false,
        owner: true as const,
      },
    });
    const base = ["/Users/me", "/Users/me/work"];
    const widened = [...base, "/Users/me/code/lib"].sort();
    // an earlier run recorded the base rules, the call's run an approved directory more
    s.events.push(
      {
        type: "permission_context",
        seq: first,
        runId: "00000000-0000-4000-8000-0000000000e1",
        createdAt: call.createdAt,
        payload: context(base),
      },
      {
        type: "permission_context",
        seq: first + 1,
        runId: call.runId,
        createdAt: call.createdAt,
        payload: context(widened),
      },
    );
    payload.request.toSeq = first + 1;
    const sent = reconstructRequest(s, call.seq, { model: info });
    payload.request.permissionContext = sent.meta.permissionContext;
    expect(payload.request.permissionContext?.rules).toMatch(/^[a-f0-9]{64}$/);
    // the owner text names the writable directories and the open network
    const system = JSON.stringify(sent.request);
    expect(system).toContain("Readable files: the whole machine except secrets and credentials.");
    expect(system).toContain("/Users/me/code/lib");
    // with no project the workspace is the writable place; any other directory is requested first
    expect(system).toContain("With no project, the writable place is this device's workspace");
    expect(reconstructRequest(s, call.seq, { model: info }).drift).toEqual([]);
    const candidate = { model: info, params: {} };
    expect(reconstructRequest(s, call.seq, candidate).drift).toEqual([]);
    // the snapshot now rebuilds other rules than the recorded ones (the sandbox block is the same)
    const second = s.events.find((e) => e.seq === first + 1) as CaseSnapshot["events"][number];
    second.payload = context(base);
    expect(reconstructRequest(s, call.seq, candidate).drift).toEqual([
      "permission_profile_changed",
      "device_rules_changed",
    ]);
  });

  it("run_outcome_note: a request recorded without the notes its log now renders", () => {
    const s = clone();
    const call = modelCalls(toEvents(s)).at(-1) as ModelCallEvent;
    // a failed earlier run inside the recorded range that the request (as one sent before the
    // notes existed) did not render
    const first = s.events.find((e) => e.seq === call.payload.request.fromSeq);
    s.events.push({
      seq: call.payload.request.fromSeq + 0.5,
      type: "run_failed",
      runId: "run-earlier",
      payload: { error: { code: "model.timeout", message: "x" } },
      createdAt: first?.createdAt ?? new Date(0).toISOString(),
    } as (typeof s.events)[number]);
    expect(reconstructRequest(s, call.seq, { model: info }).drift).toEqual(["run_outcome_note"]);
  });

  it("快照里没有这个 model_call → eval.call_not_found", () => {
    let err: unknown;
    try {
      reconstructRequest(snap, 999_999, { model: info });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("eval.call_not_found");
    expect((err as ApiError).status).toBe(404);
  });

  it("没给候选参数：记录的参数按所用模型的声明清洗，丢了键 → params_changed", () => {
    const s = clone();
    const call = s.events.find((e) => e.seq === seq) as { payload: unknown };
    (call.payload as { request: { params: Record<string, unknown> } }).request.params = {
      effort: "high",
    };
    const same = reconstructRequest(s, seq, { model: info });
    expect(same.request.params).toEqual({ effort: "high" });
    expect(same.drift).toEqual([]);
    const swapped: ModelInfo = { ...info, id: "other", parameters: [] };
    const out = reconstructRequest(s, seq, { model: swapped });
    expect(out.drift).toEqual(["params_changed"]);
    expect(out.request.params).toEqual({});
    expect(out.request.model).toBe("other");
  });

  it("缺 agent 版本定义 → definition_missing（用空指令，system 也随之不同）", () => {
    const s = clone();
    s.definitions = {};
    const out = reconstructRequest(s, seq, { model: info });
    expect(out.drift).toEqual(["system_hash", "definition_missing"]);
    expect(out.request.system[0]?.text).not.toContain("Be helpful.");
  });

  it("缺工具定义 → tool_spec_missing，该工具从请求里去掉", () => {
    const s = clone();
    const call = s.events.find((e) => e.seq === seq) as { payload: unknown };
    const tools = (call.payload as { request: { tools: { key: string; specHash: string }[] } })
      .request.tools;
    // 内置的 ToolSearch 不在目录里：去掉它只影响工具列表，不影响 system
    const victim = tools.find((t) => t.key === "ToolSearch") as { key: string; specHash: string };
    delete s.toolSpecs[victim.specHash];
    const out = reconstructRequest(s, seq, { model: info });
    expect(out.drift).toEqual(["tool_spec_missing"]);
    expect(out.request.tools.map((t) => t.name)).not.toContain(victim.key);
  });

  it("a candidate model replacing the run's model switch -> model_switched (never for a baseline)", () => {
    const s = clone();
    const started = s.events.find((e) => e.type === "run_started" && e.runId === s.runId);
    if (!started) throw new Error("no run_started");
    const switched = { provider: "model-fake", model: "fake-v" };
    s.events.splice(s.events.indexOf(started), 0, {
      ...started,
      seq: started.seq - 0.5,
      type: "model_switched",
      runId: null,
      payload: { model: switched, effort: null, byAccountId: ownerId, reason: "user" },
    });
    const def = s.definitions[String(s.agentVersion)];
    if (!def) throw new Error("no definition");
    // baseline: no candidate, no drift
    expect(reconstructRequest(s, seq, { model: info }).drift).toEqual([]);
    const other = reconstructRequest(s, seq, {
      model: info,
      definition: { ...def, instructions: "Changed." },
      modelRef: { provider: "model-fake", model: "fake-1" },
    });
    expect(other.drift).toContain("model_switched");
    const kept = reconstructRequest(s, seq, {
      model: info,
      definition: { ...def, instructions: "Changed." },
      modelRef: switched,
    });
    expect(kept.drift).not.toContain("model_switched");
    // a run with no switch never reports it
    const plain = reconstructRequest(snap, seq, {
      model: info,
      definition: { ...def, instructions: "Changed." },
      modelRef: { provider: "model-fake", model: "fake-1" },
    });
    expect(plain.drift).not.toContain("model_switched");
  });

  it("候选（换定义或参数）不判定 system_hash / tools_changed", () => {
    const def = snap.definitions["1"];
    if (!def) throw new Error("definition missing");
    const out = reconstructRequest(snap, seq, {
      model: info,
      definition: { ...def, instructions: "Be terse." },
      params: { effort: "high" },
    });
    expect(out.drift).toEqual([]);
    expect(out.request.system[0]?.text).toContain("Be terse.");
    expect(out.request.params).toEqual({ effort: "high" });
    // 基线换了指令的定义 → system_hash
    const s = clone();
    s.definitions["1"] = { ...def, instructions: "Changed." };
    expect(reconstructRequest(s, seq, { model: info }).drift).toEqual(["system_hash"]);
    // 换成不支持工具的模型：基线记 tools_changed（目录块也随之没有，system 不同）
    const noTools: ModelInfo = { ...info, capabilities: { ...info.capabilities, tools: false } };
    expect(reconstructRequest(snap, seq, { model: noTools }).drift).toEqual([
      "system_hash",
      "tools_changed",
    ]);
  });
});

describe("takeSnapshot", () => {
  it("运行未到终态 → eval.run_not_finished 409；超过上限 → eval.case_too_large 413", async () => {
    reset();
    const agentId = await createAgent({ provider: "model-fake", model: "fake-1" });
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "slow:300:waiting for the end");
    await waitForEvent(db, conv, (e) => e.type === "model_call");
    const runId = await lastRunId(conv);
    const err = await takeSnapshot(db, orgId, conv, runId, 4_194_304).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("eval.run_not_finished");
    expect((err as ApiError).status).toBe(409);
    await waitForTerminal(db, conv, 1, 30_000);

    const snap = await takeSnapshot(db, orgId, conv, runId, 4_194_304);
    const size = Buffer.byteLength(JSON.stringify(snap));
    const big = await takeSnapshot(db, orgId, conv, runId, size - 1).catch((e) => e);
    expect((big as ApiError).code).toBe("eval.case_too_large");
    expect((big as ApiError).status).toBe(413);
    expect(await takeSnapshot(db, orgId, conv, runId, size)).toEqual(snap);
    // 读事件时一超过上限就停
    const tiny = await takeSnapshot(db, orgId, conv, runId, 10).catch((e) => e);
    expect((tiny as ApiError).code).toBe("eval.case_too_large");

    // 形状：事件截至终态，带运行与 agent 信息
    expect(snap).toMatchObject({ version: 1, orgId, conversationId: conv, runId, agentId });
    expect(snap.agentVersion).toBe(1);
    expect(snap.events.at(-1)?.type).toBe("run_finished");
    expect(typeof snap.events[0]?.createdAt).toBe("string");
    // 别的组织拿不到
    const other = await takeSnapshot(db, randomUUID(), conv, runId, 4_194_304).catch((e) => e);
    expect((other as ApiError).code).toBe("conversation.not_found");

    // liveSnapshot (idle compaction spec §9.4): the same snapshot from events the caller holds,
    // through the same loader, with no terminal event or byte cap required
    const ids = { orgId, conversationId: conv, runId, agentId };
    expect(await liveSnapshot(db, { ...ids, events: toEvents(snap) })).toEqual(snap);
    const unfinished = snap.events.slice(0, -1);
    const live = await liveSnapshot(db, {
      ...ids,
      events: toEvents({ ...snap, events: unfinished }),
    });
    expect(live).toEqual({ ...snap, events: unfinished });
    const wrongAgent = await liveSnapshot(db, { ...ids, agentId: randomUUID(), events: [] }).catch(
      (e) => e,
    );
    expect((wrongAgent as ApiError).code).toBe("conversation.not_found");
  });
});

describe("subagentChanged", () => {
  const logged: AgentDefinition = {
    name: "Lead › general-purpose",
    avatarUrl: null,
    instructions: "Lead the work.",
    model: { provider: "model-fake", model: "fake-1" },
    fallback: null,
    modelParams: {},
    fallbackParams: {},
    disabledSkills: [],
    disabledTools: [],
    toolPolicies: {},
  };
  const started: EventPayload<"subagent_started"> = {
    parent: { conversationId: "c", runId: "r", callId: "k", step: 1 },
    agentType: "general-purpose",
    template: { source: "general" },
    definition: logged,
    preamble: "You are a sub-agent.",
    maxSteps: 50,
  };

  it("follows the logged child's Agent and ignores the candidate's subagents block", () => {
    const noAgent = { ...logged, disabledTools: [{ kind: "builtin" as const, name: "Agent" }] };
    // the general child stays listed: only the roster around it changes
    const roster = { ...logged, subagents: { ...logged.subagents, templates: ["x"] } };
    // a roster-only change is no change, in the same version or another one
    expect(subagentChanged(started, logged, roster, true)).toBe(false);
    expect(subagentChanged(started, logged, roster, false, logged)).toBe(false);
    // an org agent child logged without Agent (depth limit, or before nesting): a candidate that
    // offers it is the same child
    const asAgent = { ...started, template: { source: "agent" as const, id: "a", version: 1 } };
    expect(subagentChanged(asAgent, noAgent, logged, false)).toBe(false);
    // a child logged with Agent keeps it in the comparison: a candidate without it differs
    expect(subagentChanged(asAgent, logged, noAgent, false)).toBe(true);
  });
});
