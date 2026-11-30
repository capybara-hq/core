"use client";

import {
  deletePushRegistration,
  type PushCategory,
  type PushPreferences,
  putPushPreferences,
} from "../push";
import { keys } from "./keys";
import { useAppMutation } from "./mutation";

/** Removes one registration (`DELETE`), then the list is read again. */
export function useRemovePushRegistration(accountId: string) {
  return useAppMutation<string, void>({
    fn: (id) => deletePushRegistration(id),
    invalidates: () => [keys.account(accountId).pushRegistrations()],
  });
}

/** Changes one switch: `PUT` with that key alone, then the switches are read again. */
export function useSetPushPreference(accountId: string) {
  return useAppMutation<{ category: PushCategory; enabled: boolean }, PushPreferences>({
    fn: ({ category, enabled }) => putPushPreferences({ [category]: enabled }),
    invalidates: () => [keys.account(accountId).pushPreferences()],
  });
}
