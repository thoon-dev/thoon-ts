/** SemVer 2.0.0 with at most six digits for each number, and an optional `v`. */
const VERSION_PATTERN =
  /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/i;

/**
 * A key that sorts as text in the order of the versions, which is the order that the server uses.
 */
function versionKey(version: string): string | null {
  const match = VERSION_PATTERN.exec(version.trim());
  if (!match) return null;
  const [, major = "", minor = "", patch = "", prerelease] = match;
  const release = [major, minor, patch].map((part) => part.padStart(6, "0")).join(".");
  if (prerelease === undefined) return `${release}~`;
  const identifiers = prerelease
    .split(".")
    .map((id) => (/^\d+$/.test(id) ? `0${String(id.length).padStart(10, "0")}${id}` : `1${id}`));
  return `${release}-${identifiers.join("!")}`;
}

/** Negative when `a` is older than `b`. What is no version comes before everything that is. */
export function compareVersions(a: string, b: string): number {
  const left = versionKey(a);
  const right = versionKey(b);
  if (left !== null && right !== null) return left < right ? -1 : left > right ? 1 : 0;
  if (left === null && right === null) return a.localeCompare(b, undefined, { numeric: true });
  return left === null ? -1 : 1;
}

export type Compatibility = "ok" | "stepping_stone_required" | "manual_update_required";

/** Whether an installed version can take a release directly. */
export function checkCompatibility(params: {
  current: string;
  /** Older copies have to install a release in between first. */
  minimumSelfUpdateVersion?: string | null;
  /** Older copies cannot update themselves at all. */
  requiresManualUpdateBelow?: string | null;
}): Compatibility {
  const isBelow = (limit: string | null | undefined) =>
    limit ? compareVersions(params.current, limit) < 0 : false;
  if (isBelow(params.requiresManualUpdateBelow)) return "manual_update_required";
  return isBelow(params.minimumSelfUpdateVersion) ? "stepping_stone_required" : "ok";
}
