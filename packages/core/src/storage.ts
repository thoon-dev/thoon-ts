export type MaybePromise<T> = T | Promise<T>;

/**
 * Where the SDK keeps the install ID, the last feed answer and unsent crash reports. `localStorage`
 * fits after renaming its methods. In Node.js and Electron, use `fileStorage` from
 * `@thoon-sdk/core/node`.
 */
export interface KeyValueStorage {
  get(key: string): MaybePromise<string | null>;
  set(key: string, value: string): MaybePromise<void>;
  delete(key: string): MaybePromise<void>;
}

export function memoryStorage(): KeyValueStorage {
  const values = new Map<string, string>();
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => void values.set(key, value),
    delete: (key) => void values.delete(key),
  };
}

export interface SafeStorage {
  /** A synchronous storage answers at once, for a crash that has no time to wait. */
  get(key: string): MaybePromise<string | null>;
  /** Whether the value was saved. */
  set(key: string, value: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

/**
 * A full or locked disk must not break an update check. `set` calls the storage before it returns, so
 * a synchronous one has the value even if the process ends right after.
 */
export function safeStorage(storage: KeyValueStorage): SafeStorage {
  return {
    get(key) {
      try {
        const value = storage.get(key);
        if (value === null || typeof value === "string") return value;
        return Promise.resolve(value).catch(() => null);
      } catch {
        return null;
      }
    },
    async set(key, value) {
      try {
        await storage.set(key, value);
        return true;
      } catch {
        return false;
      }
    },
    async delete(key) {
      try {
        await storage.delete(key);
      } catch {
        // It is written again, or ignored, on the next use
      }
    },
  };
}

/**
 * SHA-256 of `seed:salt` in hex, for the `X-Device-Id` header. The seed must be random, such as a
 * UUID made on first start. Hashing a serial number, MAC address or email does not make it anonymous,
 * because those can be guessed and hashed again.
 */
export async function derivePrivacyDeviceId(seed: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${seed}:${salt}`));
  // Not `toHex()`, which the web views of older systems do not have
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
