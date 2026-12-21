import { readFileSync } from "node:fs";
import { checkDeviceOsSkips } from "./device-os-skips.ts";

const path = process.argv[2];
if (!path) throw Error("Pass the Vitest JSON report path");
const os = process.platform;
const count = checkDeviceOsSkips(
  os,
  JSON.parse(readFileSync(path, "utf8")),
  process.env.CAPYBARA_TEST_REQUIRE_CGROUP === "1",
);
console.log(`Verified ${count} expected device-os skips on ${os}`);
