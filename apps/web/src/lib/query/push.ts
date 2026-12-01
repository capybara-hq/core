import { getPushPreferences, listPushRegistrations } from "../push";
import { defineQuery } from "./define";
import { keys } from "./keys";

/** The person's push registrations (the devices that receive notifications). */
export const pushRegistrationsQuery = (accountId: string) =>
  defineQuery({
    key: keys.account(accountId).pushRegistrations(),
    fn: () => listPushRegistrations(),
    freshness: "mine",
  });

/** The person's four push switches. */
export const pushPreferencesQuery = (accountId: string) =>
  defineQuery({
    key: keys.account(accountId).pushPreferences(),
    fn: () => getPushPreferences(),
    freshness: "mine",
  });
