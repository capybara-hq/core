import "reflect-metadata";
import { connect, createServer, type Socket } from "node:net";
import { createFreshDatabase, startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Body, Controller, Get, Module, Param, Post, Req } from "@nestjs/common";
import { APP_FILTER, NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ErrorFilter } from "../../src/http/error.filter.js";
import {
  databaseCheck,
  HEALTH_CHECKS,
  type ReadinessCheck,
} from "../../src/infra/health/health.options.js";
import { dtoRef, setupSwagger } from "../../src/infra/swagger/swagger.js";
import { KERNEL_LOGGER } from "../../src/infra/tokens.js";
import { createZodDto } from "../../src/infra/validation/create-zod-dto.js";
import { parseWithZod } from "../../src/infra/validation/parse-with-zod.js";
import { ValidationModule } from "../../src/infra/validation/validation.module.js";
import { ZBody, ZParam, ZQuery } from "../../src/infra/validation/zod-params.js";
import { createLogger } from "../../src/log.js";
import { startKernel } from "../helpers/runs.js";

/**
 * The kernel's HTTP surface as it boots: the terminus health and readiness endpoints on every role,
 * the global zod validation pipe with its error body, and swagger's optional /docs.
 */

const masterKey = Buffer.alloc(32, 7).toString("base64");
const ROLES = [["api"], ["worker"], ["gateway"]] as const;

const cfg = (
  roles: readonly string[],
  pgUrl: string,
  redisUrl: string,
  http: Record<string, unknown> = {},
): KernelConfig =>
  KernelConfigSchema.parse({
    roles,
    db: { url: pgUrl, poolMax: 3 },
    redis: { url: redisUrl },
    masterKey,
    marketplaces: { official: { enabled: false } },
    http: { port: 0, ...http },
  });

/** One kernel over the given containers and roles: the file's single startKernel call. */
const bootKernel = (
  roles: readonly string[],
  pgUrl: string,
  redisUrl: string,
  http: Record<string, unknown> = {},
) =>
  startKernel(cfg(roles, pgUrl, redisUrl, http), {
    env: {},
    logger: createLogger("error", { write: () => {} }),
  });

/**
 * A TCP proxy in front of Redis that can play "Redis down" and recover. Stopping the Redis container
 * instead leaves the kernel's queues unable to close, so every close waited out the whole 30 s stop
 * budget; with Redis back before the close, the close is quick.
 */
