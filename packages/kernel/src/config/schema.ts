import { isIP } from "node:net";
import {
  CATALOG_ITEM_NAME_RE,
  DOCUMENT_MEDIA_TYPES,
  EXTENSION_NAME_RE,
  IMAGE_MEDIA_TYPES,
  platformOnly,
  TOOL_TIMEOUT_MAX_MS,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { AllowedProfilesSchema } from "../conversations/permission-profiles.schemas.js";
import { LOG_FORMATS, LOG_LEVELS } from "../log.js";
import {
  PRIVATE_ENDPOINT_ALIAS_RE,
  PRIVATE_ENDPOINT_METHODS,
  PRIVATE_ENDPOINT_OPERATIONS,
  privateEndpointOriginProblem,
  privateEndpointPathPrefixProblem,
  UPGRADE_TOKEN_RE,
} from "../net/private-endpoints.js";
import { noProxyEntryProblem, proxyUrlProblem } from "../net/proxy.js";
import {
  isLoopbackAddress,
  isLoopbackHost,
  normalizeHost,
  privateHostEntryProblem,
} from "../net/public-address.js";
import { NetworkModeSchema, PlatformNetworkHostsSchema } from "../orgs/device-network-setting.js";
import { autoApproveRefusal, isOfficialImage } from "./auto-approve.js";
import {
  CAPACITY_FIELD_NAMES,
  CAPACITY_FIELDS,
  CAPACITY_LANE_CLASSES,
  CAPACITY_LANE_MODES,
  CAPACITY_PRESETS,
  type CapacityField,
  capacityDescription,
  DEFAULT_CAPACITY_PRESET,
  noteConfigFallback,
} from "./capacity-presets.js";
import { insecureLoopbackRefusal } from "./insecure-loopback.js";

/** 配置字段的元信息：是否可热更新、是否敏感、说明。 */
export interface FieldMeta {
  [key: string]: unknown;
  hot?: boolean;
  secret?: boolean;
  description: string;
}

/**
 * 构造给 Zod 4 `.meta()` 使用的字段元信息。
 * 用法：`z.string().meta(meta({ secret: true, description: "..." }))`。
 */
export function meta(opts: FieldMeta): FieldMeta {
  return { ...opts };
}

/**
 * `extensionHost.capacity` (platform-only: kernel config is never org-overridable). Every field is
 * optional: unset means the preset's value (`resolveCapacity`). An invalid value never fails
 * startup or a hot reload: it is caught per field, noted for the config service's warning and
 * resolved from the preset. An unknown key is dropped with a warning and the valid explicit fields
 * stay; only a section that is not an object at all falls back whole.
 */
const capacityShape = {
  preset: platformOnly(
    z
      .enum(CAPACITY_PRESETS)
      .optional()
      .catch(() => {
        noteConfigFallback("extensionHost.capacity.preset");
        return undefined;
      })
      .meta(
        meta({
          description: `Capacity preset that sets every default under extensionHost.capacity: dev (laptops and CI), standard (up to 10k members) or large (10k to 100k members). Unset or invalid means ${DEFAULT_CAPACITY_PRESET}; a field set explicitly wins over its preset value. Changing it needs a restart`,
        }),
      ),
  ),
  lanes: z
    .strictObject({
      mode: platformOnly(
        z
          .enum(CAPACITY_LANE_MODES)
          .optional()
          .catch(() => {
            noteConfigFallback("extensionHost.capacity.lanes.mode");
            return undefined;
          })
          .meta(
            meta({
              description:
                "Both auto (default) and dedicated run isolated lanes in separate processes per organization. Changes require a restart",
            }),
          ),
      ),
    })
    .optional()
    .catch(() => {
      noteConfigFallback("extensionHost.capacity.lanes");
      return undefined;
    }),
  laneClass: platformOnly(
    z
      .enum(CAPACITY_LANE_CLASSES)
      .optional()
      .catch(() => {
        noteConfigFallback("extensionHost.capacity.laneClass");
        return undefined;
      })
      .meta(
        meta({
          description:
            "Deployment-wide lane class override for isolated revisions. Auto selects stream for model providers and channels and standard for other points; missing or invalid values use auto",
        }),
      ),
  ),
  ...(Object.fromEntries(
    CAPACITY_FIELD_NAMES.map((field) => [
      field,
      platformOnly(
        z
          .number()
          .int()
          .min(CAPACITY_FIELDS[field].min)
          .max(CAPACITY_FIELDS[field].max)
          .optional()
          .catch(() => {
            noteConfigFallback(`extensionHost.capacity.${field}`);
            return undefined;
          })
          .meta(meta({ hot: CAPACITY_FIELDS[field].hot, description: capacityDescription(field) })),
      ),
    ]),
  ) as {
    [K in CapacityField]: z.ZodCatch<z.ZodOptional<z.ZodNumber>>;
  }),
};
const capacityLenient = z.object(capacityShape);
const capacitySchema = z
  .strictObject(capacityShape)
  .catch((ctx) => {
    const input = ctx.value;
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      noteConfigFallback("extensionHost.capacity");
      return {} as never;
    }
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(capacityShape, key)) noteConfigFallback(`extensionHost.capacity.${key}`);
    }
    return capacityLenient.parse(input) as never;
  })
  .prefault({} as never);

/** 校验 base64 主密钥解码后恰为 32 字节。 */
function isValidMasterKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  return Buffer.from(value, "base64").length === 32;
}

/** Schemes an app redirect URI never uses: the consent page navigates to it. */
const UNSAFE_REDIRECT_RE = /^\s*(?:javascript|data|vbscript|file):/i;
/** A bootstrap batch review hash (`extensions/bootstrap-review.ts`): `bootstrap:v1:<sha256 hex>`. */
export const BOOTSTRAP_REVIEW_HASH_RE = /^bootstrap:v1:[0-9a-f]{64}$/;

/** `sandbox.limits.maxCommandSeconds` 的默认值。 */
export const DEFAULT_MAX_COMMAND_SECONDS = 7200;

/** access token 寿命上限（秒）；会话吊销标记的 TTL 按它计算，与实例当前配置无关。 */
export const ACCESS_TOKEN_TTL_MAX_SECONDS = 3600;

/** `attachments.requestMediaBytes` 的上限（24 MiB）：base64 后约 32 MiB，是常见供应商的请求上限。 */
export const REQUEST_MEDIA_BYTES_MAX = 25_165_824;

/**
 * The content types accepted for chat attachments by default: the model's media types, plus the
 * office and archive formats people hand an agent to process with code (the model only gets a
 * reference to those). Deployments extend or narrow the list in `attachments.allowedTypes`.
 */
export const DEFAULT_ATTACHMENT_TYPES = [
  ...IMAGE_MEDIA_TYPES,
  ...DOCUMENT_MEDIA_TYPES,
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "application/json",
] as const;

/**
 * The default file extensions a chat attachment may carry (lower case, no dot). Source files and
 * office documents arrive with content types that disagree across browsers and operating systems
 * (`text/x-python`, `application/x-python`, `application/octet-stream`; a `.ts` can come as
 * `video/mp2t`), so the extension is the reliable half of the accept rule. Executables are
 * deliberately absent.
 */
export const DEFAULT_ATTACHMENT_EXTENSIONS = [
  // office documents
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "rtf",
  // archives
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  // documents and text
  "txt",
  "md",
  "markdown",
  "rst",
  "tex",
  "adoc",
  "csv",
  "tsv",
  "html",
  "htm",
  "xhtml",
  "xml",
  "xsd",
  "xsl",
  "svg",
  "css",
  "scss",
  "sass",
  "less",
  // data and configuration
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "sql",
  // source code
  "py",
  "pyi",
  "ipynb",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "mts",
  "cts",
  "tsx",
  "vue",
  "svelte",
  "java",
  "kt",
  "kts",
  "scala",
  "groovy",
  "gradle",
  "go",
  "rs",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "cs",
  "fs",
  "vb",
  "rb",
  "php",
  "pl",
  "swift",
  "lua",
  "r",
  "jl",
  "dart",
  "ex",
  "exs",
  "erl",
  "hs",
  "clj",
  "cljs",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "diff",
  "patch",
  "log",
  "graphql",
  "gql",
  "proto",
  "tf",
  "tfvars",
  "mk",
] as const;

/**
 * A chat attachment content type: a lower-case `type/subtype` (RFC 6838 restricted names), with no
 * parameters and no whitespace.
 */
const contentType = () =>
  z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/,
      "must be a lower-case content type (type/subtype, no parameters)",
    );

/** `packages.maxBytes` 的默认值（插件包 tgz 的大小上限）；`check:plugin-pack` 用同一个值。 */
export const PACKAGES_MAX_BYTES_DEFAULT = 52_428_800;

/**
 * The default of `marketplaces.official.url`: the official plugins repository, a git marketplace
 * (spec §5.5). `marketplaces.official.enabled` is on by default; offline deployments and tests turn
 * it off.
 */
export const MARKETPLACE_OFFICIAL_URL_DEFAULT = "https://github.com/capybara-hq/plugins.git";

/**
 * Whether a marketplace URL names a git repository: its path ends in `.git` (the rule of the
 * catalog's `marketplaceForm` for a full URL; the `owner/repo` shorthand is not a URL and cannot be
 * configured here).
 */
const isGitMarketplaceUrl = (url: string): boolean => {
  try {
    return /\.git\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
};
/** 每个清单来源最多的镜像数。 */
export const MARKETPLACE_MAX_MIRRORS = 5;

const masterKey = z
  .string()
  .refine(isValidMasterKey, { message: "must be base64 that decodes to exactly 32 bytes" });

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * Why a `marketplaces.allowedHosts` entry is refused, or undefined: a hostname or an IP address
 * (IPv6 without brackets), never a port, scheme or path (entries are compared with the URL's
 * hostname only).
 */
export function allowedHostProblem(entry: string): string | undefined {
  if (isIP(entry) !== 0) return undefined;
  if (entry.startsWith("[")) {
    return `"${entry}": write an IPv6 address without brackets (e.g. ::1)`;
  }
  if (/[/:]/.test(entry)) {
    return `"${entry}": write only the host name, without a scheme, port or path (ports are not compared)`;
  }
  if (!HOSTNAME_RE.test(entry)) return `"${entry}" is not a hostname or an IP address`;
  return undefined;
}

/** proxy-addr's named ranges, which Fastify's trustProxy also accepts. */
const TRUST_PROXY_NAMES = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * The IPv4 address carried by an IPv4-mapped IPv6 address (`::ffff:0:0/96`) in any spelling
 * (`::ffff:10.0.0.1`, `::ffff:a00:1`, `0:0:0:0:0:ffff:10.0.0.1`), else undefined. Parsed, not matched
 * as text: proxy-addr unwraps every spelling, so a regex on one spelling lets the others through.
 */
function mappedIpv4(addr: string): string | undefined {
  if (isIP(addr) !== 6) return undefined;
  let s = addr.toLowerCase().split("%")[0] ?? "";
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted !== null) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.slice(2).map(Number);
    s = `${dotted[1]}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }
  const [head = "", tail] = s.split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === undefined || tail === "" ? [] : tail.split(":");
  const words =
    tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  if (words.length !== 8) return undefined;
  const n = words.map((w) => Number.parseInt(w, 16));
  if (n.slice(0, 5).some((x) => x !== 0) || n[5] !== 0xffff) return undefined;
  const [hi = 0, lo = 0] = n.slice(6);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

/**
 * Why an `http.trustProxy` list entry is refused, or undefined when it is an IP, a CIDR or a named
 * range. A /0 prefix is refused: it trusts every address, so any client could forge the header.
 */
export function trustProxyEntryProblem(entry: string): string | undefined {
  if (TRUST_PROXY_NAMES.has(entry)) return undefined;
  const [addr = "", range, extra] = entry.split("/");
  const family = isIP(addr);
  if (family === 0 || extra !== undefined) return `"${entry}" is not an IP address or CIDR`;
  if (range === undefined) return undefined;
  let bits: number;
  if (/^\d+$/.test(range)) {
    bits = Number(range);
  } else if (family === 4 && isIP(range) === 4) {
    // A dotted netmask (10.0.0.0/255.0.0.0), as proxy-addr accepts: it must be contiguous.
    const mask = range.split(".").reduce((n, o) => n * 256 + Number(o), 0);
    const ones = mask.toString(2).replace(/^0+/, "");
    if (mask !== 0 && (ones.length !== 32 || /01/.test(ones))) {
      return `"${entry}" has a non-contiguous netmask`;
    }
    bits = mask === 0 ? 0 : (ones.match(/1/g) ?? []).length;
  } else {
    return `"${entry}" is not an IP address or CIDR`;
  }
  if (bits > (family === 6 ? 128 : 32)) return `"${entry}" has an out-of-range prefix`;
  // proxy-addr turns an IPv4-mapped IPv6 range (::ffff:a.b.c.d/N, any spelling) into the IPv4
  // range /N-96.
  const mapped = mappedIpv4(addr) !== undefined;
  if (bits === 0 || (mapped && bits === 96)) {
    return `"${entry}" trusts every address; list the proxies' own addresses or CIDRs`;
  }
  // Between /1 and /95 a mapped prefix has no IPv4 equivalent.
  if (mapped && bits < 96) return `"${entry}" has an out-of-range prefix`;
  return undefined;
}

