import { DEVICE_SERVICE_MAX_MESSAGE, deviceServiceFilesDigest } from "@capybara-hq/plugin-sdk";
import { decodeAgentBytes } from "../../src/sandbox/provider-transports/e2b-agent.js";

// The service behind the fake socket echoes whole messages. The relay and
// launch tables belong to this VM, independent of the calling replica.
type Relay = {
  name: string;
  generation: string;
  lease: number;
  deadline: number;
  remaining: number;
  send: number;
  poll: number;
  input: Buffer[];
  size: number;
  output: Buffer[];
  request: boolean;
  sent: boolean;
};
export class FakeAgentServices {
  readonly relays = new Map<string, Relay>();
  readonly launches = new Map<string, { tag: string; filesDigest: string; startedAt: string }>();
  constructor(private readonly now = () => performance.now()) {}
  sweep() {
    for (const [id, r] of this.relays)
      if (this.now() >= Math.min(r.lease, r.deadline)) this.relays.delete(id);
  }
  stop(name: string) {
    this.launches.delete(name);
    for (const [id, r] of this.relays) if (r.name === name) this.relays.delete(id);
  }
  run(verb: string, id: string, body: Record<string, unknown>) {
    this.sweep();
    const incarnation = "one";
    if (verb.startsWith("service.") && body.incarnation !== incarnation)
      throw Error("Stale incarnation");
    if (verb === "kill.all" || verb === "settle") {
      this.launches.clear();
      this.relays.clear();
      return;
    }
    if (verb === "kill") {
      for (const [name, l] of this.launches)
        if ((body.tags as string[]).includes(l.tag)) this.stop(name);
      return;
    }
    const name = String(body.name);
    const status = (name: string) => {
      const l = this.launches.get(name);
      return {
        codeDir: "/private/code",
        ...(l && { filesDigest: l.filesDigest }),
        name,
        startedAt: l?.startedAt ?? null,
        state: l ? "running" : "stopped",
        stateDir: "/private/state",
      };
    };
    if (verb === "service.status") return status(name);
    if (verb === "service.stop") {
      this.stop(name);
      return { name, stopped: true };
    }
    if (verb === "service.ensure") {
      const spec = body.spec as {
        name: string;
        files: Record<string, string>;
        entry: string;
        host?: boolean;
      };
      const filesDigest = deviceServiceFilesDigest(
        Object.fromEntries(
          Object.entries(spec.files).map(([path, data]) => [path, decodeAgentBytes(data)]),
        ),
      );
      if (
        !id ||
        spec.host ||
        !Object.hasOwn(spec.files, spec.entry) ||
        filesDigest !== body.filesDigest
      )
        throw Error("Invalid service launch");
      if (this.launches.get(spec.name)?.filesDigest !== filesDigest) {
        this.stop(spec.name);
        this.launches.set(spec.name, { tag: id, filesDigest, startedAt: new Date().toISOString() });
      }
      return status(spec.name);
    }
    const generation = String(body.generation);
    const r = this.relays.get(id);
    if (r && generation !== r.generation) throw Error("Stale relay");
    if (verb === "service.close") {
      this.relays.delete(id);
      return { closed: true, generation, id, incarnation };
    }
    if (verb === "service.open") {
      if (r || !this.launches.has(name) || !generation || !id) throw Error("Cannot open relay");
      this.relays.set(id, {
        name,
        generation,
        deadline: this.now() + Number(body.lifetimeMs),
        lease: this.now() + 10000,
        remaining: Number(body.maxBytes),
        input: [],
        output: [],
        size: 0,
        poll: 0,
        send: 0,
        request: body.kind === "request",
        sent: false,
      });
      return { generation, id, incarnation, ready: true };
    }
    if (!r) throw Error("Missing relay");
    const seq = body.seq;
    if (verb === "service.send" && seq === r.send && !(r.request && r.sent)) {
      const bytes = decodeAgentBytes(body.bytes);
      if (
        bytes.length > 65536 ||
        bytes.length > r.remaining ||
        r.size + bytes.length > DEVICE_SERVICE_MAX_MESSAGE ||
        r.output.length
      )
        throw Error("Full relay");
      r.size += bytes.length;
      r.remaining -= bytes.length;
      r.input.push(bytes);
      r.send++;
      if (body.end) {
        r.output = r.input;
        r.input = [];
        r.size = 0;
        r.sent = true;
      }
      r.lease = this.now() + 10000;
      return { generation, id, incarnation, seq };
    }
    if (
      verb === "service.poll" &&
      seq === r.poll &&
      Number(body.waitMs) >= 0 &&
      Number(body.waitMs) <= 1000
    ) {
      const bytes = body.waitMs ? r.output.shift() : undefined;
      if (bytes) {
        if (bytes.length > r.remaining) throw Error("Byte cap");
        r.poll++;
        r.remaining -= bytes.length;
      }
      r.lease = this.now() + 10000;
      return {
        chunk: bytes ? { bytes: bytes.toString("base64"), end: !r.output.length } : null,
        generation,
        id,
        incarnation,
        seq,
      };
    }
    throw Error("Invalid service frame");
  }
}
