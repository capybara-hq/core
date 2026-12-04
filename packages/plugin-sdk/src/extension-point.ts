/** Extension point ref, of the form `channel@1` (name@major). */
export type ExtensionPointRef = `${string}@${number}`;

/** Extension point cardinality: `single` allows one provider at a time, `multi` allows several. */
export type Cardinality = "single" | "multi";

/** Registry entry of an extension point. */
export interface ExtensionPointInfo {
  /** What the extension point is for, in one sentence (served to agents by the Platform tool). */
  description: string;
  cardinality: Cardinality;
  /** Whether the kernel resolves enabled providers per org. */
  orgScoped: boolean;
  /** The majors of this point the kernel accepts; a plugin providing any other major is refused. */
  majors: readonly number[];
  /**
   * How the kernel picks one provider among several: `org-default` means each org chooses its
   * default provider (absent: no selection, every enabled provider is used).
   */
  selection?: "org-default";
}

const info = (
  majors: readonly number[],
  description: string,
  cardinality: Cardinality,
  orgScoped = false,
  selection?: "org-default",
): ExtensionPointInfo => ({
  majors,
  description,
  cardinality,
  orgScoped,
  ...(selection ? { selection } : {}),
});

/** The registered extension points. All implementations are consumed through kernel services. */
export const EXTENSION_POINTS: Record<string, ExtensionPointInfo> = {
  "device-provider": info(
    [1],
    "Provides devices (an instance plus kept files) agents run commands in: containers, microVMs, connected machines.",
    "multi",
    true,
  ),
  "object-store": info(
    [1],
    "Stores files and artifacts in S3-compatible object storage, with presigned uploads.",
    "single",
  ),
  channel: info(
    [1],
    "Connects an instant-messaging platform (Slack, Lark): inbound events, replies and cards.",
    "multi",
    true,
  ),
  "model-provider": info(
    [2],
    "Calls a model vendor's API and streams the result back to the runtime.",
    "multi",
  ),
  "identity-source": info(
    [1],
    "Signs people in through an external identity provider (SSO).",
    "multi",
  ),
  directory: info(
    [1],
    "Syncs members and departments from an external company directory.",
    "multi",
    true,
  ),
  counter: info([1], "Counts usage so quotas and reports can be built on it.", "multi"),
  connector: info(
    [1],
    "Speaks one protocol (MCP, OpenAPI) to external systems and exposes their tools to agents.",
    "multi",
  ),
  "file-preview": info(
    [1],
    "Renders previews of files of given types: conversation files, shared files and skill files.",
    "multi",
    true,
  ),
  "web-search": info(
    [1],
    "Searches the web for the WebSearch tool; each org picks a default provider.",
    "multi",
    true,
    "org-default",
  ),
  context: info(
    [1],
    "Adds text to the model's context at run start in conversations of orgs that enable it.",
    "multi",
    true,
  ),
  "trigger-source": info(
    [1],
    "Declares the events an extension emits and which people may see their subjects.",
    "multi",
    true,
  ),
  "conversation-target": info(
    [1],
    "Runs conversations on a person's own devices (a local coding agent) and mirrors them into Capybara.",
    "multi",
    true,
  ),
  "web-fetch": info(
    [1],
    "Fetches and extracts web pages for the WebFetch tool; each org picks a default provider.",
    "multi",
    true,
    "org-default",
  ),
  "push-provider": info(
    [1],
    "Delivers push notifications to people's mobile apps through one channel (APNs, FCM, an aggregator).",
    "multi",
  ),
};

/** Cardinality of the registered extension points (derived from EXTENSION_POINTS). */
export const EXTENSION_POINT_CARDINALITY: Record<string, Cardinality> = Object.fromEntries(
  Object.entries(EXTENSION_POINTS).map(([k, v]) => [k, v.cardinality]),
);

/** Connector extension point ref (see `connector.ts`). */
export const CONNECTOR_EXTENSION_POINT = "connector@1";

/** IM channel extension point ref (see `channel.ts`). */
export const CHANNEL_EXTENSION_POINT = "channel@1";

/** Third-party login identity source extension point ref (see `identity.ts`). */
export const IDENTITY_SOURCE_EXTENSION_POINT = "identity-source@1";

/** Directory sync extension point ref (see `directory.ts`). */
export const DIRECTORY_EXTENSION_POINT = "directory@1";

/** Context provider extension point ref (see `context.ts`). */
export const CONTEXT_EXTENSION_POINT = "context@1";

/** Conversation target extension point ref (see `conversation-target.ts`). */
export const CONVERSATION_TARGET_EXTENSION_POINT = "conversation-target@1";

/** Parses an extension point ref; throws when the format is invalid. */
export function parseExtensionPoint(ref: string): { name: string; major: number } {
  const m = /^([a-z][a-z0-9-]*)@(\d+)$/.exec(ref);
  if (!m) throw new Error(`invalid extension point ref "${ref}", expected "<name>@<major>"`);
  return { name: m[1] as string, major: Number(m[2]) };
}
