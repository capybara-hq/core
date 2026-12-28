import { IMAGE_MEDIA_TYPES } from "./media.js";
import type {
  EmbedRequest,
  EmbedResult,
  ImageAspectRatio,
  ImageGenerateRequest,
  ImageSize,
  ModelCacheInfo,
  ModelEmbeddingInfo,
  ModelImageGenerationInfo,
  ModelUsage,
} from "./types.js";

const isPositiveInt = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n > 0;

function validateCacheTtlOptions(ttlOptions: unknown): string | null {
  if (!Array.isArray(ttlOptions)) return "cache.ttlOptions must be an array";
  for (const [i, ttl] of ttlOptions.entries()) {
    if (!isPositiveInt(ttl)) return `cache.ttlOptions[${i}] must be a positive integer (seconds)`;
    const prev = ttlOptions[i - 1];
    if (i > 0 && prev !== undefined && ttl <= prev) {
      return "cache.ttlOptions must be ascending and unique";
    }
  }
  return null;
}

function validateCacheDefaultTtl(cache: ModelCacheInfo): string | null {
  if (cache.defaultTtl === undefined) return null;
  if (!isPositiveInt(cache.defaultTtl)) {
    return "cache.defaultTtl must be a positive integer (seconds)";
  }
  if (cache.ttlOptions.length > 0 && !cache.ttlOptions.includes(cache.defaultTtl)) {
    return "cache.defaultTtl must be one of cache.ttlOptions";
  }
  return null;
}

function validateCacheConsistency(cache: ModelCacheInfo): string | null {
  if (cache.mechanism === "none") {
    if (cache.ttlOptions.length > 0) return 'cache.mechanism "none" takes no ttlOptions';
    if (cache.guaranteed) return 'cache.guaranteed must be false with mechanism "none"';
  }
  if (cache.ttlOptions.length > 0 && cache.defaultTtl === undefined) {
    return "cache.defaultTtl is required when cache.ttlOptions is non-empty";
  }
  if (cache.guaranteed && cache.ttlOptions.length === 0 && cache.defaultTtl === undefined) {
    return "cache.guaranteed needs a known lifetime (ttlOptions or defaultTtl)";
  }
  return null;
}

/**
 * Checks a model's cache declaration: positive integer TTLs, `ttlOptions` ascending and unique,
 * `defaultTtl` present and among the options when options exist, `none` with no options and no
 * guarantee, a guarantee only with a known lifetime, `minTokens` a positive integer. Returns the
 * first problem (naming the field), or `null` when valid.
 */
export function validateModelCache(cache: ModelCacheInfo | undefined): string | null {
  if (cache === undefined) return null;
  if (typeof cache !== "object" || cache === null || Array.isArray(cache)) {
    return "cache must be an object";
  }
  if (!["explicit", "implicit", "none"].includes(cache.mechanism)) {
    return `cache.mechanism must be "explicit", "implicit" or "none"`;
  }
  const ttlErr = validateCacheTtlOptions(cache.ttlOptions);
  if (ttlErr !== null) return ttlErr;
  const defaultErr = validateCacheDefaultTtl(cache);
  if (defaultErr !== null) return defaultErr;
  if (!["request_start", "unknown"].includes(cache.ttlClock)) {
    return `cache.ttlClock must be "request_start" or "unknown"`;
  }
  for (const field of ["ttlIsMinimum", "refreshOnHit", "guaranteed"] as const) {
    if (typeof cache[field] !== "boolean") return `cache.${field} must be a boolean`;
  }
  if (cache.minTokens !== undefined && !isPositiveInt(cache.minTokens)) {
    return "cache.minTokens must be a positive integer";
  }
  return validateCacheConsistency(cache);
}

/**
 * Checks `usage.cacheWriteByTtl` when present: positive integer `ttl`s, each once; non-negative
 * integer `tokens`; the tokens sum to `cacheWriteTokens`. Returns the first problem, or `null`.
 */
export function validateCacheWriteByTtl(usage: ModelUsage): string | null {
  if (typeof usage !== "object" || usage === null) return "usage must be an object";
  const tiers = usage.cacheWriteByTtl;
  if (tiers === undefined) return null;
  if (!Array.isArray(tiers)) return "cacheWriteByTtl must be an array";
  const seen = new Set<number>();
  let sum = 0;
  for (const [i, tier] of tiers.entries()) {
    if (typeof tier !== "object" || tier === null) return `cacheWriteByTtl[${i}] must be an object`;
    if (!isPositiveInt(tier.ttl)) {
      return `cacheWriteByTtl[${i}].ttl must be a positive integer (seconds)`;
    }
    if (seen.has(tier.ttl)) return `cacheWriteByTtl has ttl ${tier.ttl} twice`;
    seen.add(tier.ttl);
    if (typeof tier.tokens !== "number" || !Number.isInteger(tier.tokens) || tier.tokens < 0) {
      return `cacheWriteByTtl[${i}].tokens must be a non-negative integer`;
    }
    sum += tier.tokens;
  }
  if (sum !== usage.cacheWriteTokens) {
    return `cacheWriteByTtl sums to ${sum}, not cacheWriteTokens ${usage.cacheWriteTokens}`;
  }
  return null;
}

/**
 * Checks an embedding result against its request and the model's embedding facts. Returns null when
 * valid, else the reason: wrong vector count, wrong dimension, or a non-finite number.
 */
