import {
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { expect } from "vitest";
import type { TestS3 } from "../../src/containers.js";
import { waitFor } from "../../src/kernel-helpers.js";
import type { Gateway } from "../storage-gateway.js";
import { knownKey, lostKey, type MultipartGates, pendingKey } from "./gates.js";
import { checkTiming, type Report } from "./observations.ts";

function verifyTerminal(report: Report, label: "known" | "pending" | "lost") {
  expect(checkTiming(report, label)).toBe(true);
  const positive = label !== "lost";
  expect(report.uploads[label]?.terminal).toMatchObject({
    reason: positive ? "abort_acknowledged" : "connection_lost",
    idBound: true,
    claimed: positive,
    handedOff: positive,
    acknowledged: positive,
    releaseConfirmed: true,
  });
}

// A pending terminal cannot be attributed to the known DELETE acknowledgement.
export function knownConfirmed(a: Report) {
  expect(a.invalid).toBe(false);
  expect(a.uploads.pending).toBeDefined();
  expect(a.uploads.pending?.terminal).toBeUndefined();
  if (!a.uploads.known?.terminal) return false;
  verifyTerminal(a, "known");
  return true;
}

function verifyOwner(replica: "A" | "B", report: Report) {
  const clean = { begun: 1, beginFailed: 0, cleanupFailed: 0 };
  if (replica === "A") {
    expect(report).toMatchObject({
      invalid: false,
      atRevokeRequest: clean,
      current: { ...clean, beginFailed: 1 },
      uploads: { known: { begun: 1, beginFailed: 0 }, pending: { begun: 0, beginFailed: 1 } },
    });
    verifyTerminal(report, "known");
    verifyTerminal(report, "pending");
  } else {
    expect(report).toMatchObject({
      invalid: false,
      atRevokeRequest: { ...clean, begun: 2 },
      current: { begun: 2, beginFailed: 0, cleanupFailed: 1 },
      uploads: { healthy: { begun: 1, connects: 1 }, lost: { begun: 1, beginFailed: 0 } },
    });
    verifyTerminal(report, "lost");
  }
}

export function verifyOwners(a: Report, b: Report) {
  verifyOwner("A", a);
  verifyOwner("B", b);
}

export function lostUpload(
  gates: MultipartGates,
  bucket: string,
  key: string,
  uploads: { Key?: string | undefined; UploadId?: string | undefined }[],
) {
  return uploads.find(
    (item) => item.Key === key && gates.matched(`/${bucket}/${key}`, item.UploadId),
  )?.UploadId;
}

// Operator traffic goes straight to the store. Never pass vendor errors, keys
// or upload IDs to a matcher, the role or CI diagnostics.
export function operator(s3: TestS3, orgId: string, gates: MultipartGates) {
  const Bucket = s3.bucket;
  const client = new S3Client({
    endpoint: s3.endpoint,
    region: s3.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s3.accessKey, secretAccessKey: s3.secretKey },
  });
  const full = (key: string) => `kernel/${orgId}/${key}`;
  const path = (key: string) => `/${Bucket}/${full(key)}`;
  async function list(key: string) {
    const target = { Bucket, Prefix: full(key) };
    const [objects, uploads] = await Promise.all([
      client.send(new ListObjectsV2Command(target)),
      client.send(new ListMultipartUploadsCommand(target)),
    ]).catch(() => {
      throw new Error("Operator inspection failed");
    });
    if (
      objects.$metadata.httpStatusCode !== 200 ||
      uploads.$metadata.httpStatusCode !== 200 ||
      objects.IsTruncated ||
      uploads.IsTruncated
    )
      throw new Error("Incomplete operator inspection");
    return { objects: objects.Contents?.length ?? 0, uploads: uploads.Uploads ?? [] };
  }
  async function inspect() {
    const [known, pending, lost] = await Promise.all(
      [knownKey, pendingKey, lostKey].map(async (key) => {
        const { objects, uploads } = await list(key);
        return {
          objects,
          active: uploads.length,
          matched:
            uploads.length === 1 &&
            uploads[0]?.Key === full(key) &&
            gates.matched(path(key), uploads[0].UploadId),
        };
      }),
    );
    return { known, pending, lost };
  }
  async function dispose() {
    try {
      const Key = full(lostKey);
      const UploadId = lostUpload(gates, Bucket, Key, (await list(lostKey)).uploads);
      if (UploadId) {
        const result = await client
          .send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }))
          .catch(() => {
            throw new Error("Operator abort failed");
          });
        expect(result.$metadata.httpStatusCode).toBe(204);
      }
      const after = await list(lostKey);
      expect(after.objects).toBe(0);
      expect(after.uploads.length).toBe(0);
    } finally {
      client.destroy();
    }
  }
  return { path, inspect, dispose };
}

