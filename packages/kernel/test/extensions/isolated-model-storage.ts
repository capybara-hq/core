import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { AttachmentsService } from "../../src/conversations/attachments.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ConversationMedia } from "../../src/files/conversation-media.js";
import { LibraryFilesService } from "../../src/files/library-files.service.js";
import { ReferencedFiles } from "../../src/files/referenced-files.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { buildModelRequest } from "../../src/runtime/context/build.js";
import { ProviderRegistry, prepareModelStream } from "../../src/runtime/providers.js";
import { USAGE_REPORT_QUEUE } from "../../src/runtime/usage-report-jobs.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  enableExtensions,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { chatSettlement, rowSettlement } from "./isolated-model-settlement.js";

const model = { provider: "model-fake", model: "fake-1" };
const agent: AgentDefinition = {
  name: "Helper",
  avatarUrl: null,
  instructions: "Be helpful.",
  model,
  fallback: null,
  modelParams: {},
  fallbackParams: {},
  disabledSkills: [],
  disabledTools: builtinsOff(),
  toolPolicies: {},
};
const digest = (request: ModelRequest) =>
  createHash("sha256").update(JSON.stringify(request)).digest("hex");
const models = [
  { id: "fake-1", vision: true, documents: true, noCache: true },
  { id: "emb-1", kind: "embedding" },
  { id: "img-1", kind: "image_generation" },
];
const fx = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));

