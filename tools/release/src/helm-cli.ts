import { packageChart } from "./helm.js";

const { VERSION, RUNNER_TEMP } = process.env;
if (!VERSION || !RUNNER_TEMP) throw Error("Set VERSION and RUNNER_TEMP");
packageChart(VERSION, RUNNER_TEMP);
