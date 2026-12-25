import { ApiClientError, apiFetch } from "./api";
import { sha256Hex } from "./sha256";

/**
 * 对话附件（上传的文件）：登记 → 浏览器直传对象存储（预签名）→ finalize → 发消息时在 `files` 里引用 id。
 * 与 `@` 资源引用（`DraftAttachment`，内核读取连接器资源）是两回事。
 */

/** Upload limits (the kernel's `GET /files/limits`). */
export interface UploadLimits {
  types: string[];
  /** Extensions accepted beside the types (lower case, no dot); the kernel's `allowedExtensions`. */
  extensions: string[];
  /** 非图片的单个上限（字节）。 */
  maxBytes: number;
  /** 图片的单个上限（字节）。 */
  imageMaxBytes: number;
  maxPerMessage: number;
  /** 单次模型请求里媒体原始字节的预算：选中的文件合计超过它时，较早的文件会被省略。 */
  requestMediaBytes: number;
  /** 部署是否配置了对象存储；为 false 时不能上传。 */
  available: boolean;
}

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/**
 * 上限接口还没返回（或取不到）时的兜底：抄写内核的默认值（`attachments.*` 配置与 plugin-sdk 的
 * `MEDIA_LIMITS.imageBytes`）。以内核的错误码为准，这里只是提前拦下。
 */
export const DEFAULT_LIMITS: UploadLimits = {
  types: [
    ...IMAGE_TYPES,
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/zip",
    "application/json",
  ],
  // The kernel's list is the authority; this fallback covers the content types only, so a source
  // file dropped before the limits arrive is refused by the kernel (with its own error) rather than
  // prechecked against a second copy of the extension list.
  extensions: [],
  maxBytes: 20_971_520,
  imageMaxBytes: 5_242_880,
  maxPerMessage: 10,
  requestMediaBytes: 20_971_520,
  available: true,
};

/** 读取上限（组织成员可读，不需要对象存储）。 */
export const getUploadLimits = (orgId: string) =>
  apiFetch<UploadLimits>(`/api/v1/orgs/${encodeURIComponent(orgId)}/files/limits`);

/** 浏览器没给类型（常见于 .md）时按扩展名推断。 */
const BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  json: "application/json",
};

/** 文件的内容类型：去参数、转小写；为空时按扩展名推断。 */
export function fileContentType(file: { name: string; type: string }): string {
  const t = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  if (t !== "") return t;
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  return BY_EXTENSION[ext] ?? "application/octet-stream";
}

const isImageType = (ct: string) => (IMAGE_TYPES as readonly string[]).includes(ct);

/** 前端预检：返回与内核一致的错误码，通过时返回 null。 */
export function precheckFile(
  file: { name: string; type: string; size: number },
  limits: UploadLimits,
): "file.type_not_allowed" | "file.too_large" | null {
  const ct = fileContentType(file);
  if (!limits.types.includes(ct) && !limits.extensions.includes(extensionOf(file.name))) {
    return "file.type_not_allowed";
  }
  const max = isImageType(ct) ? limits.imageMaxBytes : limits.maxBytes;
  if (file.size > max) return "file.too_large";
  return null;
}

/** 文件名的扩展名（小写、不带点）；没有或不像扩展名时为空串。 */
export const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : "";
};

/** `accept` 属性的取值：内容类型，加上允许扩展名的 `.ext` 写法。 */
export const acceptAttribute = (limits: UploadLimits): string =>
  [...limits.types, ...limits.extensions.map((e) => `.${e}`)].join(",");

/** 预签名上传（plugin-sdk `PresignedUpload`）。 */
export interface PresignedUpload {
  method: "PUT" | "POST";
  url: string;
  headers: Record<string, string>;
  fields?: Record<string, string>;
}

/** An avatar or skill-package upload slot (their own routes answer it): a presigned form to fill. */
export interface CreatedAttachment {
  id: string;
  upload: PresignedUpload;
  expiresAt: string;
}

export interface CreatedFile {
  file: UploadedFile;
  /** `null` when the caller already holds these bytes: the file exists at once. */
  upload: PresignedUpload | null;
  expiresAt: string | null;
}

export interface UploadedFile {
  id: string;
  name: string;
  contentType: string;
  size: number;
  status?: string;
}

