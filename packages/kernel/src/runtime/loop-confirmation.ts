import type { InputForm } from "@capybara-hq/plugin-sdk";
import type { QuestionsService } from "../tools/questions.service.js";
import type { LoopContext, WaitingFor } from "./loop.js";

const form: InputForm = {
  title: { en: "This run appears to be repeating itself", zh: "本次运行可能陷入了循环" },
  body: {
    en: "Continue trying or stop here? The run will end after 30 minutes without a response.",
    zh: "要继续尝试，还是现在停止？如果 30 分钟内没有回应，本次运行将结束。",
  },
  fields: [
    {
      key: "continue",
      label: { en: "Continue this run?", zh: "继续本次运行？" },
      schema: { type: "boolean" },
      required: true,
      choices: [
        { value: true, label: { en: "Continue", zh: "继续" } },
        { value: false, label: { en: "Stop", zh: "停止" } },
      ],
    },
  ],
};

/**
 * A checkpoint retry must honor an existing decision even after a settings change.
 * The run's starter alone can answer. Only a positive button click resumes the loop.
 */
export async function loopConfirmation(
  questions: Pick<QuestionsService, "loopDecision">,
  ctx: Pick<LoopContext, "orgId" | "conversationId" | "runId">,
  step: number,
  detected: boolean,
  consumedUpToSeq = 0,
): Promise<"continue" | "stop" | "expired" | WaitingFor | null> {
  const q = await questions.loopDecision(ctx, step, detected ? form : null, consumedUpToSeq);
  if (!q) return null;
  if (q.status === "pending") return { kind: "input", id: q.id, expiresAt: q.expiresAt };
  if (q.status === "expired") return "expired";
  return q.status === "answered" && q.answer?.continue === true ? "continue" : "stop";
}
