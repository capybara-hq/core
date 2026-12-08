declare const handleBrand: unique symbol;
declare const callbackBrand: unique symbol;

/** An opaque reference whose issuer resolves it within the owning codec invocation. */
export type CodecHandleId = string & { readonly [handleBrand]: true };

/** An opaque callback reference that is valid only within the owning codec invocation. */
export type CodecCallbackId = string & { readonly [callbackBrand]: true };
