// biome-ignore-all lint/suspicious/noExplicitAny: the pool carries no schema types
import { randomUUID } from "node:crypto";
import { type Kysely, sql } from "kysely";

/**
 * A retained platform credential version on a fresh route, written with the owner pool (no RLS
 * settings), for tests whose allocations need a real pin (0293: the platform pin references its
 * version). The ciphertext is opaque filler: nothing here opens it.
 */
export async function seedCloudVersion(
  pool: Kysely<any>,
  options: { version?: string; provider?: "device-e2b" | "device-docker"; route?: string } = {},
): Promise<{ version: string; route: string }> {
  const version = options.version ?? randomUUID();
  const route = options.route ?? randomUUID();
  if (!options.route)
    await sql`INSERT INTO capybara.device_cleanup_routes
 (route_version,provider,engine_id,deployment_id,endpoint_digest,credential_origin)
 VALUES (${route},${options.provider ?? "device-e2b"},gen_random_uuid(),gen_random_uuid(),${Buffer.alloc(32, 7)},'platform')`.execute(
      pool,
    );
  await sql`INSERT INTO capybara.device_cleanup_credentials(version_id,route_version,master_key_id,ciphertext)
 VALUES (${version},${route},'test-master',${Buffer.from([1])})`.execute(pool);
  return { version, route };
}
