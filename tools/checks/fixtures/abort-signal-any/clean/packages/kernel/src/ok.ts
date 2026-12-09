export function short(a: AbortSignal, b: AbortSignal) {
  // abort-any(short): both sources are created for this request and end with it
  return AbortSignal.any([a, b]);
}

export function inline(a: AbortSignal, b: AbortSignal) {
  return {
    // abort-any(cached): built once per instance and kept in the instance's map
    signal: AbortSignal.any([a, b]),
  };
}

// abort-any(rare): runs once at startup, before any request is served
export const startup = (a: AbortSignal) => AbortSignal.any([a]);

export const notAbort = { any: (x: number) => x }.any(1);