/** An http or https origin: no path, query, fragment or credentials. */
function httpOrigin() {
  return z.url({ protocol: /^https?$/ }).refine(
    (u) => {
      const x = URL.canParse(u) ? new URL(u) : null;
      return x !== null && x.pathname === "/" && !x.search && !x.hash && !x.username && !x.password;
    },
    { message: "must be an origin: no path, query, fragment or credentials" },
  );
}

const dnsLabel = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/);
const objectName = z
  .string()
  .max(253)
  .refine((s) => s.split(".").every((part) => dnsLabel.safeParse(part).success));
const cidrs = z.array(z.union([z.cidrv4(), z.cidrv6()]));
function clusterField<T extends z.ZodType>(schema: T, description: string) {
  return platformOnly(schema.meta(meta({ description })));
}
const runtimeClass = clusterField(
  objectName
    .refine(
      (name) => name !== "capybara-probe-foreign" && name !== "capybara-probe-runc",
      "Probe RuntimeClasses are reserved for dry-run admission checks",
    )
    .default("capybara-gvisor"),
  "Name of the sandbox RuntimeClass with the runsc handler.",
);
const deviceCluster = z
  .strictObject({
    namespace: clusterField(
      dnsLabel.default("capybara-devices"),
      "Dedicated namespace for Kubernetes devices.",
    ),
    runtimeClass,
    storageClass: clusterField(
      objectName.default("sandbox-block"),
      "StorageClass for device block storage.",
    ),
    storageMinimumMb: clusterField(
      z.int().nonnegative().default(0),
      "Minimum device volume claim in MiB.",
    ),
    egressDeniedCidrs: clusterField(cidrs.default([]), "Additional CIDRs denied to device egress."),
    apiServerPublicCidrs: clusterField(
      cidrs.default([]),
      "Public Kubernetes API server CIDRs always denied to devices.",
    ),
    imagePullSecret: clusterField(
      z.union([z.literal(""), objectName]).default(""),
      "Optional image pull Secret name in the device namespace.",
    ),
    launchWaitMs: clusterField(
      z.int().positive().max(2147483647).default(120000),
      "Device startup deadline in milliseconds including image pull and layout.",
    ),
    maxConcurrentExecs: clusterField(
      z.int().positive().default(64),
      "Maximum concurrent device exec streams per replica.",
    ),
    serviceAccount: clusterField(
      objectName.default("capybara-device"),
      "Unprivileged service account for device pods.",
    ),
  })
  .prefault({});
function resourceClass(memory: string, cpu: string) {
  return z
    .strictObject({
      memory: clusterField(
        z
          .string()
          .regex(/^[1-9]\d{0,7}Mi$/)
          .refine((s) => Number(s.slice(0, -2)) >= 64)
          .default(memory),
        "Memory limit and request in MiB (Mi suffix, minimum 64Mi).",
      ),
      cpu: clusterField(
        z
          .string()
          .regex(/^[1-9]\d{2,6}m$/)
          .default(cpu),
        "CPU limit and request in millicores (m suffix, minimum 100m).",
      ),
    })
    .prefault({});
}
const sandboxCluster = z.strictObject({
  namespace: clusterField(
    dnsLabel.default("capybara-sandboxes"),
    "Dedicated namespace for isolated extensions.",
  ),
  runtimeClass,
  imageRepository: clusterField(
    z
      .string()
      .max(255)
      .regex(/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/)
      .default("ghcr.io/capybara-hq/capybara-extension-runtime"),
    "Runtime image repository without tag or digest.",
  ),
  imagePullSecrets: clusterField(
    z.array(objectName).default([]),
    "Image pull Secret names in the sandbox namespace.",
  ),
  linkPort: clusterField(
    z.int().min(1).max(65535).default(7443),
    "Sandbox TLS listener port on this replica.",
  ),
  podIp: clusterField(
    z
      .string()
      .refine((v) => isIP(v) !== 0 && !isLoopbackAddress(v) && v !== "0.0.0.0" && v !== "::"),
    "This replica's pod IP from the downward API.",
  ),
  classes: z
    .strictObject({
      standard: resourceClass("192Mi", "500m"),
      stream: resourceClass("384Mi", "1000m"),
      control: resourceClass("192Mi", "500m"),
    })
    .prefault({}),
  maxConcurrentLaunches: clusterField(
    z.int().positive().max(64).default(8),
    "Maximum concurrent sandbox launches per replica.",
  ),
  launchWaitMs: clusterField(
    z.int().positive().max(2147483647).default(5000),
    "Time in milliseconds to wait for a sandbox pod to run.",
  ),
});
export type SandboxClusterConfig = z.infer<typeof sandboxCluster>;

