"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  type ConversationTargetItem,
  type TargetDeviceOptions,
  targetEfforts,
} from "../../../lib/conversation-targets";
import type { LocalLaunch, LocationRef } from "../../../lib/conversations";
import { reviewScope } from "../first-message-attempt";
import type { useDeviceChoice, useDraftDiscovery, useTargetChoice } from "../useSelection";

export type ActiveLaunchReview = {
  key: string;
  launch: LocalLaunch;
  label: string;
  answer: (yes: boolean) => void;
};

export function useLocalLaunchReview(opts: {
  locale: "zh" | "en";
  scopeKey: string;
  pickedTarget: ConversationTargetItem | undefined;
  targetDevice: TargetDeviceOptions | undefined;
  targetChoice: ReturnType<typeof useTargetChoice>;
  device: ReturnType<typeof useDeviceChoice>;
  unavailable: boolean;
  locationRef: LocationRef | null;
  targetsQ: ReturnType<typeof useDraftDiscovery>["targetsQ"];
  targetsDataSample: ReturnType<typeof useDraftDiscovery>["targetsRead"]["data"];
}) {
  const {
    locale,
    scopeKey,
    pickedTarget,
    targetDevice,
    targetChoice,
    device,
    unavailable,
    locationRef,
    targetsQ,
  } = opts;
  const qc = useQueryClient();
  const [review, setReview] = useState<ActiveLaunchReview>();

  const selectedMode = (d: TargetDeviceOptions | undefined) =>
    d?.modes.find((m) => m.id === targetChoice.picks.mode);
  const option = selectedMode(targetDevice);
  const scope = reviewScope(
    device,
    option?.policy?.requiresOwnerReview ? option.launch : undefined,
  );

  // Resolve the label and launch together. An unchanged mode id need not mean unchanged consent.
  const reviewKeyFor = (d: TargetDeviceOptions | undefined) => {
    const mode = selectedMode(d);
    return JSON.stringify([
      scopeKey,
      device.project,
      device.projectPath,
      unavailable,
      locationRef,
      targetChoice.picks,
      d?.ready,
      d?.restarting,
      mode?.label[locale],
      mode?.launch,
      mode?.policy,
    ]);
  };
  const reviewKey = reviewKeyFor(targetDevice);

  // Query notifications may reach React after the user clicks confirm. Read the cache again
  // before accepting the launch. The kernel still authorizes the enrollment and mode.
  const launchIsCurrent = () => {
    const current = qc
      .getQueryData<NonNullable<typeof opts.targetsDataSample>>(targetsQ.queryKey)
      ?.targets.find(
        (t) => t.extension === pickedTarget?.extension && t.target.key === pickedTarget?.target.key,
      )
      ?.target.devices.find((d) => d.deviceId === device.deviceId);
    const { model, effort } = targetChoice.picks;
    return (
      device.isCurrent?.() === true &&
      current !== undefined &&
      current.ready !== false &&
      !current.restarting &&
      reviewKeyFor(current) === reviewKey &&
      (model === undefined || current.models.some((m) => m.id === model)) &&
      (effort === undefined || targetEfforts(current, model).includes(effort))
    );
  };

  useEffect(() => {
    if (review && review.key !== reviewKey) {
      review.answer(false);
      setReview(undefined);
    }
  }, [review, reviewKey]);

  const askReview = (launch: LocalLaunch, label: string) =>
    new Promise<boolean>((answer) => setReview({ key: reviewKey, launch, label, answer }));

  const settleReview = (accepted: boolean) => {
    if (!review) return;
    review.answer(accepted);
    setReview(undefined);
  };

  return {
    review,
    reviewKey,
    option,
    scope,
    launchIsCurrent,
    askReview,
    settleReview,
  };
}
