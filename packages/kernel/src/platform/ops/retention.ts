import { ApiError } from "../../errors.js";

export async function retentionResult<T>(write: () => Promise<T>) {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ApiError && error.code === "retention.confirmation_required") {
      return { applied: false, code: error.code, message: error.message };
    }
    throw error;
  }
}

export function retentionHandoff(result: unknown, url: string) {
  return (result as { code?: string })?.code === "retention.confirmation_required"
    ? {
        kind: "handoff" as const,
        title: { en: "Review shorter retention periods", zh: "确认缩短保留期限" },
        target: { type: "link" as const, url },
      }
    : null;
}