async function redisProxy(redisUrl: string) {
  const target = new URL(redisUrl);
  const live = new Set<Socket>();
  let down = false;
  const server = createServer((client) => {
    if (down) {
      client.destroy();
      return;
    }
    const upstream = connect(Number(target.port), target.hostname);
    for (const s of [client, upstream]) {
      live.add(s);
      s.on("close", () => live.delete(s));
      s.on("error", () => {});
    }
    client.pipe(upstream).pipe(client);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no proxy port");
  const url = new URL(redisUrl);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    down() {
      down = true;
      // end, not destroy: a stopping Redis closes its connections, it doesn't reset them
      for (const s of live) s.end();
    },
    up() {
      down = false;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of live) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe.each(ROLES)("terminus health on roles %j", (...roles) => {
  async function boot() {
    const pgc = await startTestPostgres();
    const rd = await startTestRedis();
    const k = await bootKernel(roles, pgc.url, rd.url);
    const get = (url: string) => k.http.inject({ method: "GET", url });
    return { pgc, rd, k, get };
  }

  it("reports local storage loss on readiness and keeps liveness independent", async () => {
    const { pgc, rd, k, get } = await boot();
    try {
      const h = await get("/healthz");
      expect(h.statusCode).toBe(200);
      expect(h.json()).toEqual({ ok: true });
      const r = await get("/readyz");
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ ok: true, pg: "ok", redis: "ok", storage: "ok" });
      const check = vi
        .spyOn(k.app.get(ExtensionHost), "assertStorageReady")
        .mockImplementationOnce(() => {
          throw new Error("storage unavailable");
        });
      const down = await get("/readyz");
      expect(down.statusCode).toBe(503);
      expect(down.json()).toEqual({ ok: false, pg: "ok", redis: "ok", storage: "error" });
      expect((await get("/healthz")).statusCode).toBe(200);
      check.mockRestore();
      expect((await get("/readyz")).statusCode).toBe(200);
    } finally {
      await k.close();
      await Promise.all([pgc.stop(), rd.stop()]);
    }
  });

  it("database down: readyz 503 naming pg, healthz stays 200", async () => {
    const { pgc, rd, k, get } = await boot();
    let probePool: ReturnType<typeof createDb> | undefined;
    try {
      const healthy = await get("/readyz");
      expect(healthy.statusCode).toBe(200);
      expect(healthy.json()).toEqual({ ok: true, pg: "ok", redis: "ok", storage: "ok" });

      // Dropping the kernel database also fences the profile lease and closes HTTP.
      // Give only the readiness query a database that PostgreSQL will reject.
      const probe = await createFreshDatabase(pgc.url);
      await probe.drop();
      probePool = createDb(probe.url, 1);
      const checks = k.app.get<Record<string, ReadinessCheck>>(HEALTH_CHECKS);
      checks.pg = databaseCheck(probePool);
      const r = await get("/readyz");
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({ ok: false, pg: "error", redis: "ok", storage: "ok" });
      expect(r.body).not.toContain("postgres://");
      expect((await get("/healthz")).statusCode).toBe(200);
    } finally {
      try {
        await k.close();
      } finally {
        await Promise.all([probePool?.destroy(), pgc.stop(), rd.stop()]);
      }
    }
  });

  it("redis down: readyz 503 naming redis", async () => {
    const pgc = await startTestPostgres();
    const rd = await startTestRedis();
    const proxy = await redisProxy(rd.url);
    const k = await bootKernel(roles, pgc.url, proxy.url);
    try {
      proxy.down();
      const r = await k.http.inject({ method: "GET", url: "/readyz" });
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({ ok: false, pg: "ok", redis: "error", storage: "ok" });
      expect(r.body).not.toContain("redis://");
    } finally {
      proxy.up();
      await k.close().catch(() => {});
      await proxy.close();
      await Promise.all([pgc.stop(), rd.stop()]);
    }
  });

  it("shutting down: readyz 503 { ok: false, stopping: true } at once", async () => {
    const { pgc, rd, k, get } = await boot();
    try {
      const stopping = k.close();
      const r = await get("/readyz");
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({ ok: false, stopping: true });
      await stopping;
    } finally {
      await Promise.all([pgc.stop(), rd.stop()]);
    }
  });
});

const BodySchema = z.object({
  name: z.string().min(2),
  tags: z.array(z.string()).default(["x"]),
  n: z.coerce.number().int().optional(),
});
class CreateThing extends createZodDto(BodySchema, "CreateThing") {}
class ListQuery extends createZodDto(
  z.object({ limit: z.coerce.number().int().min(1).default(10) }),
) {}
class IdParam extends createZodDto(z.object({ id: z.string().uuid() })) {}

@Controller("things")
class ThingsController {
  @Post()
  create(@ZBody(CreateThing) body: CreateThing) {
    return body;
  }
  @Get()
  list(@ZQuery(ListQuery) q: ListQuery) {
    return q;
  }
  @Get(":id")
  one(@ZParam(IdParam) p: IdParam, @Param("id") raw: string) {
    return { p, raw };
  }
  @Get("req/raw")
  raw(@Req() req: { url: string }) {
    return { url: req.url };
  }
  @Post("plain")
  plain(@Body() body: { a: number }) {
    return body;
  }
}

@Module({
  imports: [ValidationModule],
  controllers: [ThingsController],
  providers: [
    { provide: KERNEL_LOGGER, useValue: createLogger("error", { write: () => {} }) },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
class TestModule {}

async function app(swagger?: boolean): Promise<NestFastifyApplication> {
  const a = await NestFactory.create<NestFastifyApplication>(TestModule, new FastifyAdapter(), {
    logger: false,
  });
  if (swagger !== undefined) setupSwagger(a, swagger);
  await a.init();
  await a.getHttpAdapter().getInstance().ready();
  return a;
}

describe("zod DTOs and the global validation pipe", () => {
  it("validates body, query and param; applies transforms and defaults", async () => {
    const a = await app();
    try {
      const ok = await a.inject({
        method: "POST",
        url: "/things",
        payload: { name: "abc", n: "4" },
      });
      expect(ok.json()).toEqual({ name: "abc", tags: ["x"], n: 4 });
      expect((await a.inject({ method: "GET", url: "/things" })).json()).toEqual({ limit: 10 });
      expect((await a.inject({ method: "GET", url: "/things?limit=3" })).json()).toEqual({
        limit: 3,
      });
      const bad = await a.inject({ method: "GET", url: "/things?limit=0" });
      expect(bad.statusCode).toBe(400);
      const id = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
      expect((await a.inject({ method: "GET", url: `/things/${id}` })).json()).toEqual({
        p: { id },
        raw: id,
      });
      expect((await a.inject({ method: "GET", url: "/things/nope" })).statusCode).toBe(400);
    } finally {
      await a.close();
    }
  });

  it("the error body is validation_failed with each issue's path and message", async () => {
    const a = await app();
    try {
      const res = await a.inject({
        method: "POST",
        url: "/things",
        payload: { name: "a", tags: [1] },
      });
      expect(res.statusCode).toBe(400);
      const expected = (() => {
        try {
          parseWithZod(BodySchema, { name: "a", tags: [1] });
        } catch (e) {
          return (e as { details?: unknown }).details;
        }
      })();
      const body = res.json() as { error: { code: string; message: string; details: unknown } };
      expect(body.error.code).toBe("validation_failed");
      expect(body.error.message).toBe("Request validation failed");
      expect(body.error.details).toEqual(expected);
      expect(body.error.details).toEqual([
        { path: "name", message: expect.any(String) },
        { path: "tags.0", message: expect.any(String) },
      ]);
    } finally {
      await a.close();
    }
  });

  it("parameters without a DTO schema pass untouched", async () => {
    const a = await app();
    try {
      const plain = await a.inject({
        method: "POST",
        url: "/things/plain",
        payload: { a: "not-a-number" },
      });
      expect(plain.json()).toEqual({ a: "not-a-number" });
      expect((await a.inject({ method: "GET", url: "/things/req/raw" })).json()).toEqual({
        url: "/things/req/raw",
      });
    } finally {
      await a.close();
    }
  });

  it("swagger: off builds nothing, on serves /docs with the DTO's JSON Schema", async () => {
    const off = await app(false);
    try {
      expect((await off.inject({ method: "GET", url: "/docs" })).statusCode).toBe(404);
    } finally {
      await off.close();
    }
    const on = await app(true);
    try {
      expect((await on.inject({ method: "GET", url: "/docs" })).statusCode).toBe(200);
      const doc = (await on.inject({ method: "GET", url: "/docs-json" })).json() as {
        paths: Record<string, unknown>;
        components: {
          schemas: Record<string, { properties: Record<string, unknown>; required?: string[] }>;
        };
      };
      expect(Object.keys(doc.components.schemas.CreateThing?.properties ?? {})).toEqual([
        "name",
        "tags",
        "n",
      ]);
      const post = (doc.paths["/things"] as Record<string, Record<string, unknown>>).post as {
        requestBody: { content: Record<string, { schema: unknown }> };
      };
      expect(post.requestBody.content["application/json"]?.schema).toEqual({
        $ref: "#/components/schemas/CreateThing",
      });
      expect(doc.components.schemas.CreateThing?.required).toEqual(["name"]);
      const get = (doc.paths["/things"] as Record<string, Record<string, unknown>>).get as {
        parameters: { name: string; in: string; required: boolean }[];
      };
      expect(get.parameters).toEqual([
        expect.objectContaining({ name: "limit", in: "query", required: false }),
      ]);
      const one = (doc.paths["/things/{id}"] as Record<string, Record<string, unknown>>).get as {
        parameters: { name: string; in: string; required: boolean }[];
      };
      expect(one.parameters).toContainEqual(
        expect.objectContaining({ name: "id", in: "path", required: true }),
      );
      expect(dtoRef(CreateThing)).toEqual({ $ref: "#/components/schemas/CreateThing" });
    } finally {
      await on.close();
    }
  });
});

describe("http.swagger on the kernel", () => {
  it("/docs is 404 by default and served when http.swagger is true", async () => {
    const pgc = await startTestPostgres();
    const rd = await startTestRedis();
    try {
      const off = await bootKernel(["api"], pgc.url, rd.url);
      try {
        expect((await off.http.inject({ method: "GET", url: "/docs" })).statusCode).toBe(404);
      } finally {
        await off.close();
      }
      const on = await bootKernel(["api"], pgc.url, rd.url, { swagger: true });
      try {
        expect((await on.http.inject({ method: "GET", url: "/docs" })).statusCode).toBe(200);
        expect((await on.http.inject({ method: "GET", url: "/docs-json" })).statusCode).toBe(200);
      } finally {
        await on.close();
      }
    } finally {
      await Promise.all([pgc.stop(), rd.stop()]);
    }
  });
});
