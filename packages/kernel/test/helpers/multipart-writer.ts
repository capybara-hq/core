import { sql } from "kysely";
import { expect, vi } from "vitest";
import type { CatalogCli } from "../../src/catalog/cli.js";
import { PluginDeploymentConfigLock } from "../../src/extensions/locks.js";
import type { replica } from "./multipart-delivery.js";
import { gate } from "./multipart-loopback.js";

const plugin = "object-store-s3";
type Replica = ReturnType<typeof replica>;
type Version = { version: string; generation: string };
type Ticket = { pid: number };

// The first two snapshots hold the same capture transaction before the config lock.
// The third holds the writer after UPDATE but before COMMIT. Backend IDs and row
// versions stay local, including when a witness is missing.
export async function writerProgress(cli: CatalogCli, b: Replica, revalidate: () => Promise<void>) {
  const locks = cli.app.get(PluginDeploymentConfigLock);
  const config = locks.lock.bind(locks);
  const releaseCapture = gate();
  const releaseWriter = gate();
  let capture: Ticket | undefined;
  let writer: Ticket | undefined;
  let reader: Ticket | undefined;
  let written: Version | undefined;
  let visible = false;
  const jobs: Promise<void>[] = [];
  function start(job: Promise<void>) {
    jobs.push(job);
    // Observe early rejections while the gates are held. Promise.all still propagates them.
    void job.catch(() => undefined);
  }

  const prior = await sql<Version>`
    select xmin::text as version, install_generation::text as generation
    from capybara.extension_installs where name=${plugin}
  `.execute(b.db.db);
  const before = prior.rows[0];
  if (!before) throw Error("Missing installed row");
  const { version, generation } = before;

  using hook = vi.spyOn(locks, "lock").mockImplementation(async (name) => {
    const tx = locks.txHost.current();
    if (name !== plugin || !tx || capture) throw Error("Unexpected capture transaction");
    const { rows } = await sql<Ticket>`select pg_backend_pid() pid`.execute(tx);
    capture = rows[0];
    try {
      await releaseCapture.promise;
      await config(name);
    } finally {
      capture = undefined;
    }
  });

  async function enqueue(write: boolean) {
    await b.txHost.run(async () => {
      const tx = b.txHost.current();
      if (!tx) throw Error("Missing install transaction");
      const { rows } = await sql<Ticket>`select pg_backend_pid() pid`.execute(tx);
      if (write) writer = rows[0];
      else reader = rows[0];
      try {
        if (write) {
          await b.install.lock(plugin);
          const result = await sql<Version & { own: boolean }>`
            update capybara.extension_installs set updated_at=clock_timestamp() where name=${plugin}
            returning xmin::text as version, install_generation::text as generation,
              xmin = pg_current_xact_id()::xid as own
          `.execute(tx);
          const row = result.rows[0];
          if (!row?.own || row.version === version || row.generation !== generation)
            throw Error("Missing independent install write");
          written = row;
          await releaseWriter.promise;
        } else {
          await b.install.shared(plugin);
          const result = await sql<Version>`
            select xmin::text as version, install_generation::text as generation
            from capybara.extension_installs where name=${plugin} for share
          `.execute(tx);
          const row = result.rows[0];
          visible = !!row && row.version === written?.version && row.generation === generation;
        }
      } finally {
        if (write) writer = undefined;
        else reader = undefined;
      }
    });
  }

  async function witness(stage: "writer" | "queued" | "granted") {
    await vi.waitFor(
      async () => {
        const c = capture,
          w = writer,
          r = reader;
        const granted = stage === "granted";
        if (!w || (!granted && !c) || (stage !== "writer" && !r) || granted !== !!written)
          throw Error("Incomplete install queue");
        const tickets = [c, w, r].filter((t): t is Ticket => !!t);
        if (new Set(tickets.map((t) => t.pid)).size !== tickets.length)
          throw Error("Reused transaction");
        const { rows } = await sql<{
          pid: number;
          mode: string;
          granted: boolean;
          blockers: number[];
        }>`
        select pid, mode, granted, pg_blocking_pids(pid) as blockers from pg_locks
        where locktype='advisory' and objsubid=1
          and database=(select oid from pg_database where datname=current_database())
          and classid=((hashtext('capybara.plugin-install:object-store-s3')::bigint >> 32) & 4294967295)::oid
          and objid=hashtext('capybara.plugin-install:object-store-s3')::oid
      `.execute(b.db.db);
        const held = rows.find((row) => row.pid === c?.pid);
        const exclusive = rows.find((row) => row.pid === w.pid);
        const late = rows.find((row) => row.pid === r?.pid);
        if (
          capture !== c ||
          writer !== w ||
          reader !== r ||
          exclusive?.mode !== "ExclusiveLock" ||
          exclusive.granted !== granted ||
          (!granted &&
            (!held?.granted ||
              held.mode !== "ShareLock" ||
              !exclusive.blockers.includes(held.pid))) ||
          (r && (late?.mode !== "ShareLock" || late.granted || !late.blockers.includes(w.pid)))
        )
          throw Error("Missing install queue edge");
      },
      { interval: 2 },
    );
  }

  using exclusive = vi.spyOn(b.install, "lock");
  using shared = vi.spyOn(b.install, "shared");
  try {
    start(revalidate());
    await vi.waitFor(() => expect(!!capture).toBe(true), { interval: 2 });
    start(enqueue(true));
    await witness("writer");
    start(enqueue(false));
    await witness("queued");
    releaseCapture.open();
    await witness("granted");
    releaseWriter.open();
    await vi.waitFor(() => expect(visible).toBe(true), { interval: 2 });
    await Promise.all(jobs);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(exclusive).toHaveBeenCalledTimes(1);
    expect(shared).toHaveBeenCalledTimes(1);
  } finally {
    releaseCapture.open();
    releaseWriter.open();
    await Promise.allSettled(jobs);
  }
}
