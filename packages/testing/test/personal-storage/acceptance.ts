import {
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { expect } from "vitest";
import type { TestS3 } from "../../src/containers.js";
import { knownKey, lostKey, type MultipartGates, pendingKey } from "./gates.js";
import { checkTiming, type Report } from "./observations.ts";

export function verifyOwners(a: Report, b: Report) {
  const clean = { begun: 1, beginFailed: 0, cleanupFailed: 0 };
  expect(a).toMatchObject({
    invalid: false,
    atRevokeRequest: clean,
    current: { cleanupFailed: 0 },
    uploads: { known: { begun: 1, beginFailed: 0 }, pending: { begun: 0 } },
  });
  expect(b).toMatchObject({
    invalid: false,
    atRevokeRequest: { ...clean, begun: 2 },
    current: { begun: 2, beginFailed: 0, cleanupFailed: 1 },
    uploads: { healthy: { begun: 1, connects: 1 }, lost: { begun: 1, beginFailed: 0 } },
  });
  for (const label of ["known", "pending", "lost"] as const) {
    const report = label === "lost" ? b : a;
    const item = report.uploads[label];
    expect(checkTiming(report, label), JSON.stringify(item)).toBe(true);
    const positive = label !== "lost";
    expect(item?.terminal).toMatchObject({
      reason: positive ? "abort_acknowledged" : "connection_lost",
      idBound: true,
      claimed: positive,
      handedOff: positive,
      acknowledged: positive,
    });
  }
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
