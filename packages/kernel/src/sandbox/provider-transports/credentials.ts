/** Host-selected bindings. Only the authenticated request serializer reads a value. */
export interface ExecCredentials {
  readonly secretEnv?: Readonly<Record<string, () => string>>;
  readonly secureInput?: () => string;
}

function refuse(): never {
  throw new Error("Invalid device credential binding");
}

export function pinCredentials(
  input: ExecCredentials,
  protect?: (value: string) => void,
  allowEmptyInput = false,
): ExecCredentials {
  const read = (resolve: () => string, env: boolean) => {
    if (typeof resolve !== "function") refuse();
    return () => {
      const value = resolve();
      if (
        typeof value !== "string" ||
        (!value.length && (env || !allowEmptyInput)) ||
        (env && value.includes("\0")) ||
        Buffer.from(value).toString() !== value
      )
        refuse();
      if (value) protect?.(value);
      return value;
    };
  };
  const entries = Object.entries(input.secretEnv ?? {}).map(([name, resolve]) => {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      /^(LANG|__proto__|constructor|prototype|NODE_.*|PATH|SSL_CERT_FILE|SSL_CERT_DIR|OPENSSL_CONF|OPENSSL_ENGINES|LD_.*|DYLD_.*|CAPYBARA_.*|(HTTPS?|NO|ALL|FTP)_PROXY)$/i.test(
        name,
      )
    )
      refuse();
    return [name, read(resolve, true)] as const;
  });
  if (input.secretEnv !== undefined && !entries.length) refuse();
  return Object.freeze({
    ...(entries.length && { secretEnv: Object.freeze(Object.fromEntries(entries)) }),
    ...(input.secureInput !== undefined && { secureInput: read(input.secureInput, false) }),
  });
}

export function resolveEnv(bindings: ExecCredentials["secretEnv"]): Record<string, string> {
  return Object.fromEntries(
    Object.entries(bindings ?? {}).map(([name, resolve]) => [name, resolve()]),
  );
}
