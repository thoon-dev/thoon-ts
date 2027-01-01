/** Internal: what `@thoon-sdk/electron`, `@thoon-sdk/tauri`, `@thoon-sdk/nsh` and mobile wrappers share. */
import { shouldRetryStatus } from "./errors";

export { createHttpClient, fetchPrivately, readTextBounded } from "./http";

export interface Timers {
  random: () => number;
  sleep: (ms: number) => Promise<void>;
}

export function withDefaultTimers(given: Partial<Timers>): Timers {
  return {
    random: given.random ?? Math.random,
    sleep: given.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
}

export interface RetryOptions {
  /** Repeats after the first attempt. */
  retries: number;
  timers: Timers;
  /** Default: `1_000`. */
  baseDelayMs?: number;
  /**
   * `"full"`: `random() * baseDelayMs * 2 ** attempt`.
   * `"equal"` (default): `baseDelayMs * 2 ** attempt * (1 + random())`.
   */
  jitter?: "full" | "equal";
  /** Checked before sleeping and again after waking up. */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
}

function defaultShouldRetry(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const status =
      "status" in error && typeof error.status === "number"
        ? error.status
        : "statusCode" in error && typeof error.statusCode === "number"
          ? error.statusCode
          : undefined;
    if (status !== undefined) return shouldRetryStatus(status);
  }
  return true;
}

/** Repeats `run` with jittered backoff until it succeeds or `shouldRetry` refuses. */
export async function retryAsync<T>(
  run: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    retries,
    timers,
    baseDelayMs = 1_000,
    jitter = "equal",
    shouldRetry = defaultShouldRetry,
  } = options;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error) {
      if (attempt >= retries || !shouldRetry(error, attempt)) throw error;
      const backoff = baseDelayMs * 2 ** attempt;
      const delayMs = jitter === "full" ? timers.random() * backoff : backoff * (1 + timers.random());
      await timers.sleep(delayMs);
      if (!shouldRetry(error, attempt)) throw error;
    }
  }
}

/** A store or package manager updates the app. */
export interface ManagedResult {
  status: "managed";
  source: string;
}

export function managedBy(source: string): ManagedResult {
  return { status: "managed", source };
}

/** Calls at the same time share one run. */
export function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () => {
    running ??= run().finally(() => {
      running = undefined;
    });
    return running;
  };
}

/** `checkNow` of an updater that leaves the app to `installSource`, if there is one. */
export function createCheckRunner<T>(
  installSource: string | null | undefined,
  run: () => Promise<T>,
): () => Promise<T | ManagedResult> {
  return installSource ? () => Promise.resolve(managedBy(installSource)) : singleFlight(run);
}
