import { X509Certificate } from "node:crypto";
import { z } from "zod";

const WARNING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const timeRange = z.object({
  start: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  end: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)))
    .optional(),
});
const publicKey = z.object({ validFor: timeRange });
const certificateAuthority = z.object({
  validFor: timeRange,
  certChain: z.object({ certificates: z.array(z.object({ rawBytes: z.string() })).min(1) }),
});
const trustRoot = z.object({
  certificateAuthorities: z.array(certificateAuthority),
  timestampAuthorities: z.array(certificateAuthority),
  ctlogs: z.array(z.object({ publicKey })),
  tlogs: z.array(z.object({ publicKey })),
});
const npmKeys = z.object({
  keys: z.array(z.object({ keyUsage: z.literal("npm:attestations"), publicKey })),
});
type TrustWindow = z.infer<typeof timeRange>;

export function trustWindowFailures(
  groups: Readonly<Record<string, readonly TrustWindow[]>>,
  now: Date,
): string[] {
  const horizon = now.getTime() + WARNING_WINDOW_MS;
  return Object.entries(groups)
    .filter(([, group]) => {
      const intervals = group
        .map(({ start, end }) => ({
          from: Date.parse(start),
          until: end === undefined ? Number.POSITIVE_INFINITY : Date.parse(end),
        }))
        .sort((a, b) => a.from - b.from);
      let coveredUntil = now.getTime();
      for (const { from, until } of intervals) {
        if (from > coveredUntil) break;
        coveredUntil = Math.max(coveredUntil, until);
      }
      return coveredUntil < horizon;
    })
    .map(([name]) => name);
}

function effectiveCertificateWindow(authority: z.infer<typeof certificateAuthority>): TrustWindow {
  const certs = authority.certChain.certificates.map(
    ({ rawBytes }) => new X509Certificate(Buffer.from(rawBytes, "base64")),
  );
  const start = Math.max(
    Date.parse(authority.validFor.start),
    ...certs.map((cert) => cert.validFromDate.getTime()),
  );
  const end = Math.min(
    authority.validFor.end === undefined ? Infinity : Date.parse(authority.validFor.end),
    ...certs.map((cert) => cert.validToDate.getTime()),
  );
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

/** Old trust anchors remain bundled for historical proof. Check coverage for future releases. */
export function checkTrustMaterial(root: unknown, keys: unknown, now: Date): string[] {
  const trusted = trustRoot.parse(root);
  return trustWindowFailures(
    {
      Fulcio: trusted.certificateAuthorities.map(effectiveCertificateWindow),
      "certificate transparency": trusted.ctlogs.map((log) => log.publicKey.validFor),
      Rekor: trusted.tlogs.map((log) => log.publicKey.validFor),
      "timestamp authorities": trusted.timestampAuthorities.map(effectiveCertificateWindow),
      "npm publish": npmKeys.parse(keys).keys.map(({ publicKey }) => publicKey.validFor),
    },
    now,
  );
}
