import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  encodeLocalSessionReadReplyFrame,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
} from "@capybara-hq/plugin-sdk";

const id = (n: number) => `abcdef${n.toString(16).padStart(2, "0")}-abcd-4000-8000-0123456789ab`;
const launch = { placementId: id(1), launchId: id(2), readConnectionId: id(3) };
const digest = `sha256:${"a".repeat(64)}`;
const ready = { ...launch, digest, kind: "ready" } as const;
const revision = id(7);
function read(n = 0) {
  return {
    ...launch,
    kind: "read",
    requestId: id(10 + n),
    treeId: id(20 + n),
    turnId: null,
    method: "readLocalCommands",
    digest,
    orgId: "org",
    accountId: "account",
    deviceId: "device",
    conversationId: "chat",
    agent: "codex",
    mode: "read-only",
    modeDigest: "b".repeat(64),
    root: "~/demo",
    cwd: "~/demo",
    model: null,
    effort: null,
    remainingMs: 5000,
    expiresAt: Date.now() + 30000,
  } as const satisfies LocalSessionReadRequest;
}
function result(n = 0) {
  return {
    ...launch,
    kind: "result",
    requestId: id(10 + n),
    treeId: id(20 + n),
    turnId: null,
    method: "readLocalCommands",
    revision,
    observation: { state: "reported", source: "codex", controls: ["goal.read"] },
  } as const;
}
const checked = {
  ...launch,
  kind: "checked",
  requestId: id(10),
  treeId: id(20),
  turnId: null,
  method: "readLocalCommands",
  revision,
  current: true,
} as const;
function frame(reply: LocalSessionReadReply) {
  const bytes = encodeLocalSessionReadReplyFrame(reply, cap);
  if (!bytes) throw Error("Invalid fixture");
  return bytes;
}

export { checked, digest, frame, id, launch, read, ready, result, revision };
