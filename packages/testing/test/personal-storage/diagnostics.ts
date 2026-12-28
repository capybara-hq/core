// Shared by the Node 24 role and Vitest. Only literal categories cross the
// command channel. Never forward a stack, a config issue, a URL or an error field.
const stages = {
  "bootstrap-manifest.js": "bootstrap manifest",
  "bootstrap-review.js": "bootstrap review",
  "personal-storage.js": "bootstrap pin",
  "bootstrap.js": "bootstrap install",
  "deployment-profile.js": "deployment lease",
  "database-roles.js": "database",
  "migrator.js": "database",
  "pg-upstream.js": "database",
  "revision.js": "revision",
  "personal-store.js": "storage slot",
  "storage-readiness.js": "storage readiness",
  "host.js": "extension host",
  "kernel-lifecycle.js": "kernel lifecycle",
  "app.js": "application",
};
const stageDirs = {
  bootstrap: "bootstrap install",
  "bootstrap-review": "bootstrap review",
};
const reasons: [RegExp, string][] = [
  [/Cannot find (module|package)|ERR_MODULE_NOT_FOUND/, "missing module"],
  [/EACCES|permission denied/i, "permission denied"],
  [/ENOENT/, "missing file or socket"],
  [/ECONNREFUSED/, "connection refused"],
  [/timeout|timed out/i, "timeout"],
  [/ZodError/, "invalid configuration"],
  [/password authentication failed/i, "login rejected"],
  [/Personal storage slot refused/, "slot refused"],
  [/personal storage handshake/i, "invalid handshake"],
  [/bootstrap failed for/, "install failed"],
  [/deployment profile/i, "profile refused"],
];
export function diagnostic(text: string) {
  return reasons.find(([pattern]) => pattern.test(text))?.[1] ?? "unknown failure";
}

// Match only the top-level refusal. A nested cause cannot satisfy a negative test.
const refusals = [
  "Required object storage object-store-s3 is unavailable (setup_failed)",
  "Object storage readiness failed during grant_unverified",
  "Object storage readiness failed during backend",
  "Personal storage profile needs an approved required installation",
];
export function refusal(message: unknown) {
  return typeof message === "string"
    ? refusals.find((value) => message.includes(value))
    : undefined;
}

const fixed = new Map([
  ["invalid bootstrap manifest ", "bootstrap manifest: invalid manifest"],
  ["Unexpected storage archive", "bootstrap pin: archive mismatch"],
  ["Missing required personal storage release pin", "bootstrap pin: missing pin"],
  [
    "The isolated extension database endpoint could not be verified",
    "database: verification failed",
  ],
  ["Cannot start with db.rls=enforce", "database: RLS preflight failed"],
]);

// Revalidate even a malformed or unexpected reply before showing diagnostics.
const reports = new Set(fixed.values());
for (const stage of ["startup", "config", "command", "extension setup", ...Object.values(stages)]) {
  for (const reason of ["unknown failure", ...reasons.map(([, reason]) => reason)])
    reports.add(`${stage}: ${reason}`);
}
export function safeReport(value: unknown) {
  return typeof value === "string" && reports.has(value) ? value : "unknown failure";
}

export function roleFailure(
  error: unknown,
  stage: "startup" | "config" | "command" | "extension setup",
) {
  let phase: string = stage;
  let reason = "unknown failure";
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const { message, stack, cause, name } = current as Record<string, unknown>;
    if (typeof message === "string") {
      for (const [prefix, label] of fixed) if (message.startsWith(prefix)) return label;
      const category = name === "ZodError" ? "invalid configuration" : diagnostic(message);
      if (category !== "unknown failure") reason = category;
    }
    if (typeof stack === "string") {
      for (const frame of stack.split("\n", 12).slice(1)) {
        const match =
          Object.entries(stages).find(([file]) => frame.includes(`/${file}:`)) ??
          Object.entries(stageDirs).find(([dir]) => frame.includes(`/${dir}/`));
        if (match) {
          phase = match[1];
          break;
        }
      }
    }
    current = cause;
  }
  return `${phase}: ${reason}`;
}

export function commandFailure(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const known =
    /^(?:storage\.unavailable|Isolated RPC (?:handler failed|call refused)|invalid storage key)|not served by this revision/.exec(
      message,
    );
  return (
    known?.[0] ?? (typeof error === "string" ? safeReport(error) : roleFailure(error, "command"))
  );
}

// Count only host observations for the held write. Never retain a log or RPC payload.
export class MultipartEvidence {
  private begun = 0;
  private beginFailed = 0;
  private cleanupFailed = 0;

  step(event: { action: string; ok: boolean }) {
    if (event.action !== "beginMultipart") return;
    if (event.ok === true) this.begun++;
    if (event.ok === false) this.beginFailed++;
  }

  log(record: Record<string, unknown>) {
    if (
      record.level === "warn" &&
      record.plugin === "object-store-s3" &&
      record.msg === "Object storage multipart cleanup failed"
    )
      this.cleanupFailed++;
  }

  snapshot() {
    return { begun: this.begun, beginFailed: this.beginFailed, cleanupFailed: this.cleanupFailed };
  }
}

// Held operations resolve to a status object even on failure. Do not let a
// returned vendor message or a completed object's metadata bypass IPC filtering.
export function holdReply(value: { state: unknown; error?: unknown }) {
  if (value.state === "pending" || value.state === "completed") return { state: value.state };
  if (value.state !== "failed") throw new Error("Invalid held operation state");
  const error = value.error;
  return {
    state: "failed",
    error:
      error === "Isolated RPC handler failed" || error === "Isolated RPC call refused"
        ? error
        : "unknown failure",
  };
}
