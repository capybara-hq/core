import { type KeyObject, verify } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  authorize,
  cutoverDigest,
  cutoverMessage,
  type DirectoryApproval,
  type Reservation,
} from "../../devices/directory-cutover.js";
import { canonicalJson } from "../../tools/canonical-json.js";

const id = z.string().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative();
const signature = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const binding = { deployment: id, database: id, image: id, checkpointC: digest, generation: id };
const counts = z.tuple([count, count, count]);
const target = z.strictObject({
  orgId: id,
  id,
  deviceId: id,
  root: id,
  accountId: id,
  machineId: id,
  epoch: id,
  expiresAt: id,
});
const manifest = z.strictObject({
  controller: digest,
  volume: digest,
  configuration: digest,
  ...binding,
  roster: z.array(z.strictObject({ orgId: id, member: id.nullable() })),
  inventory: z.array(
    z.strictObject({
      orgId: id,
      member: id.nullable(),
      directories: counts,
      grants: counts,
      targets: z.array(target),
      targetDevices: z.array(id),
      blockers: z.array(id),
      ledger: z.array(z.strictObject({ kind: id, identity: id })),
    }),
  ),
});
const resume = z.strictObject({
  proof: z.strictObject({
    manifestDigest: digest,
    generation: id,
    pages: count,
    evidenceDigest: digest,
    handoff: digest,
  }),
  signature,
});
export const approvalSchema = z.strictObject({ manifest, signature, resume: resume.optional() });
const handoff = z.strictObject({
  previous: digest,
  generation: id,
  attempt: id,
  writeDeniedAt: count,
  terminatedAt: count,
  reconciledAt: count,
  termination: digest,
  reconciliation: digest,
  continuous: z.boolean(),
});
const permitSchema = z.strictObject({
  ...binding,
  manifestDigest: digest,
  attempt: id,
  slot: count,
  volume: digest,
  configuration: digest,
  reviewer: digest,
  until: count,
  prior: handoff.nullable(),
});
export const signedPermit = z.strictObject({ permit: permitSchema, signature });
export type Permit = z.infer<typeof permitSchema>;
export type Handoff = z.infer<typeof handoff>;
function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid maintenance reservation");
}
export function parseCanonical(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  requireProof(canonicalJson(parsed) === text);
  return parsed;
}
function file(path: string) {
  requireProof(lstatSync(path).isFile());
  return readFileSync(path, "utf8");
}
function save(path: string, record: string) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, record);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function fingerprint(key: KeyObject) {
  requireProof(key.type === "public" && key.asymmetricKeyType === "ed25519");
  return cutoverDigest(key.export({ format: "der", type: "spki" }).toString("base64"));
}

// The controller signs the exclusive DB gate. The independent reviewer signs D and
// each handoff. No private key or session-control privilege enters this context.
export function reserve(
  state: string,
  approval: DirectoryApproval,
  request: z.infer<typeof signedPermit>,
  reviewer: KeyObject,
  controller: KeyObject,
  checkLive: () => undefined,
): Reservation {
  const signed = signedPermit.parse(request);
  const { permit } = signed;
  requireProof(
    fingerprint(controller) !== fingerprint(reviewer) && fingerprint(reviewer) === permit.reviewer,
  );
  const controllerId = fingerprint(controller);
  requireProof(
    approval.manifest.controller === controllerId &&
      approval.manifest.volume === permit.volume &&
      approval.manifest.configuration === permit.configuration,
  );
  const chain: string[] = [];
  const seen = new Set<string>();
  const generations = new Set<string>();
  let previous: Permit | undefined;
  function accept(record: z.infer<typeof signedPermit>) {
    const p = record.permit;
    requireProof(
      verify(
        null,
        cutoverMessage("permit", cutoverDigest(p)),
        controller,
        Buffer.from(record.signature, "base64"),
      ),
    );
    requireProof(
      p.slot === chain.length &&
        !seen.has(p.attempt) &&
        p.deployment === permit.deployment &&
        p.database === permit.database &&
        p.volume === permit.volume &&
        p.configuration === permit.configuration &&
        p.reviewer === permit.reviewer &&
        p.manifestDigest === permit.manifestDigest &&
        p.image === permit.image &&
        p.checkpointC === permit.checkpointC,
    );
    if (previous) {
      const h = p.prior;
      requireProof(
        h &&
          h.previous === cutoverDigest(previous) &&
          h.attempt === previous.attempt &&
          h.generation === previous.generation &&
          h.continuous &&
          h.writeDeniedAt > 0 &&
          h.writeDeniedAt < h.terminatedAt &&
          h.terminatedAt < h.reconciledAt &&
          h.reconciledAt <= Date.now(),
      );
      requireProof(previous.generation === p.generation || !generations.has(p.generation));
    } else requireProof(p.prior === null && p.generation === approval.manifest.generation);
    seen.add(p.attempt);
    generations.add(p.generation);
    previous = p;
    chain.push(canonicalJson(record));
  }
  const identity = join(state, "identity");
  const path = (slot: number) => join(state, String(slot));
  function current(): undefined {
    requireProof(
      checkLive() === undefined &&
        Date.now() < permit.until &&
        permit.until - Date.now() <= 3600000,
    );
    requireProof(lstatSync(state).isDirectory() && file(identity) === permit.volume);
    // Unknown files, torn records, a sibling claim or a successor all stop traversal.
    requireProof(
      readdirSync(state).length === chain.length + 1 &&
        chain.every((body, i) => file(path(i)) === body),
    );
  }
  requireProof(readdirSync(state).length === permit.slot + 1);
  for (let i = 0; i < permit.slot; i++) accept(signedPermit.parse(parseCanonical(file(path(i)))));
  current();
  const reservation: Reservation = {
    ...permit,
    controller: controllerId,
    publicKey: reviewer,
    handoff: permit.prior ? cutoverDigest(permit) : null,
    assertHeld: current,
  };
  authorize({ approval, reservation });
  requireProof(
    (permit.prior?.reconciliation ?? null) === (approval.resume?.proof.evidenceDigest ?? null),
  );
  accept(signed);
  // All generations compete for the same next slot. Never delete or reclaim a
  // failed write. The external fence remains closed even after a successful exit.
  save(path(permit.slot), canonicalJson(signed));
  const dir = openSync(state, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
  current();
  return reservation;
}
