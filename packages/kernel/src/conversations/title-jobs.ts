import type { LocalTitleKey } from "./external/service/title-claim.js";

export const TITLE_QUEUE = "cap-kernel-titles";
export const LOCAL_TITLE_JOB = "local-title";

export const localTitleJobId = ({ conversationId, turnId }: LocalTitleKey): string =>
  `local-title-${conversationId}-${turnId}`;
