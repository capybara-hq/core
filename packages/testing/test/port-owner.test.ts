import { describe, expect, it } from "vitest";
import {
  clientSocketInodes,
  ownerFromLsof,
  ownerFromSs,
  parseProcTcp,
} from "../src/kernel-helpers.js";

/**
 * pidOwningLocalPort matches the whole connection (plugins#489 CI flake): Linux reuses an
 * ephemeral local port for connections to different remote endpoints, so a replica's PostgreSQL
 * socket can share the port number of another replica's connection to the fake platform.
 */

const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
const row = (local: number, remote: number, inode: string, i: number) =>
  `${String(i).padStart(4)}: 0100007F:${hex(local)} 0100007F:${hex(remote)} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1`;
const table = (rows: [number, number, string][]) =>
  [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    ...rows.map(([local, remote, inode], i) => row(local, remote, inode, i)),
  ].join("\n");

const CLIENT = 41_000; // the replica's local port seen by the fake platform
const FAKE = 38_123; // the fake platform's server port, in this test process
const POSTGRES = 5_432;

describe("pidOwningLocalPort: the whole connection", () => {
  const rows = parseProcTcp(
    table([
      [CLIENT, POSTGRES, "111"], // the api replica's PostgreSQL socket: same local port
      [CLIENT, FAKE, "222"], // the gateway's connection to the fake platform
      [FAKE, CLIENT, "333"], // the fake platform's side, in this process
      [POSTGRES, CLIENT, "444"], // PostgreSQL's side of the first socket
    ]),
  );

  it("parses ports and inodes and skips sockets without an inode", () => {
    expect(rows).toEqual([
      { local: CLIENT, remote: POSTGRES, inode: "111" },
      { local: CLIENT, remote: FAKE, inode: "222" },
      { local: FAKE, remote: CLIENT, inode: "333" },
      { local: POSTGRES, remote: CLIENT, inode: "444" },
    ]);
    expect(parseProcTcp(table([[CLIENT, FAKE, "0"]]))).toEqual([]);
  });

  it("takes only the client socket connected to the server in this process", () => {
    // The old match on the local port alone took both 111 and 222, and returned whichever
    // replica came first in the pid list (the api replica in m7-segment1).
    expect(clientSocketInodes(rows, CLIENT, new Set(["333"]))).toEqual(new Set(["222"]));
    // no server side in this process: nothing to attribute
    expect(clientSocketInodes(rows, CLIENT, new Set())).toEqual(new Set());
  });

  it("does the same from ss output", () => {
    const api = 101;
    const gateway = 102;
    const self = 900;
    const out = [
      `0 0 127.0.0.1:${CLIENT} 127.0.0.1:${POSTGRES} users:(("node",pid=${api},fd=20))`,
      `0 0 127.0.0.1:${CLIENT} 127.0.0.1:${FAKE} users:(("node",pid=${gateway},fd=21))`,
      `0 0 127.0.0.1:${FAKE} 127.0.0.1:${CLIENT} users:(("node",pid=${self},fd=30))`,
    ].join("\n");
    expect(ownerFromSs(out, CLIENT, [api, gateway], self)).toBe(gateway);
    expect(ownerFromSs(out, CLIENT, [api, gateway], 999)).toBeUndefined();
  });

  it("does the same from lsof output", () => {
    const api = 101;
    const gateway = 102;
    const out = [
      `p${api}`,
      `n127.0.0.1:${CLIENT}->127.0.0.1:${POSTGRES}`,
      `p${gateway}`,
      `n127.0.0.1:${CLIENT}->127.0.0.1:${FAKE}`,
    ].join("\n");
    expect(ownerFromLsof(out, CLIENT, [api, gateway], new Set([FAKE]))).toBe(gateway);
    expect(ownerFromLsof(out, CLIENT, [api, gateway], new Set([12_345]))).toBeUndefined();
  });
});
