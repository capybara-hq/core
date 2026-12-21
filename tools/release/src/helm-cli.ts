import { packageChart } from "./helm.js";

const { VERSION: version, GITHUB_SHA: revision, GITHUB_RUN_ID: run, RUNNER_TEMP } = process.env;
if (!version || !revision || !run || !RUNNER_TEMP) throw Error("Missing release context");
packageChart({ version, revision, run }, RUNNER_TEMP);
