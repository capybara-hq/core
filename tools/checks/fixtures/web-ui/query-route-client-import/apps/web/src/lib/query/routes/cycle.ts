import { subQueries } from "./sub";

export const cycleMarker = () => (typeof subQueries === "function" ? "ok" : "no");
