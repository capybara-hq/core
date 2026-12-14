import { platformOriginKey, telegramRoute } from "./platform-routes.js";

export const TELEGRAM_PUBLIC = telegramRoute.publicOrigin;
export { telegramMethods } from "./platform-routes.js";

export function telegramOriginKey(origin: string) {
  return platformOriginKey(telegramRoute, origin);
}
