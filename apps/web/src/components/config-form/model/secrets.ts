import type { ConfigNode, ConfigSecretEntry, Draft, FieldMeta, SecretOp } from "./types";

interface ItemSecretState {
  path: string;
  name: string;
  op: SecretOp;
  text: string;
  origKey: string | undefined;
}

interface Move {
  from: string;
  to: string;
  value?: string | null;
}

/** Every secret drawn per item in a draft, with the item's current key (`keyBy`). */
function itemSecrets(node: ConfigNode, draft: Draft | undefined, out: ItemSecretState[] = []) {
  if (draft === undefined) return out;
  if (node.kind === "object" && draft.t === "object") {
    for (const c of node.children) {
      const d = draft.fields[c.key];
      if (c.kind === "itemSecret" && d?.t === "itemSecret") {
        const nameDraft = draft.fields[c.keyBy];
        out.push({
          path: c.path,
          name: nameDraft?.t === "text" ? nameDraft.text : "",
          op: d.op,
          text: d.text,
          origKey: d.origKey,
        });
      } else itemSecrets(c, d, out);
    }
  } else if (node.kind === "array" && draft.t === "array") {
    for (const it of draft.items) itemSecrets(node.item, it.draft, out);
  }
  return out;
}

function moveSecretValue(n: ItemSecretState): string | null | undefined {
  if (n.op === "set" && n.text !== "") return n.text;
  if (n.op === "clear") return null;
  return undefined;
}

function collectRemovedEntries(
  path: string,
  before: readonly ItemSecretState[],
  cur: readonly ItemSecretState[],
  keys: ReadonlySet<string>,
): ConfigSecretEntry[] {
  const out: ConfigSecretEntry[] = [];
  for (const b of before) {
    if (b.path !== path || b.origKey === undefined || !keys.has(b.origKey)) continue;
    if (cur.some((n) => n.origKey === b.origKey)) continue;
    out.push({ path, key: b.origKey, value: null });
  }
  return out;
}

function partitionMoves(
  cur: readonly ItemSecretState[],
  keys: ReadonlySet<string>,
): { moves: Move[]; rest: ItemSecretState[] } {
  const moves: Move[] = [];
  const rest: ItemSecretState[] = [];
  for (const n of cur) {
    const had = n.origKey !== undefined && keys.has(n.origKey);
    if (had && n.origKey !== undefined && n.name !== "" && n.name !== n.origKey) {
      const value = moveSecretValue(n);
      moves.push({ from: n.origKey, to: n.name, ...(value !== undefined && { value }) });
    } else {
      rest.push(n);
    }
  }
  return { moves, rest };
}

function collectInPlaceEntries(
  path: string,
  rest: readonly ItemSecretState[],
  keys: ReadonlySet<string>,
): ConfigSecretEntry[] {
  const out: ConfigSecretEntry[] = [];
  for (const n of rest) {
    const had = n.origKey !== undefined && keys.has(n.origKey);
    if (n.op === "set" && n.text !== "" && n.name !== "") {
      out.push({ path, key: n.name, value: n.text });
    } else if (n.op === "clear" && had && n.origKey !== undefined) {
      out.push({ path, key: n.origKey, value: null });
    }
  }
  return out;
}

/**
 * Renames in an order the kernel can apply one after another (a rename onto a key replaces it):
 * a move whose target is still the source of another pending move waits for that one (a chain
 * `A→B, B→C` sends `B→C` first). A cycle (`A↔B`) parks one value under a temporary key that no
 * item uses, moves the others, then moves the parked value to its target; the whole list is
 * applied in one transaction, so the temporary key never persists.
 */
function orderedMoves(path: string, moves: Move[], taken: Set<string>): ConfigSecretEntry[] {
  const out: ConfigSecretEntry[] = [];
  const entry = (m: Move): ConfigSecretEntry => ({
    path,
    key: m.to,
    renameFrom: m.from,
    ...(m.value !== undefined && { value: m.value }),
  });
  let pending = [...moves];
  let n = 0;
  while (pending.length > 0) {
    const sources = new Set(pending.map((m) => m.from));
    const ready = pending.find((m) => !sources.has(m.to));
    if (ready !== undefined) {
      out.push(entry(ready));
      pending = pending.filter((m) => m !== ready);
      continue;
    }
    // Every target is still a source: a cycle. Park the first move's value.
    const first = pending[0] as Move;
    let temp = `$rename-${n++}`;
    while (taken.has(temp)) temp = `$rename-${n++}`;
    taken.add(temp);
    out.push({ path, key: temp, renameFrom: first.from });
    pending = [{ ...first, from: temp }, ...pending.slice(1)];
  }
  return out;
}

/**
 * The `secretEntries` of a deployment save: keys set or cleared in an item, renamed items
 * (`renameFrom`, keeping the value), removed items (`value: null`). `baseline` is the draft the
 * form opened with (which keys belonged to an item then).
 */
export function secretEntries(
  root: ConfigNode,
  draft: Draft,
  baseline: Draft,
  meta: Record<string, FieldMeta> = {},
): ConfigSecretEntry[] {
  const now = itemSecrets(root, draft);
  const before = itemSecrets(root, baseline);
  const out: ConfigSecretEntry[] = [];
  for (const path of new Set([...before, ...now].map((x) => x.path))) {
    const keys = new Set(meta[path]?.secretKeys ?? []);
    const cur = now.filter((n) => n.path === path);
    // 1. Keys whose item is gone.
    out.push(...collectRemovedEntries(path, before, cur, keys));
    // 2. Renames (a key moves with its item), carrying a new value or a clear when there is one.
    const { moves, rest } = partitionMoves(cur, keys);
    const taken = new Set([...keys, ...cur.map((n) => n.name)]);
    out.push(...orderedMoves(path, moves, taken));
    // 3. Values set or cleared in place, and keys of new items.
    out.push(...collectInPlaceEntries(path, rest, keys));
  }
  return out;
}
