import { sql } from "kysely";

/** Bind a recovery to the complete stored proof, even when its signature cannot be parsed.
 * Both reads hash the same PostgreSQL jsonb representation. This is not a wire statement digest. */
export const privateHostProofDigest = sql<string>`encode(sha256(convert_to(signature::text, 'UTF8')), 'hex')`;

export interface PrivateHostPredecessor {
  host: string;
  id: string;
  digest: string;
}
