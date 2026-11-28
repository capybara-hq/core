import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, rm } from "node:fs/promises";
import { join } from "node:path";

interface RetirementSubject {
  deviceId: string;
  credentialIdentity: string;
  generation: string;
}

interface RetirementReceipt extends RetirementSubject {
  version: 1;
  bindingId: string;
  successorGeneration: string;
  successorBindingId: string;
  checkpoint: string;
}

const GENERATION = /^[1-9][0-9]{0,15}$/;
const BINDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHECKPOINT = /^[0-9a-f]{64}$/;
const MAX_RECEIPT_BYTES = 4096;

function receiptPath(dir: string, subject: RetirementSubject): string {
  const key = [subject.deviceId, subject.credentialIdentity, subject.generation];
  const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return join(dir, `retirement-journal-${digest}.json`);
}

async function syncDirectory(dir: string): Promise<void> {
  const file = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Publishes one immutable receipt after the successor binding and journal checkpoint commit. */
export async function recordRetirement(dir: string, receipt: RetirementReceipt): Promise<void> {
  const path = receiptPath(dir, receipt);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(
      temp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(JSON.stringify(receipt));
      await file.sync();
    } finally {
      await file.close();
    }
    // Link is atomic and refuses to replace any pre-existing receipt.
    await link(temp, path);
    await syncDirectory(dir);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Reads exact durable evidence for this credential, even when its runtime starts unbound. */
export async function hasRetirement(
  dir: string,
  subject: RetirementSubject,
  current: { generation: string; bindingId: string },
): Promise<boolean> {
  try {
    const file = await open(
      receiptPath(dir, subject),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_RECEIPT_BYTES) return false;
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) return false;
      const r = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as RetirementReceipt;
      if (
        r?.version !== 1 ||
        Object.keys(r).length !== 8 ||
        !GENERATION.test(current.generation) ||
        !BINDING_ID.test(current.bindingId) ||
        r.deviceId !== subject.deviceId ||
        r.credentialIdentity !== subject.credentialIdentity ||
        r.generation !== subject.generation ||
        !GENERATION.test(r.generation) ||
        typeof r.bindingId !== "string" ||
        !BINDING_ID.test(r.bindingId) ||
        typeof r.successorGeneration !== "string" ||
        !GENERATION.test(r.successorGeneration) ||
        typeof r.successorBindingId !== "string" ||
        !BINDING_ID.test(r.successorBindingId) ||
        typeof r.checkpoint !== "string" ||
        !CHECKPOINT.test(r.checkpoint) ||
        BigInt(r.generation) >= BigInt(r.successorGeneration) ||
        BigInt(r.successorGeneration) > BigInt(current.generation) ||
        (r.successorGeneration === current.generation && r.successorBindingId !== current.bindingId)
      )
        return false;
      // A visible name may follow an interrupted directory sync. Verify durability anew.
      await file.sync();
      await syncDirectory(dir);
      return true;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
