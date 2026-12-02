import type { PermissionContextSandbox } from "../../../src/conversations/events.js";
import type { CaseSnapshot, SnapshotEvent } from "../../../src/evals/snapshot.js";

export const unaffectedHistoryId = "00000000-0000-4000-8000-000000000213";

export function selectionFixtures(snapshot: CaseSnapshot) {
  const { conversationId } = snapshot;
  const managed = snapshot.events.find((e) => e.type === "device_paths")?.payload as {
    roots: { workspace: string; skills: string; tmp: string };
  };
  const legacyContext = snapshot.events[0]?.payload as Record<string, unknown>;
  const review = snapshot.events.find((e) => e.type === "permission_reviewed")?.payload as object;
  const approval = snapshot.events.find((e) => e.type === "approval_requested")?.payload as object;
  const located = snapshot.events.find((e) => e.seq === 9);
  if (!located) throw new Error("Missing second permission context");
  const { location: _location, ...normalizedSandbox } = (
    located.payload as { sandbox: PermissionContextSandbox & { location: string } }
  ).sandbox;
  const removableEvents: [string, SnapshotEvent["type"], unknown][] = [
    ["remove-child", "device_paths", { roots: managed.roots }],
    ["remove-mode", "device_paths", { roots: managed.roots, mode: "auto" }],
    ["remove-tier", "device_paths", { roots: managed.roots, tier: "dev", network: "none" }],
    ["remove-other", "device_paths", ["permissionContextVersion"]],
    ["remove-invalid-paths", "device_paths", { ...managed, workingRoot: "/w/%2f" }],
    [
      "remove-invalid-context",
      "permission_context",
      { ...legacyContext, effectiveProfile: "full-access" },
    ],
    [
      "remove-invalid-review",
      "permission_reviewed",
      { ...review, escalation: { justification: "🙂".repeat(501) } },
    ],
    [
      "remove-invalid-approval",
      "approval_requested",
      { ...approval, command: { permissionScope: { hosts: [], readDirectories: [] } } },
    ],
  ];
  const createdAt = "2026-11-30T00:00:00.000Z";
  const removable = removableEvents.map(([id, type, payload]) => ({
    id,
    event: { type, payload, seq: 1, runId: null, createdAt },
  }));
  const additional: { id: string; event: SnapshotEvent }[] = [
    {
      id: unaffectedHistoryId,
      event: {
        type: "approval_requested",
        payload: { ...approval, unrelated: "remove-child" },
        seq: 1,
        runId: null,
        createdAt,
      },
    },
    {
      id: unaffectedHistoryId,
      event: {
        type: "device_paths",
        payload: { ...managed, workingRoot: "/w/%f0/%2f%xx/🙂" },
        seq: 2,
        runId: null,
        createdAt,
      },
    },
    {
      id: conversationId,
      event: {
        ...located,
        seq: 15,
        payload: {
          ...(located.payload as object),
          sandbox: normalizedSandbox,
          scope: {
            boundary: "operation",
            workingRoot: "/workspace",
            filesystem: { kind: "scoped", writeDirectories: ["/workspace"] },
            network: { kind: "none" },
            outerNetwork: { kind: "host-environment" },
          },
        },
      },
    },
  ];
  return { removable, additional };
}
