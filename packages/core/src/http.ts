import { shouldRetryStatus, ThoonSdkError, toSdkError } from "./errors";
import { isRecord, parseJson, textOrNull } from "./json";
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
const PRIVATE_HEADERS = ["X-License-Key", "X-Device-Id"] as const;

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

/**
 * `fetch` sends custom headers on to wherever it is redirected, so requests with private headers follow
 * redirects here. They keep those headers only on the same origin.
 */
async function fetchPrivately(fetchImpl: FetchLike, url: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!PRIVATE_HEADERS.some((name) => headers.has(name))) return fetchImpl(url, init);

  let target = url;
  let current: RequestInit = { ...init, redirect: "manual" };
  for (let redirects = 0; ; redirects++) {
    const response = await fetchImpl(target, current);
    // Browsers do not say where a redirect leads, so they follow it without the private headers
    if (response.type === "opaqueredirect") {
      return fetchImpl(target, { ...withoutPrivateHeaders(current), redirect: "follow" });
    }
    const location = response.headers.get("Location");
    if (!REDIRECT_STATUSES.includes(response.status) || !location) return response;
    await response.body?.cancel().catch(() => {});

    const next = URL.canParse(location, target) ? new URL(location, target) : undefined;
    if (redirects >= MAX_REDIRECTS || !next || !isTrustedUrl(next.href)) {
      throw new ThoonSdkError("invalid_response", "Thoon redirected too often or to an unsafe address");
    }
    if (next.origin !== new URL(target).origin) current = withoutPrivateHeaders(current);
    // As `fetch` does it: only 307 and 308 repeat a POST
    if (current.method === "POST" && response.status < 307) {
      const kept = new Headers(current.headers);
      kept.delete("Content-Type");
      current = { ...current, method: "GET", body: undefined, headers: kept };
    }
    target = next.href;
  }
}

/** Sends a request with limited retries. Rejects only with a `ThoonSdkError`. */
export function createHttpClient({ fetchImpl, sleep, random, now }: HttpOptions): HttpClient {
  return async ({ url, init, policy, accept = [], read }) => {
    for (let attempt = 0; ; attempt++) {
      let error: ThoonSdkError;
      try {
        const response = await fetchPrivately(fetchImpl, url, {
          ...init,
          signal: AbortSignal.timeout(policy.timeoutMs),
        });
        if (response.ok || accept.includes(response.status)) return await read(response);
        error = await statusError(response, now());
      } catch (thrown) {
        error = requestError(thrown);
      }
      const retryAfterMs = error.retryAfterMs ?? 0;
      if (!error.retryable || attempt >= policy.retries || retryAfterMs > MAX_DELAY_MS) throw error;
      const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
      await sleep(Math.max(retryAfterMs, random() * ceiling));
    }
  };
}
