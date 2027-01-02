import type { ComposerSegment, ComposerTokenKind } from "@capybara-hq/design";

// sessionStorage is already scoped to this origin and tab. Never persist an
// upload, resolved content, a permission decision or a delivery receipt here.
export const directDraftPrefix = "capybara:direct-draft:";
const kinds: readonly ComposerTokenKind[] = [
  "connector",
  "resource",
  "conversation",
  "skill",
  "file",
  "projectFile",
];

export function directDraftKey(account: string, org: string, conversation: string) {
  return directDraftPrefix + JSON.stringify([account, org, conversation]);
}

export function saveDirectDraft(key: string, segments: readonly ComposerSegment[]) {
  try {
    if (!segments.length) {
      sessionStorage.removeItem(key);
      return;
    }
    const data = segments.map((s) =>
      typeof s === "string" ? s : { kind: s.kind, id: s.id, label: s.label },
    );
    sessionStorage.setItem(key, JSON.stringify(data));
  } catch {
    // A full or blocked store must not interrupt typing or restore a stale draft.
    try {
      sessionStorage.removeItem(key);
    } catch {}
  }
}

export function readDirectDraft(key: string): ComposerSegment[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (!Array.isArray(saved)) return [];
    const result: ComposerSegment[] = [];
    for (const item of saved) {
      if (typeof item === "string") result.push(item);
      else if (
        item &&
        kinds.includes(item.kind) &&
        typeof item.id === "string" &&
        typeof item.label === "string"
      )
        result.push({ kind: item.kind, id: item.id, label: item.label });
      else return [];
    }
    return result;
  } catch {
    return [];
  }
}

export function clearDirectDrafts(keepAccount?: string) {
  const keep =
    keepAccount === undefined ? undefined : `${directDraftPrefix}[${JSON.stringify(keepAccount)},`;
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(directDraftPrefix) && !(keep && key.startsWith(keep)))
        sessionStorage.removeItem(key);
    }
  } catch {
    // Storage may be blocked.
  }
}
