export type ThoonSdkErrorCode =
  | "invalid_options"
  /** No connection, or it broke. */
  | "network"
  | "timeout"
  /** The server answered with an error. See `status` and `serverCode`. */
  | "http"
  /** Something answered, but not Thoon: a hotel login page, for example. */
  | "invalid_response";

interface ThoonSdkErrorDetails {
  status?: number;
  serverCode?: string;
  retryAfterMs?: number;
}

/** Safe to log: it never contains the license key, the device ID or a download address. */
export class ThoonSdkError extends Error {
  readonly code: ThoonSdkErrorCode;
  readonly status?: number;
  /** `error.code` from the server, such as `NOT_FOUND`. */
  readonly serverCode?: string;
  /** How long the server asked to wait before the next request. */
  readonly retryAfterMs?: number;

  constructor(code: ThoonSdkErrorCode, message: string, details: ThoonSdkErrorDetails = {}) {
    super(message);
    this.name = "ThoonSdkError";
    this.code = code;
    this.status = details.status;
    this.serverCode = details.serverCode;
    this.retryAfterMs = details.retryAfterMs;
  }

  /** Whether the same request can succeed later. A 404 or 403 needs a change first. */
  get retryable(): boolean {
    if (this.code === "http") return shouldRetryStatus(this.status ?? 0);
    return this.code === "network" || this.code === "timeout";
  }
}

export const invalidOption = (message: string) => new ThoonSdkError("invalid_options", message);

/** What was thrown, if it is one of these errors. Anything else becomes a `network` error. */
export function toSdkError(thrown: unknown, message: string): ThoonSdkError {
  return thrown instanceof ThoonSdkError ? thrown : new ThoonSdkError("network", message);
}

/** Whether the same request can get another answer later. A 501 stays one until the server changes. */
export function shouldRetryStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599 && status !== 501);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The parsed text, or `undefined` when it is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
