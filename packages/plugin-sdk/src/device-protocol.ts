/**
 * The device protocol: the WebSocket frames between the kernel and a `capybara-device` program
 * (a connected machine that serves as a device). Pure types and hand-written guards.
 *
 * Protocol 10 is the wire of an owner device's `device-provider@2` calls (only a dial-in provider,
 * which declares `owner`, speaks it), and it is not one to one: the work calls and `create`,
 * `resume`, `suspend` and `destroy` are one request each ({@link DeviceOp}), every work request
 * carrying the call's {@link OperationRules}; `report`, `createFileSystem`,
 * `destroyFileSystem[ByName]`, `destroyByName` and `openStream` have no op (the provider answers
 * them itself or over the service stream); `create` and `destroy` carry no fence, name or image;
 * `service.event.ack` ({@link DEVICE_SERVICE_OPS}) has no provider method.
 * The provider serving the device (device-local) handles those calls and the fence on its side.
 * The bodies of the dial-in envelope are parsed by {@link parseDeviceFrame}; the per-operation
 * argument and result guards are its value guards.
 */

export { parseDeviceFrame } from "./device-protocol/frames.js";
export { parseDeviceServiceRules } from "./device-protocol/guards.js";
export { parseOpResult } from "./device-protocol/results.js";
export {
  DEVICE_BOOT_ID_RE,
  DEVICE_CLOSE_PROVIDER_OFF,
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_KEEP_AWAKE_MODES,
  DEVICE_PROTOCOL_VERSION,
  DEVICE_SERVICE_OPS,
  type DeviceBackgroundStartResult,
  type DeviceBackgroundStatusArgs,
  type DeviceBackgroundTailArgs,
  type DeviceBodies,
  type DeviceConsentChanged,
  type DeviceContainmentChanged,
  type DeviceCreateArgs,
  type DeviceCreateResult,
  type DeviceErrorKind,
  type DeviceExecArgs,
  type DeviceExecResult,
  type DeviceFeature,
  type DeviceHello,
  type DeviceKeepAwake,
  type DeviceKillArgs,
  type DeviceKillResult,
  type DeviceListArgs,
  type DeviceListEntry,
  type DeviceListResult,
  type DeviceOp,
  type DeviceOpResults,
  type DeviceProjectCandidate,
  type DeviceProjectRefusal,
  DeviceProtocolError,
  type DeviceReadFileArgs,
  type DeviceReadFileResult,
  type DeviceRequestBody,
  type DeviceResponse,
  type DeviceResponseBody,
  type DeviceResumeArgs,
  type DeviceResumeResult,
  type DeviceScanArgs,
  type DeviceScanResult,
  type DeviceServiceOp,
  type DeviceSettings,
  type DeviceStatArgs,
  type DeviceStatResult,
  type DeviceWriteFileArgs,
  type DeviceWriteFileResult,
  isDeviceBootId,
  isDeviceServiceOp,
  type KernelRequest,
} from "./device-protocol/types.js";
