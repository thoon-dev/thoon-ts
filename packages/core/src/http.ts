import { isRecord, parseJson, shouldRetryStatus, textOrNull, ThoonSdkError, toSdkError } from "./errors";
import { isTrustedUrl } from "./url";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface RequestPolicy {
  /** Repeats after the first attempt. */
  retries: number;
  /** For each attempt, until its body has arrived. */
  timeoutMs: number;
}

const BASE_DELAY_MS = 500;
/** Also the longest `Retry-After` to wait out. Thoon's 429 asks for over a minute, so that one is returned. */
const MAX_DELAY_MS = 8_000;

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
/** These name a customer or a device, so only the server that the app chose may see them. */
const PRIVATE_HEADERS = ["Authorization", "Cookie", "X-License-Key", "X-Device-Id"] as const;

interface HttpOptions {
  fetchImpl: FetchLike;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
}

interface HttpRequest<T> {
  url: string;
  init: RequestInit;
  policy: RequestPolicy;
  /** Statuses besides 2xx that `read` handles. */
  accept?: readonly number[];
  read: (response: Response) => T | Promise<T>;
}

export type HttpClient = <T>(request: HttpRequest<T>) => Promise<T>;

function parseRetryAfter(raw: string | null, now: number): number | undefined {
  if (!raw) return undefined;
  const ms = /^\d+$/.test(raw.trim()) ? Number(raw) * 1000 : Date.parse(raw) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

async function statusError(response: Response, now: number): Promise<ThoonSdkError> {
  const { status } = response;
  const body = parseJson(await response.text().catch(() => ""));
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const serverCode = textOrNull(error.code) ?? undefined;
  return new ThoonSdkError("http", `Thoon answered ${status}${serverCode ? ` ${serverCode}` : ""}`, {
    status,
    serverCode,
    retryAfterMs: shouldRetryStatus(status)
      ? parseRetryAfter(response.headers.get("Retry-After"), now)
      : undefined,
  });
}

function requestError(thrown: unknown): ThoonSdkError {
  const isTimeout =
    isRecord(thrown) && (thrown.name === "TimeoutError" || thrown.name === "AbortError");
  return isTimeout
    ? new ThoonSdkError("timeout", "Thoon did not answer in time")
    : toSdkError(thrown, "Could not connect to Thoon");
}

function withoutPrivateHeaders(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  for (const name of PRIVATE_HEADERS) headers.delete(name);
  return { ...init, headers };
}

/** WebView-safe replacement for `AbortSignal.timeout()` (missing before Safari 16 / Chrome 103). */
function createTimeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error("Thoon did not answer in time");
    error.name = "TimeoutError";
    controller.abort(error);
  }, ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/**
 * `fetch` sends custom headers on to wherever it is redirected and may follow unsafe schemes or
 * downgrades, so every request follows up to 5 redirects manually.
 */
export async function fetchPrivately(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Response> {
  let target = url;
  let current: RequestInit = { ...init, redirect: "manual" };
  for (let redirects = 0; ; redirects++) {
    const response = await fetchImpl(target, current);
    // Browsers do not say where a redirect leads, so only safe methods may follow without private headers.
    if (response.type === "opaqueredirect") {
      const method = (current.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        throw new ThoonSdkError("invalid_response", "Refusing to follow opaque redirect for non-idempotent request");
      }
      return fetchImpl(target, { ...withoutPrivateHeaders(current), redirect: "follow" });
    }
    const location = response.headers.get("Location");
    if (!REDIRECT_STATUSES.includes(response.status) || !location) return response;
    await response.body?.cancel().catch(() => {});

    const currentUrl = new URL(target);
    let next: URL | undefined;
    try {
      next = new URL(location, target);
    } catch {
      next = undefined;
    }
    if (
      redirects >= MAX_REDIRECTS ||
      !next ||
      (next.protocol !== "http:" && next.protocol !== "https:") ||
      (currentUrl.protocol === "https:" && next.protocol === "http:") ||
      !isTrustedUrl(next.href)
    ) {
      throw new ThoonSdkError("invalid_response", "Thoon redirected too often or to an unsafe address");
    }
    if (next.origin !== currentUrl.origin) current = withoutPrivateHeaders(current);
    // As `fetch` does it: only 307 and 308 repeat a POST
    if ((current.method ?? "GET").toUpperCase() === "POST" && response.status < 307) {
      const kept = new Headers(current.headers);
      kept.delete("Content-Type");
      kept.delete("Content-Length");
      current = { ...current, method: "GET", body: undefined, headers: kept };
    }
    target = next.href;
  }
}

export async function readTextBounded(response: Response, maxBytes = 1024 * 1024): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new ThoonSdkError("invalid_response", "Response body exceeds size limit");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ThoonSdkError("invalid_response", "Response body exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Sends a request with limited retries. Rejects only with a `ThoonSdkError`. */
export function createHttpClient({ fetchImpl, sleep, random, now }: HttpOptions): HttpClient {
  return async ({ url, init, policy, accept = [], read }) => {
    for (let attempt = 0; ; attempt++) {
      let error: ThoonSdkError;
      const timeout = createTimeoutSignal(policy.timeoutMs);
      try {
        const response = await fetchPrivately(fetchImpl, url, {
          ...init,
          signal: timeout.signal,
        });
        if (response.ok || accept.includes(response.status)) return await read(response);
        error = await statusError(response, now());
      } catch (thrown) {
        error = requestError(thrown);
      } finally {
        timeout.clear();
      }
      const retryAfterMs = error.retryAfterMs ?? 0;
      if (!error.retryable || attempt >= policy.retries || retryAfterMs > MAX_DELAY_MS) throw error;
      const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
      await sleep(Math.max(retryAfterMs, random() * ceiling));
    }
  };
}
