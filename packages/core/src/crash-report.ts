import { isRecord } from "./errors";

export type CrashMetadata = Record<string, string | number | boolean | null>;

/** The build that crashed, in the words it was published with. */
export interface BuildIdentity {
  version: string;
  channel?: string;
  platform?: string;
  arch?: string;
}

export interface CrashDetails {
  /** An `Error`, or anything else that was thrown. */
  error: unknown;
  /** Replaces `error.stack`. */
  stack?: string;
  /** Groups crashes with one cause. By default the error's name and the function that threw it. */
  fingerprint?: string;
  /** Sent as it is, so leave out names, email addresses, paths and tokens. */
  metadata?: CrashMetadata;
}

const MAX_BODY_BYTES = 16 * 1024;
const MAX_STACK_CHARS = 12_000;
// The server cuts these at the same lengths
const MAX_ERROR_TYPE_CHARS = 128;
const MAX_MESSAGE_CHARS = 512;
const MAX_SIGNATURE_CHARS = 128;

/** Home folders have the user's name in them. */
function withoutUserNames(text: string): string {
  return text
    .replace(/\/(?:Users|home)\/[^/:\r\n]+(?=\/)/g, "~")
    .replace(/\/(?:Users|home)\/[^/\s:]+/g, "~")
    .replace(/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/:\r\n]+/gi, "~");
}

function describe(error: unknown): { errorType: string; message: string; stack?: string } {
  if (!isRecord(error)) return { errorType: "Error", message: String(error) };
  const { name, message, stack } = error;
  return {
    errorType: typeof name === "string" && name ? name : "Error",
    message: typeof message === "string" ? message : "",
    stack: typeof stack === "string" ? stack : undefined,
  };
}

/** V8 starts a stack with the whole message. A long one would leave no room for the frames. */
function withShortMessage(stack: string, message: string): string {
  if (message.length <= MAX_MESSAGE_CHARS) return stack;
  const at = stack.indexOf(message);
  // Only the error's name comes before it
  if (at < 0 || stack.slice(0, at).includes("\n")) return stack;
  return stack.slice(0, at) + message.slice(0, MAX_MESSAGE_CHARS) + stack.slice(at + message.length);
}

/** The innermost function with a name, from a stack of V8 or of JavaScriptCore. */
function throwingFunction(stack: string): string | undefined {
  return (
    /^\s*at (?:async )?(?:new )?([^\s(]+)(?: \[as [^\]]+\])? \(/m.exec(stack)?.[1] ??
    /^([^\s@]+)@.*:\d+$/m.exec(stack)?.[1]
  );
}

/** The server reads only the start of a long report, where an escaped character would change the group. */
function toSignature(text: string): string {
  return text.replace(/["\\\s\p{Cc}]+/gu, " ").trim().slice(0, MAX_SIGNATURE_CHARS);
}

export interface CrashReport {
  /** Reports with the same key are the same crash. */
  key: string;
  /** JSON for `POST /c/:project`. */
  body: string;
}

export function createCrashReport(build: BuildIdentity, details: CrashDetails): CrashReport {
  const described = describe(details.error);
  const errorType = described.errorType.slice(0, MAX_ERROR_TYPE_CHARS);
  const message = withoutUserNames(described.message).slice(0, MAX_MESSAGE_CHARS);
  const fullStack = withoutUserNames(
    withShortMessage(details.stack ?? described.stack ?? "", described.message),
  ).slice(0, MAX_STACK_CHARS);
  const thrower = throwingFunction(fullStack);
  const signature =
    toSignature(
      withoutUserNames(details.fingerprint ?? (thrower ? `${errorType} at ${thrower}` : "")),
    ) || undefined;

  // The server reads these names from the first 8 KiB, so what can be long comes last
  const render = (stack: string, metadata?: CrashMetadata) =>
    JSON.stringify({ ...build, errorType, message, signature, stack: stack || undefined, metadata });
  const fits = (body: string) => new TextEncoder().encode(body).byteLength <= MAX_BODY_BYTES;

  let stack = fullStack;
  let body = render(stack, details.metadata);
  if (!fits(body)) body = render(stack);
  while (stack && !fits(body)) {
    stack = stack.slice(0, stack.length >> 1);
    body = render(stack);
  }
  const { version, channel, platform, arch } = build;
  return {
    key: JSON.stringify([version, channel, platform, arch, signature ?? [errorType, message]]),
    body,
  };
}
