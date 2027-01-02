import type { AvatarValue } from "@capybara-hq/design";
import { apiFetch } from "./api";
import type { LocalizedName } from "./catalog";

/**
 * The kernel's conversation targets API (`GET …/conversation-targets`, local agents spec Part 2):
 * the local agents a person can start a conversation with, from every `conversation-target@1`
 * provider serving the org. Only the fields the UI uses.
 */

/** One choice a target offers: a model or a mode. */
export interface TargetOption {
  id: string;
  label: LocalizedName;
}

/** What a target offers on one of the person's devices. */
export interface TargetDeviceOptions {
  deviceId: string;
  /** Whether the target is ready on this device; null when the provider cannot tell. */
  ready: boolean | null;
  models: (TargetOption & { efforts?: string[] })[];
  efforts: string[];
  restarting?: boolean;
  serviceState?:
    | "retiring"
    | "retiring_offline"
    | "stop_unconfirmed"
    | "restarting"
    | "stopping"
    | "service_stopping"
    | "pending"
    | "not_started"
    | "unauthorized";
  modes: (TargetOption & {
    launch?: { agent: string; mode: string };
    policy?: {
      tier: "read-only" | "ask" | "edits" | "auto" | "full";
      requiresOwnerReview: boolean;
      canSwitch: boolean;
      restarts: boolean;
    };
  })[];
  defaults: { model?: string; effort?: string; mode?: string };
}

/** A missing per-model list inherits the device choices. An empty one explicitly opts out. */
export function targetEfforts(device: TargetDeviceOptions, model: string | undefined): string[] {
  const id = model ?? device.defaults.model;
  return device.models.find((option) => option.id === id)?.efforts ?? device.efforts;
}

/** Catalog display files resolved by the kernel for this target. */
export type TargetIcon = { light: string; dark?: string } | null;

export function targetAvatar(icon: TargetIcon): AvatarValue {
  return icon ? { kind: "image", src: icon.light, ...(icon.dark && { darkSrc: icon.dark }) } : null;
}

export interface ConversationTargetInfo {
  key: string;
  label: LocalizedName;
  description?: LocalizedName;
  icon: TargetIcon;
  devices: TargetDeviceOptions[];
}

/** One target the new conversation page lists. */
export interface ConversationTargetItem {
  /** The extension that provides it. */
  extension: string;
  /** The extension's name for people (its English display name, else its id). */
  label: string;
  /** The extension's display name, for `extensionLabel`; null when it has none. */
  displayName: LocalizedName | null;
  target: ConversationTargetInfo;
}

/** The id a target has in the agent row (never an agent's id), and in `/?agent=<id>`. */
export const targetPickId = (extension: string, targetKey: string): string =>
  `target:${extension}:${targetKey}`;

export const targetRowId = (t: Pick<ConversationTargetItem, "extension" | "target">): string =>
  targetPickId(t.extension, t.target.key);

export const listConversationTargets = (orgId: string, signal?: AbortSignal) =>
  apiFetch<{ targets: ConversationTargetItem[] }>(
    `/api/v1/orgs/${encodeURIComponent(orgId)}/conversation-targets`,
    signal ? { signal } : {},
  );
