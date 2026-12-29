"use client";

import { Button, Stack, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ToolInfo } from "../../lib/conversations";
import { retryOnMountOf } from "../../lib/query/client";
import { questionQuery } from "../../lib/query/conversation";
import type { Question } from "../../lib/questions";
import type { TimelineEntry } from "../../lib/timeline";
import { ApprovalCard } from "../ApprovalCard";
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

/**
 * A sub-agent waiting for a person (`subagent_waiting`), in its parent: the child's approval or
 * question with the existing blocks, under a line naming the sub-agent; a connection is made in the
 * child's own record, so that is a line that opens it. The kernel decides who may act (the
 * conversation's starter): anyone else sees a waiting line. Once the wait ended (`wait.ended`, in
 * the process block's rail) a connection is one line saying so; an approval or question draws its
 * decided line, read from its API.
 */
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
  if (wait.wait === "connect" && wait.ended === true) {
    return (
      <div data-role="subagent-connect" data-state="ended">
        <Text variant="small" tone="muted">
          {t("connectEnded", { name: wait.subagent.name })}
        </Text>
      </div>
    );
  }
  if (wait.wait === "connect") {
    return (
      <div data-role="subagent-connect">
        <Stack direction="row" gap={8} align="center">
          <Text variant="small" tone="muted">
            {t("connect", { name: wait.subagent.name })}
          </Text>
          {onOpen ? (
            <Button variant="ghost" density="dense" onClick={() => onOpen(wait.subagent.id)}>
              {t("open")}
            </Button>
          ) : null}
        </Stack>
      </div>
    );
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
