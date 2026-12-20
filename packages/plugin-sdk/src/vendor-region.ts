import { z } from "zod";

export const ARK_DISCOVERY_KEY = "permissions.net.credential-exchange:ark-v1:ListEndpoints";
export const arkDiscoverySchema = z.strictObject({
  profile: z.literal("ark-v1"),
  action: z.literal("ListEndpoints"),
  accessKeyId: z.literal("management.accessKeyId"),
  secretAccessKey: z.literal("management.secretAccessKey"),
  purpose: z.strictObject({
    en: z.string().trim().min(1).max(500),
    zh: z.string().trim().min(1).max(500),
  }),
});
export type ArkDiscoveryDeclaration = z.infer<typeof arkDiscoverySchema>;
export interface ArkEndpointPage {
  PageNumber: number;
  PageSize: number;
}
/** Timeouts return management_transport and HTTP 429 returns management_vendor_error.
 * The broker exposes neither timeout nor rate_limited as a separate reason. */
export type ArkDiscoveryResult =
  | {
      ok: true;
      Result: {
        TotalCount?: number;
        Items: Array<{
          Id: string;
          Name: string;
          Status: string;
          ModelReference?: { FoundationModel: { Name: string; ModelVersion: string } };
        }>;
      };
    }
  | {
      ok: false;
      reason:
        | "management_credentials_invalid"
        | "management_access_denied"
        | "management_unavailable"
        | "management_transport"
        | "management_vendor_error"
        | "management_invalid_response"
        | "management_refused";
    };
/** Bound to this invocation. The kernel selects the account, endpoint and signing time. */
export interface ArkDiscovery {
  readonly present: boolean;
  listEndpoints(body: ArkEndpointPage): Promise<ArkDiscoveryResult>;
}

/**
 * Fixed vendor region profiles for credential placements whose destination is derived from a
 * region (and a workspace) in config, never from a URL. Each profile is versioned and frozen: a
 * change is a new profile name, so a reviewed placement never moves to a new origin set. The host
 * resolves the origin itself from the same effective config the credential comes from; no URL from
 * config, the plugin or the isolated child chooses it.
 *
 * The base prefix belongs to the profile: placement paths are relative to it (`/models`, not
 * `/api/v3/models`), as they are relative to a config URL's path.
 */

/**
 * Volcengine Ark data plane, `https://ark.{region}.volces.com/api/v3`, `region` ∈ {cn-beijing,
 * cn-shanghai} (default cn-beijing). Sources:
 * https://docs.volcengine.com/docs/ark/models-api?lang=en ,
 * https://docs.volcengine.com/docs/ark/chat-api?lang=en ,
 * https://console.volcengine.com/ark/region%3Acn-beijing/docs/multimodal-vectorization-api ,
 * https://docs.volcengine.com/docs/ark/image-generation-tutorial?lang=en
 */
export const ARK_REGION_PROFILE = Object.freeze({
  name: "ark-v1",
  regionField: "region",
  defaultRegion: "cn-beijing",
  prefix: "/api/v3",
  listEndpoints: Object.freeze({
    method: "POST",
    path: "/",
    query: "Action=ListEndpoints&Version=2024-01-01",
    origins: Object.freeze({
      "cn-beijing": "https://ark.cn-beijing.volcengineapi.com",
      "cn-shanghai": "https://ark.cn-shanghai.volcengineapi.com",
    }),
    body: z.strictObject({
      PageNumber: z.number().int().min(1).max(100),
      PageSize: z.number().int().min(1).max(100),
    }) as z.ZodType<ArkEndpointPage>,
  } as const),
  origins: Object.freeze({
    "cn-beijing": "https://ark.cn-beijing.volces.com",
    "cn-shanghai": "https://ark.cn-shanghai.volces.com",
  }),
} as const);

/**
 * Alibaba Cloud Model Studio (Bailian, DashScope native API), prefix `/api/v1`. `us-east-1` uses
 * one shared host and ignores the workspace; with a workspace the other regions use
 * `https://{workspaceId}.{region}.maas.aliyuncs.com`; cn-beijing without a workspace uses the shared
 * `https://dashscope.aliyuncs.com`; any other region requires a workspace. Default region
 * cn-beijing; a blank region or workspace counts as absent. Sources:
 * https://help.aliyun.com/zh/model-studio/regions ,
 * https://help.aliyun.com/zh/model-studio/list-models ,
 * https://help.aliyun.com/zh/model-studio/text-embedding-synchronous-api ,
 * https://help.aliyun.com/zh/model-studio/text-to-image-v2-api-reference
 */
