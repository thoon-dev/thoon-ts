import { formatAttributionTag } from "@thoon-sdk/core/attribution";

/**
 * Authenticode leaves two things out of its hash that matter here: the certificate table and the
 * header field holding the table's size. Padding the table's last entry therefore adds data to a
 * signed `.exe` without changing the digest Windows verifies.
 */

const DOS_LFANEW_OFFSET = 0x3c;
const PE_SIGNATURE = 0x0000_4550;
const PE32_MAGIC = 0x10b;
const PE32_PLUS_MAGIC = 0x20b;
const COFF_HEADER_BYTES = 24;
const CERTIFICATE_DIRECTORY_INDEX = 4;
const CERTIFICATE_HEADER_BYTES = 8;
const CERTIFICATE_ALIGNMENT = 8;
const MAX_CERTIFICATE_TABLE_BYTES = 4 * 1024 * 1024;

export interface PeCertificateTable {
  /** File offset of the header field that stores `size`. */
  sizeFieldOffset: number;
  offset: number;
  size: number;
}

export type InstallerFormat =
  | { kind: "zip" }
  | { kind: "pe"; certificates: PeCertificateTable | null }
  | { kind: "unknown" };

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function alignCertificate(length: number): number {
  return Math.ceil(length / CERTIFICATE_ALIGNMENT) * CERTIFICATE_ALIGNMENT;
}

function readPeCertificateTable(view: DataView, optionalHeader: number): PeCertificateTable | null {
  if (optionalHeader + 2 > view.byteLength) return null;
  const magic = view.getUint16(optionalHeader, true);
  if (magic !== PE32_MAGIC && magic !== PE32_PLUS_MAGIC) return null;
  const directories = optionalHeader + (magic === PE32_MAGIC ? 96 : 112);
  const entry = directories + CERTIFICATE_DIRECTORY_INDEX * 8;
  if (entry + 8 > view.byteLength) return null;
  if (view.getUint32(directories - 4, true) <= CERTIFICATE_DIRECTORY_INDEX) return null;
  const offset = view.getUint32(entry, true);
  const size = view.getUint32(entry + 4, true);
  return offset > entry && size > 0 ? { sizeFieldOffset: entry + 4, offset, size } : null;
}

/** Identifies a file from its first bytes. A few KiB is enough for real executables. */
export function detectInstallerFormat(head: Uint8Array): InstallerFormat {
  const view = viewOf(head);
  if (view.byteLength >= 4 && view.getUint32(0, true) === 0x0403_4b50) return { kind: "zip" };
  if (view.byteLength < DOS_LFANEW_OFFSET + 4 || view.getUint16(0, true) !== 0x5a4d) {
    return { kind: "unknown" };
  }
  const peOffset = view.getUint32(DOS_LFANEW_OFFSET, true);
  if (peOffset + COFF_HEADER_BYTES > view.byteLength || view.getUint32(peOffset, true) !== PE_SIGNATURE) {
    return { kind: "unknown" };
  }
  return { kind: "pe", certificates: readPeCertificateTable(view, peOffset + COFF_HEADER_BYTES) };
}

/** Whether the table is the last thing in the file, so that growing it moves no other data. */
export function canTagCertificateTable(table: PeCertificateTable, fileBytes: number | null): boolean {
  return (
    fileBytes === table.offset + table.size &&
    table.size % CERTIFICATE_ALIGNMENT === 0 &&
    table.size <= MAX_CERTIFICATE_TABLE_BYTES
  );
}

function findLastCertificate(table: Uint8Array): number {
  const view = viewOf(table);
  let last = -1;
  let cursor = 0;
  while (cursor + CERTIFICATE_HEADER_BYTES <= table.byteLength) {
    const length = view.getUint32(cursor, true);
    if (length < CERTIFICATE_HEADER_BYTES || cursor + length > table.byteLength) return -1;
    last = cursor;
    cursor += alignCertificate(length);
  }
  return cursor === table.byteLength ? last : -1;
}

/**
 * Appends an attribution tag to the certificate table of a signed PE file as it streams past.
 * Only the table itself is buffered. Errors if the stream does not match `table`, because by then
 * the header has already been rewritten.
 */
export function createPeCertificateTransformStream(
  table: PeCertificateTable,
  token: string,
  onApplied?: () => void,
): TransformStream<Uint8Array, Uint8Array> {
  const tag = new TextEncoder().encode(formatAttributionTag(token));
  const padding = new Uint8Array(alignCertificate(tag.byteLength));
  padding.set(tag);

  const sizeField = new Uint8Array(4);
  viewOf(sizeField).setUint32(0, table.size + padding.byteLength, true);

  const certificates = new Uint8Array(table.size);
  let position = 0;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const start = position;
      const end = start + chunk.byteLength;
      position = end;
      if (end > table.offset + table.size) {
        throw new Error("Executable has data after its certificate table");
      }

      if (start < table.offset) {
        const body = chunk.slice(0, Math.min(chunk.byteLength, table.offset - start));
        for (let i = 0; i < sizeField.byteLength; i += 1) {
          const at = table.sizeFieldOffset + i - start;
          if (at >= 0 && at < body.byteLength) body[at] = sizeField[i] ?? 0;
        }
        controller.enqueue(body);
      }
      if (end > table.offset) {
        const from = Math.max(0, table.offset - start);
        certificates.set(chunk.subarray(from), start + from - table.offset);
      }
    },
    flush(controller) {
      const last = position === table.offset + table.size ? findLastCertificate(certificates) : -1;
      if (last < 0) throw new Error("Executable has an invalid certificate table");
      viewOf(certificates).setUint32(last, table.size - last + padding.byteLength, true);
      controller.enqueue(certificates);
      controller.enqueue(padding);
      onApplied?.();
    },
  });
}
