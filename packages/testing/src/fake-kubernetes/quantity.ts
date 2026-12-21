// Kubernetes resource quantities, as far as the fake's quota accounting needs them: memory in
// bytes (binary and decimal suffixes) and CPU in millicores. Anything else is refused.

const SUFFIX: Record<string, number> = {
  "": 1,
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  m: 1e-3,
};

/** A quantity's value in base units (`"192Mi"` → 201326592, `"500m"` → 0.5). */
export function parseQuantity(raw: string): number {
  const match = /^([0-9]+(?:\.[0-9]+)?)(Ki|Mi|Gi|Ti|k|M|G|T|m)?$/.exec(raw);
  if (match === null) throw new Error(`unsupported quantity ${JSON.stringify(raw)}`);
  return Number(match[1]) * (SUFFIX[match[2] ?? ""] as number);
}

/** A resource's usage formatted the way the API server reports it in quota status. */
export function formatQuantity(resource: string, value: number): string {
  if (resource.includes("cpu")) {
    const millis = Math.round(value * 1000);
    return millis % 1000 === 0 ? String(millis / 1000) : `${millis}m`;
  }
  if (resource.includes("memory") || resource.includes("storage")) {
    for (const suffix of ["Ti", "Gi", "Mi", "Ki"]) {
      const unit = SUFFIX[suffix] as number;
      if (value >= unit && value % unit === 0) return `${value / unit}${suffix}`;
    }
  }
  return String(value);
}
