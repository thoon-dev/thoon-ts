import type { CrashReport } from "./crash-report";
import { ThoonSdkError } from "./errors";
import type { RequestPolicy } from "./http";
import { isRecord, parseJson } from "./json";
import type { MaybePromise, SafeStorage } from "./storage";

export type TelemetryResult =
  | { status: "accepted" }
  /** Saved. It is sent after the next `reportStart()`. */
  | { status: "queued"; error: ThoonSdkError }
  /** The same crash was reported less than an hour ago. */
  | { status: "duplicate" }
  /** Turned off here, or the project records no telemetry. */
  | { status: "disabled" }
  | { status: "failed"; error: ThoonSdkError };

/** Crash Guard counts devices in windows of an hour, so more reports of one crash add nothing. */
const DEDUPE_WINDOW_MS = 3_600_000;
const MAX_QUEUED = 20;
/** Failed deliveries after which the report itself is probably the problem. Being offline does not count. */
const MAX_REFUSALS = 5;

interface Entry extends CrashReport {
  refusals: number;
}

interface QueueState {
  waiting: Entry[];
  /** When each recent crash was accepted, by its key. */
  sentAtMs: Map<string, number>;
}

function decodeState(raw: string | null): QueueState {
  const value = raw === null ? undefined : parseJson(raw);
  const { waiting, sentAtMs } = isRecord(value) ? value : {};
  return {
    waiting: (Array.isArray(waiting) ? waiting : []).filter(isRecord).flatMap(({ key, body, refusals }) =>
      typeof key === "string" && typeof body === "string"
        ? [{ key, body, refusals: typeof refusals === "number" ? refusals : 0 }]
        : [],
    ),
    sentAtMs: new Map(
      Object.entries(isRecord(sentAtMs) ? sentAtMs : {}).flatMap(([key, at]) =>
        typeof at === "number" ? [[key, at]] : [],
      ),
    ),
  };
}

interface CrashQueue {
  add(report: CrashReport, policy: RequestPolicy): Promise<TelemetryResult>;
  /**
   * Sends what is waiting, one after the other, until one cannot be delivered. Resolves to the result
   * that stopped it, or `undefined` if everything was handled.
   */
  flush(policy: RequestPolicy): Promise<TelemetryResult | undefined>;
  clear(): Promise<void>;
}

export function createCrashQueue(options: {
  storage: SafeStorage;
  storageKey: string;
  now: () => number;
  send: (body: string, policy: RequestPolicy) => Promise<TelemetryResult>;
}): CrashQueue {
  const { storage, storageKey, now, send } = options;
  let loaded: QueueState | undefined;
  let loading: Promise<QueueState> | undefined;
  let flushing: Promise<TelemetryResult | undefined> | undefined;
  const results = new WeakMap<Entry, TelemetryResult>();

  function load(): MaybePromise<QueueState> {
    if (loaded) return loaded;
    if (loading) return loading;
    const raw = storage.get(storageKey);
    if (raw instanceof Promise) {
      loading = raw.then((value) => (loaded = decodeState(value)));
      return loading;
    }
    loaded = decodeState(raw);
    return loaded;
  }

  /** A time in the future is from before the clock was set back, and says nothing about the last hour. */
  function isRecent(at: number): boolean {
    const age = now() - at;
    return age >= 0 && age < DEDUPE_WINDOW_MS;
  }

  function save({ waiting, sentAtMs }: QueueState): Promise<boolean> {
    for (const [key, at] of sentAtMs) {
      if (!isRecent(at)) sentAtMs.delete(key);
    }
    return storage.set(
      storageKey,
      JSON.stringify({ waiting, sentAtMs: Object.fromEntries(sentAtMs) }),
    );
  }

  async function drain(policy: RequestPolicy): Promise<TelemetryResult | undefined> {
    try {
      let stopped: TelemetryResult | undefined;
      const state = await load();
      for (let entry = state.waiting[0]; entry; entry = state.waiting[0]) {
        const result = await send(entry.body, policy);
        results.set(entry, result);
        if (result.status === "disabled") {
          for (const unsent of state.waiting) results.set(unsent, result);
          state.waiting.length = 0;
          stopped = result;
        } else if (result.status === "queued") {
          if (result.error.status !== undefined && result.error.status !== 429) entry.refusals++;
          if (entry.refusals < MAX_REFUSALS) {
            await save(state);
            return result;
          }
          results.set(entry, { status: "failed", error: result.error });
        } else if (result.status === "accepted") {
          state.sentAtMs.set(entry.key, now());
        }
        // Not the first one any more if the queue was full or cleared meanwhile
        const at = state.waiting.indexOf(entry);
        if (at >= 0) state.waiting.splice(at, 1);
        await save(state);
      }
      return stopped;
    } finally {
      flushing = undefined;
    }
  }

  function flush(policy: RequestPolicy): Promise<TelemetryResult | undefined> {
    flushing ??= drain(policy);
    return flushing;
  }

  return {
    flush,

    async add(report, policy) {
      // With a synchronous storage nothing is awaited before the report is saved, as the process may be ending
      const loadedState = load();
      const state = loadedState instanceof Promise ? await loadedState : loadedState;
      const sentAtMs = state.sentAtMs.get(report.key);
      if (sentAtMs !== undefined && isRecent(sentAtMs)) return { status: "duplicate" };

      let entry = state.waiting.find(({ key }) => key === report.key);
      if (!entry) {
        entry = { ...report, refusals: 0 };
        state.waiting.push(entry);
        const dropped = state.waiting.length > MAX_QUEUED ? state.waiting.shift() : undefined;
        if (dropped) {
          const error = new ThoonSdkError("network", "Too many crash reports are waiting");
          results.set(dropped, { status: "failed", error });
        }
        await save(state);
      }
      const stopped = await flush(policy);
      // Without either, `clear` emptied the queue
      return results.get(entry) ?? stopped ?? { status: "disabled" };
    },

    async clear() {
      const state = await load();
      state.waiting.length = 0;
      await storage.delete(storageKey);
    },
  };
}
