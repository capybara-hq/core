"use client";

import { ConversationPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  NewConversationWorkspace,
  useNewConversationPage,
} from "../../../../components/conversation/NewConversation";
import type { OptionalStepId } from "../../../../lib/agents";

export default function OnboardingConversationView({ step }: { step: OptionalStepId }) {
  return (
    <NewConversationWorkspace>
      {(orgId) => <Composer orgId={orgId} step={step} />}
    </NewConversationWorkspace>
  );
}

function Composer({ orgId, step }: { orgId: string; step: OptionalStepId }) {
  const t = useTranslations("shell.onboarding.draft");
  return <ConversationPage {...useNewConversationPage(orgId, null, t(step), [], "onboarding")} />;
}