export function storageComparison(host: {
  registry(): ProviderRegistry;
  withdraw(): void;
  digests: string[];
  limits: { requestMediaBytes: number };
}) {
  describe("stored model requests", () => {
    let k: TestKernel,
      pg: TestContainer,
      redis: TestContainer,
      s3: TestS3,
      raw: ReturnType<typeof createDb>;
    let org: string, conv: string, other: string, ownerId: string;
    let media: ConversationMedia, log: EventLog, files: ReferencedFiles;
    let image: string, pdf: string, text: string, read: string;
    const screenshots: string[] = [];
    let thumbnail: Buffer;
    const note = Buffer.from("content of notes");
    const doc = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF");
    const scoped = <T>(run: () => Promise<T>) => withOrgScope(org, run);
    beforeAll(async () => {
      [pg, redis, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
      raw = createDb(pg.url, 4);
      k = await startKernel(
        runConfig(
          { pg: pg.url, redis: redis.url },
          {
            roles: ["api", "worker"],
            extensions: [
              MODEL_FAKE,
              fakeExtensionEntry("fake-object-store"),
              fx("embed-consumer"),
              fx("image-consumer"),
              fx("usage-b"),
            ],
            extensionConfig: {
              "model-fake": { models },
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
        {
          overrides: [
            {
              provide: OUTBOX_DISPATCH_FAILS,
              useValue: (queue: string) => queue === USAGE_REPORT_QUEUE,
            },
          ],
        },
      );
      ownerId = (
        await accountsFor(kernelDb(raw)).createLocal({
          login: "owner",
          password: PW,
          displayName: "Owner",
        })
      ).id;
      const owner = await session(k, "owner");
      org = await createOrgWithProviders(k, owner);
      await enableExtensions(raw, org, "model-fake", "usage-b", "embed-consumer", "image-consumer");
      for (const [purpose, id] of [
        ["embed-consumer.memory", "emb-1"],
        ["image-consumer.art", "img-1"],
      ] as const) {
        const result = await owner({
          method: "PUT",
          url: `/api/v1/orgs/${org}/model-purposes/${purpose}`,
          payload: { target: { model: { provider: model.provider, model: id }, params: {} } },
        });
        expect(result.statusCode, result.body).toBe(200);
      }
      const id = await createAgent(owner, org);
      conv = await createConv(owner, org, id);
      other = await createConv(owner, org, id);
      media = k.app.get(ConversationMedia);
      files = k.app.get(ReferencedFiles);
      log = k.app.get(EventLog);
      await scoped(async () => {
        const library = k.app.get(LibraryFilesService);
        const store = async (name: string, contentType: string, bytes: Buffer) =>
          (
            await library.addFromBytes(org, ownerId, {
              name,
              contentType,
              bytes,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            })
          ).id;
        const png = await sharp({
          create: { width: 3072, height: 384, channels: 3, background: "#2468ac" },
        })
          .png({ compressionLevel: 0 })
          .toBuffer();
        image = await store("chart.png", "image/png", png);
        pdf = await store("doc.pdf", "application/pdf", doc);
        text = await store("notes.txt", "text/plain", note);
        const blocks = await k.app
          .get(TransactionHost)
          .run(() => library.attachForMessage(org, conv, ownerId, [image, pdf, text], 1));
        const copy = await k.app.get(AttachmentsService).storeRead(org, conv, ownerId, {
          name: "copy.txt",
          contentType: "text/plain",
          data: note,
        });
        if (!copy.ok) throw new Error("Read copy unavailable");
        read = copy.attachmentId;
        thumbnail = await sharp(png).resize(32, 4).png().toBuffer();
        for (let i = 0; i < 3; i++) {
          const saved = await k.app.get(AttachmentsService).storeRead(org, conv, ownerId, {
            name: "result.png",
            contentType: "image/png",
            data: thumbnail,
          });
          if (!saved.ok) throw new Error("Read image unavailable");
          screenshots.push(saved.attachmentId);
        }
        await log.append(conv, [
          {
            type: "user_message",
            payload: {
              authorAccountId: ownerId,
              content: [{ type: "text", text: "echo:first" }, ...blocks],
            },
          },
          {
            type: "assistant_message",
            payload: {
              step: 0,
              stopReason: "tool_use",
              content: [
                {
                  type: "thinking",
                  text: "plan",
                  opaque: { ...model, data: { signature: "synthetic" } },
                },
                { type: "tool_call", name: "lookup", id: "call", input: { q: "abc" } },
              ],
            },
          },
          {
            type: "tool_result",
            payload: {
              step: 0,
              toolKey: "lookup",
              callId: "call",
              content: "found",
              isError: false,
              media: screenshots.map((attachmentId) => ({
                attachmentId,
                name: "result.png",
                mediaType: "image/png",
                size: thumbnail.length,
              })),
            },
          },
        ]);
      });
    });
    afterAll(async () => {
      await k?.close();
      await raw?.destroy();
      await Promise.all([pg?.stop(), redis?.stop(), s3?.stop()]);
    });

    it("pins file facts and Read copies to their conversation and org, including cached image HEAD", () =>
      scoped(async () => {
        const ids = [image, pdf, text, read];
        expect((await media.mediaInfo(org, other, ids)).size).toBe(0);
        const outside = randomUUID();
        expect((await withOrgScope(outside, () => media.mediaInfo(outside, conv, ids))).size).toBe(
          0,
        );
        const facts = await media.mediaInfo(org, conv, ids);
        expect(facts.size).toBe(4);
        const [file] = await files.referenced(org, [conv], [image]);
        if (!file) throw new Error("Missing file");
        await expect(
          files.head(org, { ...file, blob: { ...file.blob, size: file.blob.size + 1 } }),
        ).resolves.toBeNull();
        await expect(
          files.open(org, { ...file, blob: { ...file.blob, etag: "different" } }),
        ).resolves.toBeNull();
        const pinned = await files.modelRef(org, {
          ...file,
          refKey: "prior/path",
          refEtag: "prior",
        });
        expect(pinned.etag).toBe("prior");
        expect(pinned.uri).toBe(`capybara://attachments/${image}`);
        expect(facts.get(image)).toMatchObject({
          ...(await files.modelRef(org, file)),
          size: file.blob.size,
        });
        const bytes = await media.fetchMedia(
          org,
          conv,
          ids,
          new Map([
            [read, 5],
            [text, 5],
          ]),
        );
        for (const id of [read, text])
          expect(Buffer.from(bytes.get(id)?.data ?? [])).toEqual(note.subarray(0, 5));
        expect(Buffer.from(bytes.get(pdf)?.data ?? [])).toEqual(doc);
        expect(await sharp(bytes.get(image)?.data).metadata()).toMatchObject({
          width: 2048,
          height: 256,
        });
        const head = vi.spyOn(files, "head");
        try {
          const fetch = async () => (await media.fetchMedia(org, conv, [image])).get(image);
          expect(await fetch()).toEqual(bytes.get(image));
          expect(head).toHaveBeenCalledOnce();
          head.mockRejectedValueOnce(new Error("temporary storage failure"));
          await expect(fetch()).rejects.toThrow("temporary storage failure");
          head.mockResolvedValueOnce(null);
          expect(await fetch()).toBeNull();
          expect(await fetch()).toEqual(bytes.get(image));
        } finally {
          head.mockRestore();
        }
      }));

    it("records missing, excluded and evicted media separately from stable bytes", () =>
      scoped(async () => {
        const ids = [image, pdf, text, ...screenshots];
        const events = await log.readAfter(conv, 0);
        const facts = await media.mediaInfo(org, conv, ids);
        const bytes = await media.fetchMedia(org, conv, ids);
        const { info } = await host.registry().resolve(org, model);
        const build = () =>
          buildModelRequest({
            events,
            agent,
            agentVersion: 1,
            model: info,
            step: 1,
            mediaInfo: facts,
            media: bytes,
            readImagesPerRequest: 2,
          });
        const before = build();
        expect(before.meta.media).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              attachmentId: image,
              outcome: "bytes",
              etag: facts.get(image)?.etag,
            }),
            expect.objectContaining({ attachmentId: screenshots[0], outcome: "not_included" }),
            expect.objectContaining({ attachmentId: screenshots[2], outcome: "bytes" }),
          ]),
        );
        bytes.set(image, null);
        const last = events.at(-1);
        if (!last) throw new Error("No history");
        events.push({
          ...last,
          seq: last.seq + 1,
          type: "media_excluded",
          payload: { attachmentIds: [pdf], reason: "provider_rejected" },
        });
        const lost = build();
        expect(lost.meta.media).toEqual(
          expect.arrayContaining([
            { attachmentId: image, outcome: "unavailable" },
            { attachmentId: pdf, outcome: "excluded" },
          ]),
        );
        expect(JSON.stringify(lost.request.messages)).toMatch(/no longer available/);
        expect(digest(lost.request)).not.toBe(digest(before.request));
      }));

    it("compares exact provider-entry bytes from the same log across two append-only steps", () =>
      scoped(async () => {
        const full = k.app.get(ProviderRegistry);
        const impl = k.app
          .get(ExtensionRegistry)
          .current("model-fake")
          ?.provided.get("model-provider@2") as ModelProvider;
        const local: string[] = [];
        const stream = impl.stream.bind(impl);
        const tap = vi.spyOn(impl, "stream").mockImplementation((req, call) => {
          local.push(digest(req));
          return stream(req, call);
        });
        const start = host.digests.length;
        const old = host.limits.requestMediaBytes;
        try {
          const ids = [image, pdf, text, read, ...screenshots];
          const requests: ModelRequest[] = [];
          for (const step of [1, 2]) {
            if (step === 2)
              await log.append(conv, [
                {
                  type: "user_message",
                  payload: {
                    authorAccountId: ownerId,
                    content: [
                      { type: "text", text: "x".repeat(268000) },
                      { type: "text", text: "echo:second" },
                    ],
                  },
                },
              ]);
            const events = await log.readAfter(conv, 0);
            for (const registry of [full, host.registry()]) {
              const facts = await media.mediaInfo(org, conv, ids);
              const bytes = await media.fetchMedia(org, conv, ids);
              host.limits.requestMediaBytes =
                (bytes.get(image)?.data.byteLength ?? 0) +
                doc.length +
                note.length +
                3 * thumbnail.length;
              const { provider, info } = await registry.resolve(org, model);
              const req = buildModelRequest({
                events: structuredClone(events),
                agent,
                agentVersion: 1,
                model: info,
                step,
                mediaInfo: facts,
                media: bytes,
              }).request;
              req.tools.push({
                name: "lookup",
                description: "Lookup",
                inputSchema: { type: "object", description: "query" },
              });
              const serialized = JSON.stringify(req);
              expect(serialized.includes('"kind":"ref"')).toBe(false);
              for (const fragment of [
                "synthetic",
                note.toString("base64"),
                thumbnail.toString("base64"),
                "found",
                doc.toString("base64"),
                Buffer.from(bytes.get(image)?.data ?? []).toString("base64"),
              ])
                expect(serialized.includes(fragment)).toBe(true);
              if (registry === full) requests.push(req);
              const signal = new AbortController().signal;
              const open = await prepareModelStream(
                provider,
                req,
                { ...model, orgId: org, purpose: "eval", step, attempt: 0, hooks: undefined },
                signal,
              );
              let last: ModelStreamEvent | undefined;
              for await (const event of open(signal)) last = event;
              expect(last?.type).toBe("message_complete");
            }
          }
          host.limits.requestMediaBytes--;
          const bound = await host.registry().resolve(org, model);
          const first = requests[0];
          if (!first) throw new Error("Missing first request");
          await expect(
            bound.provider
              .stream(first, { signal: new AbortController().signal })
              [Symbol.asyncIterator]()
              .next(),
          ).rejects.toMatchObject({ kind: "invalid_request" });
          await waitFor(async () => host.digests.length >= start + 2);
          expect(local).toHaveLength(2);
          expect(requests[0]?.system.some((block) => block.cache)).toBe(true);
          expect(requests[0]?.tools).toEqual(requests[1]?.tools);
          expect(host.digests.slice(start)).toEqual(local);
          expect(requests[1]?.messages.slice(0, requests[0]?.messages.length)).toEqual(
            requests[0]?.messages,
          );
          expect(Buffer.byteLength(JSON.stringify(requests[0]))).toBeLessThan(65536);
          expect(Buffer.byteLength(JSON.stringify(requests[1]))).toBeGreaterThan(262144);
        } finally {
          tap.mockRestore();
          host.limits.requestMediaBytes = old;
        }
      }));
    it("settles a runtime chat only after retryable storage recovery", () =>
      scoped(async () => {
        const previous = host.limits.requestMediaBytes;
        host.limits.requestMediaBytes = 1024 * 1024;
        try {
          await chatSettlement(
            { k, raw, org, registry: host.registry() },
            agent,
            other,
            ownerId,
            image,
          );
        } finally {
          host.limits.requestMediaBytes = previous;
        }
      }));
    it("charges verified batches and images atomically with their outbox jobs", () =>
      scoped(() =>
        rowSettlement({ k, raw, org, registry: host.registry() }, thumbnail, host.withdraw),
      ));
  });
}
