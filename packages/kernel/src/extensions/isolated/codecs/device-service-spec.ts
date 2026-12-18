import { z } from "zod";

// Service spec fields shared by the device provider codec and the device access frames (no
// kernel service imports: the isolated child loads this module).

/** A string without NUL (service spec entry, args, env values). */
export const plain = z.string().refine((v) => !v.includes("\0"));
// Match sandbox/device-services.ts without importing the Nest service graph in a child.
/** A service env name the kernel allows (sandbox/device-services.ts). */
export const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine(
    (k) =>
      !/^(NODE_.*|PATH|SSL_CERT_FILE|SSL_CERT_DIR|OPENSSL_CONF|OPENSSL_ENGINES|LD_.*|DYLD_.*|CAPYBARA_.*|(HTTPS?|NO|ALL|FTP)_PROXY)$/i.test(
        k,
      ),
  );
/** A relative service file path: no absolute, `.`, `..`, empty segment or backslash. */
export const relative = plain.refine(
  (v) => !v.includes("\\") && v.split("/").every((part) => part && part !== "." && part !== ".."),
);
