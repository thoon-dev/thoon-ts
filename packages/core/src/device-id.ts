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
