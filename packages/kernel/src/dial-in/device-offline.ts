import type { DialInRelay } from "./relay.js";
export async function deviceOffline(relay: Pick<DialInRelay, "online">, deviceId: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const check = relay.online(deviceId);
    check.catch(() => {});
    const online = await Promise.race([
      check,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 250);
      }),
    ]);
    return online === undefined ? undefined : !online;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
