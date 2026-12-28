import {
  childConfigPrepareSchema,
  childConfigRetireSchema,
  ISOLATED_CONFIG_BYTES,
  ISOLATED_CONFIG_VERSIONS,
} from "../child-protocol.js";
import { IsolatedRpcError } from "../rpc.js";
import type { ChildSessionState } from "./types.js";

export async function prepareSessionConfig(
  session: ChildSessionState,
  value: unknown,
  remoteSignal: AbortSignal,
): Promise<null> {
  if (!session.ready || session.mode === "registration" || session.preparingConfig)
    throw new IsolatedRpcError("refused");
  const frame = childConfigPrepareSchema.safeParse(value);
  if (!frame.success) throw new IsolatedRpcError("invalid");
  const { orgId: targetOrg, version, config, retire } = frame.data;
  if (targetOrg !== session.orgId || session.configs.has(version))
    throw new IsolatedRpcError("refused");
  const retired = new Set(retire);
  const kept = [...session.configs.keys()].filter((key) => !retired.has(key));
  if (kept.length >= ISOLATED_CONFIG_VERSIONS) throw new IsolatedRpcError("overloaded");

  // abort-any(rare): once per config prepare (in the sandbox child)
  const signal = AbortSignal.any([session.lifecycle.signal, remoteSignal]);
  signal.throwIfAborted();
  session.preparingConfig = true;
  try {
    let json: string | undefined;
    try {
      json = JSON.stringify(config);
    } catch {
      throw new IsolatedRpcError("invalid");
    }
    if (json === undefined || Buffer.byteLength(json) > ISOLATED_CONFIG_BYTES)
      throw new IsolatedRpcError("invalid");
    const schema = session.manifest?.config?.deployment;
    let prepared: unknown;
    try {
      prepared = structuredClone(schema === undefined ? config : await schema.parseAsync(config));
    } catch {
      // Schema failures can contain inputs in issues or thrown exceptions.
      throw new IsolatedRpcError("refused");
    }
    signal.throwIfAborted();
    for (const key of retired) session.configs.delete(key);
    session.configs.set(version, prepared);
    return null;
  } finally {
    session.preparingConfig = false;
  }
}

export function retireSessionConfig(
  session: ChildSessionState,
  value: unknown,
  signal: AbortSignal,
): null {
  if (!session.ready || session.mode === "registration" || session.preparingConfig)
    throw new IsolatedRpcError("refused");
  const frame = childConfigRetireSchema.safeParse(value);
  if (!frame.success) throw new IsolatedRpcError("invalid");
  if (frame.data.orgId !== session.orgId) throw new IsolatedRpcError("refused");
  // abort-any(rare): once per config retire (in the sandbox child)
  AbortSignal.any([session.lifecycle.signal, signal]).throwIfAborted();
  for (const version of frame.data.retire) session.configs.delete(version);
  return null;
}
