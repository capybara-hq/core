import type { useTranslations } from "next-intl";
import type { FailedRun } from "../../lib/timeline";

// Commands are fixed display hints. Neither the device nor the event supplies a command.
const localAgentSteps = {
  claude: { agent: "Claude Code", login: "claude", package: "@anthropic-ai/claude-code" },
  codex: { agent: "Codex", login: "codex login", package: "@openai/codex" },
  copilot: { agent: "GitHub Copilot CLI", login: "copilot login", package: "@github/copilot" },
  kimi: { agent: "Kimi Code CLI", login: "kimi login", package: "@moonshot-ai/kimi-code" },
  qwen: { agent: "Qwen Code", login: "qwen", package: "@qwen-code/qwen-code" },
  agy: { agent: "Antigravity", login: "agy", package: null },
} as const;

export function externalFailure(
  e: FailedRun,
  t: ReturnType<typeof useTranslations<"chat">>,
): string {
  const { failureCode: code, localAgent: kind } = e;
  if (!code) return t("external.turnFailed");
  if (
    kind &&
    Object.hasOwn(localAgentSteps, kind) &&
    (code === "not_logged_in" || code === "not_installed" || code === "outdated")
  ) {
    const step = localAgentSteps[kind as keyof typeof localAgentSteps];
    if (code === "not_logged_in")
      return kind === "qwen"
        ? t("external.setup.qwenLogin")
        : t("external.setup.not_logged_in", { agent: step.agent, command: step.login });
    if (!step.package)
      return code === "not_installed"
        ? t("external.setup.agyInstall")
        : t("external.setup.agyUpdate");
    let command = `npm install -g ${step.package}@latest`;
    if (code === "not_installed") command = `npm install -g ${step.package}`;
    else if (kind === "claude") command = "claude update";
    return t(`external.setup.${code}`, { agent: step.agent, command });
  }
  return t(`external.failures.${code}`);
}
