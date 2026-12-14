import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { type ExecTail, SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";

/**
 * Private append-only protocol output. One stream byte per UTF-8 byte gives direct seeks
 * even for byte-at-a-time interleaving. At most twice the command's combined capture limit.
 * The journal commits the logical byte length, never the bytes or an RPC-supplied path.
 */
export function appendCommandTail(
  path: string,
  offset: number,
  stream: "stdout" | "stderr",
  text: string,
): number {
  const bytes = Buffer.from(text);
  const data = Buffer.allocUnsafe(2 * bytes.length);
  const channel = stream === "stdout" ? 0 : 1;
  for (let i = 0; i < bytes.length; i++) {
    data[2 * i] = channel;
    data[2 * i + 1] = bytes[i] as number;
  }
  const flags =
    constants.O_WRONLY |
    constants.O_NOFOLLOW |
    constants.O_APPEND |
    (offset === 0 ? constants.O_CREAT | constants.O_EXCL : 0);
  const fd = openSync(path, flags, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 2 * offset)
      throw Error("Private command output changed");
    writeFileSync(fd, data);
    fsyncSync(fd);
    return offset + bytes.length;
  } finally {
    closeSync(fd);
  }
}

export function readCommandTail(
  path: string,
  committed: number,
  truncated: boolean,
  fromByte: number,
  maxBytes: number,
): ExecTail {
  const available = committed - fromByte;
  if (available <= 0) return { stdout: "", stderr: "", nextByte: fromByte, truncated: false };
  // One byte of lookahead tells whether the window ends inside a code point.
  const data = Buffer.allocUnsafe(2 * Math.min(available, maxBytes + 1));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 * committed)
      throw Error("Private command output was lost");
    for (let n = 0; n < data.length; ) {
      const read = readSync(fd, data, n, data.length - n, 2 * fromByte + n);
      if (!read) throw Error("Private command output was lost");
      n += read;
    }
  } finally {
    closeSync(fd);
  }
  // Cursors are UTF-8 boundaries. Starting at a continuation byte would expand
  // that byte to a three-byte replacement character and exceed the reply budget.
  if (((data[1] as number) & 0xc0) === 0x80)
    throw new SandboxScopeDeniedError("Command output offset must be a UTF-8 boundary");
  let end = Math.min(available, maxBytes);
  while (end > 0 && end < available && ((data[2 * end + 1] as number) & 0xc0) === 0x80) end--;
  const stdout = Buffer.allocUnsafe(end);
  const stderr = Buffer.allocUnsafe(end);
  let out = 0,
    err = 0;
  for (let i = 0; i < end; i++) {
    const byte = data[2 * i + 1] as number;
    if (data[2 * i] === 0) stdout[out++] = byte;
    else if (data[2 * i] === 1) stderr[err++] = byte;
    else throw Error("Invalid command output stream");
  }
  return {
    stdout: stdout.toString("utf8", 0, out),
    stderr: stderr.toString("utf8", 0, err),
    nextByte: fromByte + end,
    truncated: end > 0 && truncated,
  };
}
