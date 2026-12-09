// One reference was converted; the baseline still allows two.
export const one = (a: AbortSignal) => AbortSignal.any([a]);