export const KernelConfigSchema = z.strictObject({
  platform: z
    .strictObject({
      name: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "The platform's display name (1 to 64 characters): the product name people see in the web app, the installed web app and native clients (GET /api/v1/meta), IM bot replies, git gateway messages, OAuth client registrations and the attribution defaults; unset: Capybara",
          }),
        ),
    })
    .prefault({} as never),
  deployment: z
    .strictObject({
      id: platformOnly(
        z
          .uuid()
          .optional()
          .meta(
            meta({
              description:
                "This deployment's identity (a UUID the installer writes into .env as CAPYBARA_DEPLOYMENT_ID), shared by every device transport: the Docker route compares it with the device-engine guard's answer and the Engine pairing record, and cloud routes stamp it on what they create. Unset means no Docker or cloud device route is available",
            }),
          ),
      ),
    })
    .prefault({} as never),
  db: z
    .strictObject({
      url: z
        .string()
        .min(1)
        .meta(meta({ secret: true, description: "PostgreSQL runtime connection URL" })),
      migrationUrl: z
        .string()
        .min(1)
        .optional()
        .meta(
          meta({
            secret: true,
            description: "PostgreSQL owner connection URL for capybara migrate only",
          }),
        ),
      provisionerUrl: z
        .string()
        .min(1)
        .optional()
        .meta(
          meta({
            secret: true,
            description:
              "PostgreSQL connection URL of the capybara_provisioner login that manages the dedicated extension logins, for init and the worker role only; required by the worker role",
          }),
        ),
      extensionConnectionLimit: z
        .number()
        .int()
        .min(2)
        .max(1000)
        .default(32)
        .meta(
          meta({
            description:
              "Maximum PostgreSQL sessions per extension across replicas, workers, lanes, and migrations",
          }),
        ),
      extensionStatementTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(2_147_483_647)
        .default(60_000)
        .meta(
          meta({
            description:
              "Default statement timeout for each dedicated extension login in milliseconds",
          }),
        ),
      extensionIdleTransactionTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(2_147_483_647)
        .default(30_000)
        .meta(
          meta({
            description:
              "Default idle-in-transaction timeout for each dedicated extension login in milliseconds",
          }),
        ),
      extensionTempFileLimitKb: z
        .number()
        .int()
        .positive()
        .max(2_147_483_647)
        .default(65_536)
        .meta(
          meta({
            description:
              "Temporary file budget for each dedicated extension database session in KiB",
          }),
        ),
      extensionPoolMax: z
        .number()
        .int()
        .positive()
        .default(2)
        .meta(
          meta({
            description: "Maximum PostgreSQL connections per active extension instance",
          }),
        ),
      poolMax: z
        .number()
        .int()
        .positive()
        .default(10)
        .meta(meta({ description: "Maximum PostgreSQL pool size" })),
      connectTimeoutMs: z
        .number()
        .int()
        .positive()
        .default(5000)
        .meta(meta({ description: "PostgreSQL connect timeout in milliseconds" })),
      idleTimeoutMs: z
        .number()
        .int()
        .positive()
        .default(60_000)
        .meta(
          meta({
            description:
              "How long an idle PostgreSQL connection stays in the pool, in milliseconds",
          }),
        ),
      rlsOwnerRole: z
        .string()
        .min(1)
        .default("capybara_owner")
        .meta(
          meta({
            description:
              "PostgreSQL role expected to own the kernel schema and org tables in enforce mode",
          }),
        ),
      rls: z
        .enum(["off", "scoped", "enforce"])
        .default("enforce")
        .meta(
          meta({
            description:
              "PostgreSQL row-level security mode where off leaves scope unset, scoped sets transaction-local scope while policies admit all rows, and enforce filters by transaction-local scope. Enforce requires the owner migration and enabled and forced org policies at startup. Every mode requires session-capable connections (no transaction-mode pooler such as PgBouncer pool_mode = transaction): recurring reads are prepared per session, and in both scoped modes ordinary standalone queries share a round trip with their scope setup.",
          }),
        ),
    })
    .superRefine((db, ctx) => {
      // db.provisionerUrl is required by the worker role (checked at the kernel build, which
      // knows the roles: provisionerUrlProblem) and by init.
      if (!URL.canParse(db.url))
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "db.url must be a postgres:// URL: extension logins connect to its endpoint",
        });
    })
    .prefault({} as never),
  redis: z
    .strictObject({
      url: z
        .string()
        .min(1)
        .meta(meta({ secret: true, description: "Redis connection URL" })),
    })
    .prefault({} as never),
  masterKey: masterKey.meta(
    meta({ secret: true, description: "Base64 master key (32 bytes) for secret encryption" }),
  ),
  masterKeyPrevious: z
    .array(masterKey)
    .default([])
    .meta(meta({ secret: true, description: "Previous master keys kept during rotation" })),
  extensions: z
    .array(z.string())
    .default([])
    .meta(meta({ description: "Local packed extension tarball paths or file URLs to load" })),
  extensionConfig: z
    .record(z.string(), z.unknown())
    .default({})
    .meta(meta({ description: "Deployment-level config keyed by extension name" })),
  extensionHost: z
    .strictObject({
      dir: z
        .string()
        .min(1)
        .default(".capybara/plugins")
        .meta(
          meta({
            description:
              "Local directory where each replica unpacks installed extension packages (<dir>/<name>/<first 16 hex of sha256>/), relative to the working directory unless absolute (the image sets /var/lib/capybara/plugins); safe to wipe, replicas re-download from the package store",
          }),
        ),
      isolation: z
        .strictObject({
          backend: clusterField(
            z.enum(["engine", "kubernetes"]).default("engine"),
            "Isolation backend for this deployment.",
          ),
          kubernetes: sandboxCluster.optional(),
          runtime: z
            .enum(["userns", "runsc"])
            .optional()
            .meta(
              meta({
                description:
                  "Extension isolation runtime required from the guard. Defaults to userns. Use userns on the dedicated Engine or runsc with --oci-seccomp on the shared Engine.",
              }),
            ),
          engineUrl: z
            .url({ protocol: /^http$/ })
            .refine((value) => {
              const url = new URL(value);
              return (
                !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
              );
            }, "Use an HTTP origin without credentials, path, query, or fragment")
            .optional()
            .meta(
              meta({
                description: "Private HTTP origin of the restricted extension Engine API proxy.",
              }),
            ),
          image: z
            .string()
            .regex(/^sha256:[a-f0-9]{64}$/)
            .meta(
              meta({
                description: "Immutable Engine image ID or Kubernetes runtime image digest.",
              }),
            ),
          socketDir: z
            .string()
            .min(1)
            .optional()
            .meta(
              meta({
                description:
                  "Short absolute directory shared with the supervisor daemon for private per-lane PostgreSQL sockets.",
              }),
            ),
          postgresSocket: z
            .string()
            .min(1)
            .optional()
            .meta(
              meta({
                description:
                  "Absolute path to the PostgreSQL Unix socket (.s.PGSQL.<port>) the kernel's isolated PostgreSQL multiplexer logs in through. Optional: when unset, the multiplexer connects over TCP to the host and port of db.url with TLS, and only with sslmode=verify-full on db.url (sslrootcert names the CA file, read again once when a certificate fails verification after the file changed; without it, or with sslrootcert=system, Node's built-in Mozilla CA bundle applies, which does not hold private CAs such as RDS or Cloud SQL ones, so name their CA file; the host name is always verified), as for managed PostgreSQL without a socket; any other sslmode refuses isolated starts. A db.url host parameter naming a directory (?host=/var/run/postgresql) is a socket there. Children always reach the multiplexer through their lane's own socket.",
              }),
            ),
        })
        .refine(
          (v) =>
            v.backend === "engine"
              ? !!v.engineUrl && !!v.socketDir && !v.kubernetes
              : !!v.kubernetes && !v.engineUrl && !v.socketDir && !v.runtime && !v.postgresSocket,
          "Configure exactly the selected backend: engineUrl and socketDir for engine, or kubernetes with podIp for kubernetes",
        )
        .overwrite((v) => (v.backend === "engine" ? { ...v, runtime: v.runtime ?? "userns" } : v))
        .optional(),
      capacity: capacitySchema,
      /**
       * The ceilings and defaults of declared extension routes' rate limits, concurrency and stream
       * lifetimes (plan task 3.2b). A route's manifest `limits` may only lower them.
       */
      routes: platformOnly(
        z
          .strictObject({
            publicPerMinute: z
              .number()
              .int()
              .positive()
              .default(300)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Requests (and WebSocket upgrades) a public caller (by the kernel's verified client IP: Fastify's request.ip under http.trustProxy, never a raw X-Forwarded-For; an IPv6 address counts by its /64) may make per minute to one extension route; a manifest may set a lower limit only. Each extensionHost.routes value is a ceiling: lowering one below an extension's declared limit never refuses its load (a warning is logged), the lower value applies to new requests and connections",
                }),
              ),
            accountPerMinute: z
              .number()
              .int()
              .positive()
              .default(600)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Requests (and WebSocket upgrades) an authenticated caller (member, admin, or an embed bound to an account) may make per minute to one extension route; a manifest may set a lower limit only",
                }),
              ),
            publicConcurrent: z
              .number()
              .int()
              .positive()
              .default(4)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Open streams and WebSocket connections a public caller may hold on one extension route, counted per replica (the effective limit is replicas times this); lowering it leaves open connections and counts new ones",
                }),
              ),
            accountConcurrent: z
              .number()
              .int()
              .positive()
              .default(16)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Open streams and WebSocket connections an authenticated caller may hold on one extension route, counted per replica (the effective limit is replicas times this); lowering it leaves open connections and counts new ones",
                }),
              ),
            publicStreamSeconds: z
              .number()
              .int()
              .positive()
              .default(900)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Longest life in seconds of a public caller's streamed response or WebSocket on an extension route; a manifest may set a lower limit only",
                }),
              ),
            accountStreamSeconds: z
              .number()
              .int()
              .positive()
              .default(3600)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Longest life in seconds of an authenticated caller's streamed response or WebSocket on an extension route; an embed also ends at its token's expiry; a manifest may set a lower limit only",
                }),
              ),
            messageBytes: z
              .number()
              .int()
              .positive()
              .default(65536)
              .meta(
                meta({
                  hot: true,
                  description:
                    "Largest WebSocket message in bytes, either way, on an extension route; a manifest may set a lower limit only. The value at start (at most 1 MiB) is also the frame limit of the extension routes' WebSocket server, which refuses a larger message before buffering it; raising it above that takes effect after a restart",
                }),
              ),
            messagesPerSecond: z
              .number()
              .int()
              .positive()
              .default(50)
              .meta(
                meta({
                  hot: true,
                  description:
                    "WebSocket messages per second a client may send on one extension route connection before the kernel closes it; a manifest may set a lower limit only",
                }),
              ),
          })
          .default({
            publicPerMinute: 300,
            accountPerMinute: 600,
            publicConcurrent: 4,
            accountConcurrent: 16,
            publicStreamSeconds: 900,
            accountStreamSeconds: 3600,
            messageBytes: 65536,
            messagesPerSecond: 50,
          }),
      ),
      drainSeconds: z
        .number()
        .max(600)
        .int()
        .positive()
        .default(30)
        .meta(
          meta({
            description:
              "Seconds (maximum 600) for in-flight calls, streams and jobs to drain on revision replacement. At process shutdown isolated work gets at most the remaining 30-second stop budget minus 2 seconds for cleanup. Allow sufficient orchestrator stop grace (Compose stop_grace_period or Kubernetes terminationGracePeriodSeconds)",
          }),
        ),
      disposeTimeoutSeconds: z
        .number()
        .int()
        .positive()
        .default(10)
        .meta(
          meta({
            description:
              "Seconds an extension's dispose() may run when it is unloaded or replaced; after that the kernel logs a warning and moves on",
          }),
        ),
      reloadSetupTimeoutSeconds: z
        .number()
        .int()
        .positive()
        .default(60)
        .meta(
          meta({
            description:
              "Seconds an extension's setup() may run when it is reloaded in a running process (enable, upgrade, dependency change), and when an installed extension (install record) is loaded at startup; on timeout the load fails and the previous instance, if any, stays. Built-in and config-declared extensions are not bounded at startup",
          }),
        ),
      migrationTimeoutSeconds: z
        .number()
        .int()
        .positive()
        .default(300)
        .meta(
          meta({
            description:
              "Seconds an installed extension's migrations may run on the replica holding the migration lock; on timeout the migration session is terminated (statement_timeout bounds each statement, lock_timeout bounds lock waits), the lock is released and the replica reports migration_failed (retried on the next reconcile). Built-in and config-declared extensions are not bounded",
          }),
        ),
      reconcileIntervalSeconds: z
        .number()
        .int()
        .positive()
        .default(60)
        .meta(
          meta({
            description:
              "Seconds between periodic reconciles of each replica's loaded extensions against the installed state in PostgreSQL",
          }),
        ),
    })
    .prefault({} as never),
  metrics: z
    .strictObject({
      orgLabelMinMembers: z
        .number()
        .int()
        .positive()
        .default(1000)
        .catch(() => {
          noteConfigFallback("metrics.orgLabelMinMembers");
          return 1000;
        })
        .meta(
          meta({
            hot: true,
            description:
              'Members an org needs before kernel metrics that carry an org label (the isolated extension host\'s) name it; smaller orgs report as org="other". Read at the next label refresh (every 5 minutes per replica)',
          }),
        ),
      orgLabelMaxOrgs: z
        .number()
        .int()
        .min(0)
        .max(200)
        .default(20)
        .catch(() => {
          noteConfigFallback("metrics.orgLabelMaxOrgs");
          return 20;
        })
        .meta(
          meta({
            hot: true,
            description:
              'At most this many orgs, the largest by member count among those at or above orgLabelMinMembers, get their own org label; every other org reports as org="other", which bounds the label set at orgLabelMaxOrgs + 2 values (with "other" and "none" for deployment work). 0 labels no org',
          }),
        ),
    })
    .prefault({} as never),
  packages: z
    .strictObject({
      npmRegistry: z
        .url()
        .default("https://registry.npmjs.org")
        .meta(meta({ description: "npm registry used to install extension packages by name" })),
      npmToken: z
        .string()
        .min(1)
        .optional()
        .meta(
          meta({
            secret: true,
            description:
              "Bearer token for the npm registry (private registries); sent only to the registry origin",
          }),
        ),
      maxBytes: z
        .number()
        .int()
        .positive()
        .default(PACKAGES_MAX_BYTES_DEFAULT)
        .meta(
          meta({
            description:
              "Largest extension package (.tgz) in bytes accepted by upload, npm install and the PostgreSQL package store. Lowering it also caps what replicas read back from the object store, so packages accepted earlier under a larger limit can no longer be synced. Uploads through the web tier (apps/web) are also capped by its own CAPYBARA_WEB_MAX_PACKAGE_BYTES (default 50 MiB); raise both together",
          }),
        ),
    })
    .prefault({} as never),
  bootstrap: z
    .strictObject({
      dir: z
        .string()
        .min(1)
        .default("bootstrap")
        .meta(
          meta({
            description:
              "Offline directory for the bootstrap plugins, resolved against the working directory (/app/bootstrap in the image): a .tgz file here whose sha512 matches a pinned plugin is installed instead of downloading it from packages.npmRegistry",
          }),
        ),
      extraManifest: z
        .string()
        .min(1)
        .optional()
        .meta(
          meta({
            description:
              "Path of a bootstrap-extra.v1 manifest, resolved against the working directory like bootstrap.dir, that is merged with the built-in bootstrap manifest (extra plugins and marketplaces for a distribution). Absent by default",
          }),
        ),
      approvedReviews: z
        .array(
          z.string().regex(BOOTSTRAP_REVIEW_HASH_RE, {
            message: "a bootstrap review hash looks like bootstrap:v1:<64 lowercase hex>",
          }),
        )
        .max(64)
        .default([])
        .meta(
          meta({
            description:
              "Bootstrap review hashes the operator approves in advance (printed by `capybara bootstrap review --print-review`, published in the release notes for the shipped pins). When the review of this deployment's bootstrap pins and config-declared extensions has one of these hashes, `capybara bootstrap approve` and the kernel start grant its revisions, audited as operator (config). The hash binds this deployment's previous approvals (a live grant on another revision of a pinned plugin), so a published hash matches only deployments without one; recompute it with `capybara bootstrap review --print-review`. A hash only becomes consent once it is recorded here; a stale hash grants nothing and the start logs a warning naming the current hash",
          }),
        ),
    })
    .prefault({} as never),
  catalog: z
    .strictObject({
      staleInstallMinutes: z
        .number()
        .int()
        .positive()
        .default(30)
        .meta(
          meta({
            description:
              "Minutes after which an organization plugin install still in the installing state (e.g. the replica crashed mid-install) may be cleaned up through uninstall, which rolls back the components it recorded",
          }),
        ),
    })
    .prefault({} as never),
  marketplaces: z
    .strictObject({
      tokens: z
        .record(
          z.string().regex(CATALOG_ITEM_NAME_RE, {
            message: "marketplace name must match ^[a-z0-9][a-z0-9-]{0,63}$",
          }),
          z
            .string()
            .min(1)
            .max(4096)
            .refine((t) => !/[\r\n]/.test(t), { message: "a token must not contain a newline" }),
        )
        .default({})
        .meta(
          meta({
            description:
              "Access tokens by marketplace name for the marketplaces the extra bootstrap manifest declares (bootstrap.extraManifest); never put a token in the manifest file",
            secret: true,
          }),
        ),
      official: z
        .strictObject({
          enabled: z
            .boolean()
            .default(true)
            .meta(
              meta({
                description:
                  "Use the official marketplace (the capybara-hq/plugins repository). Set to false for an offline deployment: while false it is never fetched (no requests, no refresh logs) and the admin UI shows offline mode",
              }),
            ),
          url: z
            .url({ protocol: /^https?$/ })
            .default(MARKETPLACE_OFFICIAL_URL_DEFAULT)
            .meta(
              meta({
                description:
                  "Address of the official marketplace (https): a git repository (a path ending in .git, read at its default branch from .capybara-plugin/marketplace.json) or a marketplace.json URL",
              }),
            ),
          mirrors: z
            .array(z.url({ protocol: /^https?$/ }))
            .max(MARKETPLACE_MAX_MIRRORS)
            .default([])
            .meta(
              meta({
                description:
                  "Mirror URLs of the official marketplace's marketplace.json (https), tried in order when the main URL fails; only for a marketplace.json URL (a git marketplace has no mirrors: point url at a mirror repository instead)",
              }),
            ),
        })
        // Same rule as a custom marketplace: a git marketplace has no mirrors.
        .refine((o) => o.mirrors.length === 0 || !isGitMarketplaceUrl(o.url), {
          message:
            "a git marketplace has no mirrors (point marketplaces.official.url at a mirror repository instead)",
          path: ["mirrors"],
        })
        .prefault({} as never),
      refreshIntervalMinutes: z
        .number()
        .int()
        .min(1)
        .default(360)
        .meta(
          meta({
            description:
              "Minutes between periodic refreshes of every enabled marketplace (one run per period across all replicas)",
          }),
        ),
      maxIndexBytes: z
        .number()
        .int()
        .positive()
        .default(5_242_880)
        .meta(
          meta({
            description:
              "Largest marketplace.json in bytes; a larger response is rejected and the previous entries are kept",
          }),
        ),
      allowInsecureLoopback: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Local development and tests only: allow plain http for marketplace, archive, package, git and icon URLs on loopback addresses. Refused (the configuration does not load) in the official images and with NODE_ENV=production",
          }),
        ),
      allowedHosts: z
        .array(
          z
            .string()
            .min(1)
            .max(253)
            .superRefine((entry, ctx) => {
              const problem = allowedHostProblem(entry);
              if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
            })
            .transform((h) => h.toLowerCase()),
        )
        .max(100)
        .default([])
        .meta(
          meta({
            description:
              "Hosts that marketplace entries may download git and archive sources from: hostnames or IP addresses (IPv6 without brackets), without scheme or port, compared case-insensitively with the URL's hostname. Empty means unrestricted; an entry on another host is listed as not importable and its import is refused",
          }),
        ),
    })
    // local development and tests only, also for a config built without resolveConfig
    .superRefine((v, ctx) => {
      if (!v.allowInsecureLoopback) return;
      const refused = insecureLoopbackRefusal(
        { nodeEnv: process.env.NODE_ENV, officialImage: isOfficialImage() },
        "marketplaces.allowInsecureLoopback",
      );
      if (refused !== undefined)
        ctx.addIssue({ code: "custom", path: ["allowInsecureLoopback"], message: refused });
    })
    .prefault({} as never),
  net: z
    .strictObject({
      maxConnectionsPerOrigin: platformOnly(
        z
          .number()
          .int()
          .positive()
          .max(128)
          .default(64)
          .meta(
            meta({
              description:
                "Maximum connections per origin in each serving extension instance's org-partitioned fetch pool on each replica (1–128, restart required). At the default of 64, retained pools can theoretically hold 4,096 HTTP/1.1 sockets per instance (64 partitions), including up to 1,024 per tenant (16 partitions), excluding one-shot clients and transient teardown. Higher limits let more HTTP/1.1 streams run concurrently but can retain more idle sockets and open more HTTP/2 sessions before ALPN completes",
            }),
          ),
      ),
      allowInsecureLoopback: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Local development and tests only: lift every loopback and unspecified-address refusal for in-process extensions' ctx.net.fetch (127.0.0.0/8, ::1, 0.0.0.0/8, ::), including plain http to them (fake servers in test stacks). It never applies to an isolated extension's network access. It also lets the isolated PostgreSQL multiplexer reach a loopback db.url host over TCP without TLS when sslmode is not verify-full. Link-local and cloud metadata addresses stay refused. It also lifts the loopback refusal for the extension isolation Engine API's port, so never set it where the Engine listens on loopback. Refused (the configuration does not load) in the official images and with NODE_ENV=production",
          }),
        ),
      allowPrivateHosts: z
        .array(
          z.string().superRefine((entry, ctx) => {
            const problem = privateHostEntryProblem(entry);
            if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
          }),
        )
        .max(100)
        .default([])
        .meta(
          meta({
            description:
              "Hosts or CIDRs that the kernel's own outbound requests may reach although they resolve to private addresses, e.g. an internal GitLab mirror or identity provider: marketplace, archive and git downloads, npm registry downloads (packages, provenance, bootstrap plugins), OAuth requests (discovery, registration, token endpoints) and git identity checks. CIDR and IP entries match IP-literal hosts only; list internal DNS names as hostnames. Link-local addresses (169.254.0.0/16, fe80::/10) are always refused. Extensions' ctx.net.fetch requests use an organization's allowed internal endpoints instead",
          }),
        ),
      httpsProxy: z
        .string()
        .superRefine((value, ctx) => {
          const problem = proxyUrlProblem(value);
          if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
        })
        .optional()
        .meta(
          meta({
            secret: true,
            description:
              "HTTP(S) egress proxy for marketplace, archive and git downloads, npm registry downloads (packages, provenance, bootstrap plugins) OAuth requests (discovery, registration, token endpoints) and extensions' ctx.net.fetch requests (person-supplied URLs such as connector endpoints), e.g. http://user:password@proxy.internal:3128. HTTPS requests use CONNECT after local address checks by default. Loopback, private host grants, private endpoint aliases and http registries bypass the proxy. List internal https registries in net.noProxy. HTTPS_PROXY / NODE_USE_ENV_PROXY are not read. Credentials in the URL are sent as Basic Proxy-Authorization and never logged",
          }),
        ),
      proxyResolvesNames: platformOnly(
        z
          .boolean()
          .default(false)
          .meta(
            meta({
              description:
                "When true, skip local DNS resolution and address checks for proxied hostnames and delegate SSRF protection to the proxy. Enable only when the proxy enforces private-address denial. IP literals and direct connections remain checked locally",
            }),
          ),
      ),
      noProxy: z
        .array(
          z
            .string()
            .min(1)
            .max(253)
            .superRefine((entry, ctx) => {
              const problem = noProxyEntryProblem(entry);
              if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
            }),
        )
        .max(100)
        .default([])
        .meta(
          meta({
            description:
              "Hostnames or IP addresses that bypass net.httpsProxy (an entry also matches its subdomains; a leading dot is allowed). These hosts are resolved locally and must resolve to public addresses unless listed in net.allowPrivateHosts (the kernel's own requests) or in an organization's allowed internal endpoints (ctx.net.fetch). Private host grants already bypass the proxy. net.privateEndpoints origins need no entry: alias requests always bypass the proxy",
          }),
        ),
      privateEndpoints: z
        .record(
          z
            .string()
            .regex(PRIVATE_ENDPOINT_ALIAS_RE, "must be a lower-case alias such as llm-gateway"),
          z.strictObject({
            origin: z.string().superRefine((value, ctx) => {
              const problem = privateEndpointOriginProblem(value);
              if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
            }),
            pathPrefix: z
              .string()
              .max(512)
              .superRefine((value, ctx) => {
                const problem = privateEndpointPathPrefixProblem(value);
                if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
              })
              .default("/"),
            methods: z.array(z.enum(PRIVATE_ENDPOINT_METHODS)).min(1).optional(),
            plugins: z.array(z.string().regex(EXTENSION_NAME_RE)).min(1).max(100),
            allowLoopback: z.boolean().default(false),
            operations: z
              .array(z.enum(PRIVATE_ENDPOINT_OPERATIONS))
              .min(1)
              .refine((ops) => new Set(ops).size === ops.length, "must not repeat an operation")
              .default(["fetch"]),
            upgradeTokens: z
              .array(
                z
                  .string()
                  .regex(UPGRADE_TOKEN_RE, "must be an HTTP token such as tcp")
                  .refine(
                    (token) => token.toLowerCase() !== "websocket",
                    "websocket is the websocket operation, not an upgrade token",
                  ),
              )
              .min(1)
              .max(16)
              .optional(),
            limits: z
              .strictObject({
                maxConnections: z.number().int().min(1).max(4096).optional(),
                maxBytesIn: z.number().int().min(1).optional(),
                maxBytesOut: z.number().int().min(1).optional(),
                maxDurationSeconds: z.number().positive().max(604_800).optional(),
                idleSeconds: z.number().positive().max(86_400).optional(),
              })
              .optional(),
          }),
        )
        .superRefine((endpoints, ctx) => {
          for (const [alias, e] of Object.entries(endpoints)) {
            const upgrades = e.operations.includes("upgrade");
            if (upgrades && e.upgradeTokens === undefined) {
              ctx.addIssue({
                code: "custom",
                path: [alias, "upgradeTokens"],
                message: "an alias whose operations include upgrade lists its upgradeTokens",
              });
            }
            if (!upgrades && e.upgradeTokens !== undefined) {
              ctx.addIssue({
                code: "custom",
                path: [alias, "upgradeTokens"],
                message: "upgradeTokens need upgrade among the alias's operations",
              });
            }
            if (e.limits !== undefined && !upgrades && !e.operations.includes("websocket")) {
              ctx.addIssue({
                code: "custom",
                path: [alias, "limits"],
                message:
                  "limits apply to upgraded connections: add websocket or upgrade to the alias's operations",
              });
            }
            if (privateEndpointOriginProblem(e.origin) !== undefined) continue;
            const host = normalizeHost(new URL(e.origin).hostname);
            const loopback = isLoopbackHost(host) || (isIP(host) !== 0 && isLoopbackAddress(host));
            if (loopback && !e.allowLoopback) {
              ctx.addIssue({
                code: "custom",
                path: [alias, "origin"],
                message: "a loopback origin needs allowLoopback: true",
              });
            }
          }
          if (Object.keys(endpoints).length > 50) {
            ctx.addIssue({ code: "custom", message: "at most 50 private endpoints" });
          }
        })
        .default({})
        .meta(
          meta({
            description:
              'Named private destinations that extensions\' ctx.net.fetch requests made outside an organization may reach, e.g. {"llm-gateway":{"origin":"https://llm.corp.internal:8443","pathPrefix":"/v1","methods":["GET","POST"],"plugins":["anthropic","openai"]}} for a model provider pointed at an internal gateway. A request is admitted when it comes from a listed plugin (its extension name), carries no organization, and goes to exactly the origin (scheme, host and port; http allowed when the origin says http) under pathPrefix (default /; under a narrower prefix, encoded slashes or percent signs, ; parameters and encoded dot segments are refused) with one of methods (unset: any; when set, method-override headers and a _method query parameter are refused). Its host is still resolved and checked and the connection pinned to the checked addresses; link-local and cloud metadata addresses stay refused, loopback unless allowLoopback, and no alias may use the port of the extension isolation Engine API (extensionHost.isolation.engineUrl) on any host. Alias requests never use net.httpsProxy, so no net.noProxy entry is needed. Redirects are not followed. An organization\'s own URLs use its allowed internal endpoints, never an alias. Loopback, link-local, metadata and the Engine are judged on the resolved addresses at request time. operations (default ["fetch"]) says what the alias admits: fetch (plain requests), websocket (ctx.net.websocket) and upgrade (ctx.net.upgrade, with the Upgrade tokens listed in upgradeTokens, e.g. ["tcp"]); limits sets the alias\'s ceilings on each upgraded connection (maxConnections through the alias per replica, maxBytesIn, maxBytesOut, maxDurationSeconds, idleSeconds), which only tighten net.upgrades',
          }),
        ),
      upgrades: z
        .strictObject({
          handshakeTimeoutMs: z
            .number()
            .int()
            .min(100)
            .max(120_000)
            .default(10_000)
            .meta(
              meta({
                description:
                  "How long an extension's ctx.net.websocket / ctx.net.upgrade may take to connect and complete its handshake (each redirect hop has its own)",
              }),
            ),
          idleSeconds: z
            .number()
            .positive()
            .max(86_400)
            .default(300)
            .meta(
              meta({
                description:
                  "An upgraded connection with no traffic in either direction for this long is closed (1001). The kernel pings WebSockets every pingSeconds, so a live quiet WebSocket answers and stays open; a private endpoint alias's limits.idleSeconds may only shorten it",
              }),
            ),
          pingSeconds: z
            .number()
            .positive()
            .max(3_600)
            .default(30)
            .meta(meta({ description: "How often the kernel pings an open WebSocket" })),
          maxMessageBytes: z
            .number()
            .int()
            .min(1_024)
            .max(64 * 1024 * 1024)
            .default(1024 * 1024)
            .meta(
              meta({
                description:
                  "The largest WebSocket message an extension may send or receive; a larger one closes the connection (1009)",
              }),
            ),
          perInstancePerOrg: z
            .number()
            .int()
            .min(1)
            .max(4_096)
            .default(16)
            .meta(
              meta({
                description:
                  "Concurrent upgraded connections one extension instance holds for one organization (or for the deployment, without one); past it a new one is refused with egress.upgrade_limit",
              }),
            ),
          perExtension: z
            .number()
            .int()
            .min(1)
            .max(4_096)
            .default(32)
            .meta(
              meta({
                description:
                  "Concurrent upgraded connections of one extension on one replica, across its instances and organizations; past it a new one is refused with egress.upgrade_limit",
              }),
            ),
          perOrg: z
            .number()
            .int()
            .min(1)
            .max(4_096)
            .default(64)
            .meta(
              meta({
                description:
                  "Concurrent upgraded connections made for one organization on one replica, across extensions; past it a new one is refused with egress.upgrade_limit. A super admin may lower one extension's share for one organization with its capacity override maxUpgrades, never above this value",
              }),
            ),
          bytesPerMinutePerExtension: z
            .number()
            .int()
            .min(64 * 1024)
            .default(64 * 1024 * 1024)
            .meta(
              meta({
                description:
                  "Bytes one extension's upgraded connections may move per minute on one replica (in and out together, a token bucket): past it the kernel slows reads and sends (backpressure), it never drops data. Plain ctx.net.fetch requests are not counted",
              }),
            ),
        })
        .prefault({})
        .meta(
          meta({
            description:
              "Caps on extensions' upgraded connections (ctx.net.websocket, ctx.net.upgrade); none of them applies to plain ctx.net.fetch requests",
          }),
        ),
    })
    // Local development and tests only, also for a config built without resolveConfig
    // (config/insecure-loopback.ts)
    .superRefine((v, ctx) => {
      if (!v.allowInsecureLoopback) return;
      const refused = insecureLoopbackRefusal({
        nodeEnv: process.env.NODE_ENV,
        officialImage: isOfficialImage(),
      });
      if (refused !== undefined)
        ctx.addIssue({ code: "custom", path: ["allowInsecureLoopback"], message: refused });
    })
    .superRefine((v, ctx) => {
      for (const [alias, e] of Object.entries(v.privateEndpoints)) {
        const idle = e.limits?.idleSeconds;
        if (idle !== undefined && idle > v.upgrades.idleSeconds) {
          ctx.addIssue({
            code: "custom",
            path: ["privateEndpoints", alias, "limits", "idleSeconds"],
            message: `may only tighten net.upgrades.idleSeconds (${v.upgrades.idleSeconds})`,
          });
        }
      }
    })
    .prefault({} as never),
  extensionPermissions: z
    .strictObject({
      autoApprove: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Approve extension permissions automatically at startup (development and trials only), including declared full access: each grant is audited with source auto and the start logs a banner naming the approved revisions and realms. It also records an automatic (auto) grant for each enabled install's revision that has none, so a person's review opened meanwhile can become stale (review it again). Refused (the configuration does not load) in the official images and with NODE_ENV=production, and the grant store refuses auto grants there too. When false, a revision without a grant (a new extension, or an upgrade that asks for more permissions) is not loaded until it is reviewed and approved (in the admin console, `capybara extensions approve <name> --review-hash <hash>`, or `capybara bootstrap approve --review-hash <hash>` for the bootstrap and config-declared batch)",
          }),
        ),
    })
    // Outside production only, also for a config built without resolveConfig (config/auto-approve.ts)
    .superRefine((v, ctx) => {
      if (!v.autoApprove) return;
      const refused = autoApproveRefusal({
        nodeEnv: process.env.NODE_ENV,
        officialImage: isOfficialImage(),
      });
      if (refused !== undefined)
        ctx.addIssue({ code: "custom", path: ["autoApprove"], message: refused });
    })
    .default({ autoApprove: false }),
  http: z
    .strictObject({
      port: z
        .number()
        .int()
        .min(0)
        .max(65535)
        .default(8080)
        .meta(meta({ description: "HTTP listen port" })),
      host: platformOnly(
        z
          .string()
          .min(1)
          .default("0.0.0.0")
          .meta(
            meta({
              description:
                "Address the HTTP server listens on: 0.0.0.0 for every IPv4 interface (the default), 127.0.0.1 for loopback only, or a specific interface address",
            }),
          ),
      ),
      principalRequestsPerMinute: z
        .number()
        .int()
        .positive()
        .default(600)
        .meta(
          meta({
            description: "Platform-wide API requests per minute for each authenticated principal",
          }),
        ),
      anonymousRequestsPerMinute: z
        .number()
        .int()
        .positive()
        .default(600)
        .meta(
          meta({
            description:
              "Platform-wide public API requests per minute for each anonymous client IP",
          }),
        ),
      trustProxy: z
        .preprocess(
          // Also accept a comma-separated string of addresses / CIDRs (an env value that is not JSON
          // arrives as a string, e.g. CAPYBARA_HTTP__TRUST_PROXY=172.18.0.1,10.0.0.0/8).
          (v) =>
            typeof v === "string"
              ? v
                  .split(",")
                  .map((e) => e.trim())
                  .filter((e) => e !== "")
              : v,
          z.union([
            z.boolean(),
            z.number().int().min(1),
            z
              .array(
                z
                  .string()
                  .min(1)
                  .superRefine((e, ctx) => {
                    const problem = trustProxyEntryProblem(e);
                    if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
                  }),
              )
              .min(1),
          ]),
        )
        .default(false)
        .meta(
          meta({
            description:
              "Which X-Forwarded-For hops to trust for the client IP (login rate limiting, session records): false (use the socket address), a hop count, or a list of trusted proxy IPs/CIDRs (recommended; a JSON array or a comma-separated string; a /0 prefix is refused). true trusts any client-supplied X-Forwarded-For and lets clients spoof their IP. A hop count is only safe when the service is reachable solely through exactly that many proxies. On a gateway replica it also decides the per-client limit of browser live views (`/device/stream`): set it to the web tier's address or CIDR as the gateway sees it (compose: CAPYBARA_GATEWAY_TRUST_PROXY) to enable that limit; while it is false the limit is off",
          }),
        ),
      // 环境变量按 JSON 解析，CAPYBARA_HTTP__REPLICA_ID=0 会得到数字，所以也接受非负整数（输出头时转字符串）
      replicaId: z
        .union([
          z
            .string()
            .min(1)
            .max(64)
            .regex(/^[A-Za-z0-9._-]+$/),
          z.number().int().nonnegative(),
        ])
        .optional()
        .meta(
          meta({
            description:
              "Optional replica identifier; when set, every HTTP response carries an x-capybara-replica header with this value (used by the dual-replica test harness and for debugging load balancers)",
          }),
        ),
      swagger: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Serve the OpenAPI document and swagger UI at /docs (JSON at /docs-json). The routes are not authenticated, so enable it in development and trials only",
          }),
        ),
      publicUrl: z
        .url()
        .optional()
        .meta(
          meta({
            description:
              "Externally reachable origin of the web app (apps/web, which proxies /api to the kernel), not the kernel's own address; required for OAuth connectors: the redirect URI is <publicUrl>/api/v1/oauth/callback (served through the web /api proxy, which also carries the OAuth binding cookie) and the callback redirects to web pages under it, e.g. https://capybara.example.com",
          }),
        ),
    })
    .prefault({}),
  roles: z
    .preprocess(
      // Also accept a comma-separated string (CAPYBARA_ROLES=api,worker; env values that are not
      // JSON arrive as strings).
      (v) =>
        typeof v === "string"
          ? v
              .split(",")
              .map((r) => r.trim())
              .filter((r) => r !== "")
          : v,
      z.array(z.enum(["api", "worker", "gateway"])).min(1),
    )
    .default(["api", "worker", "gateway"])
    .meta(
      meta({
        description:
          'Roles this process runs: a JSON array or a comma-separated string, e.g. ["api"] or api,worker',
      }),
    ),
  auth: z
    .strictObject({
      accessTokenTtlSeconds: z
        .number()
        .int()
        .min(60)
        .max(ACCESS_TOKEN_TTL_MAX_SECONDS)
        .default(900)
        .meta(meta({ description: "Lifetime of web session access tokens in seconds" })),
      stepUpMaxAgeSeconds: platformOnly(
        z
          .number()
          .int()
          .positive()
          .max(365 * 86_400)
          .default(300)
          .meta(
            meta({
              hot: true,
              description:
                "Maximum age of session authentication in seconds when issuing personal or organization service tokens or app sign-in codes",
            }),
          ),
      ),
      refreshTokenTtlDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .default(30)
        .meta(
          meta({
            description:
              "Absolute lifetime of a web session (refresh token) in days; refreshing does not extend it",
          }),
        ),
      cookieSecure: z
        .boolean()
        .default(true)
        .meta(
          meta({
            description:
              "Set the Secure attribute on session cookies; set false only for local trials over plain http",
          }),
        ),
      appRedirectUris: z
        .array(
          z
            .string()
            .min(1)
            .max(2048)
            .refine((v) => URL.canParse(v) && !v.includes("#") && !UNSAFE_REDIRECT_RE.test(v), {
              message:
                "Each entry must be an absolute URI without a fragment (for example capybara://auth/callback); javascript:, data:, vbscript: and file: are not allowed",
            }),
        )
        .max(20)
        .default(["capybara://auth/callback"])
        .meta(
          meta({
            description:
              "Redirect URIs native apps may receive a sign-in code at (desktop client spec §6.5), matched exactly; a fork that ships its own build under another scheme adds its URI here",
          }),
        ),
      setupToken: z
        // An empty direct value means "not set". Direct env values are
        // JSON-parsed, so an all-digit or true / false token arrives as a number or boolean: it is
        // still the token text.
        .preprocess(
          (v) =>
            v === "" ? undefined : typeof v === "number" || typeof v === "boolean" ? String(v) : v,
          z.string().min(1).optional(),
        )
        .optional()
        .meta(meta({ secret: true, description: "If set, the setup wizard requires this token" })),
    })
    .default({
      accessTokenTtlSeconds: 900,
      stepUpMaxAgeSeconds: 300,
      refreshTokenTtlDays: 30,
      cookieSecure: true,
      appRedirectUris: ["capybara://auth/callback"],
    }),
  runtime: z
    .strictObject({
      maxSteps: z
        .number()
        .int()
        .nonnegative()
        .default(0)
        .meta(
          meta({
            description:
              "Maximum model steps per agent run before the final wrap-up; 0 (the default) means no limit: a run goes on until the model stops calling tools or someone stops it",
          }),
        ),
      memberRunConcurrency: z
        .number()
        .int()
        .nonnegative()
        .default(0)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum concurrent runs per member in an organization. Zero means no member cap. An organization can override the platform value.",
          }),
        ),
      wakeOnBackgroundTask: z
        .boolean()
        .default(true)
        .meta(
          meta({
            description:
              "Whether the finish of a background Bash task or a sub-agent's delivery starts a run on an idle conversation or sub-agent (the person who started the task's or the sub-agent's run is the trigger); an organization can override it in its settings. When false the event is only logged and shown, and the next message picks it up",
          }),
        ),
      maxRunSeconds: z
        .number()
        .int()
        .nonnegative()
        .default(0)
        .meta(
          meta({
            description:
              "Maximum wall-clock duration of one agent run in seconds (time spent waiting for people is not counted); 0 (the default) means no limit. With a limit, sandbox commands are limited to the time left in the run, so agents that need long commands need maxRunSeconds >= sandbox.limits.maxCommandSeconds; without one, commands are limited only by sandbox.limits.maxCommandSeconds and the tool timeouts",
          }),
        ),
      streamIdleMs: z
        .number()
        .int()
        .positive()
        .default(60000)
        .meta(
          meta({
            description:
              "Default model stream idle watchdog in milliseconds (a model's own streamIdleTimeoutMs takes precedence)",
          }),
        ),
      maxOutputTokens: z
        .number()
        .int()
        .positive()
        .default(16000)
        .meta(
          meta({
            description:
              "Default output-token limit per model call when the agent does not set maxOutputTokens (an agent's maxOutputTokens overrides it; either is capped by the model's own maximum)",
          }),
        ),
      workerConcurrency: z
        .number()
        .int()
        .positive()
        .default(10)
        .meta(
          meta({ description: "Maximum agent runs executed concurrently by one worker process" }),
        ),
      orgConcurrency: z
        .number()
        .int()
        .positive()
        .default(10)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum agent runs executing concurrently per organization across all replicas",
          }),
        ),
      jobLockMs: z
        .number()
        .int()
        .positive()
        .default(30000)
        .meta(
          meta({
            description:
              "Lock duration of an agent run job in milliseconds (BullMQ lockDuration), also the TTL of the conversation run lock; a run whose worker stops renewing them is considered stalled after this long and resumes on another worker",
          }),
        ),
      stalledIntervalMs: z
        .number()
        .int()
        .positive()
        .default(30000)
        .meta(
          meta({
            description:
              "How often workers check for stalled agent run jobs in milliseconds (BullMQ stalledInterval)",
          }),
        ),
      sseHeartbeatMs: z
        .number()
        .int()
        .positive()
        .default(15000)
        .meta(
          meta({
            description:
              "Interval in milliseconds between heartbeat comments on a conversation event stream (SSE)",
          }),
        ),
      sseRecheckMs: z
        .number()
        .int()
        .positive()
        .default(60000)
        .meta(
          meta({
            description:
              "How often an open conversation event stream (SSE) re-checks that the viewer may still access the conversation, in milliseconds; the stream closes when access is lost",
          }),
        ),
      meStreamMaxPerAccount: z
        .number()
        .int()
        .positive()
        .default(8)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum concurrent account invalidation streams (GET /api/v1/orgs/:orgId/me/stream) per account on one replica; a new stream over the limit closes that account's oldest stream on the replica",
          }),
        ),
      orgUiStreamMaxPerAccount: z
        .number()
        .int()
        .positive()
        .default(8)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum concurrent org UI streams per account on one replica; a new stream over the limit closes that account's oldest stream of the same family on the replica",
          }),
        ),
      platformUiStreamMaxPerAccount: z
        .number()
        .int()
        .positive()
        .default(8)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum concurrent platform UI streams per account on one replica; a new stream over the limit closes that account's oldest stream of the same family on the replica",
          }),
        ),
      conversationStreamMaxPerAccount: z
        .number()
        .int()
        .positive()
        .default(16)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum concurrent conversation streams per account on one replica; a new stream over the limit closes that account's oldest stream of the same family on the replica",
          }),
        ),
    })
    .default({
      maxSteps: 0,
      memberRunConcurrency: 0,
      wakeOnBackgroundTask: true,
      maxRunSeconds: 0,
      streamIdleMs: 60000,
      maxOutputTokens: 16000,
      workerConcurrency: 10,
      orgConcurrency: 10,
      jobLockMs: 30000,
      stalledIntervalMs: 30000,
      sseHeartbeatMs: 15000,
      sseRecheckMs: 60000,
      meStreamMaxPerAccount: 8,
      orgUiStreamMaxPerAccount: 8,
      platformUiStreamMaxPerAccount: 8,
      conversationStreamMaxPerAccount: 16,
    }),
  tools: z
    .strictObject({
      timeoutMs: z
        .number()
        .int()
        .positive()
        .default(60000)
        .meta(
          meta({
            description:
              "Timeout of one tool call in milliseconds; also the deadline of a trigger source's events() and visible() calls when an event is dispatched",
          }),
        ),
      maxTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(TOOL_TIMEOUT_MAX_MS)
        .default(TOOL_TIMEOUT_MAX_MS)
        .meta(
          meta({
            description:
              "Ceiling on the time limit an extension tool declares (ToolSpec.timeoutMs) in milliseconds; a longer declared limit is cut to it",
          }),
        ),
      breakerFailures: z
        .number()
        .int()
        .positive()
        .default(5)
        .meta(
          meta({
            description: "Consecutive failures of one connector that open its circuit breaker",
          }),
        ),
      breakerOpenSeconds: z
        .number()
        .int()
        .positive()
        .default(60)
        .meta(
          meta({
            description: "Seconds an open circuit breaker rejects calls before allowing a probe",
          }),
        ),
      outputSpillChars: z
        .number()
        .int()
        .positive()
        .default(50000)
        .meta(
          meta({
            description:
              "Tool results longer than this many characters are archived and replaced by a preview",
          }),
        ),
      outputPreviewChars: z
        .number()
        .int()
        .positive()
        .default(2000)
        .meta(
          meta({
            description:
              "Characters of an archived tool result kept in the conversation as a preview",
          }),
        ),
      outputRetentionDays: z
        .number()
        .int()
        .positive()
        .default(30)
        .meta(meta({ description: "Days archived tool outputs are kept before cleanup" })),
      approvalTimeoutHours: z
        .number()
        .int()
        .positive()
        .default(24)
        .meta(
          meta({
            description:
              "Hours a pending approval or question waits before it expires (treated as denied)",
          }),
        ),
      watchConcurrency: z
        .number()
        .int()
        .positive()
        .default(50)
        .meta(
          meta({
            description:
              "Watched-wait polls (an extension tool's watcher, e.g. a long browser wait) each worker runs at once",
          }),
        ),
      maxWatchedWaitsPerAccount: z
        .number()
        .int()
        .positive()
        .default(10)
        .meta(
          meta({
            description:
              "Pending watched waits (parked tool calls whose watcher may settle them) one account may have per org",
          }),
        ),
      searchThresholdTools: z
        .number()
        .int()
        .positive()
        .default(30)
        .meta(
          meta({
            description:
              "Switch to on-demand tool search when an agent has more than this many tools",
          }),
        ),
      searchThresholdTokens: z
        .number()
        .int()
        .positive()
        .default(8000)
        .meta(
          meta({
            description:
              "Switch to on-demand tool search when tool definitions exceed this many estimated tokens",
          }),
        ),
      driftIntervalHours: z
        .number()
        .int()
        .positive()
        .default(24)
        .meta(
          meta({
            description: "Hours between checks of connectors for changed tool definitions",
          }),
        ),
      maxResultReadChars: z
        .number()
        .int()
        .positive()
        .default(20000)
        .meta(meta({ description: "Maximum characters returned by one ReadToolOutput call" })),
      oauthAllowInsecureLoopback: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Local development and tests only: allow OAuth discovery, registration and token endpoints over plain http on loopback hosts. Refused (the configuration does not load) in the official images and with NODE_ENV=production",
          }),
        ),
      git: z
        .strictObject({
          enabled: z
            .boolean()
            .default(true)
            .meta(
              meta({
                hot: true,
                description:
                  "Serve the git gateway that lets sandboxes clone and push over HTTPS with run tickets; when off the gateway refuses every request",
              }),
            ),
          gatewayUrl: httpOrigin()
            .optional()
            .meta(
              meta({
                description:
                  "Origin (http or https, no path, query or credentials) of the kernel as sandboxes reach it, e.g. https://kernel.internal:8080; when unset the kernel uses http.publicUrl",
              }),
            ),
          maxBytesPerRun: z
            .number()
            .int()
            .min(1048576)
            .max(107374182400)
            .default(5368709120)
            .meta(
              meta({
                description:
                  "Maximum bytes the git gateway transfers (both directions) for one run, between 1 MiB and 100 GiB (default 5 GiB)",
              }),
            ),
          idleTimeoutMs: z
            .number()
            .int()
            .min(1000)
            .max(3600000)
            .default(60000)
            .meta(
              meta({
                description:
                  "A git gateway request that moves no data for this many milliseconds is aborted, between 1000 and 3600000",
              }),
            ),
          maxConcurrentPerOrg: z
            .number()
            .int()
            .min(1)
            .max(1000)
            .default(8)
            .meta(
              meta({
                description:
                  "Maximum git gateway requests in flight at once for one org, between 1 and 1000",
              }),
            ),
          ticketTtlSeconds: z
            .number()
            .int()
            .min(60)
            .max(86400)
            .default(900)
            .meta(
              meta({
                description:
                  "Lifetime in seconds of the ticket issued for one exec to the git gateway (a ticket also dies when its run ends), between 60 and 86400",
              }),
            ),
        })
        .prefault({} as never),
    })
    // local development and tests only, also for a config built without resolveConfig
    .superRefine((v, ctx) => {
      if (!v.oauthAllowInsecureLoopback) return;
      const refused = insecureLoopbackRefusal(
        { nodeEnv: process.env.NODE_ENV, officialImage: isOfficialImage() },
        "tools.oauthAllowInsecureLoopback",
      );
      if (refused !== undefined)
        ctx.addIssue({ code: "custom", path: ["oauthAllowInsecureLoopback"], message: refused });
    })
    .default({
      timeoutMs: 60000,
      maxTimeoutMs: TOOL_TIMEOUT_MAX_MS,
      breakerFailures: 5,
      breakerOpenSeconds: 60,
      outputSpillChars: 50000,
      outputPreviewChars: 2000,
      outputRetentionDays: 30,
      approvalTimeoutHours: 24,
      watchConcurrency: 50,
      maxWatchedWaitsPerAccount: 10,
      searchThresholdTools: 30,
      searchThresholdTokens: 8000,
      driftIntervalHours: 24,
      maxResultReadChars: 20000,
      oauthAllowInsecureLoopback: false,
      git: {
        enabled: true,
        maxBytesPerRun: 5368709120,
        idleTimeoutMs: 60000,
        maxConcurrentPerOrg: 8,
        ticketTtlSeconds: 900,
      },
    }),
  channels: z
    .strictObject({
      leaseTtlMs: z
        .number()
        .int()
        .positive()
        .default(30000)
        .meta(
          meta({
            description:
              "TTL of the lease that lets one gateway replica hold a channel connection's long connection, in milliseconds; another replica takes over after the holder stops renewing it for this long",
          }),
        ),
      scanIntervalMs: z
        .number()
        .int()
        .positive()
        .default(10000)
        .meta(
          meta({
            description:
              "How often each gateway replica renews its channel leases and scans for active channel connections that nobody holds, in milliseconds",
          }),
        ),
      shareSlack: z
        .number()
        .int()
        .nonnegative()
        .default(1)
        .meta(
          meta({
            description:
              "Extra channel long connections a gateway replica may hold above its fair share (connections divided by live gateway replicas); a replica above share + slack hands one back per scan round",
          }),
        ),
      retryBaseMs: z
        .number()
        .int()
        .positive()
        .default(5000)
        .meta(
          meta({
            description:
              "First retry delay after a channel long connection fails, in milliseconds; doubles on each consecutive failure up to 5 minutes",
          }),
        ),
      deliveryConcurrency: z
        .number()
        .int()
        .positive()
        .default(100)
        .meta(
          meta({
            description:
              "How many channel outbound delivery jobs one worker replica runs at the same time (each job follows one conversation while its run streams output)",
          }),
        ),
      deliveryIdleMs: z
        .number()
        .int()
        .positive()
        .default(15000)
        .meta(
          meta({
            description:
              "A channel delivery job that has caught up ends after this many milliseconds without new conversation output; the next event of the conversation starts a new job",
          }),
        ),
      webhookBaseUrl: z
        .url({ protocol: /^https?$/ })
        .optional()
        .meta(
          meta({
            description:
              "Public origin (https) that reaches the gateway replicas, e.g. https://im.example.com; a channel connection's webhook callback URL is <webhookBaseUrl>/channels/webhook/<connection id>. Without it connections cannot switch to webhook inbound (long connections stay the default). Plain http is accepted only for loopback hosts when tools.oauthAllowInsecureLoopback is true (tests)",
          }),
        ),
      webhookMaxBodyBytes: z
        .number()
        .int()
        .positive()
        .default(1_048_576)
        .meta(
          meta({
            description:
              "Largest channel webhook request body in bytes; a larger request is rejected with 413",
          }),
        ),
      fileMaxBytes: z
        .number()
        .int()
        .nonnegative()
        .default(20_971_520)
        .meta(
          meta({
            description:
              "Largest conversation file a channel delivery sends into the IM chat as a native file or image, in bytes; larger files, and every file when 0, become one line linking to the web conversation. Each worker replica holds at most fileConcurrency such files in memory at once",
          }),
        ),
      fileConcurrency: z
        .number()
        .int()
        .positive()
        .default(4)
        .meta(
          meta({
            description:
              "How many conversation files one worker replica reads and uploads to IM platforms at the same time; further file deliveries wait for a slot",
          }),
        ),
    })
    // 续租周期必须明显短于 TTL：至少能在租约过期前续两次，偶尔一次 Redis 抖动不至于丢租约
    .refine((c) => c.scanIntervalMs <= c.leaseTtlMs / 2, {
      message: "channels.scanIntervalMs must be at most half of channels.leaseTtlMs",
      path: ["scanIntervalMs"],
    })
    .default({
      leaseTtlMs: 30000,
      scanIntervalMs: 10000,
      shareSlack: 1,
      retryBaseMs: 5000,
      deliveryConcurrency: 100,
      deliveryIdleMs: 15000,
      webhookMaxBodyBytes: 1_048_576,
      fileMaxBytes: 20_971_520,
      fileConcurrency: 4,
    }),
  gateway: z
    .strictObject({
      internalUrl: httpOrigin()
        .optional()
        .meta(
          meta({
            description:
              "Origin (http or https, no path, query or credentials) other gateway replicas use to reach this replica for device stream hops, e.g. http://10.0.0.5:8080; default http://<http.host>:<http.port>, or http://<hostname>:<http.port> when http.host is 0.0.0.0 or ::. The hop is plain http unless this is https: keep the gateways on a private network or give them an https origin",
          }),
        ),
    })
    .prefault({} as never),
  retention: z
    .strictObject({
      destructiveEnabled: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Allow retention and conversation purge workers to remove records after all older API and worker replicas have drained.",
          }),
        ),
      erasureEnabled: z
        .boolean()
        .default(false)
        .meta(
          meta({
            description:
              "Enable org purge and account erasure after all older writers have drained. Purging their conversation roots also requires retention.destructiveEnabled.",
          }),
        ),
    })
    .default({ destructiveEnabled: false, erasureEnabled: false }),
  storage: z
    .strictObject({
      purgeDeletedOrgsAfterDays: z
        .number()
        .int()
        .nonnegative()
        .default(30)
        .meta(
          meta({
            description:
              "Days after an organization is deleted before a maintenance job permanently deletes its objects from object storage (kernel/<orgId>/ and plugins/*/<orgId>/)",
          }),
        ),
    })
    .default({ purgeDeletedOrgsAfterDays: 30 }),
  files: z
    .strictObject({
      deletedRetentionDays: z
        .number()
        .int()
        .positive()
        .default(30)
        .meta(
          meta({
            description:
              "Days a deleted file keeps its bytes before the blob sweep may delete them.",
          }),
        ),
    })
    .default({ deletedRetentionDays: 30 }),
  attachments: z
    .strictObject({
      maxBytes: z
        .number()
        .int()
        .positive()
        .default(20_971_520)
        .meta(
          meta({
            description:
              "Maximum size in bytes of one chat attachment (images are also capped at 5 MiB, the model input limit)",
          }),
        ),
      allowedTypes: z
        .array(contentType())
        .min(1)
        .default([...DEFAULT_ATTACHMENT_TYPES])
        .meta(
          meta({
            description:
              "Content types accepted for chat attachments (lower-case type/subtype, no parameters)",
          }),
        ),
      allowedExtensions: z
        .array(z.string().regex(/^[a-z0-9]{1,12}$/, "must be a lower-case extension without a dot"))
        .default([...DEFAULT_ATTACHMENT_EXTENSIONS])
        .meta(
          meta({
            description:
              "File extensions accepted for chat attachments in addition to allowedTypes (lower case, no dot): office documents, archives and source files, whose content types differ between browsers and systems",
          }),
        ),
      maxPerMessage: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(10)
        .meta(meta({ description: "Maximum number of attachments in one message" })),
      unboundTtlHours: z
        .number()
        .int()
        .positive()
        .default(24)
        .meta(
          meta({
            description:
              "Hours after upload before an attachment never used in a message is deleted (row and object)",
          }),
        ),
      requestMediaBytes: z
        .number()
        .int()
        .positive()
        // base64 让字节膨胀约 4/3：24 MiB 原始字节 ≈ 32 MiB，正好压在常见供应商 32 MB 的请求上限内
        .max(REQUEST_MEDIA_BYTES_MAX, {
          message: "attachments.requestMediaBytes must be at most 25165824 (24 MiB)",
        })
        .default(20_971_520)
        .meta(
          meta({
            description:
              "Budget of raw attachment bytes in one model request; the newest attachments are kept and older ones are replaced with a placeholder. At most 24 MiB: base64 inflates it by about 4/3, and common providers cap a request at 32 MB",
          }),
        ),
      readImagesPerRequest: z
        .number()
        .int()
        .min(2)
        .max(20)
        .default(6)
        .meta(
          meta({
            hot: true,
            description:
              "Most stored tool-result images (Read images and images other tools returned) shown to the model in one request; older ones are replaced with a placeholder",
          }),
        ),
      readMaxBytesPerConversation: z
        .number()
        .int()
        .min(0)
        .max(17_179_869_184)
        .default(536_870_912)
        .meta(
          meta({
            hot: true,
            description:
              "Most bytes of stored tool-result image copies (Read images and images other tools returned) for one conversation; past it an image is not stored and does not stay in the history; 0 stores none",
          }),
        ),
      readPurgeAfterHours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .default(24)
        .meta(
          meta({
            hot: true,
            description:
              "Hours after a conversation is deleted before its stored tool-result image copies are purged (row and object)",
          }),
        ),
    })
    // 单个附件不能大于单次请求的预算：否则它永远被省略（最新的附件总能放进请求）
    .refine((c) => c.maxBytes <= c.requestMediaBytes, {
      message: "attachments.maxBytes must be at most attachments.requestMediaBytes",
      path: ["maxBytes"],
    })
    .prefault({} as never),
  /**
   * File sharing governance (file sharing spec §8). Both fields are also deployment settings the
   * super admin changes in the admin console (`externalSharing`, `shareMaxExpiryDays`); a field
   * set here wins and is read-only there, so neither has a schema default (an unset field means
   * no config source sets it).
   */
  sharing: z
    .strictObject({
      external: z
        .enum(["allow", "deny"])
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "Whether organizations may share conversation files with people outside the deployment through public links (default deny): allow lets each organization turn external sharing on in its own settings (it is off until it does); deny stops every external link at once. Internal links (for signed-in members) are not affected. Set here, it is read-only in the admin console",
          }),
        ),
      maxExpiryDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "The longest expiry a file share may be given, in days (1 to 365, default 30); an external share always expires, an internal one may also never expire. Set here, it is read-only in the admin console",
          }),
        ),
    })
    .prefault({} as never),
  /** Push notifications to people's mobile apps (mobile app spec §9.5); platform only. */
  push: z
    .strictObject({
      previews: z
        .enum(["off", "titles"])
        .default("off")
        .meta(
          meta({
            hot: true,
            description:
              "What a push notification may carry beyond the agent's name and a fixed sentence: off sends no conversation content; titles adds the conversation title to the body. Message and tool text are never sent",
          }),
        ),
    })
    .prefault({} as never),
  /** People's inbox items (collaboration spec §4.9); platform only. */
  inbox: z
    .strictObject({
      retentionDays: z
        .number()
        .int()
        .positive()
        .default(30)
        .meta(
          meta({
            hot: true,
            description:
              "Days an inbox item is kept once it is closed: an item resolved or closed as expired more than this many days ago, or whose expiry passed more than this many days ago, is deleted by the trigger event sweep (every five minutes)",
          }),
        ),
    })
    .prefault({} as never),
  subagents: z
    .strictObject({
      maxDepth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .default(3)
        .meta(
          meta({
            hot: true,
            description:
              "Levels of sub-agents below the conversation's own agent; 1 means sub-agents cannot dispatch sub-agents of their own. Organizations can be given their own value in the deployment setting subagentLimitOverrides",
          }),
        ),
      maxConcurrentPerConversation: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(4)
        .meta(
          meta({
            hot: true,
            description:
              "Sub-agents one conversation may have running at the same time, whichever of its runs dispatched them; agent calls beyond it are refused. Organizations can be given their own value in subagentLimitOverrides",
          }),
        ),
      maxDispatchesPerRun: z
        .number()
        .int()
        .min(0)
        .max(500)
        .default(50)
        .meta(
          meta({
            hot: true,
            description:
              "Sub-agents the whole tree under a person's message may dispatch in total, counted across every level (nested dispatches and SendMessage messages that restart an idle sub-agent included); later agent calls and such messages are refused. 0 means no limit. Organizations can be given their own value in subagentLimitOverrides",
          }),
        ),
      maxTokensPerRun: z
        .number()
        .int()
        .min(0)
        .refine((n) => n === 0 || n >= 10_000, "0 (no limit) or at least 10,000")
        .default(0)
        .meta(
          meta({
            hot: true,
            description:
              "Tokens (input, output and cache) all sub-agents of the tree under a person's message may use together; at the cap running sub-agents stop and new dispatches are refused. 0 (the default) means no limit; otherwise at least 10,000. Organizations can be given their own value in subagentLimitOverrides",
          }),
        ),
    })
    .prefault({} as never),
  skills: z
    .strictObject({
      catalogBudgetChars: z
        .number()
        .int()
        .min(1_000)
        .max(1_000_000)
        .default(16_000)
        .meta(
          meta({
            hot: true,
            description:
              "Characters the skills catalog lines with descriptions may take in a conversation's skills snapshot (about 4 characters per token). At run start the skills are ranked (the agent's own and the ones it shared, builtin, the organization's own, then plugin skills; by name within each) and keep their descriptions while the running total fits; the rest are listed by name only. Recorded in the snapshot, so a change applies from the next snapshot a run start writes",
          }),
        ),
    })
    .prefault({} as never),
  attribution: z
    .strictObject({
      commit: z
        .string()
        .max(500)
        .refine((s) => !/[\r\n]/.test(s), { message: "one line" })
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "The trailer an agent ends the message of a git commit it creates with; an empty string turns it off. Overridable per agent; unset follows the admin console's value, else 'Co-Authored-By: <platform.name> <noreply@capybarahq.com>'",
          }),
        ),
      pr: z
        .string()
        .max(500)
        .refine((s) => !/[\r\n]/.test(s), { message: "one line" })
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "The line an agent ends the body of a pull request it opens with; an empty string turns it off. Overridable per agent; unset follows the admin console's value, else '🤖 Generated with [Capybara](https://github.com/capybara-hq/core)' ('🤖 Generated with <platform.name>' when platform.name is set to another name)",
          }),
        ),
      sessionUrl: z
        .boolean()
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "Whether agent-created pull requests also carry a link to the conversation; it needs http.publicUrl set, and unset follows the admin console's value, else false",
          }),
        ),
    })
    .prefault({} as never),
  web: z
    .strictObject({
      search: z
        .strictObject({
          maxResults: z
            .number()
            .int()
            .min(1)
            .max(20)
            .default(10)
            .meta(
              meta({
                hot: true,
                description:
                  "Maximum number of results one WebSearch call returns to the model, however many the search provider returns",
              }),
            ),
        })
        .prefault({} as never),
      fetch: z
        .strictObject({
          maxPageChars: z
            .number()
            .int()
            .positive()
            .default(400_000)
            .meta(
              meta({
                hot: true,
                description:
                  "Maximum characters of a fetched page kept for answering a WebFetch prompt; longer pages are truncated",
              }),
            ),
          maxAnswerTokens: z
            .number()
            .int()
            .positive()
            .default(4000)
            .meta(
              meta({
                hot: true,
                description:
                  "Maximum output tokens of the model call that answers a WebFetch prompt from the page",
              }),
            ),
          cacheSeconds: z
            .number()
            .int()
            .min(0)
            .default(900)
            .meta(
              meta({
                hot: true,
                description:
                  "Seconds a fetched page is cached per organization and URL; 0 turns the cache off",
              }),
            ),
          timeoutMs: z
            .number()
            .int()
            .positive()
            .default(180_000)
            .meta(
              meta({
                hot: true,
                description:
                  "Time limit of one WebFetch call in milliseconds, the provider's fetch and the answering model call together; replaces tools.timeoutMs for WebFetch",
              }),
            ),
        })
        .prefault({} as never),
    })
    .prefault({} as never),
  automations: z
    .strictObject({
      minIntervalFloorMinutes: z
        .number()
        .int()
        .positive()
        .default(5)
        .meta(
          meta({
            hot: true,
            description:
              "Smallest value an organization may set for the minimum gap between two fire times of an automation, in minutes; a lower org value is clamped up to it",
          }),
        ),
      maxTasksPerMemberCap: z
        .number()
        .int()
        .positive()
        .default(100)
        .meta(
          meta({
            hot: true,
            description:
              "Largest number of automations per member an organization may allow; a higher org value is clamped down to it",
          }),
        ),
      maxTasksPerOrgCap: z
        .number()
        .int()
        .positive()
        .default(2000)
        .meta(
          meta({
            hot: true,
            description:
              "Largest number of automations per organization an organization may allow; a higher org value is clamped down to it",
          }),
        ),
      maxRunsPerHourCap: z
        .number()
        .int()
        .positive()
        .default(600)
        .meta(
          meta({
            hot: true,
            description:
              "Largest value an organization may set for maxRunsPerHour, the automation runs one member's automations may start per hour; a higher org value is clamped down to it",
          }),
        ),
      maxEventDepthCap: z
        .number()
        .int()
        .positive()
        .default(16)
        .meta(
          meta({
            hot: true,
            description:
              "Largest event chain depth an organization may allow before an event caused by an automation run stops being dispatched; a higher org value is clamped down to it",
          }),
        ),
      coalesceSecondsCap: z
        .number()
        .int()
        .positive()
        .default(3600)
        .meta(
          meta({
            hot: true,
            description:
              "Longest window, in seconds, an organization may set for coalescing one subject's events into one automation run; a longer org value is clamped down to it",
          }),
        ),
      maxEventRunsPerSubjectPerHourCap: z
        .number()
        .int()
        .positive()
        .default(120)
        .meta(
          meta({
            hot: true,
            description:
              "Largest value an organization may set for maxEventRunsPerSubjectPerHour: one event automation makes up to that many runs per subject per hour, and a window past it is recorded as a run skipped with subject_rate; a higher org value is clamped down to it",
          }),
        ),
      eventRetentionDays: z
        .number()
        .int()
        .positive()
        .default(30)
        .meta(
          meta({
            hot: true,
            description:
              "Days a trigger event is kept after it was stored: a dispatched, undelivered or depth-stopped event older than this, none of whose deliveries still waits for a run, is deleted with its deliveries by the trigger event sweep (every five minutes)",
          }),
        ),
    })
    .prefault({} as never),
  sandbox: z
    .strictObject({
      image: z
        .string()
        .min(1)
        .optional()
        .meta(
          meta({
            description:
              "Image for cloud device instances, passed to the sandbox extension; unset (the default), each extension uses the image published with its own version (ghcr.io/capybara-hq/capybara-sandbox). Set it to a locally built or mirrored image for offline deployments; an extension that builds instances from its own template may ignore it",
          }),
        ),
      lockWaitSeconds: z
        .number()
        .positive()
        .default(75)
        .meta(
          meta({
            description:
              "Seconds a sandbox call waits for the device's instance (while it is being created, resumed or suspended, or all its concurrent command slots are taken) before failing with sandbox.busy; keep it above the 60-second sandbox lock TTL so a call after a replica crash waits for the dead replica's lock to expire",
          }),
        ),
      maxConcurrentCommands: z
        .number()
        .int()
        .min(1)
        .max(32)
        .default(6)
        .meta(
          meta({
            hot: true,
            description:
              "Sandbox commands and file operations that may run at the same time in one device, shared by all its conversations and their sub-agents; 1 runs them one at a time",
          }),
        ),
      deliverMaxBytes: z
        .number()
        .int()
        .positive()
        .default(104_857_600)
        .meta(
          meta({
            description:
              "Largest file in bytes an agent may deliver from its sandbox to the user as an artifact (Deliver)",
          }),
        ),
      background: z
        .strictObject({
          maxTasks: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(4)
            .meta(
              meta({
                description:
                  "Most background Bash tasks (run_in_background) that may run at once in one conversation, its sub-agents included (counted per root conversation, not per device); a launch beyond it is refused",
              }),
            ),
          maxSeconds: z
            .number()
            .int()
            .positive()
            .default(7200)
            .meta(
              meta({
                description:
                  "Longest a background Bash task may run, in seconds; the task is killed at its deadline and ends as timed_out. Clamped to sandbox.limits.maxCommandSeconds; not limited by runtime.maxRunSeconds",
              }),
            ),
          pollSeconds: z
            .number()
            .int()
            .min(1)
            .default(10)
            .meta(
              meta({
                description:
                  "How often the worker checks the running background Bash tasks of every device for a finish, in seconds; read when the worker starts",
              }),
            ),
        })
        .prefault({} as never),
      /**
       * The bounds of the command-review classifier call (auto mode spec §5.3): the classifier sees
       * the command and what the person asked for, never the agent's own text. Without a model
       * purpose `review` no classifier runs and an unsure command is asked about.
       */
      review: z
        .strictObject({
          timeoutMs: z
            .number()
            .int()
            .positive()
            .default(10_000)
            .meta(
              meta({
                hot: true,
                description:
                  "Time limit of the command-review classifier call in milliseconds; a timeout counts as ask",
              }),
            ),
          messageTokens: z
            .number()
            .int()
            .positive()
            .default(1_500)
            .meta(
              meta({
                hot: true,
                description:
                  "Most tokens of the last person messages given to the command-review classifier (the bounded part of its input)",
              }),
            ),
        })
        .prefault({} as never),
      limits: z
        .strictObject({
          cpu: z
            .number()
            .positive()
            .default(1)
            .meta(
              meta({
                description:
                  "CPU cores for each cloud device instance; applies to instances created after the change (an extension that sizes instances by its own template, such as E2B, may not apply it)",
              }),
            ),
          memoryMb: z
            .number()
            .int()
            .positive()
            .default(2048)
            .meta(
              meta({
                description:
                  "Memory limit of each cloud device instance in MiB; applies to instances created after the change (an extension that sizes instances by its own template, such as E2B, may not apply it)",
              }),
            ),
          maxCpu: platformOnly(
            z
              .number()
              .positive()
              .default(64)
              .meta(
                meta({
                  description:
                    "Most CPU cores any cloud device instance may get, for sandbox.limits.cpu and every organization's override. The device-engine guard refuses a Docker instance above it (DEVICE_ENGINE_MAX_CPUS, which Compose sets from the same .env value)",
                }),
              ),
          ),
          maxMemoryMb: platformOnly(
            z
              .number()
              .int()
              .positive()
              .default(262_144)
              .meta(
                meta({
                  description:
                    "Most memory in MiB any cloud device instance may get, for sandbox.limits.memoryMb and every organization's override. The device-engine guard refuses a Docker instance above it (DEVICE_ENGINE_MAX_MEMORY_MB, which Compose sets from the same .env value)",
                }),
              ),
          ),
          diskMb: z
            .number()
            .int()
            .positive()
            .default(5120)
            .meta(
              meta({
                description:
                  "Disk limit of each cloud device's file system in MiB; applies to file systems created after the change (Docker: only with a volume driver that supports size; an extension whose storage cannot be sized may not apply it)",
              }),
            ),
          maxCommandSeconds: z
            .number()
            .int()
            .positive()
            .default(DEFAULT_MAX_COMMAND_SECONDS)
            .meta(
              meta({
                description:
                  "Longest a single sandbox command may run, in seconds. When runtime.maxRunSeconds is set (not 0), a command also stops when its run is about to reach it, so long commands need runtime.maxRunSeconds >= maxCommandSeconds (a startup warning is logged otherwise)",
              }),
            ),
          suspendAfterIdleMinutes: z
            .number()
            .int()
            .positive()
            .default(10)
            .meta(
              meta({
                description:
                  "Minutes without a command from any conversation of the device before its running instance is suspended (files are kept, processes end)",
              }),
            ),
          destroyAfterInactiveDays: z
            .number()
            .int()
            .positive()
            .default(7)
            .meta(
              meta({
                description:
                  "Days without use before a device's instance is destroyed; its files are kept until the device is deleted, and the next use starts a new instance on them",
              }),
            ),
          maxRunningMinutes: z
            .number()
            .int()
            .positive()
            .default(120)
            .meta(
              meta({
                description:
                  "Minutes a device's instance may run continuously before it is suspended even while in use (skipped while a command is running)",
              }),
            ),
        })
        .superRefine((v, ctx) => {
          if (v.cpu > v.maxCpu)
            ctx.addIssue({
              code: "custom",
              path: ["cpu"],
              message: `sandbox.limits.cpu (${v.cpu}) is above sandbox.limits.maxCpu (${v.maxCpu}): lower it or raise the maximum (with the device-engine guard's DEVICE_ENGINE_MAX_CPUS)`,
            });
          if (v.memoryMb > v.maxMemoryMb)
            ctx.addIssue({
              code: "custom",
              path: ["memoryMb"],
              message: `sandbox.limits.memoryMb (${v.memoryMb}) is above sandbox.limits.maxMemoryMb (${v.maxMemoryMb}): lower it or raise the maximum (with the device-engine guard's DEVICE_ENGINE_MAX_MEMORY_MB)`,
            });
        })
        .prefault({} as never),
      engineGuard: z
        .strictObject({
          callerSecret: platformOnly(
            z
              .string()
              .min(32)
              .optional()
              .meta(
                meta({
                  secret: true,
                  description:
                    "Per-deployment secret the kernel replicas prove to the device-engine guard before every attest; the guard holds the same value. Lanes and sandboxes never see it. The value is 32 random bytes, base64-encoded, generated by the installer (by hand: `openssl rand -base64 32`). Prefer a file over an environment value (the guard reads DEVICE_ENGINE_CALLER_SECRET_FILE; the kernel accepts CAPYBARA_SANDBOX__ENGINE_GUARD__CALLER_SECRET_FILE): an environment value is visible to anyone who can run `docker inspect` on the container. Unset means no Docker device route is available",
                }),
              ),
          ),
        })
        .prefault({} as never),
      dockerEngine: z
        .strictObject({
          url: platformOnly(
            httpOrigin()
              .optional()
              .meta(
                meta({
                  description:
                    "Origin of the sandbox proxy in front of the device-engine guard (Compose: http://sandbox-proxy:2375), on the internal sandbox network. The kernel's Docker route opens one connection per dispatch, attests on it and sends that dispatch's requests over it only. Unset means no Docker device route is available",
                }),
              ),
          ),
        })
        .prefault({} as never),
    })
    .prefault({} as never),
  devices: z
    .strictObject({
      kubernetes: deviceCluster,
      /**
       * The device provider that makes a person's default device (several `device-provider@2`
       * extensions may coexist). Also a deployment setting the super admin changes in the admin
       * console (`devicesDefaultProvider`); the startup config wins over it, so this field is
       * optional with no schema default. An empty string means none. An org may override it.
       */
      defaultProvider: z
        .union([z.literal(""), z.string().regex(EXTENSION_NAME_RE)])
        .optional()
        .meta(
          meta({
            hot: true,
            description:
              "The name of the device provider extension that makes a person's default device, needed with a single device provider too (default none: nobody gets a default device, and creating a device needs an explicit provider). An empty string means none. An organization may choose another provider that is on in it. Set here, it is read-only in the admin console",
          }),
        ),
      network: z
        .strictObject({
          mode: platformOnly(
            NetworkModeSchema.optional().meta(
              meta({
                hot: true,
                description:
                  "Public network mode for sandboxed devices. Open permits public internet access. Allowlist permits only listed hosts. Unset follows the admin setting, defaulting to allowlist. Organizations may only restrict access.",
              }),
            ),
          ),
          hosts: platformOnly(
            PlatformNetworkHostsSchema.optional().meta(
              meta({
                hot: true,
                description:
                  "Public hosts permitted in allowlist mode, up to 4096 entries. Unset follows the admin setting, defaulting to an empty list. An explicit empty list blocks all public hosts in allowlist mode.",
              }),
            ),
          ),
        })
        .prefault({}),
      allowedProfiles: AllowedProfilesSchema.optional().meta(
        meta({
          hot: true,
          description:
            "Permission profiles members may choose; Request approval is always available. Set here, it is read-only in the admin console",
        }),
      ),
      maxPersonal: z
        .number()
        .int()
        .min(1)
        .default(10)
        .meta(
          meta({
            hot: true,
            description:
              "Most personal devices a member may have in one org, the default one and dial-in devices included; creating one more fails with device.limit_reached",
          }),
        ),
      dialIn: z
        .strictObject({
          reconnectGraceSeconds: z
            .number()
            .int()
            .positive()
            .default(120)
            .meta(
              meta({
                hot: true,
                description:
                  "Seconds a dial-in device's machine may stay disconnected before the device is reported offline; also sent to the machine's program at sign-in",
              }),
            ),
          leaseTtlMs: z
            .number()
            .int()
            .min(6000)
            .default(30000)
            .meta(
              meta({
                description:
                  "Milliseconds the replica holding a dial-in device's connection keeps its lease without renewing it; at least 6000",
              }),
            ),
          authCodeTtlSeconds: z
            .number()
            .int()
            .positive()
            .default(600)
            .meta(
              meta({
                description:
                  "Seconds a device sign-in code stays valid before the machine's program must start over (device_sign_in.expired)",
              }),
            ),
          pollIntervalSeconds: z
            .number()
            .int()
            .positive()
            .default(5)
            .meta(
              meta({
                description:
                  "Seconds the machine's program waits between token polls during sign-in; polling faster gets device_sign_in.slow_down",
              }),
            ),
          maxFrameBytes: z
            .number()
            .int()
            .positive()
            .default(16 * 1024 * 1024)
            .meta(
              meta({
                description:
                  "Largest WebSocket frame in bytes accepted from or sent to a dial-in device's machine",
              }),
            ),
        })
        .prefault({} as never),
      /**
       * The isolated E2B transport (E2B transport spec §5.5). The marker secret keys the sandbox
       * and deployment markers; PG holds only its check value, so a database clone with another
       * secret matches none of this deployment's sandboxes. Never rotate it: a new secret detaches
       * every E2B device. Back it up with the rest of the kernel config.
       */
      e2b: z
        .strictObject({
          markerSecret: platformOnly(
            z
              .string()
              .refine(
                (v) =>
                  Buffer.from(v, "base64").length === 32 &&
                  Buffer.from(v, "base64").toString("base64") === v,
                "must be 32 random bytes in base64",
              )
              .optional()
              .meta(
                meta({
                  secret: true,
                  description:
                    "32 random bytes in base64 keying the E2B sandbox and deployment markers; without it every isolated E2B call refuses. Never rotate it",
                }),
              ),
          ),
        })
        .prefault({} as never),
    })
    .prefault({} as never),
  evals: z
    .strictObject({
      orgConcurrency: z
        .number()
        .int()
        .positive()
        .default(2)
        .meta(
          meta({
            hot: true,
            description:
              "Maximum eval cases executing concurrently per organization across all replicas",
          }),
        ),
      workerConcurrency: z
        .number()
        .int()
        .positive()
        .default(4)
        .meta(meta({ description: "Eval case jobs one replica processes at the same time" })),
      defaultTokenCap: z
        .number()
        .int()
        .positive()
        .default(1_000_000)
        .meta(
          meta({
            description:
              "Token cap of an eval run when none is given; the run stops sending new model requests once it is reached",
          }),
        ),
      maxTokenCap: z
        .number()
        .int()
        .positive()
        .default(20_000_000)
        .meta(meta({ description: "Largest token cap an eval run may ask for" })),
      maxCasesPerSet: z
        .number()
        .int()
        .positive()
        .default(500)
        .meta(meta({ description: "Maximum number of cases in one eval set" })),
      maxCaseBytes: z
        .number()
        .int()
        .positive()
        .default(4_194_304)
        .meta(
          meta({
            description:
              "Largest log snapshot in bytes (serialized JSON) one eval case may store; larger runs cannot be added",
          }),
        ),
      judgeMaxOutputTokens: z
        .number()
        .int()
        .positive()
        .default(1024)
        .meta(meta({ description: "Maximum output tokens of one LLM judge request" })),
      maxConsecutiveErrors: z
        .number()
        .int()
        .positive()
        .default(10)
        .meta(
          meta({
            description:
              "Consecutive failed results after which an eval run is marked failed and its remaining cases are skipped",
          }),
        ),
    })
    // 默认上限必须在允许范围内，否则不传 tokenCap 的运行一律被拒
    .refine((c) => c.defaultTokenCap <= c.maxTokenCap, {
      message: "evals.defaultTokenCap must be at most evals.maxTokenCap",
      path: ["defaultTokenCap"],
    })
    .prefault({} as never),
  models: z
    .strictObject({
      listTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(300_000)
        .default(10_000)
        .meta(
          meta({
            hot: true,
            description:
              "Time limit in milliseconds for one model provider's model list (listModels, which may page through a large platform catalog); a provider that exceeds it is treated as failing to list",
          }),
        ),
      embedTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(600_000)
        .default(60_000)
        .meta(
          meta({
            hot: true,
            description:
              "Time limit in milliseconds for one embed call to a model provider (one batch of an extension's ctx.models.embed); the call is aborted and fails with a timeout model error",
          }),
        ),
      imageTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(600_000)
        .default(300_000)
        .meta(
          meta({
            hot: true,
            description:
              "Time limit in milliseconds for one image generation call to a model provider (polling included); the call is aborted and fails with a timeout model error",
          }),
        ),
      imageMaxPerCall: z
        .number()
        .int()
        .positive()
        .max(10)
        .default(4)
        .meta(
          meta({
            hot: true,
            description:
              "Most images one image generation call may ask for, below each model's own maxImages; more is a validation error",
          }),
        ),
      imagePromptMaxChars: z
        .number()
        .int()
        .positive()
        .max(32_000)
        .default(4_000)
        .meta(
          meta({
            hot: true,
            description:
              "Longest prompt, in characters (code points), an image generation call accepts; longer is a validation error",
          }),
        ),
      imageStandardPixels: z
        .number()
        .int()
        .min(262_144)
        .max(16_777_216)
        .default(1_048_576)
        .meta(
          meta({
            hot: true,
            description:
              "Target pixel area (width times height) of a standard-resolution GenerateImage size: the model's size closest to it for the requested shape",
          }),
        ),
      visionTimeoutMs: z
        .number()
        .int()
        .min(5_000)
        .max(600_000)
        .default(120_000)
        .meta(
          meta({
            hot: true,
            description: "Milliseconds a vision model call for Read may take before it is aborted",
          }),
        ),
      visionMaxOutputTokens: z
        .number()
        .int()
        .min(100)
        .max(16_000)
        .default(2_000)
        .meta(
          meta({
            hot: true,
            description:
              "Most tokens a vision model may answer with when it reads an image for Read",
          }),
        ),
    })
    .prefault({} as never),
  hooks: z
    .strictObject({
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(60_000)
        .default(5000)
        .meta(
          meta({
            hot: true,
            description:
              "Time limit in milliseconds for one extension hook call; a policy hook that exceeds it denies the call, an observe hook is skipped",
          }),
        ),
      usageReportConcurrency: z
        .number()
        .int()
        .positive()
        .default(16)
        .meta(
          meta({
            description: "usage.report delivery jobs one worker replica processes at the same time",
          }),
        ),
    })
    .prefault({} as never),
  log: z
    .strictObject({
      level: z
        .enum(LOG_LEVELS)
        .default("info")
        .meta(meta({ hot: true, description: "Log level" })),
      format: z
        .enum(LOG_FORMATS)
        .default("auto")
        .meta(
          meta({
            description:
              "Console log format: pretty (one readable line per record, colored on a terminal), json (one JSON line per record) or auto (pretty when stdout is a terminal, else json, so containers log JSON)",
          }),
        ),
      loki: z
        .strictObject({
          url: z
            .url({ protocol: /^https?$/ })
            .optional()
            .meta(
              meta({
                description:
                  "Loki base URL (e.g. http://loki:3100) or its full push URL; when set, every log record is also pushed there (batched, JSON lines). Unset: nothing is sent",
              }),
            ),
          username: z
            .string()
            .optional()
            .meta(meta({ description: "Loki basic auth user name" })),
          password: z
            .string()
            .optional()
            .meta(meta({ secret: true, description: "Loki basic auth password" })),
          labels: z
            .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
            .default({})
            .meta(
              meta({
                description:
                  'Extra Loki stream labels, e.g. {"env":"prod"}; every stream also has job (capybara unless set here), role (the process\'s roles) and level',
              }),
            ),
        })
        .prefault({} as never),
    })
    .prefault({} as never),
});

export type KernelConfig = z.infer<typeof KernelConfigSchema>;
