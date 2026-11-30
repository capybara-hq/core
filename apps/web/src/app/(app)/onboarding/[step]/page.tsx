import { notFound } from "next/navigation";
import { OPTIONAL_STEP_IDS } from "../../../../lib/agents";
import OnboardingConversationView from "./view";

export default async function OnboardingConversationPage({
  params,
}: {
  params: Promise<{ step: string }>;
}) {
  const { step } = await params;
  const id = OPTIONAL_STEP_IDS.find((id) => id === step);
  if (id === undefined) notFound();
  return <OnboardingConversationView key={id} step={id} />;
}
