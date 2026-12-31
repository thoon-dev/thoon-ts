import { describe, expect, test } from "bun:test";
import {
  canTagCertificateTable,
  createPeCertificateTransformStream,
  detectInstallerFormat,
  type PeCertificateTable,
} from "./native-metadata";
import { readAttributionFromCertificateTail, readInstallerAttribution } from "./reader";
import { encodeAttributionToken } from "./stream-metadata";
import { authenticodeDigest, collect, concat, makePe, PE_OFFSET, split } from "./test-fixtures";

const PAYLOAD = { campaign: "launch-hn", ref: "docs" };
const TOKEN = encodeAttributionToken(PAYLOAD) ?? "";

function certificatesOf(file: Uint8Array): PeCertificateTable {
  const format = detectInstallerFormat(file);
  if (format.kind !== "pe" || !format.certificates) throw new Error("expected a signed PE");
  return format.certificates;
}

async function tag(file: Uint8Array, chunkSize = file.byteLength): Promise<Uint8Array> {
  return collect(split(file, chunkSize).pipeThrough(createPeCertificateTransformStream(certificatesOf(file), TOKEN)));
}

describe("PE certificate table tagging", () => {
  for (const plus of [false, true]) {
    test(`keeps the Authenticode digest and a valid table (${plus ? "PE32+" : "PE32"})`, async () => {
      const file = makePe({ plus, certificates: [200, 121] });
      const before = certificatesOf(file);
      const tagged = await tag(file);
      const after = certificatesOf(tagged);

      expect(await authenticodeDigest(tagged)).toBe(await authenticodeDigest(file));
      expect(after.offset).toBe(before.offset);
      expect(after.offset + after.size).toBe(tagged.byteLength);
      expect(canTagCertificateTable(after, tagged.byteLength)).toBe(true);

      // The first certificate is untouched and the last one grew to the end of the file.
      const view = new DataView(tagged.buffer);
      expect(view.getUint32(after.offset, true)).toBe(200);
      expect(200 + view.getUint32(after.offset + 200, true)).toBe(after.size);
      expect(readAttributionFromCertificateTail(tagged)).toEqual(PAYLOAD);
      expect(readAttributionFromCertificateTail(file)).toBeNull();
    });
  }

  test("produces the same bytes for any chunking", async () => {
    const file = makePe({ certificates: [200] });
    const expected = await tag(file);
    for (const size of [1, 3, 7, 64, 511]) {
      expect(await tag(file, size)).toEqual(expected);
    }
  });

  test("the newest tag wins when a tagged installer is tagged again", async () => {
    const once = await tag(makePe({ certificates: [200] }));
    const newer = encodeAttributionToken({ campaign: "second" }) ?? "";
    const twice = await collect(
      split(once, 100).pipeThrough(createPeCertificateTransformStream(certificatesOf(once), newer)),
    );
    expect(readAttributionFromCertificateTail(twice)).toEqual({ campaign: "second" });
    expect(await authenticodeDigest(twice)).toBe(await authenticodeDigest(once));
  });

  test("errors instead of emitting a broken file when the stream does not match its header", async () => {
    const file = makePe({ certificates: [200] });
    const table = certificatesOf(file);
    const run = (bytes: Uint8Array) =>
      collect(split(bytes, 64).pipeThrough(createPeCertificateTransformStream(table, TOKEN)));

    await expect(run(file.slice(0, -8))).rejects.toThrow(/invalid certificate table/);
    await expect(run(concat(file, new Uint8Array(8)))).rejects.toThrow(/data after/);

    const corrupt = file.slice();
    new DataView(corrupt.buffer).setUint32(table.offset, 0, true);
    await expect(run(corrupt)).rejects.toThrow(/invalid certificate table/);
  });

  test("declines tables that are not last, unaligned, or of unknown extent", () => {
    const table = { sizeFieldOffset: 300, offset: 1024, size: 208 };
    expect(canTagCertificateTable(table, 1232)).toBe(true);
    expect(canTagCertificateTable(table, 1240)).toBe(false);
    expect(canTagCertificateTable(table, null)).toBe(false);
    expect(canTagCertificateTable({ ...table, size: 201 }, 1225)).toBe(false);
  });
});

describe("detectInstallerFormat", () => {
  test("identifies ZIP, signed and unsigned PE, and nothing else", () => {
    expect(detectInstallerFormat(new Uint8Array([0x50, 0x4b, 3, 4]))).toEqual({ kind: "zip" });
    expect(detectInstallerFormat(makePe({ certificates: [] }))).toEqual({ kind: "pe", certificates: null });
    expect(certificatesOf(makePe({ certificates: [200] })).size).toBe(200);
    const ole = new Uint8Array(512);
    ole.set([0xd0, 0xcf, 0x11, 0xe0]);
    expect(detectInstallerFormat(ole)).toEqual({ kind: "unknown" });
  });

  test("never reads out of bounds on truncated input", () => {
    const file = makePe({ certificates: [200] });
    for (let length = 0; length < PE_OFFSET + 300; length += 1) {
      expect(() => detectInstallerFormat(file.slice(0, length))).not.toThrow();
    }
  });
});

describe("readInstallerAttribution", () => {
  test("prefers the certificate tag and falls back to the filename", async () => {
    const tail = (await tag(makePe({ certificates: [200] }))).slice(-4096);
    const fileName = `App__thn_${encodeAttributionToken({ campaign: "name" })}__.exe`;
    expect(readInstallerAttribution({ fileName, tail })).toEqual(PAYLOAD);
    expect(readInstallerAttribution({ fileName, tail: new Uint8Array(64) })).toEqual({ campaign: "name" });
    expect(readInstallerAttribution({ fileName: "App.exe" })).toBeNull();
  });
});
