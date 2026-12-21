import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { untilAborted } from "../../../until-aborted.js";
import type { DeploymentProfileLease } from "../../deployment-profile.js";
import type { PersonalStorageIdentity } from "../../personal-storage.js";
import type {
  ExtensionSandbox,
  LaneBackend,
  LaneContext,
  SandboxStartOptions,
} from "../backend.js";
import { personalStorageTreeDigest } from "../personal-store/identity.js";
import { RPC_CREDENTIAL_BYTES, readRpcCredential } from "../rpc.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxError,
  ExtensionSandboxUnconfirmedCleanupError,
} from "../sandbox.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hex = /^[a-f0-9]{32}$/;
type Slot = "control" | "standard";
type Fence = Pick<DeploymentProfileLease, "signal" | "assertFresh">;
function refused(): never {
  throw new ExtensionSandboxError("Personal storage slot refused");
}
function absent(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })) refused();
}

// No payload, environment, path or credential from the caller is forwarded.
function receive(s: Socket, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const finish = (value?: string) => {
      s.off("readable", read);
      s.off("close", fail);
      s.off("end", fail);
      s.off("error", fail);
      signal.removeEventListener("abort", fail);
      if (value === undefined)
        reject(new ExtensionSandboxError("Invalid personal storage handshake"));
      else resolve(value);
    };
    const fail = () => finish();
    let text = "";
    const read = () => {
      const data: Buffer | null = s.read();
      if (!data) return;
      // Both control lines are below 512 bytes. Reject pipelining across a challenge.
      if (text.length + data.length > 512) return fail();
      for (const [index, c] of data.entries()) {
        if (c === 10 && index === data.length - 1) return finish(text);
        if (c < 32 || c > 126) return fail();
        text += String.fromCharCode(c);
      }
    };
    if (signal.aborted || s.destroyed || s.readableEnded) return fail();
    s.on("readable", read);
    s.once("close", fail);
    s.once("end", fail);
    s.once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
  });
}

class PrivateSlot {
  private boot?: string;
  private receipt = "-";
  private readonly connections = new Set<string>();
  private readonly owner: string;
  private readonly history: string;
  private readonly path: string;
  private pending = false;
  private debt: string | undefined;
  private channel: Socket | undefined;
  private closed = false;
  private verifying: Promise<void> | undefined;
  constructor(
    private readonly directory: string,
    private readonly uid: number,
    private readonly prefix: string,
  ) {
    this.owner = join(directory, "owner");
    this.history = join(directory, "retired");
    this.path = join(directory, "role");
    this.checkDirectory();
    // A crash deliberately leaves ownership in place. Only the launcher may
    // replace a volume after verifying removal of the old slot.
    mkdirSync(this.owner, { mode: 0o700 });
    try {
      absent(this.path);
      const history = lstatSync(this.history, { throwIfNoEntry: false });
      if (history) {
        if (!history.isFile() || history.uid !== uid || history.size > 512 || history.nlink !== 1)
          refused();
        const [boot, ...receipt] = readFileSync(this.history, "utf8").split(" ");
        if (!boot || !hex.test(boot)) refused();
        this.boot = boot;
        this.receipt = receipt.join(" ");
      }
    } catch (err) {
      rmdirSync(this.owner);
      throw err;
    }
  }
  private checkDirectory() {
    const st = lstatSync(this.directory);
    if (!st.isDirectory() || st.uid !== this.uid || (st.mode & 0o7777) !== 0o700) refused();
  }
  confirmed() {
    return !this.closed && (!this.debt || (!!this.channel && !this.channel.destroyed));
  }
  idle() {
    return !this.closed && !this.pending && !this.debt;
  }
  private accept(signal: AbortSignal): Promise<Socket> {
    signal.throwIfAborted();
    this.checkDirectory();
    absent(this.path);
    return new Promise((resolve, reject) => {
      const server = createServer({ pauseOnConnect: true });
      const fail = () => {
        signal.removeEventListener("abort", fail);
        server.close();
        reject(new ExtensionSandboxError("Personal storage listener unavailable"));
      };
      server.once("error", fail);
      server.on("connection", (s) => {
        s.on("error", () => {});
        if (signal.aborted || !server.listening) {
          s.destroy();
          return;
        }
        signal.removeEventListener("abort", fail);
        server.close();
        resolve(s);
      });
      server.listen({ path: this.path, backlog: 1 }, () => {
        try {
          const st = lstatSync(this.path);
          if (!st.isSocket() || st.uid !== this.uid) refused();
          chmodSync(this.path, 0o600);
          const ready = lstatSync(this.path);
          if (ready.ino !== st.ino || !ready.isSocket() || (ready.mode & 0o7777) !== 0o600)
            refused();
        } catch {
          fail();
        }
      });
      signal.addEventListener("abort", fail, { once: true });
    });
  }
  private async hello(s: Socket, tree: string, signal: AbortSignal) {
    const line = await receive(s, signal);
    const [, , , , , , boot, connection] = line.split(" ");
    if (
      !boot ||
      !connection ||
      !hex.test(boot) ||
      !hex.test(connection) ||
      (this.boot && this.boot !== boot) ||
      this.connections.size >= 65536 ||
      this.connections.has(connection) ||
      line !== [this.prefix, tree, boot, connection, this.debt ?? this.receipt].join(" ")
    )
      refused();
    this.boot = boot;
    this.connections.add(connection);
    return `${boot} ${connection}`;
  }
  private retire(debt: string, tree: string): Promise<void> {
    if (this.debt !== debt) return Promise.resolve();
    if (this.verifying) return this.verifying;
    this.channel?.destroy();
    this.verifying = (async () => {
      if (this.closed) refused();
      const signal = AbortSignal.timeout(2000);
      const s = await this.accept(signal);
      try {
        await this.hello(s, tree, signal);
        this.receipt = debt;
        this.debt = undefined;
        this.channel = undefined;
      } finally {
        s.destroy();
      }
    })().finally(() => {
      this.verifying = undefined;
    });
    return this.verifying;
  }
  async launch(
    input: SandboxStartOptions,
    tree: string,
    session: string,
    fence: Fence,
    authorize: () => Promise<string>,
  ): Promise<ExtensionSandbox> {
    if (!this.idle())
      throw new ExtensionSandboxCapacityError("Personal storage slot occupied", "sandboxes");
    this.pending = true;
    let s: Socket | undefined;
    let debt: string | undefined;
    // abort-any(rare): one bounded handshake per slot admission
    const signal = AbortSignal.any([
      AbortSignal.timeout(input.laneClass === "control" ? 2000 : 5000),
      fence.signal,
      ...(input.signal ? [input.signal] : []),
    ]);
    try {
      s = await this.accept(signal);
      const pair = await this.hello(s, tree, signal);
      const generation = await untilAborted(authorize(), signal);
      fence.assertFresh();
      signal.throwIfAborted();
      if (
        this.closed ||
        s.destroyed ||
        s.readableEnded ||
        s.readableLength ||
        !/^[0-9a-f]{64}$/.test(generation)
      )
        refused();
      debt = [randomBytes(16).toString("hex"), session, input.sandboxId, generation].join(" ");
      this.debt = debt;
      this.channel = s;
      const tuple = `${pair} ${debt}`;
      s.write(`PS1 START ${tuple}\n`);
      if ((await receive(s, signal)) !== `PS1 STARTED ${tuple}`) refused();
      fence.assertFresh();
      const key = randomBytes(RPC_CREDENTIAL_BYTES);
      try {
        s.write(key);
        const echo = await readRpcCredential(s, signal);
        try {
          if (!timingSafeEqual(key, echo) || s.readableLength) refused();
        } finally {
          echo.fill(0);
        }
      } finally {
        key.fill(0);
      }
      // A revocation can commit while PID 1 starts the worker. Re-read the
      // exact grant before any initialization or provider import is possible.
      if ((await untilAborted(authorize(), signal)) !== generation) refused();
      signal.throwIfAborted();
      fence.assertFresh();
      if (s.destroyed || s.readableEnded || s.readableLength) refused();
      const active = s;
      const receipt = debt;
      const cancel = () => active.destroy();
      const exited = new Promise<void>((resolve) => {
        active.once("close", () => {
          fence.signal.removeEventListener("abort", cancel);
          resolve();
        });
      });
      fence.signal.addEventListener("abort", cancel, { once: true });
      return {
        input: active,
        output: active,
        stderr: Readable.from([]),
        exited,
        close: () => this.retire(receipt, tree),
      };
    } catch (err) {
      s?.destroy();
      if (debt) {
        const receipt = debt;
        throw new ExtensionSandboxUnconfirmedCleanupError(() => this.retire(receipt, tree));
      }
      throw err;
    } finally {
      this.pending = false;
    }
  }
  end() {
    if (this.closed) return;
    this.closed = true;
    this.channel?.destroy();
    if (this.pending || this.debt) refused();
    absent(this.path);
    if (this.boot) writeFileSync(this.history, `${this.boot} ${this.receipt}`, { mode: 0o600 });
    rmdirSync(this.owner);
  }
}