export function validateEmbedResult(
  req: EmbedRequest,
  info: ModelEmbeddingInfo,
  res: EmbedResult,
): string | null {
  if (res.vectors.length !== req.input.length) {
    return `vector count ${res.vectors.length} does not match input count ${req.input.length}`;
  }
  const dims = req.dimensions ?? info.defaultDimensions;
  for (let i = 0; i < res.vectors.length; i++) {
    const v = res.vectors[i] as number[];
    if (v.length !== dims) {
      return `vector ${i} has dimension ${v.length}, expected ${dims}`;
    }
    for (const x of v) {
      if (typeof x !== "number" || !Number.isFinite(x)) {
        return `vector ${i} holds a non-finite number`;
      }
    }
  }
  return null;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const isImageSize = (s: unknown): s is ImageSize =>
  typeof s === "object" &&
  s !== null &&
  Number.isInteger((s as ImageSize).width) &&
  Number.isInteger((s as ImageSize).height) &&
  (s as ImageSize).width > 0 &&
  (s as ImageSize).height > 0;

/** True when `x` is a well-formed {@link ModelImageGenerationInfo}. */
export function isValidImageGenerationInfo(x: unknown): x is ModelImageGenerationInfo {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  if (!Array.isArray(o.sizes) || o.sizes.length === 0 || !o.sizes.every(isImageSize)) return false;
  if (!isImageSize(o.defaultSize)) return false;
  const d = o.defaultSize;
  if (!o.sizes.some((s: ImageSize) => s.width === d.width && s.height === d.height)) return false;
  if (!Number.isInteger(o.maxImages) || (o.maxImages as number) < 1) return false;
  if (!Number.isInteger(o.maxReferenceImages) || (o.maxReferenceImages as number) < 0) {
    return false;
  }
  return (
    Array.isArray(o.outputMediaTypes) &&
    o.outputMediaTypes.length > 0 &&
    o.outputMediaTypes.every((t) => (IMAGE_MEDIA_TYPES as readonly unknown[]).includes(t))
  );
}

function validateImageUsage(usage: unknown): string | null {
  if (typeof usage !== "object" || usage === null) return "result has no usage object";
  const u = usage as Record<string, unknown>;
  const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]) {
    if (!count(u[field])) {
      return `usage.${field} is ${String(u[field])}, not a non-negative integer`;
    }
  }
  if (u.outputImages !== undefined && !count(u.outputImages)) {
    return `usage.outputImages is ${String(u.outputImages)}, not a non-negative integer`;
  }
  return null;
}

/**
 * Checks an image generation result against its request and the model's facts. Returns null when
 * valid, else the reason: wrong image count, an undeclared media type, data that is not base64,
 * or a `usage` that is not an object whose token counts (and `outputImages`, when present) are
 * non-negative integers (a caller records usage from it, so it is checked before anything is).
 */
export function validateImageGenerateResult(
  req: ImageGenerateRequest,
  info: ModelImageGenerationInfo,
  res: unknown,
): string | null {
  const images = (res as { images?: unknown } | null)?.images;
  if (!Array.isArray(images)) return "result has no images array";
  if (images.length !== req.n) return `expected ${req.n} images, got ${images.length}`;
  for (let i = 0; i < images.length; i++) {
    const img = images[i] as { mediaType?: unknown; data?: unknown } | null;
    const type = img?.mediaType;
    if (typeof type !== "string" || !(info.outputMediaTypes as string[]).includes(type)) {
      return `image ${i} has media type ${String(type)}, not one of ${info.outputMediaTypes.join(", ")}`;
    }
    if (typeof img?.data !== "string" || !BASE64.test(img.data)) {
      return `image ${i} data is not base64`;
    }
  }
  return validateImageUsage((res as { usage?: unknown }).usage);
}

/**
 * Chooses an output size: an exact `size` must be one the model offers; an `aspectRatio` picks the
 * closest declared ratio (ties by area closest to the default's, then declaration order); neither
 * gives the default size.
 */
export function pickImageSize(
  info: ModelImageGenerationInfo,
  opts: { size?: ImageSize; aspectRatio?: ImageAspectRatio },
): { ok: true; size: ImageSize } | { ok: false; error: string } {
  const fmt = (s: ImageSize) => `${s.width}x${s.height}`;
  const { size, aspectRatio } = opts;
  if (size) {
    const hit = info.sizes.find((s) => s.width === size.width && s.height === size.height);
    if (hit) return { ok: true, size: hit };
    return {
      ok: false,
      error: `Size ${fmt(size)} is not offered by this model; use one of ${info.sizes.map(fmt).join(", ")}.`,
    };
  }
  if (!aspectRatio) return { ok: true, size: info.defaultSize };
  const [rw, rh] = aspectRatio.split(":").map(Number) as [number, number];
  const target = Math.log(rw / rh);
  const area = info.defaultSize.width * info.defaultSize.height;
  let best = info.defaultSize;
  let bestDiff = Number.POSITIVE_INFINITY;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const s of info.sizes) {
    const diff = Math.abs(Math.log(s.width / s.height) - target);
    const areaDiff = Math.abs(s.width * s.height - area);
    if (diff < bestDiff - 1e-9 || (Math.abs(diff - bestDiff) <= 1e-9 && areaDiff < bestArea)) {
      best = s;
      bestDiff = diff;
      bestArea = areaDiff;
    }
  }
  return { ok: true, size: best };
}
