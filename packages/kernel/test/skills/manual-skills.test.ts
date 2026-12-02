import { createHash, randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { type ConversationEvent, SKILLS_CATALOG_MAX } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb, type SkillManifest } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { type SkillsSnapshot, snapshotChangeText } from "../../src/runtime/context/skills.js";
import { AgentSkillsService } from "../../src/skills/agent-skills.service.js";
import { invocationOf, SkillsCatalogService } from "../../src/skills/catalog.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { truncateTables } from "../helpers/db.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { makeZip } from "./zip.js";

/**
 * Phase D task 2: a skill version stores its invocation metadata (`manifest.invocation`), and
 * manual-only versions (`disable-model-invocation: true`) stay out of the model's catalog, the
 * change reminders. Real kernel + model-fake + SeaweedFS.
 */

const OBJECT_STORE = fakeExtensionEntry("fake-object-store");

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        extensions: [OBJECT_STORE, MODEL_FAKE],
        extensionConfig: {
          "fake-object-store": {
            endpoint: s3.endpoint,
            region: s3.region,
            bucket: s3.bucket,
            accessKeyId: s3.accessKey,
            secretAccessKey: s3.secretKey,
            forcePathStyle: true,
          },
        },
      },
    ),
  );
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
});

let owner: Req;
let ownerId: string;
let orgId: string;

beforeEach(async () => {
  await truncateTables(
    db,
    "capybara.skill_change_requests, capybara.skill_versions, capybara.skills, capybara.attachments, capybara.conversation_events, capybara.runs, capybara.conversations, capybara.agent_versions, capybara.agent_members, capybara.agents, capybara.audit_events, capybara.memberships, capybara.orgs, capybara.sessions, capybara.local_passwords, capybara.identities, capybara.accounts",
  );
  const accounts = accountsFor(db);
  ownerId = (await accounts.createLocal({ login: "owner", password: PW, displayName: "O" })).id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
});

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const md = (name: string, front = "", body = `# ${name}\n\nSteps.\n`) =>
  `---\nname: ${name}\ndescription: Use for ${name} work.\n${front}---\n${body}`;

/** Registers and uploads a skill zip, then creates the skill from it. */
async function upload(text: string, extra: Record<string, string> = {}) {
  const zip = makeZip([
    { name: "SKILL.md", data: text },
    ...Object.entries(extra).map(([name, data]) => ({ name, data })),
  ]);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/skills/uploads`,
    payload: { name: "skill.zip", size: zip.byteLength },
  });
  expect(res.statusCode, res.body).toBe(201);
  const c = res.json() as {
    id: string;
    upload: {
      method: "PUT" | "POST";
      url: string;
      headers: Record<string, string>;
      fields?: Record<string, string>;
    };
  };
  let put: Response;
  if (c.upload.method === "PUT") {
    put = await fetch(c.upload.url, {
      method: "PUT",
      headers: c.upload.headers,
      body: Buffer.from(zip),
    });
  } else {
    const form = new FormData();
    for (const [key, v] of Object.entries(c.upload.fields ?? {})) form.append(key, v);
    form.append("file", new Blob([Buffer.from(zip)], { type: "application/zip" }));
    put = await fetch(c.upload.url, { method: "POST", headers: c.upload.headers, body: form });
  }
  expect(put.status, await put.clone().text()).toBeLessThan(300);
  return owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/skills`,
    payload: { uploadId: c.id },
  });
}

async function manifestOf(skillId: string, version = 1): Promise<SkillManifest> {
  const row = await db
    .selectFrom("skill_versions")
    .select("manifest")
    .where("skill_id", "=", skillId)
    .where("version", "=", version)
    .executeTakeFirstOrThrow();
  return row.manifest;
}

/** Writes a skill version's files and row directly; `skillId` adds a version to that skill. */
async function seedSkill(opts: {
  name: string;
  text: string;
  invocation?: SkillManifest["invocation"];
  skillId?: string;
}): Promise<{ id: string; version: number }> {
  const prefix = `skills/${randomUUID()}/`;
  const data = new TextEncoder().encode(opts.text);
  await k.app.get(StorageService).kernel(orgId).put(`${prefix}SKILL.md`, data, {
    contentType: "application/octet-stream",
    size: data.byteLength,
  });
  const description = `Use for ${opts.name} work.`;
  const manifest: SkillManifest = {
    name: opts.name,
    description,
    files: [{ path: "SKILL.md", size: data.byteLength, sha256: sha(data) }],
    ...(opts.invocation !== undefined && { invocation: opts.invocation }),
  };
  let id = opts.skillId;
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
        name: opts.name,
        description,
        current_version: 1,
        created_by: ownerId,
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
    })
    .execute();
  return { id, version };
}

