import { type RawBuilder, sql } from "kysely";

/** The classified writes of one stored event. A malformed breakdown leaves every write unclassified. */
export function cacheWriteTierRows(payload: RawBuilder<unknown>) {
  return sql`
    WITH entries AS (
      SELECT CASE WHEN jsonb_typeof(tier->'ttl') = 'number'
                  THEN (tier->>'ttl')::numeric END AS ttl,
             CASE WHEN jsonb_typeof(tier->'tokens') = 'number'
                  THEN (tier->>'tokens')::numeric END AS tokens
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(${payload}->'cacheWriteByTtl') = 'array'
             THEN ${payload}->'cacheWriteByTtl' ELSE '[]'::jsonb END
      ) AS tiers(tier)
    )
    SELECT ttl, tokens
    FROM entries
    WHERE (
      SELECT count(*) = count(DISTINCT ttl)
        AND bool_and(coalesce(ttl > 0 AND trunc(ttl) = ttl
                             AND tokens >= 0 AND trunc(tokens) = tokens, false))
        AND sum(tokens) = CASE WHEN jsonb_typeof(${payload}->'cacheWriteTokens') = 'number'
                              THEN (${payload}->>'cacheWriteTokens')::numeric END
      FROM entries
    )
  `;
}
