import { parseTreeStop } from "../device-controls.js";
import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  MAX_DEVICE_LIST_ENTRIES,
  parseExecRequest,
} from "../device-provider.js";
import { parseLowerCeiling } from "../device-rules.js";
import {
  absolutePath,
  boundedInt,
  checkOwnerRules,
  isBase64,
  keys,
  nonNegativeInt,
  ownerRules,
  parseLimits,
  posInt,
  tag,
  tags,
  wire,
} from "./guards.js";
import { DEVICE_KEEP_AWAKE_MODES, type DeviceOp, DeviceProtocolError } from "./types.js";

/** The arguments of `op`, checked and copied; throws {@link DeviceProtocolError}. */
export function parseArgs(op: DeviceOp, a: Record<string, unknown>): Record<string, unknown> {
  switch (op) {
    case "exec":
    case "backgroundStart": {
      const req = wire(() => parseExecRequest(a));
      if (!req.authoritySource)
        throw new DeviceProtocolError("An owner command requires authoritySource");
      checkOwnerRules(req.rules);
      if (op === "exec" && req.background)
        throw new DeviceProtocolError("Only backgroundStart accepts background fields");
      return { ...req };
    }
    case "backgroundStatus":
      keys(a, ["tag"]);
      return { tag: tag(a.tag, 'field "tag"') };
    case "backgroundTail":
      keys(a, ["tag", "fromByte", "maxBytes"]);
      return {
        tag: tag(a.tag, 'field "tag"'),
        fromByte: nonNegativeInt(a, "fromByte"),
        maxBytes: boundedInt(
          a,
          "maxBytes",
          DEVICE_BACKGROUND_TAIL_MIN_BYTES,
          DEVICE_BACKGROUND_TAIL_MAX_BYTES,
        ),
      };
    case "stopTree":
      return { ...wire(() => parseTreeStop(a)) };
    case "lowerCeiling":
      return { ...wire(() => parseLowerCeiling(a)) };
    case "kill":
      keys(a, ["tags"]);
      return { tags: tags(a, "tags") };
    case "readFile":
      keys(a, ["path", "maxBytes", "rules"]);
      return {
        path: absolutePath(a.path, 'field "path"'),
        maxBytes: nonNegativeInt(a, "maxBytes"),
        rules: ownerRules(a.rules, op),
      };
    case "writeFile":
      keys(a, ["path", "dataB64", "rules"]);
      if (typeof a.dataB64 !== "string" || !isBase64(a.dataB64))
        throw new DeviceProtocolError("Invalid base64 payload");
      return {
        path: absolutePath(a.path, 'field "path"'),
        dataB64: a.dataB64,
        rules: ownerRules(a.rules, op),
      };
    case "stat":
      keys(a, ["path", "rules"]);
      return { path: absolutePath(a.path, 'field "path"'), rules: ownerRules(a.rules, op) };
    case "list": {
      keys(a, ["path", "limit"]);
      const limit = posInt(a, "limit");
      if (limit > MAX_DEVICE_LIST_ENTRIES) {
        throw new DeviceProtocolError(`field "limit" must be at most ${MAX_DEVICE_LIST_ENTRIES}`);
      }
      return { path: absolutePath(a.path, 'field "path"'), limit };
    }
    case "scan":
      keys(a, ["base"]);
      return { base: absolutePath(a.base, 'field "base"') };
    case "create":
      keys(a, ["limits", "rules"]);
      return { limits: parseLimits(a.limits), rules: ownerRules(a.rules, op) };
    case "resume":
      keys(a, ["rules"]);
      return { rules: ownerRules(a.rules, op) };
    case "settings":
      keys(a, ["keepAwake"]);
      if (!(DEVICE_KEEP_AWAKE_MODES as readonly unknown[]).includes(a.keepAwake))
        throw new DeviceProtocolError("keepAwake must be off, while-busy or connected");
      return a;
    case "suspend":
    case "destroy":
      keys(a, []);
      return {};
  }
}