/** A single pair per role, shared by all generations. No general supervisor is registered. */
export class PersonalStoreSlots {
  private readonly slots: Record<Slot, PrivateSlot>;
  private readonly session = randomBytes(16).toString("hex");
  constructor(
    root: string,
    uid: number,
    deployment: string,
    role: string,
    private readonly hostSession: string,
    private readonly fence: Fence,
  ) {
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(deployment) ||
      !["api", "worker", "gateway"].includes(role) ||
      !uuid.test(hostSession)
    )
      refused();
    const slot = (kind: Slot) =>
      new PrivateSlot(join(root, kind), uid, ["PS1 HELLO", deployment, role, kind].join(" "));
    const control = slot("control");
    try {
      this.slots = { control, standard: slot("standard") };
    } catch (err) {
      control.end();
      throw err;
    }
  }
  bind(identity: PersonalStorageIdentity, authorize: () => Promise<string>): LaneBackend {
    const view = {
      admits: (kind: SandboxStartOptions["laneClass"]) =>
        kind !== "stream" && this.slots[kind].idle(),
      refresh: async () => {},
    };
    return {
      capacity: () => view,
      start: async (input: SandboxStartOptions, context: LaneContext) => {
        this.fence.assertFresh();
        const kind = input.laneClass;
        if (
          kind === "stream" ||
          input.session !== this.hostSession ||
          input.postgres !== undefined ||
          Object.keys(context).some((k) => k !== "mode" && k !== "orgId") ||
          !uuid.test(input.sandboxId) ||
          context.orgId !== undefined ||
          !(kind === "control"
            ? context.mode === "registration" || context.mode === "setupCheck"
            : kind === "standard" && context.mode === "deployment") ||
          Object.keys(input).some(
            (k) =>
              !["sandboxId", "session", "package", "laneClass", "priority", "signal"].includes(k),
          ) ||
          identity.treeDigest !== personalStorageTreeDigest(input.package.files)
        )
          refused();
        return this.slots[kind].launch(
          input,
          identity.treeDigest,
          this.session,
          this.fence,
          authorize,
        );
      },
    };
  }
  confirmed() {
    return (
      !this.fence.signal.aborted &&
      this.slots.control.confirmed() &&
      this.slots.standard.confirmed()
    );
  }
  async endSession() {
    try {
      this.slots.control.end();
    } finally {
      this.slots.standard.end();
    }
  }
}