export const BAILIAN_REGION_PROFILE = Object.freeze({
  name: "bailian-v1",
  regionField: "region",
  workspaceField: "workspaceId",
  defaultRegion: "cn-beijing",
  prefix: "/api/v1",
  shared: Object.freeze({
    "us-east-1": "https://dashscope-us.aliyuncs.com",
    "cn-beijing": "https://dashscope.aliyuncs.com",
  }),
  workspaceRegions: Object.freeze([
    "cn-beijing",
    "ap-southeast-1",
    "cn-hongkong",
    "ap-northeast-1",
    "eu-central-1",
  ] as const),
  /** The host of a workspace region: `{workspaceId}.{region}.maas.aliyuncs.com`. */
  workspaceHost: ".maas.aliyuncs.com",
} as const);

/** The names of the vendor region profiles. */
export const VENDOR_REGION_PROFILES = Object.freeze([
  ARK_REGION_PROFILE.name,
  BAILIAN_REGION_PROFILE.name,
] as const);

/** One of {@link VENDOR_REGION_PROFILES}. */
export type VendorRegionProfile = (typeof VENDOR_REGION_PROFILES)[number];

/** A workspace id as one lowercase DNS label: no dot, port, userinfo or percent sign. */
const WORKSPACE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The config fields a profile reads to choose its origin. */
export function vendorRegionFields(profile: VendorRegionProfile): readonly string[] {
  return profile === "ark-v1"
    ? [ARK_REGION_PROFILE.regionField]
    : [BAILIAN_REGION_PROFILE.regionField, BAILIAN_REGION_PROFILE.workspaceField];
}

/**
 * Every origin a profile can choose, verbatim, for review. A workspace origin is shown with its
 * `{workspaceId}` placeholder.
 */
export function vendorRegionOrigins(profile: VendorRegionProfile): readonly string[] {
  if (profile === "ark-v1") return Object.values(ARK_REGION_PROFILE.origins);
  const p = BAILIAN_REGION_PROFILE;
  return [
    ...Object.values(p.shared),
    ...p.workspaceRegions.map((region) => `https://{workspaceId}.${region}${p.workspaceHost}`),
  ];
}

const own = (config: unknown, field: string): unknown =>
  config !== null &&
  typeof config === "object" &&
  !Array.isArray(config) &&
  Object.hasOwn(config, field)
    ? (config as Record<string, unknown>)[field]
    : undefined;

/**
 * The origin and base prefix a profile chooses from one effective config, or undefined to refuse:
 * an unknown region, or a bad or missing workspace where one is required. A workspace must
 * already be one lowercase DNS label with no trailing hyphen or reserved third and fourth hyphens.
 */
export function vendorRegionBase(
  profile: VendorRegionProfile,
  config: unknown,
): { origin: string; prefix: string } | undefined {
  if (profile === "ark-v1") {
    const p = ARK_REGION_PROFILE;
    // Ark defaults both absent and null regions.
    const region = own(config, p.regionField) ?? p.defaultRegion;
    if (typeof region !== "string" || !Object.hasOwn(p.origins, region)) return;
    return { origin: p.origins[region as keyof typeof p.origins], prefix: p.prefix };
  }
  if (profile !== "bailian-v1") return;
  const p = BAILIAN_REGION_PROFILE;
  const blank = (value: unknown) => typeof value === "string" && value.trim() === "";
  let region = own(config, p.regionField);
  let workspace = own(config, p.workspaceField);
  // Bailian defaults absent and blank fields only. Null fails the string check.
  if (region === undefined || blank(region)) region = p.defaultRegion;
  if (workspace !== undefined && blank(workspace)) workspace = undefined;
  if (typeof region !== "string") return;
  if (workspace !== undefined) {
    if (typeof workspace !== "string" || !WORKSPACE.test(workspace) || /^..--/.test(workspace))
      return;
  }
  if (region === "us-east-1") return { origin: p.shared["us-east-1"], prefix: p.prefix };
  if (!(p.workspaceRegions as readonly string[]).includes(region)) return;
  if (workspace !== undefined)
    return { origin: `https://${workspace}.${region}${p.workspaceHost}`, prefix: p.prefix };
  if (region === "cn-beijing") return { origin: p.shared["cn-beijing"], prefix: p.prefix };
  return;
}