const base = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/files`;

/**
 * Where an upload is made: `composer` (a draft until a message sends it) or `library` (the Files
 * page: ready at once).
 */
export type UploadPurpose = "composer" | "library";

/** Registers an upload: the kernel checks type and size and returns the presigned form. */
export const createFile = (
  orgId: string,
  input: { name: string; contentType: string; size: number; sha256: string },
  signal?: AbortSignal,
  purpose: UploadPurpose = "composer",
) =>
  apiFetch<CreatedFile>(base(orgId), {
    method: "POST",
    body: JSON.stringify({ ...input, purpose }),
    ...(signal && { signal }),
  });

/** After the bytes are stored: the kernel checks size and type and the file becomes sendable. */
export const finalizeFile = (orgId: string, id: string, signal?: AbortSignal) =>
  apiFetch<UploadedFile>(`${base(orgId)}/${encodeURIComponent(id)}/finalize`, {
    method: "POST",
    ...(signal && { signal }),
  });

/** Drops a composer upload that was never sent (best effort: the kernel's cleanup is the backstop). */
export const discardDraft = (orgId: string, id: string) =>
  apiFetch<void>(`${base(orgId)}/${encodeURIComponent(id)}/draft`, { method: "DELETE" }).catch(
    () => undefined,
  );

/**
 * A file's download address (same origin; the kernel redirects to a presigned address), the
 * library's and the composer upload's alike; `inline`: shown in place (bitmaps only).
 */
export const fileDownloadUrl = (orgId: string, id: string, opts: { inline?: boolean } = {}) =>
  `${base(orgId)}/${encodeURIComponent(id)}/download${opts.inline ? "?inline=1" : ""}`;

/**
 * A `read` copy's download address: an image a tool showed the agent (a tool result's media) is an
 * attachment of the kernel, not a library file.
 */
export const attachmentDownloadUrl = (orgId: string, id: string) =>
  `/api/v1/orgs/${encodeURIComponent(orgId)}/attachments/${encodeURIComponent(id)}/download`;

/** 直传失败（网络 / CORS / 存储拒绝 / 过期）的客户端错误码。 */
export const UPLOAD_FAILED = "file.upload_failed";
/**
 * The page's CSP refused the store's origin: the deployment has not named it in
 * CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN (`lib/connect-origin.ts`).
 */
export const UPLOAD_BLOCKED = "file.upload_blocked";

/** Whether a CSP violation is `connect-src` refusing a request to `url`'s origin. */
function refusesConnection(e: SecurityPolicyViolationEvent, url: string): boolean {
  return (
    e.effectiveDirective === "connect-src" &&
    URL.canParse(e.blockedURI) &&
    new URL(e.blockedURI).origin === new URL(url, window.location.href).origin
  );
}

/**
 * 按预签名直传存储（跨源，不带 Cookie）。用 XMLHttpRequest 以取得上传进度（fetch 没有上传进度）。
 * `POST`：multipart 表单，先放 `fields` 的每一项，最后放 `file`；`PUT`：请求体就是文件。
 */
export function uploadToStorage(
  upload: PresignedUpload,
  file: File,
  opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open(upload.method, upload.url);
    xhr.withCredentials = false;
    for (const [k, v] of Object.entries(upload.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new ApiClientError(xhr.status, UPLOAD_FAILED, `Upload failed (${xhr.status})`));
    };
    // A refused connection fires the violation first, then the same `error` as a network failure.
    let blocked = false;
    const onViolation = (e: SecurityPolicyViolationEvent) => {
      if (refusesConnection(e, upload.url)) blocked = true;
    };
    document.addEventListener("securitypolicyviolation", onViolation);
    xhr.onloadend = () => document.removeEventListener("securitypolicyviolation", onViolation);
    xhr.onerror = () =>
      reject(
        blocked
          ? new ApiClientError(0, UPLOAD_BLOCKED, "Upload blocked by the page's connect-src")
          : new ApiClientError(0, UPLOAD_FAILED, "Upload failed"),
      );
    xhr.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));
    opts.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    if (upload.method === "POST") {
      const form = new FormData();
      for (const [k, v] of Object.entries(upload.fields ?? {})) form.append(k, v);
      form.append("file", file);
      xhr.send(form);
    } else {
      xhr.send(file);
    }
  });
}

/** The whole upload: hash, register, store (skipped when the kernel holds the bytes), finalize. */
export async function uploadFile(
  orgId: string,
  file: File,
  opts: {
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
    /** Called with the file id once the kernel registered it (a removal in flight can discard it). */
    onCreated?: (id: string) => void;
    /** `composer` (default) or `library`. */
    purpose?: UploadPurpose;
  } = {},
): Promise<UploadedFile> {
  const sha256 = await sha256Hex(file, opts.signal);
  opts.signal?.throwIfAborted();
  const created = await createFile(
    orgId,
    { name: file.name, contentType: fileContentType(file), size: file.size, sha256 },
    opts.signal,
    opts.purpose ?? "composer",
  );
  opts.onCreated?.(created.file.id);
  opts.signal?.throwIfAborted();
  // The kernel already holds these bytes: the file exists at once (a composer draft, or ready in
  // the library), nothing to store or finalize.
  if (created.upload === null && created.file.status !== "uploading") return created.file;
  if (created.upload !== null) {
    await uploadToStorage(created.upload, file, opts);
    opts.signal?.throwIfAborted();
  }
  return finalizeFile(orgId, created.file.id, opts.signal);
}

/** How many labels the refusal line shows before the count. */
const TYPE_LIST_LABELS = 6;

/**
 * The allowed types for the refusal line: at most six labels joined by " / ", then the localized
 * count ("PNG / … / TXT 等 13 种" / "PNG / … / TXT and 13 total"), so the line stays short however
 * many types the deployment allows.
 */
export const typeList = (
  types: readonly string[],
  /** The "and N total" wording of the caller's locale: a translated template, not a catalog import
   *  (importing the message catalogs here would put both of them in the chat chunks). */
  more: (total: number) => string,
): string => {
  const labels = types.map(attachmentTypeLabel);
  if (labels.length <= TYPE_LIST_LABELS) return labels.join(" / ");
  return `${labels.slice(0, TYPE_LIST_LABELS).join(" / ")} ${more(labels.length)}`;
};

/** 文件卡片上的类型说明。 */
export function attachmentTypeLabel(mediaType: string): string {
  switch (mediaType) {
    case "image/png":
      return "PNG";
    case "image/jpeg":
      return "JPEG";
    case "image/gif":
      return "GIF";
    case "image/webp":
      return "WebP";
    case "application/pdf":
      return "PDF";
    case "text/plain":
      return "TXT";
    case "text/markdown":
      return "Markdown";
    case "text/csv":
      return "CSV";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return "XLSX";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return "DOCX";
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return "PPTX";
    case "application/zip":
      return "ZIP";
    case "application/json":
      return "JSON";
    default:
      return mediaType;
  }
}
