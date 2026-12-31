import { detectInstallerFormat } from "./native-metadata";

/** Test support only. Not reachable from any package export. */

export const PE_OFFSET = 0x80;

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function split(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concat(...parts);
    parts.push(value);
  }
}

/** Builds a minimal PE file with one WIN_CERTIFICATE entry per requested length. */
export function makePe(params: { plus?: boolean; certificates: number[] }): Uint8Array<ArrayBuffer> {
  const bodyBytes = 6000;
  const aligned = params.certificates.map((length) => Math.ceil(length / 8) * 8);
  const tableBytes = aligned.reduce((total, length) => total + length, 0);
  const file = new Uint8Array(bodyBytes + tableBytes);
  for (let i = 512; i < bodyBytes; i += 1) file[i] = i % 251;

  const view = new DataView(file.buffer);
  view.setUint16(0, 0x5a4d, true);
  view.setUint32(0x3c, PE_OFFSET, true);
  view.setUint32(PE_OFFSET, 0x4550, true);
  const optional = PE_OFFSET + 24;
  view.setUint16(optional, params.plus ? 0x20b : 0x10b, true);
  const directories = optional + (params.plus ? 112 : 96);
  view.setUint32(directories - 4, 16, true);
  if (tableBytes > 0) {
    view.setUint32(directories + 32, bodyBytes, true);
    view.setUint32(directories + 36, tableBytes, true);
  }

  let cursor = bodyBytes;
  params.certificates.forEach((length, index) => {
    view.setUint32(cursor, length, true);
    view.setUint16(cursor + 4, 0x0200, true);
    view.setUint16(cursor + 6, 0x0002, true);
    file.fill(0xa0 + index, cursor + 8, cursor + length);
    cursor += aligned[index] ?? 0;
  });
  return file;
}

/** The hash Windows signs: everything but the checksum, the certificate directory and the table. */
export async function authenticodeDigest(file: Uint8Array): Promise<string> {
  const format = detectInstallerFormat(file.slice(0, 4096));
  if (format.kind !== "pe" || !format.certificates) throw new Error("expected a signed PE");
  const { sizeFieldOffset, offset, size } = format.certificates;
  const checksum = PE_OFFSET + 24 + 64;
  const hashed = concat(
    file.subarray(0, checksum),
    file.subarray(checksum + 4, sizeFieldOffset - 4),
    file.subarray(sizeFieldOffset + 4, offset),
    file.subarray(offset + size),
  );
  return new Uint8Array(await crypto.subtle.digest("SHA-256", hashed)).toHex();
}

export function makeZip(comment = ""): Uint8Array<ArrayBuffer> {
  const commentBytes = new TextEncoder().encode(comment);
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x0605_4b50, true);
  view.setUint16(20, commentBytes.byteLength, true);
  return concat(new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3, 4]), end, commentBytes);
}

interface ClickedLink {
  href: string;
  download: string;
}

/** Installs a minimal page at `https://customer.example` and records link clicks. */
export function installPage(options: { showSaveFilePicker?: (opts: unknown) => Promise<unknown> } = {}) {
  const clicks: ClickedLink[] = [];
  const globals: Record<string, unknown> = {
    location: new URL("https://customer.example/download"),
    window: Object.assign(new EventTarget(), options),
    document: Object.assign(new EventTarget(), {
      createElement: () => {
        const link = { href: "", download: "", rel: "", remove: () => {}, click: () => {} };
        link.click = () => clicks.push({ href: link.href, download: link.download });
        return link;
      },
      body: { appendChild: () => {} },
    }),
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    clicks,
    restore: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}
