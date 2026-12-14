import { cp, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { KernelConfig } from "@capybara-hq/kernel";
import pg from "pg";
import { fakeExtensionDir, packFixture, packPluginArchive } from "../fixtures.js";
import type { Arm } from "./arm.js";
import { now } from "./clock.js";
import { type Infra, upstreamUrls, WORKLOADS } from "./infra.js";
import { REFUSED_CODE, readGrantEpoch } from "./revocation.js";
import type { Peer } from "./scale-agent.js";
import type { ScaleServices } from "./scale-services.js";

type Db = KernelConfig["db"];
async function until(test: () => Promise<boolean>, limit = 15000) {
  const start = performance.now();
  while (!(await test())) {
    if (performance.now() - start >= limit) throw new Error("Scale drill deadline");
    await pause(25);
  }
}

export class ScaleRound {
  readonly transitions: { event: string; start: number; end: number }[] = [];
  readonly results: Record<string, number> = {};
  constructor(
    readonly peer: Peer,
    readonly index: number,
    readonly count: number,
    readonly services: ScaleServices,
    readonly dir: string,
    readonly soak: boolean,
    readonly heavy: boolean,
  ) {}
  async sync<T = undefined>(stage: string, value?: T): Promise<T> {
    await this.peer.write({ stage, value });
    const reply = await this.peer.read<{ stage: string; value: T }>();
    if (reply.stage !== stage) throw new Error("Scale barrier mismatch");
    return reply.value;
  }
  async database(local: Db | undefined) {
    const db = await this.sync<Db>("database", local);
    // The leader supplies the runtime roles, never another replica's network route or CA path.
    const rebase = (url: string) => {
      const login = new URL(url);
      const target = new URL(this.services.pgAdminUrl);
      if (!/^\/cap_[a-f0-9]{12}$/.test(login.pathname)) throw new Error("Not a run database");
      target.username = login.username;
      target.password = login.password;
      target.pathname = login.pathname;
      return target.href;
    };
    return {
      ...db,
      url: rebase(db.url),
      ...(db.provisionerUrl && { provisionerUrl: rebase(db.provisionerUrl) }),
    };
  }
  async archive(upgrade: boolean) {
    const name = WORKLOADS.connector.plugin;
    if (!upgrade) return Buffer.from((await packFixture(name, this.dir)).bytes).toString("base64");
    const dir = join(this.dir, "candidate");
    await cp(fakeExtensionDir(name), dir, {
      recursive: true,
      filter: (path) => !path.endsWith("/node_modules"),
    });
    await symlink(
      fileURLToPath(new URL("../../node_modules", import.meta.url)),
      join(dir, "node_modules"),
    );
    for (const file of ["package.json", ".capybara-plugin/plugin.json", "src/index.ts"]) {
      const path = join(dir, file);
      await writeFile(path, (await readFile(path, "utf8")).replace('"0.1.0"', '"0.1.1"'));
    }
    return Buffer.from((await packPluginArchive(dir, this.dir)).bytes).toString("base64");
  }
  async roll(arm: Arm) {
    if (!arm.replace || !arm.install || !arm.connectorVersion)
      throw new Error("No scale drill support");
    const candidate = this.index === 0 ? await this.archive(true) : undefined;
    for (let i = 0; i < this.count; i++) {
      const event = `replace-${i}`;
      await this.sync(`before-${event}`);
      const start = now();
      if (this.index === i) await arm.replace();
      await this.sync(event);
      this.transitions.push({ event, start, end: now() });
    }
    const start = now();
    if (candidate) await arm.install(candidate, true);
    await this.sync("cutover");
    const version = arm.connectorVersion;
    await until(async () => (await version()) === "0.1.1");
    await this.sync("converged");
    this.transitions.push({ event: "cutover", start, end: now() });
  }
  async authority(arm: Arm, infra: Infra) {
    const urls = upstreamUrls(infra, "isolated");
    const probe = () =>
      arm.call(0, "connector", { url: urls.mcp, key: `authority-${this.index}` }, "scale-probe");
    const admitted = async () => (await probe()).ok;
    const refused = async () => {
      const result = await probe();
      return !result.ok && result.error.code === REFUSED_CODE;
    };
    const admin = new URL(infra.pgAdminUrl);
    admin.pathname = `/${arm.database}`;
    const db = new pg.Client({ connectionString: admin.href, statement_timeout: 15000 });
    await db.connect();
    try {
      await arm.dropHints(0);
      if (!(await admitted())) throw new Error("Probe did not warm");
      let ended = false;
      const pending = arm
        .call(0, "model", { url: urls.model, deltas: 600, intervalMs: 50 }, "scale-inflight")
        .then((result) => {
          ended = true;
          return { result, at: performance.now() };
        });
      await until(async () =>
        (await arm.metrics()).some(
          (p) =>
            p.name === "capybara.isolation.streams" &&
            p.attributes.plugin === WORKLOADS.model.plugin &&
            Number(p.value) > 0,
        ),
      );
      await this.sync("stream-open");
      // Start before the lock/commit barrier on every host. This includes coordination RTT
      // and gives a conservative bound without comparing clocks across hosts.
      const locked = performance.now();
      await this.sync("lock-ready");
      if (this.index === 0) {
        await db.query("BEGIN");
        await db.query("LOCK TABLE capybara.extension_grant_epoch IN ACCESS EXCLUSIVE MODE");
      }
      try {
        await this.sync("locked");
        if (ended) throw new Error("The stream did not span the outage");
        await until(refused, 5500);
        this.results.outageMs = performance.now() - locked;
        const { result, at } = await pending;
        if (result.ok || result.error.code !== "aborted")
          throw new Error("No authority cancellation");
        this.results.fenceMs = at - locked;
        await this.sync("fenced");
      } finally {
        if (this.index === 0) await db.query("ROLLBACK");
      }
      await this.sync("restored");
      await until(admitted);
      const before = await readGrantEpoch(admin.href);
      await this.sync("recovered");
      const start = performance.now();
      await this.sync("revoke-ready");
      if (this.index === 0) await arm.disable(0, "connector");
      await this.sync("committed");
      await until(refused, 5500);
      this.results.revocationMs = performance.now() - start;
      if (before === (await readGrantEpoch(admin.href)))
        throw new Error("Revocation did not advance epoch");
      await this.sync("revoked");
    } finally {
      await db.end();
    }
  }
}
