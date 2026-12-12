import { randomBytes } from "node:crypto";
import {
  type MachineConsentSubject,
  machineConsentSubject,
  RECORDED_DELIVERY_MS,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { signingOrigin } from "./signing-keys.service.js";
import { type HostConsentStart, SigningRequests } from "./signing-requests.service.js";

const OFFERABLE_REASONS = new Set([
  "not-now",
  "timeout",
  "pending",
  "changed",
  "declined",
  "rate_limited",
  "revoked",
  "queued",
]);

/** The same question as the device's dialog, with the effect of a signed answer. */
function consentText(subject: MachineConsentSubject, reason: string) {
  const switchName = "switch" in subject ? subject.switch : undefined;
  if (switchName === "outside-sandbox") {
    return {
      en: "Allow Capybara to run commands you approve in conversations outside the sandbox on this computer? They run as you and can read, write and reach everything you can. Approving this switch lets the computer accept each separately signed command without opening another dialog.",
      zh: "允许 Capybara 在这台电脑的沙箱外运行你在会话中批准的命令？命令会以你的身份运行，可以读取、写入和访问你能访问的一切。开启后，每条命令仍须单独签名，电脑可接受签名而不再弹窗。",
    };
  }
  const combined = switchName === "host-services";
  const service = "service" in subject ? subject.service : undefined;
  const entry = "entry" in subject ? JSON.stringify(subject.entry) : undefined;
  const label = service ? `${service} (${entry})` : "";
  const enQuestion = combined
    ? `Allow trusted platform plugins to run programs on this computer as you?${service ? ` Allow ${label} to start with these files.` : ""}`
    : reason === "changed"
      ? `Allow the updated service ${label} to start on this computer as you?`
      : `Allow ${label} to start on this computer as you?`;
  const zhQuestion = combined
    ? `允许平台信任的插件以你的身份在这台电脑上运行程序？${service ? `允许 ${label} 使用这些文件启动。` : ""}`
    : reason === "changed"
      ? `允许更新后的 ${label} 以你的身份在这台电脑上启动？`
      : `允许 ${label} 以你的身份在这台电脑上启动？`;
  return {
    en: `${enQuestion} The program runs outside the sandbox with access to your files and network. A later start with different files needs your consent again.`,
    zh: `${zhQuestion} 程序会在沙箱外运行，可以访问你的文件和网络。以后使用不同文件启动时，需要你重新同意。`,
  };
}

@Injectable()
export class MachineConsentSigning {
  constructor(
    @Inject(SigningRequests) private readonly requests: SigningRequests,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  async offer(input: {
    orgId: string;
    deviceId: string;
    conversationId?: string;
    subject: MachineConsentSubject;
    reason: string;
    prompt?: string;
    hostRetry?: HostConsentStart;
  }) {
    if (!OFFERABLE_REASONS.has(input.reason)) return null;
    const { orgId, deviceId, conversationId, subject } = input;
    const accountId = await this.requests.ownerOf(orgId, deviceId);
    if (accountId === null) return null;
    const now = Date.now();
    try {
      return await this.requests.create({
        orgId,
        ...(input.hostRetry !== undefined && { hostRetry: input.hostRetry }),
        accountId,
        deviceId,
        ...(conversationId !== undefined && { conversationId }),
        statement: {
          v: 1,
          origin: signingOrigin(this.config).origin,
          orgId,
          deviceId,
          kind: "machine-consent",
          lifetime: "device",
          subject: machineConsentSubject(subject),
          text: consentText(subject, input.reason),
          ...(conversationId !== undefined && { conversationId }),
          issuedAt: now,
          expiresAt: now + RECORDED_DELIVERY_MS,
          nonce: randomBytes(16).toString("base64url"),
        },
      });
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === "signature_unavailable" || err.code === "device.not_found")
      )
        return null;
      throw err;
    }
  }
}
