import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRastermill,
  encode as defaultEncode,
  encodePngRgba,
  isRastermillError,
  isRastermillUnavailableError,
  probe as defaultProbe,
  RastermillError,
  RastermillUnavailableError,
  readImageMetadataFromHeader,
  readImageProbeFromHeader,
  transparency as defaultTransparency,
} from "../src/index.js";

function canRun(command: string): boolean {
  return !spawnSync(command, ["-version"], { stdio: "ignore" }).error;
}

const execFileAsync = promisify(execFile);
const ffmpeg = canRun("ffmpeg") ? "ffmpeg" : null;
const imageMagick =
  process.platform === "win32" ? null : (["magick", "convert"].find(canRun) ?? null);

function rgbaImage(width: number, height: number, alpha = 255): Buffer {
  const pixels = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = 0x20;
    pixels[offset + 1] = 0x80;
    pixels[offset + 2] = 0xe0;
    pixels[offset + 3] = alpha;
  }
  return encodePngRgba(pixels, width, height);
}

function gradientRgbaImage(width: number, height: number): Buffer {
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      pixels[offset] = (x * 17 + y * 3) & 0xff;
      pixels[offset + 1] = (x * 5 + y * 11) & 0xff;
      pixels[offset + 2] = (x * 13 + y * 7) & 0xff;
      pixels[offset + 3] = 255;
    }
  }
  return encodePngRgba(pixels, width, height);
}

function losslessWebpHeader(width: number, height: number, hasAlpha: boolean): Buffer {
  const bits = (width - 1) | ((height - 1) << 14) | (hasAlpha ? 1 << 28 : 0);
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(bits >>> 0, 1);
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8L", 12, "ascii");
  buffer.writeUInt32LE(payload.length, 16);
  payload.copy(buffer, 20);
  return buffer;
}

function extendedWebpHeader(width: number, height: number, hasAlpha: boolean): Buffer {
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8X", 12, "ascii");
  buffer.writeUInt32LE(10, 16);
  buffer[20] = hasAlpha ? 0x10 : 0;
  buffer.writeUIntLE(width - 1, 24, 3);
  buffer.writeUIntLE(height - 1, 27, 3);
  return buffer;
}

function lossyWebpHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8 ", 12, "ascii");
  buffer.writeUInt32LE(10, 16);
  buffer.writeUInt16LE(width, 26);
  buffer.writeUInt16LE(height, 28);
  return buffer;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function pngSignature(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function pngWithTextChunk(source: Buffer): Buffer {
  return Buffer.concat([
    source.subarray(0, -12),
    pngChunk("tEXt", Buffer.from("Comment\0metadata", "latin1")),
    source.subarray(-12),
  ]);
}

function pngHeaderWithColorType(width: number, height: number, colorType: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([pngSignature(), pngChunk("IHDR", ihdr), pngChunk("IEND", Buffer.alloc(0))]);
}

function truecolorPngHeader(width: number, height: number): Buffer {
  return pngHeaderWithColorType(width, height, 2);
}

function truncatedPngAncillaryChunk(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const badTextLength = Buffer.alloc(4);
  badTextLength.writeUInt32BE(10, 0);
  return Buffer.concat([
    pngSignature(),
    pngChunk("IHDR", ihdr),
    badTextLength,
    Buffer.from("tEXt!"),
  ]);
}

function indexedTransparentPngHeader(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 3;
  return Buffer.concat([
    pngSignature(),
    pngChunk("IHDR", ihdr),
    pngChunk("tRNS", Buffer.from([0])),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function jpegFrame(width: number, height: number): Buffer {
  const sof = Buffer.from([
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
  ]);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff,
    0xd9,
  ]);
  return Buffer.concat([sof, sos]);
}

function jpegWithAppMetadata(width: number, height: number): Buffer {
  const app1 = Buffer.concat([
    Buffer.from([0xff, 0xe1, 0x00, 0x08]),
    Buffer.from("Exif\0\0", "binary"),
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, jpegFrame(width, height)]);
}

function jpegWithExifOrientation(
  width: number,
  height: number,
  orientation: number,
  byteOrder: "II" | "MM" = "II",
): Buffer {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), jpegFrame(width, height)]);
  return addExifOrientation(jpeg, orientation, byteOrder);
}

function addExifOrientation(
  jpeg: Buffer,
  orientation: number,
  byteOrder: "II" | "MM" = "II",
): Buffer {
  const tiff = Buffer.alloc(26);
  const writeU16 = (value: number, offset: number) =>
    byteOrder === "II" ? tiff.writeUInt16LE(value, offset) : tiff.writeUInt16BE(value, offset);
  const writeU32 = (value: number, offset: number) =>
    byteOrder === "II" ? tiff.writeUInt32LE(value, offset) : tiff.writeUInt32BE(value, offset);
  tiff.write(byteOrder, 0, "ascii");
  writeU16(42, 2);
  writeU32(8, 4);
  writeU16(1, 8);
  writeU16(0x0112, 10);
  writeU16(3, 12);
  writeU32(1, 14);
  writeU16(orientation, 18);
  const app1Payload = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const app1 = Buffer.alloc(4);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(app1Payload.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), app1, app1Payload, jpeg.subarray(2)]);
}

async function withImageTool(
  name: string,
  outputs: { jpeg?: Buffer; png?: Buffer; webp?: Buffer },
  run: (script: string, log: string) => Promise<void>,
): Promise<void> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rastermill-tool-"));
  try {
    const log = path.join(tmp, "args.jsonl");
    const script = await writeHostCommand(tmp, name, [
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');`,
      "const output = args.at(-1);",
      `const jpeg = ${JSON.stringify(outputs.jpeg?.toString("base64") ?? "")};`,
      `const png = ${JSON.stringify(outputs.png?.toString("base64") ?? "")};`,
      `const webp = ${JSON.stringify(outputs.webp?.toString("base64") ?? "")};`,
      "const payload = output.endsWith('.webp') ? webp : output.endsWith('.png') ? png : jpeg;",
      "fs.writeFileSync(output, Buffer.from(payload, 'base64'));",
    ]);
    await run(script, log);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function writeHostCommand(tmp: string, name: string, lines: string[]): Promise<string> {
  const js = path.join(tmp, `${name}.cjs`);
  await writeFile(js, ["#!/usr/bin/env node", ...lines].join("\n"), "utf8");
  await chmod(js, 0o755);
  if (process.platform !== "win32") {
    return js;
  }
  const cmd = path.join(tmp, `${name}.cmd`);
  await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, "utf8");
  return cmd;
}

async function withStubbedPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { configurable: true, value: platform });
  try {
    return await fn();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

function isoBox(type: string, payload: Buffer): Buffer {
  const box = Buffer.alloc(8 + payload.length);
  box.writeUInt32BE(box.length, 0);
  box.write(type, 4, "ascii");
  payload.copy(box, 8);
  return box;
}

function heifLikeImage(...sizes: Array<{ width: number; height: number }>): Buffer {
  const ftypPayload = Buffer.alloc(8);
  ftypPayload.write("heic", 0, "ascii");
  const ispeBoxes = sizes.map(({ width, height }) => {
    const ispePayload = Buffer.alloc(12);
    ispePayload.writeUInt32BE(width, 4);
    ispePayload.writeUInt32BE(height, 8);
    return isoBox("ispe", ispePayload);
  });
  const ipco = isoBox("ipco", Buffer.concat(ispeBoxes));
  const iprp = isoBox("iprp", ipco);
  const meta = isoBox("meta", Buffer.concat([Buffer.alloc(4), iprp]));
  return Buffer.concat([isoBox("ftyp", ftypPayload), meta]);
}

type HeifTransform = { type: "irot"; value: 0 | 1 | 2 | 3 } | { type: "imir"; value: 0 | 1 };

function heifImageWithTransforms(
  width: number,
  height: number,
  transforms: readonly HeifTransform[],
  options: {
    primaryItemId?: number;
    associationItemId?: number;
    auxiliarySize?: { width: number; height: number };
    primaryAssociationGroups?: readonly (readonly number[])[];
    splitIpmaBoxes?: boolean;
  } = {},
): Buffer {
  const ftypPayload = Buffer.alloc(8);
  ftypPayload.write("heic", 0, "ascii");

  const pitmPayload = Buffer.alloc(6);
  pitmPayload.writeUInt16BE(options.primaryItemId ?? 1, 4);
  const pitm = isoBox("pitm", pitmPayload);

  const ispePayload = Buffer.alloc(12);
  ispePayload.writeUInt32BE(width, 4);
  ispePayload.writeUInt32BE(height, 8);
  const primaryProperties = [
    isoBox("ispe", ispePayload),
    ...transforms.map((transform) => isoBox(transform.type, Buffer.from([transform.value]))),
  ];
  const auxiliaryIspe = options.auxiliarySize
    ? (() => {
        const payload = Buffer.alloc(12);
        payload.writeUInt32BE(options.auxiliarySize.width, 4);
        payload.writeUInt32BE(options.auxiliarySize.height, 8);
        return isoBox("ispe", payload);
      })()
    : null;
  const properties = auxiliaryIspe ? [...primaryProperties, auxiliaryIspe] : primaryProperties;
  const ipco = isoBox("ipco", Buffer.concat(properties));

  const primaryAssociationGroups = options.primaryAssociationGroups ?? [
    primaryProperties.map((_, index) => index + 1),
  ];
  const associationBoxes = options.splitIpmaBoxes
    ? primaryAssociationGroups.map((indices) => [indices])
    : [primaryAssociationGroups];
  const ipmaBoxes = associationBoxes.map((groups, boxIndex) => {
    const entries = groups.map((indices) => ({
      itemId: options.associationItemId ?? 1,
      indices,
    }));
    if (boxIndex === 0 && auxiliaryIspe) {
      entries.push({ itemId: 2, indices: [properties.length] });
    }
    const payloadBytes = entries.reduce((total, entry) => total + 3 + entry.indices.length, 8);
    const payload = Buffer.alloc(payloadBytes);
    payload.writeUInt32BE(entries.length, 4);
    let offset = 8;
    for (const entry of entries) {
      payload.writeUInt16BE(entry.itemId, offset);
      offset += 2;
      payload[offset] = entry.indices.length;
      offset += 1;
      for (const propertyIndex of entry.indices) {
        payload[offset] = propertyIndex;
        offset += 1;
      }
    }
    return isoBox("ipma", payload);
  });
  const iprp = isoBox("iprp", Buffer.concat([ipco, ...ipmaBoxes]));
  const meta = isoBox("meta", Buffer.concat([Buffer.alloc(4), pitm, iprp]));
  return Buffer.concat([isoBox("ftyp", ftypPayload), meta]);
}

function bmpHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(26);
  buffer.write("BM", 0, "ascii");
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22);
  return buffer;
}

function bmpInfoImage(
  width: number,
  height: number,
  bitCount: number,
  compression: number,
  payload: Buffer,
): Buffer {
  const buffer = Buffer.alloc(54 + payload.length);
  buffer.write("BM", 0, "ascii");
  buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt32LE(54, 10);
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(bitCount, 28);
  buffer.writeUInt32LE(compression, 30);
  buffer.writeUInt32LE(payload.length, 34);
  payload.copy(buffer, 54);
  return buffer;
}

function bmpImage(width: number, height: number): Buffer {
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const pixels = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (height - 1 - y) * rowBytes + x * 3;
      pixels[offset] = (x * 70) & 0xff;
      pixels[offset + 1] = (y * 90) & 0xff;
      pixels[offset + 2] = 0xc0;
    }
  }
  return bmpInfoImage(width, height, 24, 0, pixels);
}

function bmpHeaderWithDibSize(size: number): Buffer {
  const buffer = Buffer.alloc(26);
  buffer.write("BM", 0, "ascii");
  buffer.writeUInt32LE(size, 14);
  return buffer;
}

function bmpCoreHeader(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(26);
  buffer.write("BM", 0, "ascii");
  buffer.writeUInt32LE(12, 14);
  buffer.writeUInt16LE(width, 18);
  buffer.writeUInt16LE(height, 20);
  return buffer;
}

