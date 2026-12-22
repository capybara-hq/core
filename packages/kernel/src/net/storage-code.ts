const known = [
  "AccessDenied",
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "RequestTimeTooSkewed",
  "NoSuchBucket",
  "NoSuchKey",
  "NoSuchUpload",
  "InvalidRange",
  "SlowDown",
  "ServiceUnavailable",
  "InternalError",
  "InvalidPart",
  "InvalidPartOrder",
  "EntityTooSmall",
  "RequestTimeout",
  "NotFound",
];

export function storageCode(code: string) {
  return known.includes(code) ? code : "Unknown";
}

/** Only a verified response status and an allowlisted code can leave the reader. */
export class MultipartCreateFailure extends Error {
  readonly s3Code: string;
  constructor(
    readonly httpStatus: number,
    code: string,
  ) {
    super("Object storage Create failed");
    this.s3Code = storageCode(code);
  }
}