const MANUAL = { model: false, user: true } as const;

async function createAgent(tools: unknown[] = []) {
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Skilled",
        instructions: "Use skills.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins(tools as Record<string, unknown>[]),
      },
      visibility: "private",
    },
  });
  return res;
}

async function agentId(tools: unknown[] = []): Promise<string> {
  const res = await createAgent(tools);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

type Catalog = Extract<ConversationEvent, { type: "skills_catalog" }>;
const catalogs = async (conv: string) =>
  (await eventsOf(db, conv)).filter((e): e is Catalog => e.type === "skills_catalog");

const record = (
  conv: string,
  agent: string,
  def: Pick<AgentDefinition, "disabledSkills">,
  runId: string,
  log?: { warn: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
) =>
  withOrgScope(orgId, () =>
    k.app
      .get(SkillsCatalogService)
      .record(
        { orgId, agentId: agent, conversationId: conv, runId, agent: def as AgentDefinition },
        log && { log },
      ),
  );

describe("manifest.invocation", () => {
  it("an upload with disable-model-invocation: true stores a manual-only version", async () => {
    const r = await upload(md("manual", "disable-model-invocation: true\nargument-hint: '[n]'\n"));
    expect(r.statusCode, r.body).toBe(201);
    const m = await manifestOf(r.json().skill.id);
    expect(m.invocation).toEqual({ model: false, user: true, argumentHint: "[n]" });
    expect(invocationOf(m)).toEqual({ model: false, user: true, argumentHint: "[n]" });
  });

  it("an ordinary upload's manifest has no invocation key (byte-identical to before)", async () => {
    const r = await upload(md("plain"));
    expect(r.statusCode, r.body).toBe(201);
    const m = await manifestOf(r.json().skill.id);
    expect(m).not.toHaveProperty("invocation");
    expect(invocationOf(m)).toEqual({ model: true, user: true });
  });

  it("a skill neither the model nor a person could use is refused", async () => {
    const r = await upload(md("nobody", "disable-model-invocation: true\nuser-invocable: false\n"));
    expect(r.statusCode, r.body).toBe(400);
    expect(r.json().error.code).toBe("skill.invalid_package");
    expect(JSON.stringify(r.json().error.details)).toContain(
      "a skill with disable-model-invocation: true and user-invocable: false cannot be used",
    );
  });

  it("registering a package whose SKILL.md has disable-model-invocation: true creates a manual-only version", async () => {
    const agent = await agentId();
    const conv = await createConv(owner, orgId, agent);
    const out = await withOrgScope(orgId, () =>
      k.app.get(AgentSkillsService).register(
        { orgId, agentId: agent, accountId: ownerId, conversationId: conv },
        new Uint8Array(
          makeZip([
            {
              name: "SKILL.md",
              data: md("notes", "disable-model-invocation: true\nargument-hint: '[topic]'\n"),
            },
          ]),
        ),
      ),
    );
    expect(out).toMatchObject({ kind: "version", name: "notes", manualOnly: true });
    const row = await db
      .selectFrom("skills")
      .select("id")
      .where("name", "=", "notes")
      .executeTakeFirstOrThrow();
    expect((await manifestOf(row.id)).invocation).toEqual({
      model: false,
      user: true,
      argumentHint: "[topic]",
    });
  });
});

describe("the model's catalog", () => {
  it("leaves out manual-only skills", async () => {
    await seedSkill({ name: "manual", text: md("manual"), invocation: MANUAL });
    await seedSkill({ name: "plain", text: md("plain") });
    const agent = await agentId();
    const conv = await createConv(owner, orgId, agent);
    await record(conv, agent, { disabledSkills: [] }, "run-1");
    const snaps = await catalogs(conv);
    expect(snaps.map((s) => s.payload.skills.map((x) => x.name))).toEqual([["plain"]]);
  });

  it("a new manual-only version of a skill reads as removed", async () => {
    const a = await seedSkill({ name: "alpha", text: md("alpha") });
    await seedSkill({ name: "beta", text: md("beta") });
    const def = { disabledSkills: [] };
    const agent = await agentId();
    const conv = await createConv(owner, orgId, agent);
    await record(conv, agent, def, "run-1");
    await seedSkill({ name: "alpha", text: md("alpha"), invocation: MANUAL, skillId: a.id });
    await record(conv, agent, def, "run-2");
    const snaps = await catalogs(conv);
    expect(snaps.map((s) => s.payload.skills.map((x) => x.name))).toEqual([
      ["alpha", "beta"],
      ["beta"],
    ]);
    const text = snapshotChangeText(
      snaps[0]?.payload as SkillsSnapshot,
      snaps[1]?.payload as SkillsSnapshot,
    );
    expect(text).toContain("Removed skills (no longer available; do not use them): alpha");
  });

  it("a version without invocation stays in the catalog even if its SKILL.md says manual (no backfill)", async () => {
    await seedSkill({
      name: "legacy",
      text: md("legacy", "disable-model-invocation: true\n"),
    });
    const agent = await agentId();
    const conv = await createConv(owner, orgId, agent);
    await record(conv, agent, { disabledSkills: [] }, "run-1");
    const snaps = await catalogs(conv);
    expect(snaps.map((s) => s.payload.skills.map((x) => x.name))).toEqual([["legacy"]]);
  });
});

describe("the Claude Code tool map (batch 1 review M8)", () => {
  /** Inserts skill rows directly (no files: nothing here reads them). */
  async function bulk(
    specs: { name: string; claude?: boolean; invocation?: SkillManifest["invocation"] }[],
  ): Promise<string[]> {
    const rows = specs.map((s) => ({ ...s, id: randomUUID() }));
    await db
      .insertInto("skills")
      .values(
        rows.map((r) => ({
          id: r.id,
          org_id: orgId,
          scope: "org" as const,
          agent_id: null,
          name: r.name,
          description: `Use for ${r.name} work.`,
          current_version: 1,
          created_by: ownerId,
        })),
      )
      .execute();
    await db
      .insertInto("skill_versions")
      .values(
        rows.map((r) => ({
          skill_id: r.id,
          version: 1,
          manifest: JSON.stringify({
            name: r.name,
            description: `Use for ${r.name} work.`,
            files: [{ path: "SKILL.md", size: 1, sha256: "0".repeat(64) }],
            ...(r.invocation !== undefined && { invocation: r.invocation }),
          }),
          object_prefix: `skills/${r.id}/`,
          created_by: ownerId,
          ...(r.claude === true && { source_format: "claude-code" as const }),
        })),
      )
      .execute();
    return rows.map((r) => r.id);
  }
  const many = Array.from({ length: SKILLS_CATALOG_MAX }, (_, i) => ({
    name: `a${String(i).padStart(4, "0")}`,
  }));

  it("a claude-code skill cut from a truncated catalog adds no tool map (as before phase D)", async () => {
    await bulk([...many, { name: "zzz", claude: true }]);
    const def = { disabledSkills: [] };
    const agent = await agentId();
    const conv = await createConv(owner, orgId, agent);
    await record(conv, agent, def, "run-1");
    const snap = (await catalogs(conv)).at(-1)?.payload;
    expect(snap?.skills).toHaveLength(SKILLS_CATALOG_MAX);
    expect(snap?.skills.map((s) => s.name)).not.toContain("zzz");
    expect(snap?.toolMap).toBeUndefined();
  });

  it("a manual-only claude-code skill adds the tool map (a person can invoke it)", async () => {
    await bulk([{ name: "plain" }, { name: "manual", claude: true, invocation: MANUAL }]);
    const def = { disabledSkills: [] };
    const agent = await agentId();
    const conv = await createConv(owner, orgId, agent);
    await record(conv, agent, def, "run-1");
    const snap = (await catalogs(conv)).at(-1)?.payload;
    expect(snap?.skills.map((s) => s.name)).toEqual(["plain"]);
    expect(snap?.toolMap).toBeDefined();
  });
});