function bmpCoreImage(width: number, height: number): Buffer {
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const pixels = Buffer.alloc(rowBytes * height);
  const buffer = Buffer.alloc(26 + pixels.length);
  buffer.write("BM", 0, "ascii");
  buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt32LE(26, 10);
  buffer.writeUInt32LE(12, 14);
  buffer.writeUInt16LE(width, 18);
  buffer.writeUInt16LE(height, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt16LE(24, 24);
  pixels.copy(buffer, 26);
  return buffer;
}

function embeddedBmp(compression: 4 | 5, width: number, height: number, payload: Buffer) {
  return bmpInfoImage(width, height, 0, compression, payload);
}

function unsupportedBmp(compression: 6 | 11 | 12 | 13, payload: Buffer, bitCount: 4 | 8 | 16 | 32) {
  return bmpInfoImage(2, 2, bitCount, compression, payload);
}

function grayscaleAlphaPng(width: number, height: number, alpha = 128): Buffer {
  const raw = Buffer.alloc((width * 2 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    raw[row * (width * 2 + 1)] = 0;
    for (let col = 0; col < width; col += 1) {
      const offset = row * (width * 2 + 1) + 1 + col * 2;
      raw[offset] = 0x80;
      raw[offset + 1] = alpha;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 4;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function tiffImageFileDirectories(
  pages: readonly { width: number; height: number }[],
  options?: {
    subIfd?: boolean;
    byteOrder?: "II" | "MM";
    dimensionType?: 3 | 4;
    orientation?: number;
    pageOrientations?: readonly number[];
  },
): Buffer {
  const pageOrientations = options?.pageOrientations;
  const hasOrientation = options?.orientation !== undefined || pageOrientations !== undefined;
  const entryCount = (options?.subIfd ? 3 : 2) + (hasOrientation ? 1 : 0);
  const ifdSize = 2 + entryCount * 12 + 4;
  const buffer = Buffer.alloc(8 + ifdSize * pages.length);
  const byteOrder = options?.byteOrder ?? "II";
  const dimensionType = options?.dimensionType ?? 4;
  const writeU16 = (value: number, offset: number) =>
    byteOrder === "II" ? buffer.writeUInt16LE(value, offset) : buffer.writeUInt16BE(value, offset);
  const writeU32 = (value: number, offset: number) =>
    byteOrder === "II" ? buffer.writeUInt32LE(value, offset) : buffer.writeUInt32BE(value, offset);
  buffer.write(byteOrder, 0, "ascii");
  writeU16(42, 2);
  writeU32(8, 4);

  pages.forEach((page, pageIndex) => {
    const ifdOffset = 8 + pageIndex * ifdSize;
    writeU16(entryCount, ifdOffset);
    const writeEntry = (entryIndex: number, tag: number, value: number) => {
      const offset = ifdOffset + 2 + entryIndex * 12;
      writeU16(tag, offset);
      writeU16(dimensionType, offset + 2);
      writeU32(1, offset + 4);
      if (dimensionType === 3) {
        writeU16(value, offset + 8);
      } else {
        writeU32(value, offset + 8);
      }
    };
    writeEntry(0, 256, page.width);
    writeEntry(1, 257, page.height);
    let nextEntry = 2;
    const orientation = pageOrientations?.[pageIndex] ?? options?.orientation;
    if (hasOrientation && orientation !== undefined) {
      const offset = ifdOffset + 2 + nextEntry * 12;
      writeU16(0x0112, offset);
      writeU16(3, offset + 2);
      writeU32(1, offset + 4);
      writeU16(orientation, offset + 8);
      nextEntry += 1;
    }
    if (options?.subIfd) {
      writeEntry(nextEntry, 330, 8);
    }
    const nextOffset = pageIndex + 1 < pages.length ? 8 + (pageIndex + 1) * ifdSize : 0;
    writeU32(nextOffset, ifdOffset + 2 + entryCount * 12);
  });

  return buffer;
}

describe("Rastermill", () => {
  afterEach(() => {
    vi.doUnmock("@silvia-odwyer/photon-node");
    vi.resetModules();
  });

  it.skipIf(process.platform === "win32")(
    "skips unusable PATH entries when locating a native encoder",
    async () => {
      const source = rgbaImage(2, 2);
      await withImageTool("magick", { png: source }, async (script, log) => {
        const bin = path.dirname(script);
        const first = path.join(bin, "first");
        const second = path.join(bin, "second");
        await mkdir(first);
        await writeFile(path.join(first, "magick"), "", { mode: 0o644 });
        await mkdir(path.join(second, "magick"), { recursive: true });
        await symlink(script, path.join(bin, "magick"));
        vi.stubEnv(
          "PATH",
          [first, second, bin, path.dirname(process.execPath)].join(path.delimiter),
        );
        try {
          const result = await createRastermill({ execution: "external" }).encode(source, {
            format: "png",
          });
          expect(result.data).toEqual(source);
          expect(existsSync(log)).toBe(true);
        } finally {
          vi.unstubAllEnvs();
        }
      });
    },
  );

  it("reads image metadata and a full probe from headers without decoding", () => {
    const image = rgbaImage(16, 8);

    expect(readImageMetadataFromHeader(image)).toEqual({ width: 16, height: 8 });
    expect(readImageProbeFromHeader(image)).toEqual({
      format: "png",
      width: 16,
      height: 8,
      hasAlpha: true,
      orientation: null,
      bytes: image.length,
    });
  });

  it("reads lossless WebP alpha flags from headers", () => {
    expect(readImageProbeFromHeader(losslessWebpHeader(3, 2, true))).toMatchObject({
      format: "webp",
      width: 3,
      height: 2,
      hasAlpha: true,
    });
    expect(readImageProbeFromHeader(losslessWebpHeader(3, 2, false))).toMatchObject({
      hasAlpha: false,
    });
  });

  it("reads extra header variants without pixel decoding", () => {
    const avif = Buffer.from(heifLikeImage({ width: 11, height: 7 }));
    avif.write("avif", 8, "ascii");

    expect(readImageProbeFromHeader(extendedWebpHeader(9, 5, true))).toMatchObject({
      format: "webp",
      width: 9,
      height: 5,
      hasAlpha: true,
    });
    expect(readImageProbeFromHeader(lossyWebpHeader(13, 3))).toMatchObject({
      format: "webp",
      width: 13,
      height: 3,
      hasAlpha: false,
    });
    expect(readImageProbeFromHeader(indexedTransparentPngHeader(2, 2))).toMatchObject({
      format: "png",
      hasAlpha: true,
    });
    expect(readImageProbeFromHeader(truecolorPngHeader(2, 2))).toMatchObject({
      format: "png",
      hasAlpha: false,
    });
    expect(readImageProbeFromHeader(bmpCoreHeader(12, 6))).toMatchObject({
      format: "bmp",
      width: 12,
      height: 6,
    });
    expect(readImageProbeFromHeader(avif)).toMatchObject({
      format: "avif",
      width: 11,
      height: 7,
    });
  });

  it("ignores the file type minor version when identifying HEIF and AVIF", () => {
    const image = heifLikeImage({ width: 11, height: 7 });
    image.write("avif", 12, "ascii");
    expect(readImageProbeFromHeader(image)?.format).toBe("heif");
    image.write("mp42heic", 8, "ascii");
    expect(readImageProbeFromHeader(image)).toBeNull();
  });

  it("does not mask high bits in a file type brand", () => {
    const image = heifLikeImage({ width: 11, height: 7 });
    image[8] = 0xe8;
    expect(readImageProbeFromHeader(image)).toBeNull();
  });

  it("reads compatible brands after a large file type header and its minor version", () => {
    const meta = heifImageWithTransforms(11, 7, [{ type: "irot", value: 1 }]).subarray(16);
    const ftyp = isoBox("ftyp", Buffer.concat([Buffer.alloc(8), Buffer.from("mif1avifheic")]));
    ftyp.writeUInt32BE(1, 0);
    ftyp.writeBigUInt64BE(BigInt(ftyp.length), 8);
    const probe = () => readImageProbeFromHeader(Buffer.concat([ftyp, meta]));
    expect(probe()).toMatchObject({ format: "heif", orientation: 8 });
    ftyp.write("avif", 24, "ascii");
    expect(probe()).toMatchObject({ format: "avif", orientation: 8 });
  });

  it("returns conservative probes for malformed but recognizable headers", () => {
    const badLosslessWebp = Buffer.from(losslessWebpHeader(3, 2, false));
    badLosslessWebp[20] = 0x00;
    const nonImageFtyp = Buffer.from(isoBox("ftyp", Buffer.from("mp42\0\0\0\0", "binary")));
    const truncatedExtendedFtyp = Buffer.alloc(12);
    truncatedExtendedFtyp.writeUInt32BE(1, 0);
    truncatedExtendedFtyp.write("ftyp", 4, "ascii");

    expect(readImageProbeFromHeader(pngHeaderWithColorType(2, 2, 1))).toMatchObject({
      format: "png",
      hasAlpha: null,
    });
    expect(readImageProbeFromHeader(truncatedPngAncillaryChunk(2, 2))).toMatchObject({
      format: "png",
      hasAlpha: null,
    });
    expect(readImageProbeFromHeader(badLosslessWebp)).toBeNull();
    expect(readImageProbeFromHeader(bmpHeaderWithDibSize(16))).toBeNull();
    expect(readImageProbeFromHeader(Buffer.from("MM\0\0\0\0\0\0", "binary"))).toBeNull();
    expect(readImageProbeFromHeader(nonImageFtyp)).toBeNull();
    expect(readImageProbeFromHeader(truncatedExtendedFtyp)).toBeNull();
  });

  it("reads JPEG EXIF orientation hints without decoding", () => {
    expect(readImageProbeFromHeader(jpegWithExifOrientation(6, 4, 6))).toMatchObject({
      format: "jpeg",
      width: 6,
      height: 4,
      orientation: 6,
      hasAlpha: false,
    });
    expect(readImageProbeFromHeader(jpegWithExifOrientation(6, 4, 9))).toMatchObject({
      orientation: null,
    });
  });

  it.each([
    { label: "invalid byte order", offset: 12, bytes: Buffer.from("XX") },
    { label: "invalid TIFF magic", offset: 14, bytes: Buffer.from([0, 0]) },
    { label: "IFD outside the APP1 segment", offset: 16, bytes: Buffer.from([255, 0, 0, 0]) },
    { label: "truncated IFD entry", offset: 16, bytes: Buffer.from([24, 0, 0, 0]) },
    { label: "missing orientation entry", offset: 20, bytes: Buffer.from([0, 0]) },
    { label: "unrelated EXIF tag", offset: 22, bytes: Buffer.from([0, 1]) },
    { label: "invalid zero orientation", offset: 30, bytes: Buffer.from([0, 0]) },
  ])("ignores $label without losing JPEG dimensions", ({ offset, bytes }) => {
    const input = jpegWithExifOrientation(6, 4, 6);
    bytes.copy(input, offset);
    expect(readImageProbeFromHeader(input)).toMatchObject({
      format: "jpeg",
      width: 6,
      height: 4,
      orientation: null,
    });
  });

  it.each([
    { orientation: 1, width: 3, height: 2, order: [0, 1, 2, 3, 4, 5] },
    { orientation: 2, width: 3, height: 2, order: [2, 1, 0, 5, 4, 3] },
    { orientation: 3, width: 3, height: 2, order: [5, 4, 3, 2, 1, 0] },
    { orientation: 4, width: 3, height: 2, order: [3, 4, 5, 0, 1, 2] },
    { orientation: 5, width: 2, height: 3, order: [0, 3, 1, 4, 2, 5] },
    { orientation: 6, width: 2, height: 3, order: [3, 0, 4, 1, 5, 2] },
    { orientation: 7, width: 2, height: 3, order: [5, 2, 4, 1, 3, 0] },
    { orientation: 8, width: 2, height: 3, order: [2, 5, 1, 4, 0, 3] },
  ])("orients JPEG pixels for EXIF $orientation in either byte order", async (expected) => {
    const rastermill = createRastermill({ execution: "internal" });
    const jpeg = await rastermill.encode(gradientRgbaImage(3, 2), {
      format: "jpeg",
      quality: 100,
    });
    const { PhotonImage } = await import("@silvia-odwyer/photon-node");
    const decoded = PhotonImage.new_from_byteslice(jpeg.data);
    const originalPixels = Array.from(decoded.get_raw_pixels());
    decoded.free();
    const expectedPixels = expected.order.flatMap((index) =>
      originalPixels.slice(index * 4, index * 4 + 4),
    );

    for (const byteOrder of ["II", "MM"] as const) {
      const annotated = addExifOrientation(jpeg.data, expected.orientation, byteOrder);
      expect(await rastermill.probe(annotated)).toMatchObject({
        width: 3,
        height: 2,
        orientation: expected.orientation,
      });
      for (const autoOrient of [true, false]) {
        const output = await rastermill.encode(annotated, { format: "png", autoOrient });
        expect(output).toMatchObject({
          width: autoOrient ? expected.width : 3,
          height: autoOrient ? expected.height : 2,
          metadata: "stripped",
        });
        const pixels = PhotonImage.new_from_byteslice(output.data);
        try {
          expect(Array.from(pixels.get_raw_pixels())).toEqual(
            autoOrient ? expectedPixels : originalPixels,
          );
        } finally {
          pixels.free();
        }
      }
    }
  });

  it.runIf(ffmpeg !== null)("honors JPEG orientation opt-out through FFmpeg", async () => {
    const pixels = new Uint8Array(16 * 8 * 4);
    pixels.fill(255, 16 * 4 * 4);
    for (let offset = 3; offset < pixels.length; offset += 4) pixels[offset] = 255;
    const jpeg = await createRastermill({ execution: "internal" }).encode(
      encodePngRgba(pixels, 16, 8),
      {
        format: "jpeg",
        quality: 100,
      },
    );
    const source = addExifOrientation(jpeg.data, 6);
    const rastermill = createRastermill({
      execution: "external",
      commandResolver: (name) => (name === "ffmpeg" ? ffmpeg : null),
    });
    const { PhotonImage } = await import("@silvia-odwyer/photon-node");
    for (const autoOrient of [true, false]) {
      const output = await rastermill.encode(source, {
        format: "jpeg",
        quality: 100,
        autoOrient,
      });
      const decoded = PhotonImage.new_from_byteslice(output.data);
      try {
        expect([decoded.get_width(), decoded.get_height()]).toEqual(autoOrient ? [8, 16] : [16, 8]);
        const topLeft = decoded.get_raw_pixels()[0]!;
        expect(Math.abs(topLeft - (autoOrient ? 255 : 0))).toBeLessThan(16);
      } finally {
        decoded.free();
      }
    }
  });

  it("reads and composes HEIF irot/imir transforms for the primary image", () => {
    const cases: Array<{ transforms: HeifTransform[]; orientation: number }> = [
      { transforms: [{ type: "irot", value: 0 }], orientation: 1 },
      { transforms: [{ type: "irot", value: 1 }], orientation: 8 },
      { transforms: [{ type: "irot", value: 2 }], orientation: 3 },
      { transforms: [{ type: "irot", value: 3 }], orientation: 6 },
      {
        transforms: [
          { type: "irot", value: 0 },
          { type: "imir", value: 0 },
        ],
        orientation: 4,
      },
      {
        transforms: [
          { type: "irot", value: 1 },
          { type: "imir", value: 0 },
        ],
        orientation: 5,
      },
      {
        transforms: [
          { type: "irot", value: 2 },
          { type: "imir", value: 0 },
        ],
        orientation: 2,
      },
      {
        transforms: [
          { type: "irot", value: 3 },
          { type: "imir", value: 0 },
        ],
        orientation: 7,
      },
      {
        transforms: [
          { type: "irot", value: 0 },
          { type: "imir", value: 1 },
        ],
        orientation: 2,
      },
      {
        transforms: [
          { type: "irot", value: 1 },
          { type: "imir", value: 1 },
        ],
        orientation: 7,
      },
      {
        transforms: [
          { type: "irot", value: 2 },
          { type: "imir", value: 1 },
        ],
        orientation: 4,
      },
      {
        transforms: [
          { type: "irot", value: 3 },
          { type: "imir", value: 1 },
        ],
        orientation: 5,
      },
    ];

    for (const { transforms, orientation } of cases) {
      expect(readImageProbeFromHeader(heifImageWithTransforms(6, 4, transforms))).toMatchObject({
        format: "heif",
        width: 6,
        height: 4,
        orientation,
      });
    }
    expect(
      readImageProbeFromHeader(
        heifImageWithTransforms(6, 4, [
          { type: "imir", value: 1 },
          { type: "irot", value: 1 },
        ]),
      ),
    ).toMatchObject({ orientation: 5 });
    expect(
      readImageProbeFromHeader(
        heifImageWithTransforms(6, 4, [{ type: "irot", value: 3 }], {
          primaryItemId: 2,
          associationItemId: 1,
        }),
      ),
    ).toMatchObject({ orientation: null });
  });

  it("binds HEIF dimensions and every transform association to the primary image", () => {
    const transforms: HeifTransform[] = [
      { type: "irot", value: 3 },
      { type: "imir", value: 1 },
    ];
    const repeatedRecords = heifImageWithTransforms(6, 4, transforms, {
      auxiliarySize: { width: 20, height: 10 },
      primaryAssociationGroups: [[1, 2], [3]],
    });
    const splitBoxes = heifImageWithTransforms(6, 4, transforms, {
      primaryAssociationGroups: [[1, 2], [3]],
      splitIpmaBoxes: true,
    });

    expect(readImageProbeFromHeader(repeatedRecords)).toMatchObject({
      width: 6,
      height: 4,
      orientation: 5,
    });
    expect(readImageProbeFromHeader(splitBoxes)).toMatchObject({
      width: 6,
      height: 4,
      orientation: 5,
    });
  });

  it("supports default-instance helpers and ArrayBuffer inputs", async () => {
    const source = rgbaImage(4, 2);
    const arrayBuffer = source.buffer.slice(
      source.byteOffset,
      source.byteOffset + source.byteLength,
    ) as ArrayBuffer;

    expect(readImageMetadataFromHeader(arrayBuffer)).toEqual({ width: 4, height: 2 });
    await expect(defaultProbe(arrayBuffer)).resolves.toMatchObject({ width: 4, height: 2 });
    await expect(defaultTransparency(arrayBuffer)).resolves.toEqual({
      hasAlphaChannel: true,
      hasTransparentPixels: false,
    });
    await expect(
      defaultEncode(arrayBuffer, { format: "png", metadata: "preserve" }),
    ).resolves.toMatchObject({
      format: "png",
      width: 4,
      height: 2,
      metadata: "preserved",
    });
    await expect(defaultEncode(source)).resolves.toMatchObject({
      format: "jpeg",
      chosen: { transparency: "flattened" },
    });
  });

  it("handles undecodable probes and opaque transparency probes", async () => {
    const rastermill = createRastermill();

    expect(readImageProbeFromHeader(Buffer.from("nope"))).toBeNull();
    await expect(rastermill.probe(Buffer.from("nope"))).resolves.toBeNull();
    await expect(rastermill.transparency(truecolorPngHeader(2, 2))).resolves.toEqual({
      hasAlphaChannel: false,
      hasTransparentPixels: false,
    });
    await expect(rastermill.transparency(Buffer.from("nope"))).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
    });
  });

  it("reads BMP and HEIF dimensions from headers without decoding", () => {
    expect(readImageProbeFromHeader(bmpHeader(640, 480))).toMatchObject({
      format: "bmp",
      width: 640,
      height: 480,
    });
    expect(readImageProbeFromHeader(heifLikeImage({ width: 640, height: 480 }))).toMatchObject({
      format: "heif",
      width: 640,
      height: 480,
    });
  });

  it.each([
    { label: "INFO", source: bmpImage(4, 2) },
    { label: "CORE", source: bmpCoreImage(4, 2) },
  ])("encodes $label BMP input to PNG entirely in-process", async ({ source }) => {
    const requested: string[] = [];
    const rastermill = createRastermill({
      execution: "internal",
      commandResolver: (command) => {
        requested.push(command);
        return command;
      },
    });

    const result = await rastermill.encode(source, {
      format: "png",
      resize: { maxSide: 2 },
      compressionLevel: 9,
    });

    expect(result).toMatchObject({
      format: "png",
      width: 2,
      height: 1,
      metadata: "stripped",
      resized: true,
    });
    expect(readImageProbeFromHeader(result.data)).toMatchObject({
      format: "png",
      width: 2,
      height: 1,
    });
    expect(requested).toEqual([]);
  });

  it("rejects BMP input over the pixel budget before decoding", async () => {
    const rastermill = createRastermill({
      execution: "internal",
      limits: { inputPixels: 3 },
    });

    await expect(rastermill.encode(bmpImage(2, 2), { format: "png" })).rejects.toMatchObject({
      code: "RASTERMILL_INPUT_TOO_LARGE",
    });
  });

  it("rejects malformed BMP structures before invoking native tools", async () => {
    const complete = bmpImage(2, 2);
    const badOffset = Buffer.from(complete);
    badOffset.writeUInt32LE(20, 10);

    for (const source of [
      complete.subarray(0, 40),
      complete.subarray(0, complete.length - 1),
      badOffset,
    ]) {
      const commandResolver = vi.fn<() => null>(() => null);
      const rastermill = createRastermill({ commandResolver });
      await expect(rastermill.encode(source, { format: "png" })).rejects.toMatchObject({
        code: "RASTERMILL_UNDECODABLE",
      });
      expect(commandResolver).not.toHaveBeenCalled();
    }
  });

  it("does not fall back when Photon rejects a structurally supported BMP", async () => {
    vi.resetModules();
    vi.doMock("@silvia-odwyer/photon-node", () => {
      class MockPhotonImage {
        static new_from_byteslice(): MockPhotonImage {
          throw new Error("corrupt BMP pixels");
        }
      }
      return {
        PhotonImage: MockPhotonImage,
        SamplingFilter: { Lanczos3: 1 },
        crop: vi.fn<() => MockPhotonImage>(),
        resize: vi.fn<() => MockPhotonImage>(),
      };
    });
    const { createRastermill: createFreshRastermill } = await import("../src/index.js");
    const commandResolver = vi.fn<() => null>(() => null);
    const rastermill = createFreshRastermill({ commandResolver });

    await expect(rastermill.encode(bmpImage(2, 2), { format: "png" })).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
    });
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it.runIf(imageMagick !== null)(
    "validates embedded BMP payloads with Photon before native decoding",
    async () => {
      const jpeg = await createRastermill({ execution: "internal" }).encode(rgbaImage(2, 2), {
        format: "jpeg",
      });
      const appPayload = Buffer.from([0x41, 0xff, 0xda, 0x42]);
      const app = Buffer.alloc(appPayload.length + 4);
      app[0] = 0xff;
      app[1] = 0xe2;
      app.writeUInt16BE(appPayload.length + 2, 2);
      appPayload.copy(app, 4);
      const jpegWithAppScanMarker = Buffer.concat([
        jpeg.data.subarray(0, 2),
        app,
        jpeg.data.subarray(2),
      ]);
      const requested: string[] = [];
      const rastermill = createRastermill({
        commandResolver: (command) => {
          requested.push(command);
          return command === imageMagick ? command : null;
        },
      });

      for (const source of [
        embeddedBmp(4, 2, 2, jpegWithAppScanMarker),
        embeddedBmp(5, 2, 2, rgbaImage(2, 2)),
      ]) {
        await expect(rastermill.encode(source, { format: "png" })).resolves.toMatchObject({
          format: "png",
          width: 2,
          height: 2,
        });
      }
      expect(requested).toContain(imageMagick);
    },
  );

  it("rejects embedded BMP payloads that Photon cannot decode before native resolution", async () => {
    const jpeg = await createRastermill({ execution: "internal" }).encode(rgbaImage(2, 2), {
      format: "jpeg",
    });
    const scanOffset = jpeg.data.indexOf(Buffer.from([0xff, 0xda]));
    const scanEnd = scanOffset + 2 + jpeg.data.readUInt16BE(scanOffset + 2);
    const jpegWithoutScanData = jpeg.data.subarray(0, scanEnd);

    for (const source of [
      embeddedBmp(4, 2, 2, jpegWithoutScanData),
      embeddedBmp(5, 2, 2, truecolorPngHeader(2, 2)),
    ]) {
      const commandResolver = vi.fn<() => null>(() => null);
      const rastermill = createRastermill({ commandResolver });
      await expect(rastermill.encode(source, { format: "png" })).rejects.toMatchObject({
        code: "RASTERMILL_UNDECODABLE",
      });
      expect(commandResolver).not.toHaveBeenCalled();
    }
  });

  it("falls back to native decoding for embedded BMP when Photon is unavailable", async () => {
    const jpeg = await createRastermill({ execution: "internal" }).encode(rgbaImage(2, 2), {
      format: "jpeg",
    });
    const sources = [embeddedBmp(4, 2, 2, jpeg.data), embeddedBmp(5, 2, 2, rgbaImage(2, 2))];
    const unavailablePhotonFactories = [
      () => {
        throw new Error("Cannot find package '@silvia-odwyer/photon-node'");
      },
      () => ({ PhotonImage: {} }),
    ];
    await withImageTool("magick", { png: rgbaImage(2, 2) }, async (script, log) => {
      for (const unavailablePhotonFactory of unavailablePhotonFactories) {
        vi.resetModules();
        vi.doMock("@silvia-odwyer/photon-node", unavailablePhotonFactory);
        const { createRastermill: createFreshRastermill } = await import("../src/index.js");
        const rastermill = createFreshRastermill({
          commandResolver: (command) => (command === "magick" ? script : null),
        });
        for (const source of sources) {
          await expect(rastermill.encode(source, { format: "png" })).resolves.toMatchObject({
            format: "png",
            width: 2,
            height: 2,
          });
        }
      }

      expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(4);
    });
  });

  it("keeps embedded BMP preflight inside the process for internal execution", async () => {
    vi.resetModules();
    vi.doMock("@silvia-odwyer/photon-node", () => ({ PhotonImage: {} }));
    const { createRastermill: createFreshRastermill } = await import("../src/index.js");
    const commandResolver = vi.fn<() => string>(() => "magick");
    const rastermill = createFreshRastermill({ execution: "internal", commandResolver });

    await expect(
      rastermill.encode(embeddedBmp(5, 2, 2, rgbaImage(2, 2)), { format: "png" }),
    ).rejects.toThrow("Photon did not expose the required image processor API");
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it("rejects embedded BMP payloads over the pixel budget before native fallback", async () => {
    const commandResolver = vi.fn<() => string>(() => "magick");
    const rastermill = createRastermill({
      limits: { inputPixels: 3 },
      commandResolver,
    });

    await expect(
      rastermill.encode(embeddedBmp(5, 1, 1, rgbaImage(2, 2)), { format: "png" }),
    ).rejects.toMatchObject({ code: "RASTERMILL_INPUT_TOO_LARGE" });
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it.runIf(imageMagick !== null).each([
    { compression: 6 as const, bitCount: 32 as const },
    { compression: 11 as const, bitCount: 32 as const },
    { compression: 12 as const, bitCount: 8 as const },
    { compression: 13 as const, bitCount: 4 as const },
  ])(
    "classifies native compression $compression decoder failures as undecodable",
    async ({ compression, bitCount }) => {
      const requested: string[] = [];
      const rastermill = createRastermill({
        commandResolver: (command) => {
          requested.push(command);
          return command === imageMagick ? command : null;
        },
      });

      await expect(
        rastermill.encode(unsupportedBmp(compression, Buffer.from([0]), bitCount), {
          format: "png",
        }),
      ).rejects.toMatchObject({ code: "RASTERMILL_UNDECODABLE" });
      expect(requested).toContain(imageMagick);
    },
  );

  it("keeps native-owned BMP compression unavailable when no processor exists", async () => {
    const commandResolver = vi.fn<() => null>(() => null);
    const rastermill = createRastermill({ commandResolver });

    await expect(
      rastermill.encode(unsupportedBmp(11, Buffer.from([0]), 32), { format: "png" }),
    ).rejects.toMatchObject({ code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE" });
    expect(commandResolver).toHaveBeenCalled();
  });

  it("probes within the pixel budget and returns null when over budget", async () => {
    const rastermill = createRastermill({ limits: { inputPixels: 100 } });

    await expect(rastermill.probe(rgbaImage(8, 8))).resolves.toMatchObject({
      format: "png",
      width: 8,
      height: 8,
      hasAlpha: true,
    });
    await expect(rastermill.probe(rgbaImage(20, 20))).resolves.toBeNull();
  });

  it("encodes PNG input to JPEG and reports the output dimensions", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(16, 8);

    const jpeg = await rastermill.encode(source, {
      format: "jpeg",
      resize: { maxSide: 4 },
      quality: 82,
    });

    expect(jpeg).toMatchObject({
      format: "jpeg",
      width: 4,
      height: 2,
      bytes: jpeg.data.length,
      base64Bytes: Buffer.byteLength(jpeg.data.toString("base64"), "utf8"),
    });
    expect(readImageMetadataFromHeader(jpeg.data)).toEqual({ width: 4, height: 2 });
  });

  it.each([
    { format: "jpeg", resize: { maxSide: 4 }, quality: 82 },
    { format: "auto", limits: { maxWidth: 4 } },
    { format: "png", resize: { maxSide: 4 }, maxBytes: 1024 },
  ] as const)("snapshots caller input for $format encoding", async (options) => {
    const rastermill = createRastermill();
    const source = rgbaImage(16, 8);
    const replacement = rgbaImage(64, 64);

    const pending = rastermill.encode(source, options);
    replacement.copy(source, 0, 0, Math.min(source.length, replacement.length));
    await expect(pending).resolves.toMatchObject({ width: 4, height: 2 });
  });

  it("resizes PNG input while preserving alpha", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(10, 6, 120);

    const png = await rastermill.encode(source, {
      format: "png",
      resize: { maxSide: 5 },
      compressionLevel: 9,
    });

    expect(png).toMatchObject({ format: "png", width: 5, height: 3 });
    await expect(rastermill.probe(png.data)).resolves.toMatchObject({ hasAlpha: true });
  });

  it("reports alpha channels separately from transparent pixels", async () => {
    const rastermill = createRastermill();

    await expect(rastermill.transparency(rgbaImage(1, 1, 255))).resolves.toEqual({
      hasAlphaChannel: true,
      hasTransparentPixels: false,
    });
    await expect(rastermill.transparency(rgbaImage(1, 1, 64))).resolves.toEqual({
      hasAlphaChannel: true,
      hasTransparentPixels: true,
    });
  });

  it("detects grayscale alpha PNG channels through Photon fallback", async () => {
    const rastermill = createRastermill();

    await expect(rastermill.transparency(grayscaleAlphaPng(2, 2))).resolves.toEqual({
      hasAlphaChannel: true,
      hasTransparentPixels: true,
    });
  });

  it.each([1, 10])("rejects duplicate grayscale-alpha PNG headers of size %i", async (side) => {
    const rastermill = createRastermill({ execution: "internal", limits: { inputPixels: 4 } });
    const source = Buffer.concat([
      grayscaleAlphaPng(1, 1).subarray(0, 33),
      grayscaleAlphaPng(side, side).subarray(8),
    ]);

    await expect(rastermill.encode(source, { format: "png" })).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
    });
    await expect(rastermill.transparency(source)).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
    });
  });

  it.each([
    { label: "truncated deflate stream", data: Buffer.from([0]) },
    { label: "excess scanline data", data: deflateSync(Buffer.alloc(4)) },
  ])("normalizes grayscale-alpha PNG errors for $label", async ({ data }) => {
    const rastermill = createRastermill({ execution: "internal" });
    const source = Buffer.concat([
      grayscaleAlphaPng(1, 1).subarray(0, 33),
      pngChunk("IDAT", data),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);

    await expect(rastermill.encode(source, { format: "png" })).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
      cause: expect.any(Error),
    });
    await expect(rastermill.transparency(source)).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
      cause: expect.any(Error),
    });
  });

  it("detects transparent GIF pixels through Photon", async () => {
    const rastermill = createRastermill();
    const transparentGif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "base64",
    );

    await expect(rastermill.transparency(transparentGif)).resolves.toEqual({
      hasAlphaChannel: true,
      hasTransparentPixels: true,
    });
  });

  it("does not cross into internal processing for external transparency checks", async () => {
    const rastermill = createRastermill({ execution: "external" });

    await expect(rastermill.transparency(lossyWebpHeader(13, 3))).resolves.toEqual({
      hasAlphaChannel: false,
      hasTransparentPixels: false,
    });
    await expect(rastermill.transparency(rgbaImage(1, 1, 64))).rejects.toMatchObject({
      code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE",
      operation: "transparency",
    });
  });

  it("wraps Photon availability failures for transparency checks", async () => {
    vi.resetModules();
    vi.doMock("@silvia-odwyer/photon-node", () => {
      throw new Error("Photon did not expose the required image processor API");
    });
    const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
      await import("../src/index.js");

    await expect(
      createFreshRastermill().transparency(encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4)),
    ).rejects.toMatchObject({
      code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE",
      operation: "transparency",
    });
  });

  it("encodes under a byte budget by searching dimensions and compression", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(64, 64, 255);

    const result = await rastermill.encode(source, {
      format: "png",
      maxBytes: 256,
      search: { maxSide: [16, 8], compressionLevel: [9] },
    });

    expect(result.bytes).toBeLessThanOrEqual(256);
    expect(result.chosen.maxSide).toBeGreaterThan(0);
  });

  it("retries JPEG quality at the same dimensions to fit the byte budget", async () => {
    const rastermill = createRastermill({ execution: "internal" });
    const source = gradientRgbaImage(32, 32);
    const high = await rastermill.encode(source, { format: "jpeg", quality: 80 });
    const low = await rastermill.encode(source, { format: "jpeg", quality: 50 });
    expect(high.bytes).toBeGreaterThan(low.bytes);

    const result = await rastermill.encode(source, {
      format: "jpeg",
      maxBytes: low.bytes,
      search: { maxSide: [32], quality: [80, 50] },
    });

    expect(result.withinBudget).toBe(true);
    expect(result.chosen.quality).toBe(50);
    expect(result.data).toEqual(low.data);
  });

  it("searches output settings against a base64 byte budget", async () => {
    const rastermill = createRastermill();
    const source = gradientRgbaImage(96, 96);

    const result = await rastermill.encode(source, {
      format: "jpeg",
      maxBase64Bytes: 2_000,
      search: { maxSide: [64, 32, 16], quality: [80, 50] },
    });

    expect(result.withinBudget).toBe(true);
    expect(result.base64Bytes).toBeLessThanOrEqual(2_000);
    expect(result.base64Bytes).toBe(Buffer.byteLength(result.data.toString("base64"), "utf8"));
    expect(result.chosen.maxSide).toBeGreaterThan(0);
  });

  it("reports when byte-budget search returns the smallest oversized candidate", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(64, 64, 255);

    const result = await rastermill.encode(source, {
      format: "png",
      maxBytes: 1,
      search: { maxSide: [16, 8], compressionLevel: [9] },
    });

    expect(result.bytes).toBeGreaterThan(1);
    expect(result.withinBudget).toBe(false);
    expect(result.chosen.maxSide).toBe(8);
  });

  it("chooses transparent output first and flattens when needed for a byte budget", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(64, 64, 120);

    const result = await rastermill.encode(source, {
      format: "auto",
      maxBytes: 1,
      search: {
        maxSide: [32, 16],
        quality: [80, 50],
        compressionLevel: [9],
      },
    });

    expect(result.format).toBe("jpeg");
    expect(result.chosen.transparency).toBe("flattened");
    expect(result.chosen.quality).toBeGreaterThan(0);
  });

  it("labels explicit flattening of transparent input", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(16, 16, 120);

    const result = await rastermill.encode(source, {
      format: "auto",
      transparency: "flatten",
      opaque: { format: "jpeg", quality: 80 },
    });

    expect(result.format).toBe("jpeg");
    expect(result.chosen.transparency).toBe("flattened");
  });

  it("preserves transparent output when flattening is disabled", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(64, 64, 120);

    const result = await rastermill.encode(source, {
      format: "auto",
      maxBytes: 1,
      search: { maxSide: [16], compressionLevel: [9] },
      transparency: "preserve",
    });

    expect(result.format).toBe("png");
    expect(result.withinBudget).toBe(false);
    expect(result.chosen.transparency).toBe("preserved");
  });

  it("strips metadata by default by re-encoding matching input bytes", async () => {
    vi.resetModules();
    let photonImported = false;
    vi.doMock("@silvia-odwyer/photon-node", () => {
      photonImported = true;
      class MockPhotonImage {
        static new_from_byteslice = vi.fn<() => MockPhotonImage>(() => new MockPhotonImage());
        free(): void {}
        get_height(): number {
          return 4;
        }
        get_raw_pixels(): Uint8Array {
          return new Uint8Array(4 * 4 * 4);
        }
        get_width(): number {
          return 4;
        }
      }
      return {
        PhotonImage: MockPhotonImage,
        SamplingFilter: {
          Lanczos3: 1,
        },
        crop: vi.fn<(image: MockPhotonImage) => MockPhotonImage>((image) => image),
        resize: vi.fn<(image: MockPhotonImage) => MockPhotonImage>((image) => image),
      };
    });
    const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
      await import("../src/index.js");
    const source = pngWithTextChunk(encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4));

    const result = await createFreshRastermill().encode(source, { format: "png" });

    expect(result).toMatchObject({ format: "png", width: 4, height: 4, metadata: "stripped" });
    expect(result.data.equals(source)).toBe(false);
    expect(photonImported).toBe(true);
  });

  it("reuses matching input bytes only when metadata preservation is requested", async () => {
    vi.resetModules();
    vi.doMock("@silvia-odwyer/photon-node", () => {
      throw new Error("Photon should not be imported for no-op encodes");
    });
    const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
      await import("../src/index.js");
    const source = encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4);

    const result = await createFreshRastermill().encode(source, {
      format: "png",
      metadata: "preserve",
    });

    expect(result).toMatchObject({
      format: "png",
      width: 4,
      height: 4,
      bytes: source.length,
      metadata: "preserved",
    });
    expect(result.data.equals(source)).toBe(true);
  });

  it("flattens opaque RGBA images in auto mode", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(32, 32, 255);

    const result = await rastermill.encode(source, {
      format: "auto",
      opaque: { format: "jpeg", quality: 80 },
      transparent: { format: "png", compressionLevel: 9 },
    });

    expect(result.format).toBe("jpeg");
    expect(result.chosen.transparency).toBe("flattened");
  });

  it("auto transparency inspects known alpha-capable formats", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(16, 16, 120);

    const result = await rastermill.encode(source, {
      format: "auto",
      transparency: "auto",
      opaque: { format: "jpeg", quality: 80 },
      transparent: { format: "png", compressionLevel: 9 },
    });

    expect(result).toMatchObject({
      format: "png",
      mimeType: "image/png",
      chosen: { transparency: "preserved" },
    });
  });

  it("encodes to dimension limits and reports MIME type", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(16, 8), {
      format: "auto",
      limits: { maxWidth: 4, maxHeight: 4, maxPixels: 16 },
      opaque: { format: "jpeg", quality: 80 },
      transparency: "flatten",
    });

    expect(result).toMatchObject({
      format: "jpeg",
      mimeType: "image/jpeg",
      width: 4,
      height: 2,
      resized: true,
      chosen: { transparency: "flattened" },
    });
  });

  it.each([
    { format: "jpeg", tuning: { quality: 71 } },
    { format: "png", tuning: { compressionLevel: 3 } },
  ] as const)(
    "uses only the $format search axis and skips invalid sides",
    async ({ format, tuning }) => {
      const out = await createRastermill({ execution: "internal" }).encode(rgbaImage(8, 4), {
        format,
        maxBytes: 10000,
        search: { maxSide: [0, 6, 4], quality: [71, 55], compressionLevel: [3, 8] },
      });
      expect(out.chosen).toEqual({ format, maxSide: 6, ...tuning });
      expect(out).toMatchObject({ width: 6, height: 3, withinBudget: true });
    },
  );

  it("lets byte-budget search shrink below dimension limits", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(gradientRgbaImage(128, 128), {
      format: "auto",
      limits: { maxWidth: 64, maxHeight: 64 },
      opaque: { format: "jpeg", quality: 90 },
      transparency: "flatten",
      maxBytes: 800,
      search: { maxSide: [64, 32, 16], quality: [90, 60] },
    });

    expect(result.withinBudget).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(800);
    expect(result.chosen.maxSide).toBeLessThan(64);
    expect(result.width).toBeLessThanOrEqual(32);
    expect(result.resized).toBe(true);
  });

  it.each([undefined, 160])(
    "shrinks a small input to its byte budget (maxWidth=%s)",
    async (maxWidth) => {
      const rastermill = createRastermill();
      const result = await rastermill.encode(gradientRgbaImage(200, 100), {
        format: "auto",
        ...(maxWidth === undefined ? {} : { limits: { maxWidth } }),
        opaque: { format: "jpeg" },
        transparency: "flatten",
        maxBytes: 800,
      });

      expect(result.withinBudget).toBe(true);
      expect(result.bytes).toBeLessThanOrEqual(800);
      expect(result.width).toBeLessThan(maxWidth ?? 200);
      expect(result.chosen.maxSide).toBeLessThan(maxWidth ?? 200);
    },
  );

  it("does not treat a width-only resize as the byte-search max side", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(20, 200), {
      format: "jpeg",
      resize: { width: 10 },
      maxBytes: 10_000,
    });

    expect(result.width).toBe(10);
    expect(result.height).toBe(100);
    expect(result.chosen.maxSide).toBe(100);
  });

  it("keeps the resolved resize target as the first budget candidate", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(20, 200), {
      format: "jpeg",
      resize: { width: 1000, height: 100 },
      maxBytes: 10_000,
    });

    expect(result.width).toBe(10);
    expect(result.height).toBe(100);
    expect(result.chosen.maxSide).toBe(100);
  });

  it("preserves explicit upscaling while searching byte-budget candidates", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(10, 10), {
      format: "jpeg",
      resize: { width: 100, height: 100, enlarge: true },
      maxBytes: 700,
      search: { maxSide: [100, 50], quality: [85] },
    });

    expect(result.withinBudget).toBe(true);
    expect(result.width).toBe(50);
    expect(result.height).toBe(50);
  });

  it("tries derived byte-budget search sides from largest to smallest", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(gradientRgbaImage(1500, 100), {
      format: "jpeg",
      resize: { maxSide: 1200 },
      maxBytes: 65_000,
      search: { quality: [85] },
    });

    expect(result.withinBudget).toBe(true);
    expect(result.chosen.maxSide).toBe(900);
  });

  it("keeps maxPixels limits after dimension-limited resizing", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(100, 99), {
      format: "auto",
      limits: { maxPixels: 2475 },
      opaque: { format: "jpeg", quality: 80 },
      transparency: "flatten",
    });

    expect(result.width * result.height).toBeLessThanOrEqual(2475);
    expect(result.resized).toBe(true);
  });

  it("keeps explicit resize smaller than dimension limits", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(200, 100), {
      format: "jpeg",
      resize: { width: 20, height: 20, fit: "cover" },
      limits: { maxWidth: 150 },
    });

    expect(result.width).toBe(20);
    expect(result.height).toBe(20);
    expect(result.resized).toBe(true);
  });

  it("honors flatten policy when no dimension resize is needed", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(8, 8, 120), {
      format: "auto",
      limits: { maxWidth: 16, maxHeight: 16 },
      transparency: "flatten",
    });

    expect(result.format).toBe("jpeg");
    expect(result.chosen.transparency).toBe("flattened");
  });

  it("reports resized false for no-op explicit resize with limits", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(10, 10), {
      format: "auto",
      resize: { maxSide: 100 },
      limits: { maxWidth: 100, maxHeight: 100 },
    });

    expect(result.width).toBe(10);
    expect(result.height).toBe(10);
    expect(result.resized).toBe(false);
  });

  it("keeps explicit upscaling when limits clamp the target", async () => {
    const rastermill = createRastermill();

    const result = await rastermill.encode(rgbaImage(10, 10), {
      format: "jpeg",
      resize: { width: 100, height: 100, enlarge: true },
      limits: { maxWidth: 50, maxHeight: 50 },
    });

    expect(result.width).toBe(50);
    expect(result.height).toBe(50);
    expect(result.resized).toBe(true);
  });

  it("preserves original bytes in auto encode limits when no resize is needed", async () => {
    const rastermill = createRastermill();
    const source = rgbaImage(4, 4, 255);

    const result = await rastermill.encode(source, {
      format: "auto",
      limits: { maxWidth: 8, maxHeight: 8 },
    });

    expect(result).toMatchObject({
      format: "png",
      mimeType: "image/png",
      width: 4,
      height: 4,
      resized: false,
      metadata: "preserved",
    });
    expect(result.data.equals(source)).toBe(true);
  });

  it("does not require Photon transparency inspection before auto encoding external-only formats", async () => {
    const rastermill = createRastermill({
      commandResolver: () => null,
    });

    await expect(
      rastermill.encode(tiffImageFileDirectories([{ width: 4, height: 4 }])),
    ).rejects.toMatchObject({
      code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE",
      operation: "encode",
    });
  });

  it("uses external quality-capable backends for WebP quality", async () => {
    vi.resetModules();
    let photonImported = false;
    vi.doMock("@silvia-odwyer/photon-node", () => {
      photonImported = true;
      throw new Error("Photon should not be imported for quality-controlled WebP");
    });
    await withImageTool(
      "magick",
      { webp: losslessWebpHeader(4, 4, false) },
      async (script, log) => {
        const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
          await import("../src/index.js");
        const rastermill = createFreshRastermill({
          commandResolver: (command) => (command === "magick" ? script : null),
        });

        const result = await rastermill.encode(
          encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4),
          {
            format: "webp",
            quality: 72,
          },
        );

        expect(result).toMatchObject({ format: "webp", width: 4, height: 4 });
        expect(photonImported).toBe(false);
        const args = JSON.parse(await readFile(log, "utf8")) as string[];
        expect(args).toContain("-quality");
        expect(args).toContain("72");
        expect(args).toContain("-strip");
      },
    );
  });

  it("routes resized JPEG and WebP work through ffmpeg when earlier native tools are missing", async () => {
    await withImageTool(
      "ffmpeg",
      {
        jpeg: jpegWithAppMetadata(4, 2),
        webp: losslessWebpHeader(4, 2, false),
      },
      async (script, log) => {
        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (command) => (command === "ffmpeg" ? script : null),
        });

        const jpeg = await rastermill.encode(rgbaImage(8, 4), {
          format: "jpeg",
          resize: { maxSide: 4 },
          quality: 70,
        });
        const webp = await rastermill.encode(rgbaImage(8, 4), {
          format: "webp",
          resize: { maxSide: 4 },
          quality: 60,
        });
        await rastermill.encode(heifLikeImage({ width: 4, height: 2 }), { format: "jpeg" });

        expect(jpeg).toMatchObject({ format: "jpeg", width: 4, height: 2 });
        expect(webp).toMatchObject({ format: "webp", width: 4, height: 2 });
        const invocations = (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(invocations).toHaveLength(3);
        expect(invocations[0]).toContain("-q:v");
        expect(invocations[0]).toContain("-map_metadata");
        expect(invocations[0]).toContain("-nostdin");
        expect(invocations[1]).toContain("-quality");
        expect(invocations[1]).toContain("60");
        expect(invocations[1]).toContain("-nostdin");
        expect(invocations[2]).toContain("-nostdin");
        expect(invocations[2]).not.toContain("-vf");
      },
    );
  });

  it("converts external-only formats to JPEG without a resize request", async () => {
    await withImageTool("magick", { jpeg: jpegWithAppMetadata(9, 7) }, async (script, log) => {
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (command) => (command === "magick" ? script : null),
      });

      const result = await rastermill.encode(heifLikeImage({ width: 9, height: 7 }), {
        format: "jpeg",
        quality: 91,
      });

      expect(result).toMatchObject({ format: "jpeg", width: 9, height: 7 });
      const args = JSON.parse((await readFile(log, "utf8")).trim()) as string[];
      expect(args).toContain("-auto-orient");
      expect(args).toContain("-quality");
      expect(args).toContain("91");
      expect(args).not.toContain("-resize");
    });
  });

  it.runIf(process.platform !== "win32")(
    "uses Windows native JPEG encoding without a resize request",
    async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "rastermill-win-jpeg-"));
      try {
        const log = path.join(tmp, "powershell.json");
        const powershell = await writeHostCommand(tmp, "powershell", [
          "const fs = require('node:fs');",
          "const args = process.argv.slice(2);",
          `fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(args));`,
          `fs.writeFileSync(args[args.indexOf('-File') + 3], Buffer.from(${JSON.stringify(jpegWithAppMetadata(8, 4).toString("base64"))}, 'base64'));`,
        ]);
        await withStubbedPlatform("win32", async () => {
          const rastermill = createRastermill({
            execution: "external",
            commandResolver: (command) => (command === "powershell" ? powershell : null),
          });
          for (const quality of [undefined, 77]) {
            const result = await rastermill.encode(rgbaImage(8, 4), {
              format: "jpeg",
              ...(quality === undefined ? {} : { quality }),
              autoOrient: false,
            });
            expect(result).toMatchObject({
              format: "jpeg",
              width: 8,
              height: 4,
              resized: false,
              metadata: "stripped",
            });
            const args = JSON.parse(await readFile(log, "utf8")) as string[];
            expect(args.slice(-7)).toEqual([
              String(quality ?? 85),
              "jpeg",
              "8",
              "4",
              "8",
              "4",
              "0",
            ]);
          }
        });
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "skips Windows native WebP decoding with and without resize",
    async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "rastermill-win-webp-"));
      try {
        const log = path.join(tmp, "powershell.log");
        const powershell = await writeHostCommand(tmp, "powershell", [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(log)}, 'unexpected GDI+ decode');`,
          "process.exit(1);",
        ]);
        const magick = await writeHostCommand(tmp, "magick", [
          "const fs = require('node:fs');",
          `fs.writeFileSync(process.argv.at(-1), Buffer.from(${JSON.stringify(jpegWithAppMetadata(4, 4).toString("base64"))}, 'base64'));`,
        ]);
        await withStubbedPlatform("win32", async () => {
          const rastermill = createRastermill({
            execution: "external",
            commandResolver: (command) =>
              command === "powershell" ? powershell : command === "magick" ? magick : null,
          });
          for (const resize of [undefined, { maxSide: 4 }]) {
            const result = await rastermill.encode(losslessWebpHeader(4, 4, false), {
              format: "jpeg",
              ...(resize === undefined ? {} : { resize }),
            });
            expect(result).toMatchObject({ format: "jpeg", width: 4, height: 4 });
          }
          expect(existsSync(log)).toBe(false);
        });
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it("skips Windows native HEIC/AVIF resize so later backends can run", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "rastermill-win-heic-resize-"));
    const hostPlatform = process.platform;
    try {
      const powershellLog = path.join(tmp, "powershell.jsonl");
      const magickLog = path.join(tmp, "magick.jsonl");
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      const windowsPowershell = path.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const powershell =
        hostPlatform === "win32"
          ? windowsPowershell
          : await writeHostCommand(tmp, "powershell", [
              "const fs = require('node:fs');",
              `fs.appendFileSync(${JSON.stringify(powershellLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
              'console.error(\'Exception calling "FromFile" with "1" argument(s): "Out of memory."\');',
              "process.exit(1);",
            ]);
      const magick = await writeHostCommand(tmp, "magick", [
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(magickLog)}, JSON.stringify(args) + '\\n');`,
        `const jpeg = ${JSON.stringify(jpegWithAppMetadata(5, 4).toString("base64"))};`,
        "fs.writeFileSync(args.at(-1), Buffer.from(jpeg, 'base64'));",
      ]);
      const heic = heifLikeImage({ width: 10, height: 8 });
      const avif = Buffer.from(heic);
      avif.write("avif", 8, "ascii");

      await withStubbedPlatform("win32", async () => {
        const isolated = createRastermill({
          execution: "external",
          commandResolver: (command) => (command === "powershell" ? powershell : null),
        });
        const isolatedError = await isolated
          .encode(heic, { format: "jpeg", resize: { maxSide: 5 } })
          .then(
            () => {
              throw new Error("expected isolated Windows native HEIC resize to fail");
            },
            (error: unknown) => error,
          );
        const isolatedAvifError = await isolated
          .encode(avif, { format: "jpeg", resize: { maxSide: 5 } })
          .then(
            () => {
              throw new Error("expected isolated Windows native AVIF resize to fail");
            },
            (error: unknown) => error,
          );
        expect(isolatedError).toMatchObject({
          code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE",
        });
        expect(isolatedAvifError).toMatchObject({
          code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE",
        });
        expect(isRastermillUnavailableError(isolatedError)).toBe(true);
        const isolatedDetail = isRastermillUnavailableError(isolatedError)
          ? [isolatedError.message, ...isolatedError.causes.map(String)].join("\n").toLowerCase()
          : "";
        expect(isolatedDetail).toContain("does not convert heic");
        expect(isolatedDetail).not.toContain("out of memory");
        expect(isolatedDetail).not.toContain("parameter is not valid");

        if (hostPlatform === "win32") {
          return;
        }

        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (command) => {
            if (command === "powershell") {
              return powershell;
            }
            if (command === "magick") {
              return magick;
            }
            return null;
          },
        });
        const heicResult = await rastermill.encode(heic, {
          format: "jpeg",
          resize: { maxSide: 5 },
        });
        const avifResult = await rastermill.encode(avif, {
          format: "jpeg",
          resize: { maxSide: 5 },
        });
        expect(heicResult).toMatchObject({ format: "jpeg", width: 5, height: 4 });
        expect(avifResult).toMatchObject({ format: "jpeg", width: 5, height: 4 });
        expect(existsSync(powershellLog)).toBe(false);
        expect((await readFile(magickLog, "utf8")).trim().split("\n")).toHaveLength(2);
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")(
    "falls back to legacy ImageMagick convert when magick is unavailable",
    async () => {
      await withImageTool("convert", { jpeg: jpegWithAppMetadata(7, 5) }, async (script, log) => {
        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (command) => (command === "convert" ? script : null),
        });

        const result = await rastermill.encode(heifLikeImage({ width: 7, height: 5 }), {
          format: "jpeg",
          quality: 77,
        });

        expect(result).toMatchObject({ format: "jpeg", width: 7, height: 5 });
        const args = JSON.parse((await readFile(log, "utf8")).trim()) as string[];
        expect(args[0]).toContain("in.img[0]");
        expect(args).toContain("-quality");
        expect(args).toContain("77");
      });
    },
  );

  it.each([
    ["unrecognized bytes", Buffer.from("not-a-jpeg")],
    ["a PNG", rgbaImage(4, 4)],
  ] as const)("rejects %s emitted by an external JPEG encoder", async (_label, output) => {
    await withImageTool("magick", { jpeg: output }, async (script) => {
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (command) => (command === "magick" ? script : null),
      });

      await expect(
        rastermill.encode(heifLikeImage({ width: 4, height: 4 }), { format: "jpeg" }),
      ).rejects.toMatchObject({
        code: "RASTERMILL_UNDECODABLE",
      });
    });
  });

  it("passes PNG compression to ImageMagick external encoding", async () => {
    await withImageTool("magick", { png: rgbaImage(3, 3) }, async (script, log) => {
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (command) => (command === "magick" ? script : null),
      });

      const result = await rastermill.encode(rgbaImage(6, 6), {
        format: "png",
        resize: { maxSide: 3 },
        compressionLevel: 2,
        autoOrient: false,
      });

      expect(result).toMatchObject({ format: "png", width: 3, height: 3 });
      const args = JSON.parse((await readFile(log, "utf8")).trim()) as string[];
      expect(args).toContain("png:compression-level=2");
      expect(args).not.toContain("-auto-orient");
    });
  });

  it.runIf(process.platform === "darwin")(
    "uses sips geometry for external JPEG cover resize",
    async () => {
      await withImageTool("sips", { jpeg: jpegWithAppMetadata(5, 5) }, async (script, log) => {
        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (command) => (command === "sips" ? script : null),
        });

        const result = await rastermill.encode(rgbaImage(10, 6), {
          format: "jpeg",
          resize: { fit: "cover", width: 5, height: 5 },
        });

        expect(result).toMatchObject({ format: "jpeg", width: 5, height: 5 });
        const args = JSON.parse((await readFile(log, "utf8")).trim()) as string[];
        expect(args).toContain("--cropToHeightWidth");
        expect(args).toContain("--out");
      });
    },
  );

  it.runIf(process.platform === "darwin")(
    "applies EXIF orientation before sips encoding",
    async () => {
      await withImageTool("sips", { jpeg: jpegWithAppMetadata(2, 4) }, async (script, log) => {
        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (command) => (command === "sips" ? script : null),
        });

        const result = await rastermill.encode(jpegWithExifOrientation(4, 2, 6), {
          format: "jpeg",
        });

        expect(result).toMatchObject({ format: "jpeg", width: 2, height: 4 });
        const invocations = (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(invocations[0]).toEqual(expect.arrayContaining(["-r", "90", "--out"]));
        expect(invocations[1]).toEqual(expect.arrayContaining(["-s", "format", "jpeg"]));
        expect(invocations[1]).not.toContain("-z");
      });
    },
  );

  it.runIf(process.platform === "darwin")(
    "applies HEIF irot orientation before sips encoding",
    async () => {
      await withImageTool("sips", { jpeg: jpegWithAppMetadata(2, 4) }, async (script, log) => {
        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (command) => (command === "sips" ? script : null),
        });

        const result = await rastermill.encode(
          heifImageWithTransforms(4, 2, [{ type: "irot", value: 3 }]),
          { format: "jpeg" },
        );

        expect(result).toMatchObject({ format: "jpeg", width: 2, height: 4 });
        expect(readImageProbeFromHeader(result.data)).toMatchObject({ orientation: null });
        const invocations = (await readFile(log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(invocations[0]).toEqual(expect.arrayContaining(["-r", "90", "--out"]));
        expect(invocations[1]).toEqual(expect.arrayContaining(["-s", "format", "jpeg"]));
      });
    },
  );

  it("uses GraphicsMagick argument shape for external PNG encoding", async () => {
    await withImageTool("gm", { png: rgbaImage(2, 2) }, async (script, log) => {
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (command) => (command === "gm" ? script : null),
      });

      const result = await rastermill.encode(rgbaImage(4, 4), {
        format: "png",
        resize: { maxSide: 2 },
      });

      expect(result).toMatchObject({ format: "png", width: 2, height: 2 });
      const args = JSON.parse((await readFile(log, "utf8")).trim()) as string[];
      expect(args[0]).toBe("convert");
      expect(args).toContain("-strip");
      expect(args).not.toContain("-define");
    });
  });

  it("propagates a resolver error with a circular cause", async () => {
    const failure = new Error("resolver failed");
    // Fail a repeated visit instead of hanging the test on a regression.
    let visited = false;
    Object.defineProperty(failure, "cause", {
      get() {
        if (visited) throw new Error("revisited circular cause");
        visited = true;
        return failure;
      },
    });
    const client = createRastermill({
      execution: "external",
      commandResolver: () => {
        throw failure;
      },
    });
    await expect(client.encode(rgbaImage(2, 2), { format: "png" })).rejects.toBe(failure);
  });

  it("searches quality when encoding WebP within a byte budget", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "rastermill-webp-budget-"));
    try {
      const script = await writeHostCommand(tmp, "magick", [
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        "const quality = Number(args[args.indexOf('-quality') + 1]);",
        `const header = Buffer.from(${JSON.stringify(losslessWebpHeader(4, 4, false).toString("base64"))}, 'base64');`,
        "const padding = Buffer.alloc(quality > 60 ? 500 : 20);",
        "fs.writeFileSync(process.argv.at(-1), Buffer.concat([header, padding]));",
      ]);
      const rastermill = createRastermill({
        commandResolver: (command) => (command === "magick" ? script : null),
      });

      const result = await rastermill.encode(rgbaImage(4, 4), {
        format: "webp",
        maxBytes: 200,
        search: { maxSide: [4], quality: [85, 50] },
      });

      expect(result.withinBudget).toBe(true);
      expect(result.chosen.quality).toBe(50);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it.each(["internal", "auto"] as const)(
    "searches WebP dimensions without requiring native quality control in %s mode",
    async (execution) => {
      const commandResolver = vi.fn<() => null>(() => null);
      const rastermill = createRastermill({ execution, commandResolver });
      const pixels = new Uint8Array(128 * 64 * 4);
      let seed = 42;
      for (let index = 0; index < pixels.length; index += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels[index] = index % 4 === 3 ? 255 : seed >>> 24;
      }
      const source = encodePngRgba(pixels, 128, 64);
      const smaller = await rastermill.encode(source, {
        format: "webp",
        resize: { maxSide: 8 },
      });

      const result = await rastermill.encode(source, {
        format: "webp",
        maxBytes: smaller.bytes,
        search: { maxSide: [128, 8] },
      });

      expect(result).toMatchObject({ format: "webp", width: 8, height: 4, withinBudget: true });
      expect(result.chosen).not.toHaveProperty("quality");
      expect(commandResolver).not.toHaveBeenCalled();
    },
  );

  it.each([
    { format: "png" },
    { format: "auto" },
    { format: "auto", limits: { maxWidth: 16 } },
    { format: "png", metadata: "preserve" },
    { format: "png", maxBytes: 1 },
    { format: "png", maxBase64Bytes: 4 },
  ] as const)("rejects pre-aborted encoding with %j", async (options) => {
    const reason = new Error("Encoding cancelled");
    const commandResolver = vi.fn<() => null>(() => null);
    for (const execution of ["internal", "external"] as const) {
      const rastermill = createRastermill({ execution, commandResolver });
      await expect(
        rastermill.encode(rgbaImage(4, 4), { ...options, signal: AbortSignal.abort(reason) }),
      ).rejects.toBe(reason);
    }
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it("rejects cancellation during budget search instead of returning an earlier candidate", async () => {
    await withImageTool("magick", { png: rgbaImage(4, 4) }, async (script, log) => {
      const controller = new AbortController();
      const reason = new Error("Encoding cancelled");
      let attempts = 0;
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (command) => {
          if (command !== "magick") return null;
          attempts += 1;
          if (attempts === 2) controller.abort(reason);
          return script;
        },
      });

      await expect(
        rastermill.encode(rgbaImage(4, 4), {
          format: "png",
          maxBytes: 1,
          search: { maxSide: [4, 2, 1], compressionLevel: [9] },
          signal: controller.signal,
        }),
      ).rejects.toBe(reason);
      expect(attempts).toBe(2);
      expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(1);
    });
  });

  it("rethrows the first byte-budget encode error when no candidate succeeds", async () => {
    const rastermill = createRastermill({
      execution: "external",
      commandResolver: () => null,
    });

    await expect(
      rastermill.encode(rgbaImage(4, 4), {
        format: "png",
        maxBytes: 100,
        search: { maxSide: [4], compressionLevel: [9] },
      }),
    ).rejects.toBeInstanceOf(RastermillUnavailableError);
  });

  it("strips JPEG metadata emitted by native backends", async () => {
    await withImageTool("magick", { jpeg: jpegWithAppMetadata(4, 4) }, async (script) => {
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (command) => (command === "magick" ? script : null),
      });

      const result = await rastermill.encode(rgbaImage(4, 4), { format: "jpeg" });

      expect(result).toMatchObject({ format: "jpeg", width: 4, height: 4, metadata: "stripped" });
      expect(result.data.includes(Buffer.from("Exif\0\0", "binary"))).toBe(false);
    });
  });

  it("frees Photon images when decoded dimensions exceed the pixel budget", async () => {
    vi.resetModules();
    const free = vi.fn<() => void>();
    vi.doMock("@silvia-odwyer/photon-node", () => {
      class MockPhotonImage {
        static new_from_byteslice = vi.fn<() => MockPhotonImage>(() => new MockPhotonImage());
        free(): void {
          free();
        }
        get_height(): number {
          return 1000;
        }
        get_raw_pixels(): Uint8Array {
          return new Uint8Array(4);
        }
        get_width(): number {
          return 1000;
        }
      }
      return {
        PhotonImage: MockPhotonImage,
        SamplingFilter: {
          Lanczos3: 1,
        },
        crop: vi.fn<(image: MockPhotonImage) => MockPhotonImage>((image) => image),
        resize: vi.fn<(image: MockPhotonImage) => MockPhotonImage>((image) => image),
      };
    });
    const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
      await import("../src/index.js");
    const rastermill = createFreshRastermill({ limits: { inputPixels: 100 } });
    const source = encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4);

    await expect(rastermill.encode(source, { format: "jpeg" })).rejects.toMatchObject({
      code: "RASTERMILL_INPUT_TOO_LARGE",
    });
    expect(free).toHaveBeenCalled();
  });

  it("rejects images over the configured pixel budget before decoding", async () => {
    const rastermill = createRastermill({ limits: { inputPixels: 100 } });
    const source = rgbaImage(20, 20);

    await expect(
      rastermill.encode(source, { format: "jpeg", resize: { maxSide: 8 } }),
    ).rejects.toMatchObject({
      code: "RASTERMILL_INPUT_TOO_LARGE",
    });
  });

  it("rejects oversized ISO BMFF inputs before native tools run", async () => {
    const requested: string[] = [];
    const rastermill = createRastermill({
      limits: { inputPixels: 100 },
      commandResolver: (command) => {
        requested.push(command);
        return command;
      },
    });
    const source = heifLikeImage({ width: 8, height: 8 }, { width: 20, height: 20 });

    await expect(rastermill.probe(source)).resolves.toBeNull();
    await expect(
      rastermill.encode(source, { format: "jpeg", resize: { maxSide: 8 } }),
    ).rejects.toMatchObject({
      code: "RASTERMILL_INPUT_TOO_LARGE",
    });
    expect(requested).toEqual([]);
  });

  it("rejects unknown input before native tools run", async () => {
    const requested: string[] = [];
    const rastermill = createRastermill({
      commandResolver: (command) => {
        requested.push(command);
        return command;
      },
    });

    await expect(
      rastermill.encode(Buffer.from("not-an-image"), { format: "jpeg" }),
    ).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
    });
    expect(requested).toEqual([]);
  });

  it("rejects resize targets over the configured output pixel budget", async () => {
    const rastermill = createRastermill({ limits: { outputPixels: 100 } });
    const source = rgbaImage(1, 1);

    await expect(
      rastermill.encode(source, { format: "jpeg", resize: { maxSide: 100_000, enlarge: true } }),
    ).rejects.toMatchObject({ code: "RASTERMILL_OUTPUT_TOO_LARGE" });
  });

  it.each([
    { format: "gif" as never },
    { opaque: { format: "bmp" as never }, transparency: "flatten" as const },
  ])("rejects unsupported output formats before resolving tools: %j", async (options) => {
    const commandResolver = vi.fn<() => null>(() => null);
    const client = createRastermill({ execution: "external", commandResolver });
    await expect(client.encode(rgbaImage(2, 2), options)).rejects.toMatchObject({
      code: "RASTERMILL_BAD_OPTION",
    });
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it.each(["", "  ", "\t"])("rejects blank execution and temp settings %j", async (blank) => {
    for (const settings of [
      { execution: blank as never },
      { temp: { rootDir: blank } },
      { temp: { prefix: blank } },
    ]) {
      expect(() => createRastermill(settings)).toThrow(
        expect.objectContaining({ code: "RASTERMILL_BAD_OPTION" }),
      );
    }
    const client = createRastermill({
      execution: "external",
      temp: { prefix: () => blank },
      commandResolver: () => process.execPath,
    });
    await expect(client.encode(rgbaImage(2, 2), { format: "png" })).rejects.toMatchObject({
      code: "RASTERMILL_BAD_OPTION",
    });
  });

  it.each(["", "  ", "\t"])(
    "rejects blank encode policies %j before selecting a codec",
    async (blank) => {
      const commandResolver = vi.fn<() => null>(() => null);
      const client = createRastermill({ execution: "external", commandResolver });
      for (const settings of [
        { format: blank },
        { format: "webp", quality: blank },
        { format: "png", compressionLevel: blank },
        { format: "png", maxBytes: 1000, search: { compressionLevel: [blank] } },
        { format: "jpeg", maxBytes: 1000, search: { quality: [blank] } },
        { transparent: { format: "png", compressionLevel: blank } },
        { opaque: { format: "jpeg", quality: blank } },
        { transparent: { format: blank }, limits: { maxWidth: 5 } },
        { opaque: { format: blank }, limits: { maxWidth: 5 } },
        { resize: { fit: blank, width: 2 } },
        { metadata: blank, limits: { maxWidth: 5 } },
        { transparency: blank, limits: { maxWidth: 5 } },
      ]) {
        await expect(client.encode(rgbaImage(4, 2), settings as never)).rejects.toMatchObject({
          code: "RASTERMILL_BAD_OPTION",
        });
      }
      expect(commandResolver).not.toHaveBeenCalled();
    },
  );

  it("rejects empty search lists instead of searching defaults", async () => {
    for (const search of [{ quality: [] }, { compressionLevel: [] }, { maxSide: [] }]) {
      await expect(
        defaultEncode(rgbaImage(4, 2), {
          format: "compressionLevel" in search ? "png" : "jpeg",
          maxBytes: 1000,
          search,
        }),
      ).rejects.toMatchObject({ code: "RASTERMILL_BAD_OPTION" });
    }
  });

  it("keeps omitted defaults and explicit execution aliases", async () => {
    for (const execution of [undefined, "auto", " in-process ", "INTERNAL"]) {
      const processor = createRastermill(
        execution === undefined ? {} : { execution: execution as never },
      );
      expect(await processor.probe(rgbaImage(3, 2))).toMatchObject({ width: 3, height: 2 });
      expect(await processor.encode(rgbaImage(3, 2))).toMatchObject({ format: "jpeg" });
    }
  });

  it("uses typed errors for invalid options", async () => {
    const rastermill = createRastermill();

    expect(isRastermillError(new RastermillError("RASTERMILL_BAD_OPTION", "bad"))).toBe(true);
    expect(isRastermillUnavailableError(new Error("plain"))).toBe(false);
    expect(() => createRastermill({ temp: { rootDir: "  " } })).toThrow(/rootDir/);
    expect(() => createRastermill({ temp: { prefix: "" } })).toThrow(/prefix/);
    expect(() => createRastermill({ temp: { prefix: "nested/path" } })).toThrow(/prefix/);
    const badResize = rastermill.encode(rgbaImage(8, 8), { format: "png", resize: { maxSide: 0 } });
    await expect(badResize).rejects.toBeInstanceOf(RastermillError);
    await expect(badResize).rejects.toMatchObject({ code: "RASTERMILL_BAD_OPTION" });
    await expect(
      rastermill.encode(rgbaImage(8, 8), { format: "png", resize: { maxSide: 0 } }),
    ).rejects.toMatchObject({ code: "RASTERMILL_BAD_OPTION" });
    await expect(
      rastermill.encode(rgbaImage(8, 8), {
        format: "jpeg",
        maxBytes: 100,
        search: { maxSide: [0] },
      }),
    ).rejects.toMatchObject({ code: "RASTERMILL_BAD_OPTION" });
    expect(() => createRastermill({ execution: "sideways" as never })).toThrow(/execution/);
  });

  it.each([
    { resize: { width: -1 } },
    { resize: { height: 0 } },
    { resize: { fit: "cover" as const, width: 4 } },
    { resize: { fit: "fill" as const, height: 4 } },
    { resize: { fit: "fill" as const, maxSide: 4 } },
    { limits: {} },
    { limits: { maxWidth: 0 } },
    { limits: { maxHeight: Number.POSITIVE_INFINITY } },
    { limits: { maxPixels: 1.5 } },
    { maxBytes: 0 },
    { maxBase64Bytes: -1 },
  ])("rejects invalid encode dimensions and budgets: %j", async (options) => {
    const commandResolver = vi.fn<() => null>(() => null);
    const rastermill = createRastermill({ execution: "external", commandResolver });
    await expect(
      rastermill.encode(rgbaImage(8, 8), { format: "png", ...options }),
    ).rejects.toMatchObject({ code: "RASTERMILL_BAD_OPTION" });
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it.each(["custom-img-", ".", ".."])(
    "passes exact fill dimensions inside the temp root with prefix %j",
    async (prefix) => {
      await withImageTool("magick", { jpeg: jpegWithAppMetadata(4, 4) }, async (script, log) => {
        const tempRoot = path.join(path.dirname(script), "parent", "secure-root");
        await mkdir(tempRoot, { recursive: true });
        const rastermill = createRastermill({
          execution: "external",
          temp: { rootDir: tempRoot, prefix: prefix === ".." ? () => prefix : prefix },
          commandResolver: (command) => (command === "magick" ? script : null),
        });

        const result = await rastermill.encode(rgbaImage(8, 4), {
          format: "jpeg",
          resize: { fit: "fill", width: 4, height: 4 },
        });

        expect(result).toMatchObject({ width: 4, height: 4 });
        const args = JSON.parse(await readFile(log, "utf8")) as string[];
        expect(args).toContain("4x4!");
        const inputArg = args.find((arg) => arg.endsWith("in.img[0]"));
        expect(inputArg).toBeDefined();
        const inputPath = inputArg?.slice(0, -"[0]".length) ?? "";
        expect(path.dirname(path.dirname(inputPath))).toBe(tempRoot);
        expect(path.basename(path.dirname(inputPath)).startsWith(prefix)).toBe(true);
      });
    },
  );

  it("center-crops the middle columns for an internal cover resize", async () => {
    const rastermill = createRastermill({ execution: "internal" });
    const colors = [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
    ];
    const input = encodePngRgba(Uint8Array.from([...colors, ...colors].flat()), 4, 2);
    const output = await rastermill.encode(input, {
      format: "png",
      resize: { fit: "cover", width: 2, height: 2 },
    });

    const { PhotonImage } = await import("@silvia-odwyer/photon-node");
    const decoded = PhotonImage.new_from_byteslice(output.data);
    try {
      expect([decoded.get_width(), decoded.get_height()]).toEqual([2, 2]);
      expect([...decoded.get_raw_pixels()]).toEqual(Array(4).fill([0, 255, 0, 255]).flat());
    } finally {
      decoded.free();
    }
  });

  it.each([
    { resize: { height: 4 }, width: 2, height: 4 },
    { resize: { fit: "cover", width: 4, height: 4 }, width: 4, height: 4 },
    { resize: { fit: "fill", width: 12, height: 6 }, width: 8, height: 16 },
    { resize: { fit: "fill", width: 12, height: 6, enlarge: true }, width: 12, height: 6 },
  ] as const)("resizes portrait images with %j", async ({ resize, width, height }) => {
    const rastermill = createRastermill({ execution: "internal" });
    const output = await rastermill.encode(rgbaImage(8, 16, 128), {
      format: "png",
      resize,
    });
    expect(output).toMatchObject({ format: "png", width, height });
    expect(await rastermill.probe(output.data)).toMatchObject({ width, height });
    expect(await rastermill.transparency(output.data)).toEqual({
      hasAlphaChannel: true,
      hasTransparentPixels: true,
    });
  });

  it("encodes WebP output", async () => {
    const rastermill = createRastermill();

    const webp = await rastermill.encode(rgbaImage(12, 6), {
      format: "webp",
      resize: { maxSide: 6 },
    });

    expect(webp).toMatchObject({ format: "webp", width: 6, height: 3 });
    expect(readImageProbeFromHeader(webp.data)).toMatchObject({ format: "webp" });
  });

  it.runIf(process.platform === "darwin" && existsSync("/usr/bin/sips"))(
    "encodes through native tools when execution is external",
    async () => {
      const rastermill = createRastermill({ execution: "external" });

      const jpeg = await rastermill.encode(rgbaImage(16, 8), {
        format: "jpeg",
        resize: { maxSide: 4 },
      });

      expect(jpeg).toMatchObject({ format: "jpeg", width: 4, height: 2 });
    },
  );

  it.each(["II", "MM"] as const)("reads TIFF orientation with %s byte order", (byteOrder) => {
    for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8, 0, 9, undefined]) {
      expect(
        readImageProbeFromHeader(
          tiffImageFileDirectories([{ width: 40, height: 20 }], {
            byteOrder,
            ...(orientation === undefined ? {} : { orientation }),
          }),
        ),
      ).toMatchObject({
        format: "tiff",
        width: 40,
        height: 20,
        orientation: orientation && orientation <= 8 ? orientation : null,
      });
    }
  });

  it("pairs TIFF orientation with the page that supplies the dimensions", () => {
    const source = tiffImageFileDirectories(
      [
        { width: 40, height: 20 },
        { width: 400, height: 100 },
      ],
      { pageOrientations: [6, 1] },
    );

    expect(readImageMetadataFromHeader(source)).toEqual({ width: 400, height: 100 });
    expect(readImageProbeFromHeader(source)).toMatchObject({
      format: "tiff",
      width: 400,
      height: 100,
      orientation: 1,
    });
  });

  it.runIf(imageMagick !== null)(
    "encodes a linked TIFF from the first page instead of the largest page",
    async () => {
      const command = imageMagick;
      if (!command) {
        return;
      }
      const directory = await mkdtemp(path.join(os.tmpdir(), "rastermill-tiff-pages-"));
      try {
        const first = path.join(directory, "first.tif");
        const second = path.join(directory, "second.tif");
        const sourcePath = path.join(directory, "linked.tif");
        await execFileAsync(command, ["-size", "40x20", "xc:red", "-orient", "right-top", first]);
        await execFileAsync(command, [
          "-size",
          "400x100",
          "xc:blue",
          "-orient",
          "top-left",
          second,
        ]);
        await execFileAsync(command, [first, second, sourcePath]);
        const source = await readFile(sourcePath);
        expect(readImageProbeFromHeader(source)).toMatchObject({
          width: 400,
          height: 100,
          orientation: 1,
        });
        const rastermill = createRastermill({
          execution: "external",
          commandResolver: (name) => (name === imageMagick ? command : null),
        });
        const encoded = await rastermill.encode(source, { format: "png" });
        expect(encoded).toMatchObject({ format: "png", width: 20, height: 40 });
        expect(readImageMetadataFromHeader(encoded.data)).toEqual({ width: 20, height: 40 });
        await expect(
          rastermill.encode(source, { format: "png", autoOrient: false }),
        ).resolves.toMatchObject({ width: 40, height: 20 });
        await expect(
          rastermill.encode(source, { format: "png", limits: { maxHeight: 20 } }),
        ).resolves.toMatchObject({ width: 10, height: 20 });
        await expect(
          createRastermill({
            execution: "external",
            limits: { inputPixels: 1000 },
            commandResolver: () => {
              throw new Error("Decoder must not run before the pixel-budget check");
            },
          }).encode(source, { format: "png" }),
        ).rejects.toMatchObject({ code: "RASTERMILL_INPUT_TOO_LARGE" });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.runIf(imageMagick !== null && ffmpeg !== null).each([
    { orientation: "top-left", width: 80, height: 40, topLeft: [255, 0, 0] },
    { orientation: "top-right", width: 80, height: 40, topLeft: [0, 255, 0] },
    { orientation: "bottom-right", width: 80, height: 40, topLeft: [255, 255, 255] },
    { orientation: "bottom-left", width: 80, height: 40, topLeft: [0, 0, 255] },
    { orientation: "left-top", width: 40, height: 80, topLeft: [255, 0, 0] },
    { orientation: "right-top", width: 40, height: 80, topLeft: [0, 0, 255] },
    { orientation: "right-bottom", width: 40, height: 80, topLeft: [255, 255, 255] },
    { orientation: "left-bottom", width: 40, height: 80, topLeft: [0, 255, 0] },
  ])("orients TIFF pixels through FFmpeg for $orientation", async (expected) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "rastermill-tiff-ffmpeg-"));
    try {
      const sourcePath = path.join(directory, "source.tif");
      await execFileAsync(imageMagick!, [
        "-size",
        "80x40",
        "xc:red",
        "-fill",
        "lime",
        "-draw",
        "rectangle 40,0 79,19",
        "-fill",
        "blue",
        "-draw",
        "rectangle 0,20 39,39",
        "-fill",
        "white",
        "-draw",
        "rectangle 40,20 79,39",
        "-orient",
        expected.orientation,
        sourcePath,
      ]);
      const source = await readFile(sourcePath);
      const rastermill = createRastermill({
        execution: "external",
        commandResolver: (name) => (name === "ffmpeg" ? ffmpeg : null),
      });
      const { PhotonImage } = await import("@silvia-odwyer/photon-node");
      for (const format of ["jpeg", "webp"] as const) {
        const output = await rastermill.encode(source, { format, quality: 95 });
        expect(output).toMatchObject({ width: expected.width, height: expected.height });
        const decoded = PhotonImage.new_from_byteslice(output.data);
        try {
          const pixels = decoded.get_raw_pixels();
          const offset = (5 * expected.width + 5) * 4;
          for (let channel = 0; channel < 3; channel += 1) {
            expect(Math.abs(pixels[offset + channel]! - expected.topLeft[channel]!)).toBeLessThan(
              40,
            );
          }
        } finally {
          decoded.free();
        }
        await expect(
          rastermill.encode(source, { format, autoOrient: false }),
        ).resolves.toMatchObject({ width: 80, height: 40 });
        await expect(
          rastermill.encode(source, { format, limits: { maxWidth: 20 } }),
        ).resolves.toMatchObject({
          width: 20,
          height: expected.width === 80 ? 10 : 40,
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses the largest linked TIFF page for metadata and pixel limits", async () => {
    const rastermill = createRastermill({ limits: { inputPixels: 25_000_000 } });
    const source = tiffImageFileDirectories([
      { width: 8, height: 8 },
      { width: 8000, height: 4000 },
    ]);

    expect(readImageMetadataFromHeader(source)).toEqual({ width: 8000, height: 4000 });
    await expect(
      rastermill.encode(source, { format: "jpeg", resize: { maxSide: 8 } }),
    ).rejects.toThrow("pixel input limit");
  });

  it("rejects TIFF SubIFD structures instead of guessing their pixel budget", () => {
    const source = tiffImageFileDirectories([{ width: 8, height: 8 }], { subIfd: true });

    expect(readImageMetadataFromHeader(source)).toBeNull();
  });

  it.each([
    { byteOrder: "II", dimensionType: 3 },
    { byteOrder: "II", dimensionType: 4 },
    { byteOrder: "MM", dimensionType: 3 },
    { byteOrder: "MM", dimensionType: 4 },
  ] as const)("reads linked TIFF pages with $byteOrder and type $dimensionType", (options) => {
    const source = tiffImageFileDirectories(
      [
        { width: 8, height: 8 },
        { width: 16, height: 12 },
        { width: 4, height: 4 },
      ],
      options,
    );
    expect(readImageProbeFromHeader(source)).toMatchObject({
      format: "tiff",
      width: 16,
      height: 12,
    });
  });

  it.each([
    { label: "cyclic IFD chain", offset: 34, bytes: [8, 0, 0, 0] },
    { label: "IFD outside the file", offset: 4, bytes: [255, 0, 0, 0] },
    { label: "truncated IFD table", offset: 8, bytes: [3, 0] },
    { label: "missing width tag", offset: 10, bytes: [14, 1] },
    { label: "missing height tag", offset: 22, bytes: [0, 1] },
    { label: "unsupported dimension type", offset: 12, bytes: [5, 0] },
    { label: "non-scalar dimension", offset: 14, bytes: [2, 0, 0, 0] },
    { label: "zero width", offset: 18, bytes: [0, 0, 0, 0] },
  ])("rejects TIFF with $label before native decoding", async ({ offset, bytes }) => {
    const source = tiffImageFileDirectories([{ width: 8, height: 8 }]);
    Buffer.from(bytes).copy(source, offset);
    const commandResolver = vi.fn<() => null>(() => null);
    const rastermill = createRastermill({ execution: "external", commandResolver });
    expect(readImageProbeFromHeader(source)).toBeNull();
    await expect(rastermill.encode(source, { format: "jpeg" })).rejects.toMatchObject({
      code: "RASTERMILL_UNDECODABLE",
    });
    expect(commandResolver).not.toHaveBeenCalled();
  });

  it("reports unavailable external processing with structured errors", async () => {
    const rastermill = createRastermill({
      execution: "external",
      commandResolver: () => null,
    });
    const source = rgbaImage(4, 4);

    await expect(
      rastermill.encode(source, { format: "png", resize: { maxSide: 2 } }),
    ).rejects.toBeInstanceOf(RastermillUnavailableError);
  });

  it("keeps execution=internal inside the process boundary", async () => {
    const requested: string[] = [];
    const rastermill = createRastermill({
      execution: "internal",
      commandResolver: (command) => {
        requested.push(command);
        return command;
      },
    });

    await expect(
      rastermill.encode(tiffImageFileDirectories([{ width: 4, height: 4 }]), {
        format: "jpeg",
        resize: { maxSide: 4 },
      }),
    ).rejects.toBeInstanceOf(RastermillUnavailableError);
    expect(requested).toEqual([]);
  });

  it("keeps execution=external from importing Photon", async () => {
    vi.resetModules();
    let photonImported = false;
    vi.doMock("@silvia-odwyer/photon-node", () => {
      photonImported = true;
      throw new Error("Photon should not be imported for external execution");
    });
    const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
      await import("../src/index.js");
    const rastermill = createFreshRastermill({
      execution: "external",
      commandResolver: () => null,
    });

    await expect(
      rastermill.encode(encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4), {
        format: "jpeg",
        resize: { maxSide: 2 },
      }),
    ).rejects.toMatchObject({ code: "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE" });
    expect(photonImported).toBe(false);
  });

  it("resolves native fallback commands through the injected resolver", async () => {
    const requested: string[] = [];
    const rastermill = createRastermill({
      execution: "external",
      commandResolver: (command) => {
        requested.push(command);
        return null;
      },
    });

    await expect(
      rastermill.encode(rgbaImage(4, 4), { format: "jpeg", resize: { maxSide: 4 } }),
    ).rejects.toBeInstanceOf(RastermillUnavailableError);
    expect(requested).toEqual(
      process.platform === "darwin"
        ? ["sips", "magick", "convert", "gm", "ffmpeg"]
        : process.platform === "win32"
          ? ["powershell", "magick", "gm", "ffmpeg"]
          : ["magick", "convert", "gm", "ffmpeg"],
    );
  });

  it
    .runIf(process.platform === "darwin" && existsSync("/usr/bin/sips") && imageMagick !== null)
    .each(["auto", "external"] as const)(
    "continues from real sips to ImageMagick for %s JPEG output",
    async (execution) => {
      if (!imageMagick) throw new Error("ImageMagick test gate was bypassed");
      const requested: string[] = [];
      const rastermill = createRastermill({
        execution,
        commandResolver: (command) => {
          requested.push(command);
          if (command === "sips") return "/usr/bin/sips";
          return command === imageMagick ? command : null;
        },
      });

      await expect(
        rastermill.encode(unsupportedBmp(11, Buffer.from([0]), 32), { format: "jpeg" }),
      ).rejects.toMatchObject({ code: "RASTERMILL_UNDECODABLE" });
      expect(requested.slice(0, 2)).toEqual(["sips", imageMagick]);
    },
  );

  it.each(["resize", "crop"] as const)(
    "frees Photon images after a %s error without falling back",
    async (failure) => {
      vi.resetModules();
      const frees: ReturnType<typeof vi.fn>[] = [];
      vi.doMock("@silvia-odwyer/photon-node", () => {
        class MockPhotonImage {
          static new_from_byteslice = vi.fn<() => MockPhotonImage>(() => new MockPhotonImage());
          free = vi.fn<() => void>();
          constructor(private readonly side = 4) {
            frees.push(this.free);
          }
          get_height(): number {
            return this.side;
          }
          get_width(): number {
            return this.side;
          }
        }
        return {
          PhotonImage: MockPhotonImage,
          SamplingFilter: {
            Lanczos3: 1,
          },
          crop: vi.fn<() => never>(() => {
            throw new Error("corrupt image payload");
          }),
          resize: vi.fn<() => MockPhotonImage>(() => {
            if (failure === "resize") throw new Error("corrupt image payload");
            return new MockPhotonImage(2);
          }),
        };
      });

      const { createRastermill: createFreshRastermill, encodePngRgba: encodeFreshPngRgba } =
        await import("../src/index.js");
      const requested: string[] = [];
      const rastermill = createFreshRastermill({
        commandResolver: (command) => {
          requested.push(command);
          return command;
        },
      });

      await expect(
        rastermill.encode(encodeFreshPngRgba(new Uint8Array(4 * 4 * 4), 4, 4), {
          format: "jpeg",
          resize: { maxSide: 2, fit: "cover" },
          quality: 80,
        }),
      ).rejects.toThrow(/corrupt image payload/);
      expect(requested).toEqual([]);
      expect(frees).toHaveLength(failure === "resize" ? 1 : 2);
      for (const free of frees) expect(free).toHaveBeenCalledTimes(1);
    },
  );
});

describe("Photon WebAssembly traps", () => {
  it("keeps decoding valid images after many malformed inputs panic Photon", async () => {
    const rastermill = createRastermill({ execution: "internal" });
    const good = encodePngRgba(new Uint8Array(4 * 4 * 4).fill(200), 4, 4);
    const bad = Buffer.from(
      "47494638396101cc0100800000000000ffffff0cf90401000000002c00000000010001000002014400",
      "hex",
    );
    const panicLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let index = 0; index < 6000; index += 1) {
        await expect(rastermill.encode(bad, { format: "png" })).rejects.toMatchObject({
          code: "RASTERMILL_UNDECODABLE",
        });
      }
    } finally {
      panicLog.mockRestore();
    }
    await expect(rastermill.encode(good, { format: "png" })).resolves.toMatchObject({
      format: "png",
      width: 4,
      height: 4,
    });
    await expect(rastermill.transparency(good)).resolves.toMatchObject({
      hasAlphaChannel: true,
      hasTransparentPixels: true,
    });
    await expect(createRastermill().encode(good, { format: "png" })).resolves.toMatchObject({
      format: "png",
      width: 4,
      height: 4,
    });
  }, 120_000);
});
