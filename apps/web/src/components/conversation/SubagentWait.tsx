"use client";

import { Button, Icon, IconButton, Stack, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ToolInfo } from "../../lib/conversations";
import { retryOnMountOf } from "../../lib/query/client";
import { questionQuery } from "../../lib/query/conversation";
import type { Question } from "../../lib/questions";
import type { TimelineEntry } from "../../lib/timeline";
import { ApprovalCard } from "../ApprovalCard";
import { useConnectionDismissal } from "../ConnectCard";
import { QuestionCard } from "../QuestionCard";

type Wait = Extract<TimelineEntry, { kind: "subagent-wait" }>;

/** A sub-agent's question, read from the question API (the parent's log has only its id). */
function ChildQuestion({ orgId, wait }: { orgId: string; wait: Wait }) {
  const t = useTranslations("subagents");
  const id = wait.questionId ?? "";
  const qq = questionQuery(orgId, id);
  const q = useQuery({ ...qq, retry: false, retryOnMount: retryOnMountOf(qq.queryKey) });
  // Not this person's (the starter answers, spec §9): say who the sub-agent waits for.
  let question: Question | null | undefined;
  if (q.data !== undefined) question = q.data;
  else if (q.error !== null) question = null;
  if (question === undefined) return null;
  if (question === null) {
    return (
      <div data-role="subagent-question-elsewhere">
        <Text variant="small" tone="muted">
          {t("questionElsewhere", { name: wait.subagent.name })}
        </Text>
      </div>
    );
  }
  return (
    <QuestionCard
      orgId={orgId}
      item={{
        questionId: question.id,
        callId: "",
        form: question.form,
        expiresAt: question.expiresAt,
        ...(question.watch === true || wait.watch === true ? { watch: true as const } : {}),
        answered:
          question.status === "pending"
            ? null
            : {
                questionId: question.id,
                callId: "",
                answer: question.answer,
                byAccountId: question.answeredBy,
                byPerson: question.answeredByPerson,
                outcome: question.status,
              },
      }}
    />
  );
}

/** Multiple connection failures from the same child share one link to its transcript. */
function ChildConnection({
  orgId,
  wait,
  onOpen,
}: {
  orgId: string;
  wait: Wait;
  onOpen: ((id: string) => void) | undefined;
}) {
  const t = useTranslations("subagents");
  const tc = useTranslations("connect");
  const { dismissed, dismiss } = useConnectionDismissal(orgId, `${wait.subagent.id}/${wait.key}`);
  if (dismissed) return null;
  return (
    <div data-role="subagent-connect">
      <Stack direction="row" gap={8} align="center" wrap>
        <Text variant="small" tone="muted">
          {t("connect", { name: wait.subagent.name })}
        </Text>
        {onOpen ? (
          <Button variant="ghost" density="dense" onClick={() => onOpen(wait.subagent.id)}>
            {t("open")}
          </Button>
        ) : null}
        <IconButton
          density="dense"
          label={tc("dismiss")}
          icon={<Icon name="x" size={14} />}
          onClick={dismiss}
        />
      </Stack>
    </div>
  );
}

/** The root links to connection requests and shows questions and approvals inline. */
export function SubagentWait({
  orgId,
  wait,
  info,
  onOpen,
}: {
  orgId: string;
  wait: Wait;
  info: ReadonlyMap<string, ToolInfo>;
  onOpen?(id: string): void;
}) {
  const t = useTranslations("subagents");
  if (wait.wait === "connect") {
    return <ChildConnection orgId={orgId} wait={wait} onOpen={onOpen} />;
  }
  let waitCard: React.ReactNode = null;
  if (wait.wait === "approval" && wait.approvalId !== undefined) {
    waitCard = (
      <ApprovalCard
        orgId={orgId}
        item={{
          approvalId: wait.approvalId,
          callId: "",
          toolKey: wait.toolKey,
          input: undefined,
          expiresAt: wait.expiresAt ?? "",
          ...(wait.approver !== undefined ? { approver: wait.approver } : {}),
          decided: null,
          decidedAt: null,
        }}
        info={info.get(wait.toolKey)}
        fromRead
      />
    );
  } else if (wait.questionId !== undefined) {
    waitCard = <ChildQuestion orgId={orgId} wait={wait} />;
  }
  return (
    <Stack gap={4}>
      <Text variant="small" tone="muted">
        {t("askedBy", { name: wait.subagent.name })}
      </Text>
      {waitCard}
    </Stack>
  );
}