type ReplicaName = "A" | "B";
type Inspection = Awaited<ReturnType<ReturnType<typeof operator>["inspect"]>>;
type Observations = {
  gw: Pick<Gateway, "traffic" | "counts" | "gates">;
  prepare: () => Promise<void>;
  gate: () => Promise<void>;
  unavailable: (role: ReplicaName) => Promise<void>;
  idle: (role: ReplicaName) => Promise<void>;
  read: (role: ReplicaName) => Promise<Report>;
  inspect: () => Promise<Inspection>;
  dispose: () => Promise<void>;
};

function summary(gw: Observations["gw"], left: Report, right: Report, store: Inspection) {
  const { initiated, deletes, responses, matched, responseFailures, wrongSocket } =
    gw.traffic.multipart();
  const elapsed = (item: Report["uploads"]["known"]) => ({
    rejectionMs: item?.rejectionMs,
    cleanupMs: item?.cleanupMs,
  });
  const { known, pending, lost } = store;
  if (!known || !pending || !lost) throw new Error("Missing store evidence");
  return {
    A: { known: elapsed(left.uploads.known), pending: elapsed(left.uploads.pending) },
    B: { markIsConservativeUpperBound: true, lost: elapsed(right.uploads.lost) },
    wire: {
      initiated,
      deletes,
      responses,
      matched,
      responseFailures,
      wrongSocket,
      newConnections: gw.gates.newConnections,
      lostDeletes: gw.gates.lostDeletes,
      released: gw.counts.released,
    },
    residual: {
      known: known.active,
      pending: pending.active,
      lost: lost.active,
      objects: known.objects + pending.objects + lost.objects,
    },
  };
}

// Never attach the caught exception. It can carry an HTTP body, URL or object ID.
export async function collectEvidence(steps: Observations) {
  const failures = new Set<string>();
  async function collect<T>(category: string, run: () => T | Promise<T>) {
    try {
      return await run();
    } catch {
      failures.add(category);
      return undefined;
    }
  }
  const { gw } = steps;
  const { gates, traffic } = gw;
  const roles = ["A", "B"] as const;
  let result: ReturnType<typeof summary> | undefined;
  try {
    await collect("preparation", steps.prepare);
    if (failures.size) {
      // A preflight failure cannot establish revocation. Still capture the
      // available snapshots before removing any control upload.
      gates.releaseAll();
      await Promise.all([
        collect("operator inspection", steps.inspect),
        ...roles.map((role) => collect(`read ${role}`, () => steps.read(role))),
      ]);
    } else {
      await collect("gate", steps.gate);
      gates.releaseAll();
      await Promise.all(
        roles.map(async (role) => {
          await collect(`unavailable ${role}`, () => steps.unavailable(role));
          await collect(`idle ${role}`, () => steps.idle(role));
        }),
      );
      // Post-exit observation only. These concurrent windows grant no cleanup
      // authority or time. The owner stamps prove the actual deadlines.
      await Promise.all([
        collect("download", () => waitFor(async () => gw.counts.released === 1, 10000)),
        collect("abort replies", () => waitFor(async () => traffic.complete(), 10000)),
        ...roles.map((role) =>
          collect(`terminal ${role}`, () =>
            waitFor(async () => {
              const current = await collect(`read ${role}`, () => steps.read(role));
              if (!current) throw new Error("Missing role report");
              const u = current.uploads;
              return role === "A" ? u.known?.terminal && u.pending?.terminal : u.lost?.terminal;
            }, 10000),
          ),
        ),
      ]);
      const [store, left, right] = await Promise.all([
        collect("operator inspection", steps.inspect),
        collect("read A", () => steps.read("A")),
        collect("read B", () => steps.read("B")),
      ]);
      if (left) await collect("terminal A", () => verifyOwner("A", left));
      if (right) await collect("terminal B", () => verifyOwner("B", right));
      await collect("wire", () => {
        expect(gw.counts).toEqual({ held: 1, released: 1 });
        expect(traffic.complete()).toBe(true);
        expect(traffic.multipart()).toMatchObject({
          initiated: 2,
          deletes: 2,
          responses: 2,
          matched: 2,
          wrongSocket: 0,
          responseFailures: 0,
        });
        expect(gates.newConnections).toBe(0);
        expect(gates.invalid).toBe(false);
        expect(gates.lostDeletes).toBe(0);
      });
      if (store)
        await collect("residue", () => {
          const empty = { objects: 0, active: 0, matched: false };
          expect(store).toEqual({
            known: empty,
            pending: empty,
            lost: { objects: 0, active: 1, matched: true },
          });
        });
      if (left && right && store)
        result = await collect("summary", () => summary(gw, left, right, store));
    }
  } finally {
    gates.releaseAll();
    await collect("operator dispose", steps.dispose);
  }
  if (failures.size || !result)
    throw new Error(`Multipart acceptance failed (${[...failures].sort().join(", ")})`);
  return result;
}
