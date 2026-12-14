import { SERVICE_NETWORK_MAX_LEASE_MS } from "@capybara-hq/plugin-sdk";

// device-local reserves 25 s for sealed runtime acquisition, readiness and publish.
// The relay trip and the device's conservative lease deduction are separate costs.
const DEVICE_OP_MS = 25_000;
const TRANSPORT_MS = 5_000;
const DEVICE_GUARD_MS = 5_000;
export const NETWORK_PREPARE_MS = 10_000;
export const NETWORK_SYNC_MS = DEVICE_OP_MS + TRANSPORT_MS;
export const NETWORK_JOB_MS = NETWORK_PREPARE_MS + NETWORK_SYNC_MS;
export const NETWORK_DISPATCH_MIN_MS = NETWORK_SYNC_MS + DEVICE_GUARD_MS;
export const NETWORK_RENEW_AHEAD_MS = NETWORK_JOB_MS + DEVICE_GUARD_MS;
export const NETWORK_LEASE_MS = SERVICE_NETWORK_MAX_LEASE_MS - 5_000;
