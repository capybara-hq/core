import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { upstreamIdentity } from "../../src/extensions/isolated/pg-upstream.js";
import {
  PgUpstreamConfigError,
  PLAINTEXT_REFUSAL,
  resolveUpstreamTarget,
} from "../../src/extensions/isolated/pg-upstream-target.js";
import { selfSigned } from "../net/self-signed.js";

// Where the isolated PostgreSQL multiplexer connects (plan task 3.1d): `postgresSocket`, else the
// dedicated login's URL, and over TCP only with sslmode=verify-full; plain TCP only for a loopback
// host under net.allowInsecureLoopback, which a production configuration cannot turn on.

const CA = selfSigned(["db.example.com"], []).cert;
let dir: string;
let caFile: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cap-pg-target-"));
  caFile = join(dir, "ca.pem");
  await writeFile(caFile, CA);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const url = (host: string, query = "") =>
  `postgresql://ext_login:secret-password@${host}/capybara${query}`;

async function refusalOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PgUpstreamConfigError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("TCP upstream TLS settings", () => {
  it.each([
    ["no sslmode", ""],
    ["disable", "?sslmode=disable"],
    ["allow", "?sslmode=allow"],
    ["prefer", "?sslmode=prefer"],
    ["require", "?sslmode=require"],
    ["verify-ca", `?sslmode=verify-ca&sslrootcert=CA`],
    ["no-verify", "?sslmode=no-verify"],
  ])("refuses %s on a non-loopback host with the actionable error", async (_mode, query) => {
    for (const allowInsecureLoopback of [false, true]) {
      const message = await refusalOf(
        resolveUpstreamTarget({
          url: url("db.example.com", query.replace("CA", encodeURIComponent(caFile))),
          allowInsecureLoopback,
        }),
      );
      expect(message).toBe(PLAINTEXT_REFUSAL);
      expect(message).toContain("sslmode=verify-full");
      expect(message).not.toContain("secret-password");
      expect(message).not.toContain("db.example.com");
    }
  });

  it("verifies against sslrootcert's CA with sslmode=verify-full, on the URL's host and port", async () => {
    expect(
      await resolveUpstreamTarget({
        url: url("DB.example.com:6432", `?sslmode=verify-full&sslrootcert=${caFile}`),
        allowInsecureLoopback: false,
      }),
    ).toEqual({
      kind: "tcp",
      host: "db.example.com",
      port: 6432,
      // the file is kept, so a CA rotation can be read again
      tls: { ca: CA, file: { path: caFile, stamp: expect.any(String) } },
    });
  });

  it("uses Node's default CA bundle for verify-full without sslrootcert (or sslrootcert=system)", async () => {
    for (const query of ["?sslmode=verify-full", "?sslmode=verify-full&sslrootcert=system"]) {
      expect(
        await resolveUpstreamTarget({ url: url("10.0.0.5", query), allowInsecureLoopback: false }),
      ).toEqual({ kind: "tcp", host: "10.0.0.5", port: 5432, tls: { ca: undefined } });
    }
  });

  it("refuses an sslrootcert it cannot read, or that holds no certificate, naming the setting only", async () => {
    const secretPath = join(dir, "missing-ca-file.pem");
    const missing = await refusalOf(
      resolveUpstreamTarget({
        url: url("db.example.com", `?sslmode=verify-full&sslrootcert=${secretPath}`),
        allowInsecureLoopback: false,
      }),
    );
    expect(missing).toContain("sslrootcert");
    expect(missing).not.toContain(secretPath);
    if (process.getuid?.() !== 0) {
      const unreadable = join(dir, "unreadable.pem");
      await writeFile(unreadable, CA);
      await chmod(unreadable, 0o000);
      expect(
        await refusalOf(
          resolveUpstreamTarget({
            url: url("db.example.com", `?sslmode=verify-full&sslrootcert=${unreadable}`),
            allowInsecureLoopback: false,
          }),
        ),
      ).toContain("sslrootcert");
    }
    const notPem = join(dir, "not-a-certificate.pem");
    await writeFile(notPem, "private-material-that-must-not-leak");
    const garbage = await refusalOf(
      resolveUpstreamTarget({
        url: url("db.example.com", `?sslmode=verify-full&sslrootcert=${notPem}`),
        allowInsecureLoopback: false,
      }),
    );
    expect(garbage).toContain("sslrootcert");
    expect(garbage).not.toContain("private-material");
  });

  it("allows plain TCP only to a loopback host with net.allowInsecureLoopback, and TLS still with verify-full", async () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(
        await refusalOf(resolveUpstreamTarget({ url: url(host), allowInsecureLoopback: false })),
      ).toBe(PLAINTEXT_REFUSAL);
      expect(
        await resolveUpstreamTarget({ url: url(`${host}:5433`), allowInsecureLoopback: true }),
      ).toMatchObject({ kind: "tcp", port: 5433, tls: false });
    }
    expect(
      await resolveUpstreamTarget({
        url: url("localhost", `?sslmode=verify-full&sslrootcert=${caFile}`),
        allowInsecureLoopback: true,
      }),
    ).toMatchObject({ kind: "tcp", host: "localhost", port: 5432, tls: { ca: CA } });
  });

  it("refuses a plaintext upstream in production: the configuration does not load, and the resolver refuses it too", async () => {
    const base = {
      db: { url: url("localhost") },
      redis: { url: "redis://localhost:6379" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(() =>
      resolveConfig({ ...base, net: { allowInsecureLoopback: true } }, { NODE_ENV: "production" }),
    ).toThrow(/net\.allowInsecureLoopback: .*NODE_ENV=production/);
    vi.stubEnv("NODE_ENV", "production");
    try {
      const parsed = KernelConfigSchema.safeParse({
        ...base,
        net: { allowInsecureLoopback: true },
      });
      expect(parsed.success).toBe(false);
      // a config that reached the resolver anyway still gets no plaintext upstream
      expect(
        await refusalOf(
          resolveUpstreamTarget({ url: url("localhost"), allowInsecureLoopback: true }),
        ),
      ).toBe(PLAINTEXT_REFUSAL);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("socket upstreams", () => {
  it("uses extensionHost.isolation.postgresSocket when set, whatever the URL", async () => {
    expect(
      await resolveUpstreamTarget({
        url: url("db.example.com"),
        socket: "/run/postgresql/.s.PGSQL.6543",
        allowInsecureLoopback: false,
      }),
    ).toEqual({ kind: "socket", path: "/run/postgresql/.s.PGSQL.6543", port: 6543 });
    for (const socket of ["run/.s.PGSQL.5432", "/run/postgresql/postgres.sock"]) {
      expect(
        await refusalOf(
          resolveUpstreamTarget({
            url: url("db.example.com"),
            socket,
            allowInsecureLoopback: false,
          }),
        ),
      ).toContain("postgresSocket");
    }
  });

  it("reads a host parameter naming a directory as a Unix socket there, with the URL's port", async () => {
    expect(
      await resolveUpstreamTarget({
        url: url("localhost:5444", "?host=/var/run/postgresql"),
        allowInsecureLoopback: false,
      }),
    ).toEqual({ kind: "socket", path: "/var/run/postgresql/.s.PGSQL.5444", port: 5444 });
    expect(
      await resolveUpstreamTarget({
        url: "postgresql://ext_login:secret@%2Fvar%2Frun%2Fpostgresql/capybara",
        allowInsecureLoopback: false,
      }),
    ).toEqual({ kind: "socket", path: "/var/run/postgresql/.s.PGSQL.5432", port: 5432 });
  });

  it("refuses several hosts and invalid ports", async () => {
    expect(
      await refusalOf(
        resolveUpstreamTarget({
          url: url("db.example.com", "?host=a.example,b.example&sslmode=verify-full"),
          allowInsecureLoopback: false,
        }),
      ),
    ).toContain("one PostgreSQL host");
    expect(
      await refusalOf(
        resolveUpstreamTarget({
          url: url("db.example.com", "?port=70000&sslmode=verify-full"),
          allowInsecureLoopback: false,
        }),
      ),
    ).toContain("port");
  });
});

it("gives the IPv6 forms of one address one target and one budget key, from the authority or ?host=", async () => {
  const keys = new Set<string>();
  for (const written of [
    url("[::1]:5433"),
    url("[0:0:0:0:0:0:0:1]:5433"),
    url("ignored", "?host=0:0::1&port=5433"),
    url("ignored", "?host=[0:0:0::1]&port=5433"),
    url("ignored", "?host=0:0:0:0:0:0:0:1&port=5433"),
  ]) {
    const target = await resolveUpstreamTarget({ url: written, allowInsecureLoopback: true });
    expect(target).toMatchObject({ kind: "tcp", host: "::1", port: 5433 });
    keys.add(upstreamIdentity(target));
  }
  expect([...keys]).toEqual(["tcp:[::1]:5433"]);
  const verified = await resolveUpstreamTarget({
    url: url("ignored", "?host=2001:DB8:0:0::1&sslmode=verify-full"),
    allowInsecureLoopback: false,
  });
  expect(verified).toMatchObject({ host: "2001:db8::1" });
  // an IPv6 zone is no single host the kernel can verify a certificate for
  expect(
    await refusalOf(
      resolveUpstreamTarget({
        url: url("ignored", "?host=fe80::1%25eth0&sslmode=verify-full"),
        allowInsecureLoopback: false,
      }),
    ),
  ).toContain("one PostgreSQL host");
});

it("keys login budgets by the target's identity", () => {
  expect(upstreamIdentity({ kind: "socket", path: "/run/.s.PGSQL.5432", port: 5432 })).toBe(
    "socket:/run/.s.PGSQL.5432",
  );
  expect(
    upstreamIdentity({ kind: "tcp", host: "db.example.com", port: 5432, tls: { ca: undefined } }),
  ).toBe("tcp:db.example.com:5432");
  expect(upstreamIdentity({ kind: "tcp", host: "::1", port: 5432, tls: false })).toBe(
    "tcp:[::1]:5432",
  );
});
