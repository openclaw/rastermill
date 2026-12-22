import { execFile } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";

const execFileAsync = promisify(execFile);

type PhotonModule = typeof import("@silvia-odwyer/photon-node");
type PhotonImage = InstanceType<PhotonModule["PhotonImage"]>;

/** Image bytes accepted by Rastermill. File paths and streams are intentionally not part of the public API yet. */
export type ImageInput = Buffer | Uint8Array | ArrayBuffer;

/** Pixel dimensions read from an image header or encoded output. */
export type ImageMetadata = {
  width: number;
  height: number;
};

/** Input formats Rastermill can identify from headers. Decode support depends on execution mode and available codecs. */
export type ImageFormat = "png" | "gif" | "webp" | "bmp" | "tiff" | "heif" | "avif" | "jpeg";

/** Output formats Rastermill can encode. WebP quality requires an external backend because Photon exposes fixed-quality WebP only. */
export type EncodedImageFormat = "jpeg" | "png" | "webp";

/** Header-only probe result. `hasAlpha` is a cheap hint and may be null when the container does not expose it. */
export type ImageProbe = ImageMetadata & {
  format: ImageFormat;
  hasAlpha: boolean | null;
  orientation: number | null;
  bytes: number;
};

/** Full alpha inspection result. This decodes pixels for formats whose header cannot prove transparency. */
export type ImageTransparency = {
  hasAlphaChannel: boolean;
  hasTransparentPixels: boolean;
};

type ImageBackend =
  | "photon"
  | "sips"
  | "windows-native"
  | "imagemagick"
  | "graphicsmagick"
  | "ffmpeg";

/** Controls whether Rastermill may load Photon in-process, spawn native tools, or use both. */
export type ImageExecutionMode = "auto" | "internal" | "external";

/** Resolves native command names. Return null to mark a tool unavailable. */
export type ImageCommandResolver = (command: string) => string | null | Promise<string | null>;

/** Produces temporary directory prefixes for native-tool workspaces. */
export type TempPrefixResolver = () => string;

/** Rastermill instance configuration. Pixel limits are enforced before decode or native-tool execution whenever dimensions are knowable from headers. */
export type RastermillOptions = {
  execution?: ImageExecutionMode;
  limits?: {
    inputPixels?: number;
    outputPixels?: number;
  };
  temp?: {
    rootDir?: string;
    prefix?: string | TempPrefixResolver;
  };
  timeoutMs?: number;
  maxProcessBufferBytes?: number;
  commandResolver?: ImageCommandResolver;
};

type ResolvedOptions = {
  execution: ImageExecutionMode;
  maxInputPixels: number;
  maxOutputPixels: number;
  tempRootDir: string;
  tempPrefix: string | TempPrefixResolver;
  timeoutMs: number;
  maxProcessBufferBytes: number;
  commandResolver: ImageCommandResolver;
};

/** Resize strategy. `cover` center-crops after scaling; `fill` stretches to exact dimensions. */
export type ResizeFit = "inside" | "cover" | "fill";

/** Resize request. By default Rastermill preserves aspect ratio and never enlarges. */
export type ResizeOptions = {
  fit?: ResizeFit;
  maxSide?: number;
  width?: number;
  height?: number;
  enlarge?: boolean;
};

/** Output metadata handling. Photon cannot read, copy, or selectively preserve EXIF/GPS/ICC/XMP. */
export type ImageMetadataPolicy = "strip" | "preserve";

/** What happened to source metadata in the returned bytes. */
export type EncodedImageMetadataStatus = "stripped" | "preserved";

type BaseEncodeOptions = {
  resize?: ResizeOptions;
  autoOrient?: boolean;
  signal?: AbortSignal;
  /**
   * Metadata policy. Default "strip" forces a decode/re-encode even for no-op encodes.
   * "preserve" only preserves metadata when Rastermill can return original bytes unchanged;
   * any actual transform still strips metadata because Photon has no metadata API.
   */
  metadata?: ImageMetadataPolicy;
};

/** JPEG encode options. `quality` is 1-100 and defaults to 85. */
export type JpegEncodeOptions = BaseEncodeOptions & {
  format: "jpeg";
  quality?: number;
};

/** PNG encode options. `compressionLevel` is 0-9 and defaults to 6. */
export type PngEncodeOptions = BaseEncodeOptions & {
  format: "png";
  compressionLevel?: number;
};

/** WebP encode options. `quality` requires an external backend; Photon only exposes fixed-quality WebP. */
export type WebpEncodeOptions = BaseEncodeOptions & {
  format: "webp";
  quality?: number;
};

/** Concrete-format encode options. Format-specific knobs are only valid on their matching format. */
export type SpecificEncodeOptions = JpegEncodeOptions | PngEncodeOptions | WebpEncodeOptions;

/** Search axes for byte-budget encoding. WebP quality search requires external execution. */
export type EncodeSearchOptions = {
  maxSide?: readonly number[];
  quality?: readonly number[];
  compressionLevel?: readonly number[];
};

/** Format preferences for `format: "auto"`. WebP quality requires an external backend. */
export type EncodeFormatPreference =
  | {
      format: "jpeg";
      quality?: number;
    }
  | {
      format: "png";
      compressionLevel?: number;
    }
  | {
      format: "webp";
      quality?: number;
    };

export type TransparentEncodeFormatPreference = Extract<
  EncodeFormatPreference,
  { format: "png" | "webp" }
>;

/** Transparency policy for `format: "auto"`. `auto` only decodes known alpha-capable internal formats before deciding. */
export type EncodeTransparencyMode = "auto" | "prefer" | "preserve" | "flatten";

/** Dimension limits for `encode`. At least one limit must be present when `limits` is supplied. */
export type ImageDimensionLimits = {
  maxWidth?: number;
  maxHeight?: number;
  maxPixels?: number;
};

type EncodePolicyOptions = {
  maxBytes?: number;
  maxBase64Bytes?: number;
  search?: EncodeSearchOptions;
  limits?: ImageDimensionLimits;
};

/** Automatic output selection. Opaque images use `opaque`; images with transparent pixels use `transparent`. */
export type AutoEncodeOptions = BaseEncodeOptions &
  EncodePolicyOptions & {
    format?: "auto";
    opaque?: EncodeFormatPreference;
    transparent?: TransparentEncodeFormatPreference;
    transparency?: EncodeTransparencyMode;
  };

/** Public encode options. Use `format: "jpeg" | "png" | "webp"` for exact output, or `format: "auto"` for policy-driven output. */
export type EncodeOptions = (SpecificEncodeOptions & EncodePolicyOptions) | AutoEncodeOptions;

/** Encoded output bytes plus final dimensions, metadata status, and any policy choices Rastermill made. */
export type EncodedImage = ImageMetadata & {
  data: Buffer;
  format: EncodedImageFormat;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  bytes: number;
  base64Bytes: number;
  metadata: EncodedImageMetadataStatus;
  withinBudget?: boolean;
  resized: boolean;
  chosen: {
    format: EncodedImageFormat;
    transparency?: "preserved" | "flattened" | "not-present";
    maxSide?: number;
    quality?: number;
    compressionLevel?: number;
  };
};

type BudgetEncodeOptions = SpecificEncodeOptions & Omit<EncodePolicyOptions, "limits">;

type BudgetEncodedImage = EncodedImage & {
  withinBudget: boolean;
};

type AutoPolicyEncodeOptions = Omit<AutoEncodeOptions, "format" | "limits">;
type LimitEncodeOptions = AutoPolicyEncodeOptions & { limits: ImageDimensionLimits };

type ByteBudgetOptions = Pick<EncodePolicyOptions, "maxBytes" | "maxBase64Bytes">;

type NativeEncodeOptions = {
  target: ImageMetadata;
  scaledTarget: ImageMetadata;
  fit: ResizeFit;
  format: EncodedImageFormat;
  resize: boolean;
  quality: number;
  compressionLevel: number | undefined;
  autoOrient: boolean;
  signal: AbortSignal | undefined;
};

/** Rastermill processor instance. Create one when you need custom limits, execution mode, temp roots, or command resolution. */
export type Rastermill = {
  /** Read cheap header facts without full decode. Returns null for unknown, undecodable, or over-budget inputs. */
  probe(input: ImageInput): Promise<ImageProbe | null>;
  /** Decode enough pixels to distinguish alpha-channel presence from real transparent pixels. Never spawns external tools. */
  transparency(input: ImageInput): Promise<ImageTransparency>;
  /** Resize, convert, auto-select format, fit dimension limits, and/or search a byte budget. */
  encode(input: ImageInput, options?: EncodeOptions): Promise<EncodedImage>;
};

type RastermillInternal = Rastermill & {
  encodeDirect(buffer: Buffer, options: SpecificEncodeOptions): Promise<EncodedImage>;
  encodeWithBudget(buffer: Buffer, options: BudgetEncodeOptions): Promise<BudgetEncodedImage>;
  encodeAuto(buffer: Buffer, options: AutoPolicyEncodeOptions): Promise<EncodedImage>;
  encodeWithLimits(buffer: Buffer, options: LimitEncodeOptions): Promise<EncodedImage>;
};

type ImageOperation = "encode" | "transparency";

/** Structured Rastermill error codes. These are stable for external callers. */
export type RastermillErrorCode =
  | "RASTERMILL_INPUT_TOO_LARGE"
  | "RASTERMILL_OUTPUT_TOO_LARGE"
  | "RASTERMILL_BAD_OPTION"
  | "RASTERMILL_UNDECODABLE"
  | "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE";

const EXTERNAL_COMMANDS = {
  sips: ["sips"],
  "windows-native": ["powershell"],
  imagemagick: ["magick", "convert"],
  graphicsmagick: ["gm"],
  ffmpeg: ["ffmpeg"],
} as const satisfies Record<Exclude<ImageBackend, "photon">, readonly string[]>;

const DEFAULT_MAX_INPUT_PIXELS = 25_000_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_PROCESS_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_JPEG_QUALITY = 85;
const DEFAULT_PNG_COMPRESSION_LEVEL = 6;
const DEFAULT_TEMP_PREFIX = "rastermill-";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_SEARCH_SIDES = [2048, 1536, 1280, 1024, 800] as const;
const DEFAULT_PNG_COMPRESSION_LEVELS = [6, 7, 8, 9] as const;

const AVIF_BRANDS = new Set(["avif", "avis"]);
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heif", "mif1", "msf1"]);

const ISO_BMFF_CONTAINER_BOXES = new Set([
  "edts",
  "ipco",
  "iprp",
  "mdia",
  "meta",
  "minf",
  "moov",
  "stbl",
  "trak",
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

let photonPromise: Promise<PhotonModule> | null = null;
let photonDiscarded = false;

/** Base error for validation, size-limit, undecodable-input, and backend-unavailable failures. */
export class RastermillError extends Error {
  readonly code: RastermillErrorCode;

  constructor(code: RastermillErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RastermillError";
    this.code = code;
  }
}

/** Error thrown when the configured execution boundary cannot perform the requested image operation. */
export class RastermillUnavailableError extends RastermillError {
  readonly operation: ImageOperation;
  readonly causes: unknown[];

  constructor(operation: ImageOperation, message: string, causes: unknown[] = []) {
    super("RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE", message, {
      cause: causes.find((cause): cause is Error => cause instanceof Error),
    });
    this.name = "RastermillUnavailableError";
    this.operation = operation;
    this.causes = causes;
  }
}

/** Type guard for all structured Rastermill errors. */
export function isRastermillError(error: unknown): error is RastermillError {
  return error instanceof RastermillError;
}

/** Type guard for backend/codecs-unavailable errors. Malformed images and bad options are not "unavailable". */
export function isRastermillUnavailableError(error: unknown): error is RastermillUnavailableError {
  return error instanceof RastermillUnavailableError;
}

function toBuffer(input: ImageInput): Buffer {
  if (input instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(input));
  }
  return Buffer.from(input);
}

function rastermillError(
  code: Exclude<RastermillErrorCode, "RASTERMILL_IMAGE_PROCESSOR_UNAVAILABLE">,
  message: string,
  options?: ErrorOptions,
): RastermillError {
  return new RastermillError(code, message, options);
}

function normalizePositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw rastermillError("RASTERMILL_BAD_OPTION", `${label} must be a positive integer`);
  }
  return value;
}

function normalizeTempRootDir(value: string | undefined): string {
  const rootDir = value === undefined ? os.tmpdir() : value;
  if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw rastermillError("RASTERMILL_BAD_OPTION", "temp.rootDir must not be empty");
  }
  return rootDir;
}

function validateTempPrefix(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw rastermillError("RASTERMILL_BAD_OPTION", "temp.prefix must not be empty");
  }
  if (value.includes("/") || value.includes("\\")) {
    throw rastermillError("RASTERMILL_BAD_OPTION", "temp.prefix must be a filename prefix");
  }
  return value;
}

function normalizeOptions(options: RastermillOptions): ResolvedOptions {
  const execution = normalizeExecutionMode(options.execution);
  const maxInputPixels = normalizePositiveInteger(
    options.limits?.inputPixels ?? DEFAULT_MAX_INPUT_PIXELS,
    "limits.inputPixels",
  );
  const { prefix = DEFAULT_TEMP_PREFIX } = options.temp ?? {};
  const tempPrefix = typeof prefix === "function" ? prefix : validateTempPrefix(prefix);
  return {
    execution,
    maxInputPixels,
    maxOutputPixels: normalizePositiveInteger(
      options.limits?.outputPixels ?? maxInputPixels,
      "limits.outputPixels",
    ),
    tempRootDir: normalizeTempRootDir(options.temp?.rootDir),
    tempPrefix,
    timeoutMs: normalizePositiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs"),
    maxProcessBufferBytes: normalizePositiveInteger(
      options.maxProcessBufferBytes ?? DEFAULT_MAX_PROCESS_BUFFER_BYTES,
      "maxProcessBufferBytes",
    ),
    commandResolver: options.commandResolver ?? resolveExecutableFromPath,
  };
}

function normalizeExecutionMode(value: string | undefined): ImageExecutionMode {
  if (value === undefined) return "auto";
  switch (typeof value === "string" ? value.trim().toLowerCase() : undefined) {
    case "auto":
      return "auto";
    case "internal":
    case "in-process":
    case "inprocess":
      return "internal";
    case "external":
    case "native":
      return "external";
    default:
      throw rastermillError(
        "RASTERMILL_BAD_OPTION",
        'execution must be "auto", "internal", or "external"',
      );
  }
}

function normalizeMetadata(width: number, height: number): ImageMetadata | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

function readPngMetadata(buffer: Buffer): ImageMetadata | null {
  if (
    buffer.length < 24 ||
    !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
    buffer.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return null;
  }
  return normalizeMetadata(buffer.readUInt32BE(16), buffer.readUInt32BE(20));
}

function readPngAlphaChannel(buffer: Buffer): boolean | null {
  if (buffer.length < 29) {
    return null;
  }
  const colorType = buffer[25];
  if (colorType === 4 || colorType === 6) {
    return true;
  }
  if (colorType !== 0 && colorType !== 2 && colorType !== 3) {
    return null;
  }
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const nextOffset = dataEnd + 4;
    if (dataEnd > buffer.length || nextOffset > buffer.length) {
      return null;
    }
    const chunkType = buffer.toString("ascii", typeStart, typeStart + 4);
    if (chunkType === "tRNS") {
      return chunkLength > 0;
    }
    if (chunkType === "IDAT" || chunkType === "IEND") {
      return false;
    }
    offset = nextOffset;
  }
  return false;
}

function readGifMetadata(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 10) {
    return null;
  }
  const signature = buffer.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") {
    return null;
  }
  return normalizeMetadata(buffer.readUInt16LE(6), buffer.readUInt16LE(8));
}

function readWebpProbe(buffer: Buffer): ImageProbe | null {
  if (
    buffer.length < 30 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return null;
  }
  let width: number;
  let height: number;
  let hasAlpha: boolean;
  switch (buffer.toString("ascii", 12, 16)) {
    case "VP8X":
      width = 1 + buffer.readUIntLE(24, 3);
      height = 1 + buffer.readUIntLE(27, 3);
      hasAlpha = (buffer.readUInt8(20) & 0x10) !== 0;
      break;
    case "VP8 ":
      width = buffer.readUInt16LE(26) & 0x3fff;
      height = buffer.readUInt16LE(28) & 0x3fff;
      if (width === 0 || height === 0) return null;
      hasAlpha = false;
      break;
    case "VP8L": {
      if (buffer[20] !== 0x2f) return null;
      const bits = buffer.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      hasAlpha = (bits & 0x10000000) !== 0;
      break;
    }
    default:
      return null;
  }
  return { width, height, format: "webp", hasAlpha, orientation: null, bytes: buffer.length };
}

function readBmpMetadata(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 26 || buffer.toString("ascii", 0, 2) !== "BM") {
    return null;
  }
  const dibHeaderSize = buffer.readUInt32LE(14);
  if (dibHeaderSize === 12) {
    return normalizeMetadata(buffer.readUInt16LE(18), buffer.readUInt16LE(20));
  }
  if (dibHeaderSize < 40) {
    return null;
  }
  return normalizeMetadata(buffer.readInt32LE(18), Math.abs(buffer.readInt32LE(22)));
}

type TiffPage = ImageMetadata & { orientation: number | null };

function readTiffHeader(buffer: Buffer) {
  if (buffer.length < 8) return null;
  const order = buffer.toString("ascii", 0, 2);
  if (order !== "II" && order !== "MM") return null;
  const readU16 = (offset: number) =>
    order === "II" ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
  const readU32 = (offset: number) =>
    order === "II" ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  return readU16(2) === 42 ? { readU16, readU32, firstIfd: readU32(4) } : null;
}

function readTiffPages(buffer: Buffer): TiffPage[] | null {
  const header = readTiffHeader(buffer);
  if (!header) return null;
  const { readU16, readU32 } = header;
  let ifdOffset = header.firstIfd;
  const pages: TiffPage[] = [];
  const seen = new Set<number>();

  while (ifdOffset !== 0) {
    if (seen.has(ifdOffset) || ifdOffset + 2 > buffer.length) {
      return null;
    }
    seen.add(ifdOffset);

    const entryCount = readU16(ifdOffset);
    const entriesStart = ifdOffset + 2;
    const entriesEnd = entriesStart + entryCount * 12;
    if (entriesEnd + 4 > buffer.length) {
      return null;
    }

    let width: number | null = null;
    let height: number | null = null;
    let orientation: number | null = null;
    for (let index = 0; index < entryCount; index += 1) {
      const entryOffset = entriesStart + index * 12;
      const tag = readU16(entryOffset);
      if (tag === 330) {
        return null;
      }
      const type = readU16(entryOffset + 2);
      const count = readU32(entryOffset + 4);
      if (count !== 1 || (type !== 3 && type !== 4)) {
        continue;
      }
      const value = type === 3 ? readU16(entryOffset + 8) : readU32(entryOffset + 8);
      if (tag === 256) {
        width = value;
      } else if (tag === 257) {
        height = value;
      } else if (tag === 0x0112 && type === 3 && value >= 1 && value <= 8) {
        orientation = value;
      }
    }

    const metadata = width === null || height === null ? null : normalizeMetadata(width, height);
    if (!metadata) {
      return null;
    }
    pages.push({ ...metadata, orientation });
    ifdOffset = readU32(entriesEnd);
  }

  return pages.length > 0 ? pages : null;
}

function readLargestTiffPage(buffer: Buffer): TiffPage | null {
  let chosen: TiffPage | null = null;
  for (const page of readTiffPages(buffer) ?? []) {
    if (pickLargerImageMetadata(chosen, page) !== chosen) {
      chosen = page;
    }
  }
  return chosen;
}

function readTiffEncodedPage(buffer: Buffer): TiffPage | null {
  return readTiffPages(buffer)?.[0] ?? null;
}

function readIsoBmffBoxSize(buffer: Buffer, offset: number, end: number): number | null {
  if (offset + 8 > end) {
    return null;
  }
  const size32 = buffer.readUInt32BE(offset);
  if (size32 === 0) {
    return end - offset;
  }
  if (size32 === 1) {
    if (offset + 16 > end) {
      return null;
    }
    const size64 = buffer.readBigUInt64BE(offset + 8);
    return size64 <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(size64) : null;
  }
  return size32;
}

function readIsoBmffImageFormat(buffer: Buffer): "avif" | "heif" | null {
  if (buffer.length < 16 || buffer.toString("latin1", 4, 8) !== "ftyp") {
    return null;
  }
  const ftypSize = readIsoBmffBoxSize(buffer, 0, buffer.length);
  const major = buffer.readUInt32BE(0) === 1 ? 16 : 8;
  if (ftypSize === null || ftypSize < major + 8 || ftypSize > buffer.length) {
    return null;
  }
  let format: "heif" | null = null;
  for (let offset = major; offset + 4 <= ftypSize; offset += 4) {
    if (offset === major + 4) continue; // Numeric minor version, not a brand.
    const brand = buffer.toString("latin1", offset, offset + 4);
    if (AVIF_BRANDS.has(brand)) return "avif";
    if (HEIF_BRANDS.has(brand)) format = "heif";
  }
  return format;
}

function pickLargerImageMetadata(
  current: ImageMetadata | null,
  candidate: ImageMetadata | null,
): ImageMetadata | null {
  if (!candidate) {
    return current;
  }
  if (!current) {
    return candidate;
  }
  const currentPixels = BigInt(current.width) * BigInt(current.height);
  const candidatePixels = BigInt(candidate.width) * BigInt(candidate.height);
  return candidatePixels > currentPixels ? candidate : current;
}

function findIsoBmffIspeMetadata(
  buffer: Buffer,
  start: number,
  end: number,
  depth: number,
): ImageMetadata | null {
  if (depth > 8) {
    return null;
  }
  let offset = start;
  let largest: ImageMetadata | null = null;
  while (offset + 8 <= end) {
    const boxSize = readIsoBmffBoxSize(buffer, offset, end);
    if (!boxSize || boxSize < 8 || offset + boxSize > end) {
      return null;
    }
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const headerSize = buffer.readUInt32BE(offset) === 1 ? 16 : 8;
    const dataStart = offset + headerSize;
    const boxEnd = offset + boxSize;
    if (type === "ispe" && dataStart + 12 <= boxEnd) {
      largest = pickLargerImageMetadata(
        largest,
        normalizeMetadata(buffer.readUInt32BE(dataStart + 4), buffer.readUInt32BE(dataStart + 8)),
      );
    }
    if (ISO_BMFF_CONTAINER_BOXES.has(type)) {
      const childStart = type === "meta" ? dataStart + 4 : dataStart;
      largest = pickLargerImageMetadata(
        largest,
        findIsoBmffIspeMetadata(buffer, childStart, boxEnd, depth + 1),
      );
    }
    offset = boxEnd;
  }
  return largest;
}

type IsoBmffBox = {
  type: string;
  dataStart: number;
  end: number;
};

type OrientationMatrix = readonly [number, number, number, number];

const EXIF_ORIENTATION_MATRICES = [
  [1, 0, 0, 1],
  [-1, 0, 0, 1],
  [-1, 0, 0, -1],
  [1, 0, 0, -1],
  [0, 1, 1, 0],
  [0, -1, 1, 0],
  [0, -1, -1, 0],
  [0, 1, -1, 0],
] as const satisfies readonly OrientationMatrix[];

const EXIF_ORIENTATION_BY_MATRIX = new Map(
  EXIF_ORIENTATION_MATRICES.map((matrix, index) => [matrix.join(","), index + 1]),
);

const HEIF_ROTATION_MATRICES: readonly OrientationMatrix[] = [
  [1, 0, 0, 1],
  [0, 1, -1, 0],
  [-1, 0, 0, -1],
  [0, -1, 1, 0],
];

function readIsoBmffBoxes(buffer: Buffer, start: number, end: number): IsoBmffBox[] | null {
  const boxes: IsoBmffBox[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const boxSize = readIsoBmffBoxSize(buffer, offset, end);
    const headerSize = buffer.readUInt32BE(offset) === 1 ? 16 : 8;
    if (!boxSize || boxSize < headerSize || offset + boxSize > end) {
      return null;
    }
    boxes.push({
      type: buffer.toString("ascii", offset + 4, offset + 8),
      dataStart: offset + headerSize,
      end: offset + boxSize,
    });
    offset += boxSize;
  }
  return offset === end ? boxes : null;
}

function readIsoBmffFullBoxHeader(
  buffer: Buffer,
  box: IsoBmffBox,
): { version: number; flags: number; payloadStart: number } | null {
  if (box.dataStart + 4 > box.end) {
    return null;
  }
  return {
    version: buffer[box.dataStart] ?? 0,
    flags: buffer.readUIntBE(box.dataStart + 1, 3),
    payloadStart: box.dataStart + 4,
  };
}

function readIsoBmffPrimaryItemId(buffer: Buffer, box: IsoBmffBox): number | null {
  const header = readIsoBmffFullBoxHeader(buffer, box);
  if (!header) {
    return null;
  }
  if (header.version === 0) {
    return header.payloadStart + 2 <= box.end ? buffer.readUInt16BE(header.payloadStart) : null;
  }
  if (header.version <= 2) {
    return header.payloadStart + 4 <= box.end ? buffer.readUInt32BE(header.payloadStart) : null;
  }
  return null;
}

function readIsoBmffPropertyAssociations(
  buffer: Buffer,
  box: IsoBmffBox,
  primaryItemId: number,
): number[] | null {
  const header = readIsoBmffFullBoxHeader(buffer, box);
  if (!header || header.version > 1 || header.payloadStart + 4 > box.end) {
    return null;
  }
  let offset = header.payloadStart;
  const entryCount = buffer.readUInt32BE(offset);
  offset += 4;
  const itemIdBytes = header.version === 0 ? 2 : 4;
  const associationBytes = header.flags & 1 ? 2 : 1;
  const propertyIndices: number[] = [];
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (offset + itemIdBytes + 1 > box.end) {
      return null;
    }
    const itemId = itemIdBytes === 2 ? buffer.readUInt16BE(offset) : buffer.readUInt32BE(offset);
    offset += itemIdBytes;
    const associationCount = buffer[offset] ?? 0;
    offset += 1;
    if (offset + associationCount * associationBytes > box.end) {
      return null;
    }
    for (let association = 0; association < associationCount; association += 1) {
      const raw = associationBytes === 2 ? buffer.readUInt16BE(offset) : (buffer[offset] ?? 0);
      offset += associationBytes;
      const propertyIndex = raw & (associationBytes === 2 ? 0x7fff : 0x7f);
      if (itemId === primaryItemId && propertyIndex !== 0) {
        propertyIndices.push(propertyIndex);
      }
    }
  }
  return propertyIndices;
}

function exifOrientationMatrix(orientation: number | null): OrientationMatrix {
  return EXIF_ORIENTATION_MATRICES[(orientation ?? 1) - 1] ?? EXIF_ORIENTATION_MATRICES[0];
}

function multiplyOrientationMatrices(
  after: OrientationMatrix,
  before: OrientationMatrix,
): OrientationMatrix {
  return [
    after[0] * before[0] + after[1] * before[2],
    after[0] * before[1] + after[1] * before[3],
    after[2] * before[0] + after[3] * before[2],
    after[2] * before[1] + after[3] * before[3],
  ];
}

function readIsoBmffPrimaryItemMetadata(
  buffer: Buffer,
): { metadata: ImageMetadata; orientation: number | null } | null {
  const topLevel = readIsoBmffBoxes(buffer, 0, buffer.length);
  const meta = topLevel?.find((box) => box.type === "meta");
  if (!meta || meta.dataStart + 4 > meta.end) {
    return null;
  }
  const metaChildren = readIsoBmffBoxes(buffer, meta.dataStart + 4, meta.end);
  const pitm = metaChildren?.find((box) => box.type === "pitm");
  const iprp = metaChildren?.find((box) => box.type === "iprp");
  if (!pitm || !iprp) {
    return null;
  }
  const primaryItemId = readIsoBmffPrimaryItemId(buffer, pitm);
  const propertyContainers = readIsoBmffBoxes(buffer, iprp.dataStart, iprp.end);
  const ipco = propertyContainers?.find((box) => box.type === "ipco");
  const ipmaBoxes = propertyContainers?.filter((box) => box.type === "ipma") ?? [];
  if (primaryItemId === null || !ipco || ipmaBoxes.length === 0) {
    return null;
  }
  const properties = readIsoBmffBoxes(buffer, ipco.dataStart, ipco.end);
  if (!properties) {
    return null;
  }
  const propertyIndices: number[] = [];
  for (const ipma of ipmaBoxes) {
    const associations = readIsoBmffPropertyAssociations(buffer, ipma, primaryItemId);
    if (associations === null) {
      return null;
    }
    propertyIndices.push(...associations);
  }
  if (propertyIndices.length === 0) {
    return null;
  }

  let metadata: ImageMetadata | null = null;
  let matrix: OrientationMatrix = [1, 0, 0, 1];
  let transformed = false;
  for (const propertyIndex of propertyIndices) {
    const property = properties[propertyIndex - 1];
    if (!property || property.dataStart >= property.end) {
      continue;
    }
    let propertyMatrix: OrientationMatrix | null = null;
    if (property.type === "ispe" && property.dataStart + 12 <= property.end) {
      metadata ??= normalizeMetadata(
        buffer.readUInt32BE(property.dataStart + 4),
        buffer.readUInt32BE(property.dataStart + 8),
      );
    } else if (property.type === "irot") {
      const rotation = (buffer[property.dataStart] ?? 0) & 0x03;
      propertyMatrix = HEIF_ROTATION_MATRICES[rotation] ?? null;
    } else if (property.type === "imir") {
      propertyMatrix = (buffer[property.dataStart] ?? 0) & 1 ? [-1, 0, 0, 1] : [1, 0, 0, -1];
    }
    if (propertyMatrix) {
      matrix = multiplyOrientationMatrices(propertyMatrix, matrix);
      transformed = true;
    }
  }
  if (!metadata) {
    return null;
  }
  return {
    metadata,
    orientation: transformed ? (EXIF_ORIENTATION_BY_MATRIX.get(matrix.join(",")) ?? null) : null,
  };
}

function readIsoBmffOrientation(buffer: Buffer): number | null {
  if (!readIsoBmffImageFormat(buffer)) return null;
  return readIsoBmffPrimaryItemMetadata(buffer)?.orientation ?? null;
}

function readImageOrientation(buffer: Buffer): number | null {
  return (
    readJpegExifOrientation(buffer) ??
    readIsoBmffOrientation(buffer) ??
    readTiffEncodedPage(buffer)?.orientation ??
    null
  );
}

function readJpegMetadata(buffer: Buffer): ImageMetadata | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 8 < buffer.length) {
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) {
      return null;
    }
    const marker = buffer.readUInt8(offset);
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9) {
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 1 >= buffer.length) {
      return null;
    }
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      return null;
    }
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      if (segmentLength < 7 || offset + 6 >= buffer.length) {
        return null;
      }
      return normalizeMetadata(buffer.readUInt16BE(offset + 5), buffer.readUInt16BE(offset + 3));
    }
    offset += segmentLength;
  }
  return null;
}

/** Read dimensions from a recognized image header without decoding pixels. Returns null when dimensions are unknown. */
export function readImageMetadataFromHeader(input: ImageInput): ImageMetadata | null {
  const probe = readImageProbeFromHeader(input);
  return probe ? { width: probe.width, height: probe.height } : null;
}

/** Read format, dimensions, alpha hints, orientation, and byte size from a recognized image header. */
export function readImageProbeFromHeader(input: ImageInput): ImageProbe | null {
  return probeBufferHeader(toBuffer(input));
}

function probeBufferHeader(buffer: Buffer): ImageProbe | null {
  const png = readPngMetadata(buffer);
  if (png) {
    return {
      ...png,
      format: "png",
      hasAlpha: readPngAlphaChannel(buffer),
      orientation: null,
      bytes: buffer.length,
    };
  }
  const gif = readGifMetadata(buffer);
  if (gif) {
    return { ...gif, format: "gif", hasAlpha: null, orientation: null, bytes: buffer.length };
  }
  const webp = readWebpProbe(buffer);
  if (webp) return webp;
  const bmp = readBmpMetadata(buffer);
  if (bmp) {
    return { ...bmp, format: "bmp", hasAlpha: null, orientation: null, bytes: buffer.length };
  }
  const tiff = readLargestTiffPage(buffer);
  if (tiff) {
    return {
      ...tiff,
      format: "tiff",
      hasAlpha: null,
      bytes: buffer.length,
    };
  }
  const format = readIsoBmffImageFormat(buffer);
  if (format) {
    const primary = readIsoBmffPrimaryItemMetadata(buffer);
    const metadata = primary?.metadata ?? findIsoBmffIspeMetadata(buffer, 0, buffer.length, 0);
    if (!metadata) return null;
    return {
      ...metadata,
      format,
      hasAlpha: null,
      orientation: primary?.orientation ?? null,
      bytes: buffer.length,
    };
  }
  const jpeg = readJpegMetadata(buffer);
  if (jpeg) {
    return {
      ...jpeg,
      format: "jpeg",
      hasAlpha: false,
      orientation: readJpegExifOrientation(buffer),
      bytes: buffer.length,
    };
  }
  return null;
}

function readBmpEncodeDisposition(
  buffer: Buffer,
): "photon" | "external" | "invalid" | Buffer | null {
  if (buffer.length < 2 || buffer.toString("ascii", 0, 2) !== "BM") return null;
  if (buffer.length < 18) return "invalid";
  const fileSize = buffer.readUInt32LE(2);
  const dataOffset = buffer.readUInt32LE(10);
  const dibHeaderSize = buffer.readUInt32LE(14);
  if (
    14 + dibHeaderSize > buffer.length ||
    dataOffset < 14 + dibHeaderSize ||
    fileSize <= dataOffset ||
    fileSize > buffer.length
  )
    return "invalid";
  if (dibHeaderSize === 12) return "photon";
  if (dibHeaderSize < 40) return "invalid";
  const compression = buffer.readUInt32LE(30);
  if ([0, 1, 2, 3].includes(compression))
    return [40, 52, 56, 108, 124].includes(dibHeaderSize) ? "photon" : "external";
  if (compression !== 4 && compression !== 5)
    return [6, 11, 12, 13].includes(compression) ? "external" : "invalid";
  const imageSize = buffer.readUInt32LE(34);
  const payloadEnd = dataOffset + (imageSize || fileSize - dataOffset);
  return payloadEnd <= fileSize ? buffer.subarray(dataOffset, payloadEnd) : "invalid";
}

function assertPhotonDecodableHeader(
  buffer: Buffer,
  format: ImageProbe["format"],
  operation: ImageOperation,
): void {
  if (format === "png" || format === "gif" || format === "webp" || format === "jpeg") return;
  if (operation === "encode" && readBmpEncodeDisposition(buffer) === "photon") return;
  if (readJpegMetadata(buffer)) return;
  throw new RastermillUnavailableError(operation, "Photon cannot decode this image format");
}

function validatePixelBudget(meta: ImageMetadata, maxInputPixels: number): void {
  if (meta.width > Math.floor(maxInputPixels / meta.height)) {
    const pixels = Number.isSafeInteger(meta.width * meta.height)
      ? ` (${meta.width * meta.height} pixels)`
      : "";
    throw rastermillError(
      "RASTERMILL_INPUT_TOO_LARGE",
      `Image dimensions exceed the ${maxInputPixels.toLocaleString("en-US")} pixel input limit: ${meta.width}x${meta.height}${pixels}`,
    );
  }
}

function assertHeaderPixelBudget(buffer: Buffer, maxInputPixels: number): ImageProbe {
  const meta = probeBufferHeader(buffer);
  if (!meta) {
    throw rastermillError(
      "RASTERMILL_UNDECODABLE",
      "Unable to determine image dimensions; refusing to process",
    );
  }
  validatePixelBudget(meta, maxInputPixels);
  return meta;
}

function readJpegExifOrientation(buffer: Buffer): number | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      return null;
    }
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > buffer.length) {
      return null;
    }
    if (
      marker === 0xe1 &&
      segmentLength >= 14 &&
      buffer.toString("ascii", offset + 4, offset + 8) === "Exif" &&
      buffer[offset + 8] === 0 &&
      buffer[offset + 9] === 0
    ) {
      return readExifOrientationFromTiff(buffer.subarray(offset + 10, offset + 2 + segmentLength));
    }
    offset += 2 + segmentLength;
  }
  return null;
}

function readExifOrientationFromTiff(buffer: Buffer): number | null {
  const header = readTiffHeader(buffer);
  if (!header) return null;
  const { readU16, firstIfd: ifd0Start } = header;
  if (ifd0Start + 2 > buffer.length) return null;
  const entries = readU16(ifd0Start);
  for (let index = 0; index < entries; index += 1) {
    const entryOffset = ifd0Start + 2 + index * 12;
    if (entryOffset + 12 > buffer.length) {
      return null;
    }
    if (readU16(entryOffset) === 0x0112) {
      const orientation = readU16(entryOffset + 8);
      return orientation >= 1 && orientation <= 8 ? orientation : null;
    }
  }
  return null;
}

function transformOrientation(
  rawPixels: Uint8Array,
  width: number,
  height: number,
  orientation: number,
): { pixels: Uint8Array; width: number; height: number } {
  if (orientation === 1) {
    return { pixels: rawPixels, width, height };
  }
  const [xx, xy, yx, yy] = exifOrientationMatrix(orientation);
  const outputWidth = xx === 0 ? height : width;
  const outputHeight = xx === 0 ? width : height;
  const out = new Uint8Array(outputWidth * outputHeight * 4);
  const startX = xx < 0 || xy < 0 ? outputWidth - 1 : 0;
  const startY = yx < 0 || yy < 0 ? outputHeight - 1 : 0;
  const origin = (startY * outputWidth + startX) * 4;
  const pixelStride = (yx * outputWidth + xx) * 4;
  const rowStride = (yy * outputWidth + xy) * 4;
  for (let y = 0; y < height; y += 1) {
    let targetOffset = origin + y * rowStride;
    for (let x = 0; x < width; x += 1) {
      const sourceOffset = (y * width + x) * 4;
      out[targetOffset] = rawPixels[sourceOffset] ?? 0;
      out[targetOffset + 1] = rawPixels[sourceOffset + 1] ?? 0;
      out[targetOffset + 2] = rawPixels[sourceOffset + 2] ?? 0;
      out[targetOffset + 3] = rawPixels[sourceOffset + 3] ?? 255;
      targetOffset += pixelStride;
    }
  }
  return { pixels: out, width: outputWidth, height: outputHeight };
}

function isWasmTrap(error: unknown): boolean {
  const wasmRuntimeError = (
    globalThis as { WebAssembly?: { RuntimeError?: new (...args: never[]) => Error } }
  ).WebAssembly?.RuntimeError;
  if (!wasmRuntimeError) {
    return false;
  }
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof wasmRuntimeError) {
      return true;
    }
    current = (current as Error).cause;
  }
  return false;
}

function discardPhotonAfterTrap(error: unknown): void {
  if (!isWasmTrap(error) || photonPromise === null) {
    return;
  }
  photonPromise = null;
  photonDiscarded = true;
  const require = createRequire(import.meta.url);
  delete require.cache[require.resolve("@silvia-odwyer/photon-node")];
}

async function loadPhoton(): Promise<PhotonModule> {
  photonPromise ??= (
    photonDiscarded
      ? Promise.resolve(
          createRequire(import.meta.url)("@silvia-odwyer/photon-node") as PhotonModule,
        )
      : import("@silvia-odwyer/photon-node")
  ).then((mod) => {
    if (
      typeof mod.PhotonImage?.new_from_byteslice !== "function" ||
      typeof mod.resize !== "function" ||
      typeof mod.crop !== "function" ||
      mod.SamplingFilter?.Lanczos3 === undefined
    ) {
      throw new Error("Photon did not expose the required image processor API");
    }
    return mod;
  });
  return await photonPromise;
}

function applyExifOrientation(
  photon: PhotonModule,
  image: PhotonImage,
  buffer: Buffer,
): PhotonImage {
  const orientation = readImageOrientation(buffer);
  if (!orientation || orientation === 1) {
    return image;
  }
  const transformed = transformOrientation(
    image.get_raw_pixels(),
    image.get_width(),
    image.get_height(),
    orientation,
  );
  image.free();
  return new photon.PhotonImage(transformed.pixels, transformed.width, transformed.height);
}

function paethPredictor(left: number, up: number, upperLeft: number): number {
  const prediction = left + up - upperLeft;
  const distanceLeft = Math.abs(prediction - left);
  const distanceUp = Math.abs(prediction - up);
  const distanceUpperLeft = Math.abs(prediction - upperLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpperLeft) {
    return left;
  }
  return distanceUp <= distanceUpperLeft ? up : upperLeft;
}

function unfilterPngScanlines(
  inflated: Buffer,
  width: number,
  height: number,
  bytesPerPixel: number,
): Buffer | null {
  const stride = width * bytesPerPixel;
  if (inflated.length !== (stride + 1) * height) {
    return null;
  }
  const out = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = inflated[row * (stride + 1)];
    const sourceOffset = row * (stride + 1) + 1;
    const targetOffset = row * stride;
    for (let column = 0; column < stride; column += 1) {
      const raw = inflated[sourceOffset + column] ?? 0;
      const left = column >= bytesPerPixel ? (out[targetOffset + column - bytesPerPixel] ?? 0) : 0;
      const up = row > 0 ? (out[targetOffset + column - stride] ?? 0) : 0;
      const upperLeft =
        row > 0 && column >= bytesPerPixel
          ? (out[targetOffset + column - stride - bytesPerPixel] ?? 0)
          : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + left;
          break;
        case 2:
          value = raw + up;
          break;
        case 3:
          value = raw + Math.floor((left + up) / 2);
          break;
        case 4:
          value = raw + paethPredictor(left, up, upperLeft);
          break;
        default:
          return null;
      }
      out[targetOffset + column] = value & 0xff;
    }
  }
  return out;
}

function decodeGrayscaleAlphaPng(buffer: Buffer): {
  pixels: Uint8Array;
  width: number;
  height: number;
} | null {
  if (buffer.length < 33 || !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return null;
  }
  let width = 0;
  let height = 0;
  const idatChunks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      return null;
    }
    const data = buffer.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (
        offset !== 8 ||
        length !== 13 ||
        data[8] !== 8 ||
        data[9] !== 4 ||
        data[10] !== 0 ||
        data[11] !== 0 ||
        data[12] !== 0
      ) {
        return null;
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  const metadata = normalizeMetadata(width, height);
  if (!metadata || idatChunks.length === 0) {
    return null;
  }
  const expectedInflatedLength = (width * 2 + 1) * height;
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: expectedInflatedLength,
    });
  } catch (error) {
    throw rastermillError("RASTERMILL_UNDECODABLE", "Unable to decode grayscale-alpha PNG", {
      cause: error,
    });
  }
  const grayAlpha = unfilterPngScanlines(inflated, width, height, 2);
  if (!grayAlpha) {
    return null;
  }
  const pixels = new Uint8Array(width * height * 4);
  for (let source = 0, target = 0; source < grayAlpha.length; source += 2, target += 4) {
    const gray = grayAlpha[source] ?? 0;
    pixels[target] = gray;
    pixels[target + 1] = gray;
    pixels[target + 2] = gray;
    pixels[target + 3] = grayAlpha[source + 1] ?? 255;
  }
  return { pixels, width, height };
}

async function loadOrientedPhotonImage(
  buffer: Buffer,
  maxInputPixels: number,
  autoOrient = true,
  operation: ImageOperation = "encode",
): Promise<{ photon: PhotonModule; image: PhotonImage }> {
  const header = assertHeaderPixelBudget(buffer, maxInputPixels);
  assertPhotonDecodableHeader(buffer, header.format, operation);
  let photon = await loadPhoton();
  let decoded: PhotonImage;
  try {
    decoded = photon.PhotonImage.new_from_byteslice(buffer);
  } catch (error) {
    const trapped = isWasmTrap(error);
    if (trapped) {
      discardPhotonAfterTrap(error);
    }
    const grayscaleAlpha = decodeGrayscaleAlphaPng(buffer);
    if (!grayscaleAlpha) {
      throw rastermillError("RASTERMILL_UNDECODABLE", "Unable to decode image with Photon", {
        cause: error,
      });
    }
    if (trapped) {
      photon = await loadPhoton();
    }
    decoded = new photon.PhotonImage(
      grayscaleAlpha.pixels,
      grayscaleAlpha.width,
      grayscaleAlpha.height,
    );
  }
  try {
    validatePixelBudget(
      { width: decoded.get_width(), height: decoded.get_height() },
      maxInputPixels,
    );
  } catch (error) {
    decoded.free();
    throw error;
  }
  return { photon, image: autoOrient ? applyExifOrientation(photon, decoded, buffer) : decoded };
}

type NormalizedResizeOptions = { enlarge: boolean } & (
  | { fit: "inside"; width: number | undefined; height: number | undefined }
  | { fit: "cover" | "fill"; width: number; height: number }
);

function normalizeResizeOptions(resize: ResizeOptions | undefined): NormalizedResizeOptions {
  const { fit = "inside", maxSide, enlarge } = resize ?? {};
  let { width, height } = resize ?? {};
  if (width !== undefined) normalizePositiveInteger(width, "resize.width");
  if (height !== undefined) normalizePositiveInteger(height, "resize.height");
  if (maxSide !== undefined) normalizePositiveInteger(maxSide, "resize.maxSide");
  if (fit !== "fill") {
    width ??= maxSide;
    height ??= maxSide;
  }
  if (fit === "cover" || fit === "fill") {
    if (width === undefined || height === undefined) {
      throw rastermillError(
        "RASTERMILL_BAD_OPTION",
        `resize.width and resize.height are required when resize.fit is ${fit}`,
      );
    }
    return { fit, width, height, enlarge: enlarge === true };
  }
  return { fit, width, height, enlarge: enlarge === true };
}

function scaledDimensions(metadata: ImageMetadata, resize: NormalizedResizeOptions): ImageMetadata {
  if (metadata.width <= 0 || metadata.height <= 0) {
    throw rastermillError("RASTERMILL_UNDECODABLE", "Invalid image dimensions");
  }
  const { width, height, fit } = resize;
  if (fit === "fill") {
    if (!resize.enlarge && (width > metadata.width || height > metadata.height)) {
      return metadata;
    }
    return { width, height };
  }
  if (width === undefined && height === undefined) return metadata;
  const widthScale = width === undefined ? Infinity : width / metadata.width;
  const heightScale = height === undefined ? Infinity : height / metadata.height;
  const requestedScale =
    resize.fit === "cover" ? Math.max(widthScale, heightScale) : Math.min(widthScale, heightScale);
  const scale = resize.enlarge ? requestedScale : Math.min(1, requestedScale);
  return {
    width: Math.max(1, Math.round(metadata.width * scale)),
    height: Math.max(1, Math.round(metadata.height * scale)),
  };
}

function finalDimensions(metadata: ImageMetadata, resize: NormalizedResizeOptions): ImageMetadata {
  return croppedDimensions(scaledDimensions(metadata, resize), resize);
}

function croppedDimensions(scaled: ImageMetadata, resize: NormalizedResizeOptions): ImageMetadata {
  if (resize.fit !== "cover") {
    return scaled;
  }
  const boxAspect = resize.width / resize.height;
  const scaledAspect = scaled.width / scaled.height;
  if (scaledAspect > boxAspect) {
    return {
      width: Math.max(1, Math.min(scaled.width, Math.round(scaled.height * boxAspect))),
      height: scaled.height,
    };
  }
  return {
    width: scaled.width,
    height: Math.max(1, Math.min(scaled.height, Math.round(scaled.width / boxAspect))),
  };
}

function normalizeDimensionLimits(limits: ImageDimensionLimits): ImageDimensionLimits {
  const normalized: ImageDimensionLimits = {};
  for (const key of ["maxWidth", "maxHeight", "maxPixels"] as const) {
    const value = limits[key];
    if (value !== undefined) normalized[key] = normalizePositiveInteger(value, `limits.${key}`);
  }
  if (Object.keys(normalized).length === 0) {
    throw rastermillError(
      "RASTERMILL_BAD_OPTION",
      "encode limits require at least one dimension limit",
    );
  }
  return normalized;
}

function resizeForDimensionLimits(
  metadata: ImageMetadata,
  limits: ImageDimensionLimits,
): ResizeOptions | null {
  const scale = Math.min(
    1,
    limits.maxWidth === undefined ? 1 : limits.maxWidth / metadata.width,
    limits.maxHeight === undefined ? 1 : limits.maxHeight / metadata.height,
    limits.maxPixels === undefined
      ? 1
      : Math.sqrt(limits.maxPixels / (metadata.width * metadata.height)),
  );
  if (!Number.isFinite(scale) || scale >= 1) {
    return null;
  }
  const maxWidth = limits.maxWidth ?? Number.POSITIVE_INFINITY;
  const maxHeight = limits.maxHeight ?? Number.POSITIVE_INFINITY;
  const maxPixels = limits.maxPixels ?? Number.POSITIVE_INFINITY;
  let width = Math.max(1, Math.floor(metadata.width * scale));
  let height = Math.max(1, Math.floor(metadata.height * scale));
  while (width > maxWidth || height > maxHeight || width * height > maxPixels) {
    if (width >= height && width > 1) {
      width -= 1;
    } else if (height > 1) {
      height -= 1;
    } else {
      break;
    }
  }
  return { width, height, fit: "inside", enlarge: false };
}

function autoOrientedMetadata(
  buffer: Buffer,
  metadata: ImageMetadata,
  autoOrient: boolean,
): ImageMetadata {
  const encodedPage = readTiffEncodedPage(buffer);
  const base = encodedPage ?? metadata;
  if (!autoOrient) {
    return { width: base.width, height: base.height };
  }
  const orientation = encodedPage ? encodedPage.orientation : readImageOrientation(buffer);
  return exifOrientationMatrix(orientation)[0] === 0
    ? { width: base.height, height: base.width }
    : { width: base.width, height: base.height };
}

function assertOutputPixelBudget(
  scaled: ImageMetadata,
  target: ImageMetadata,
  maxOutputPixels: number,
): void {
  for (const candidate of [scaled, target]) {
    if (candidate.width > Math.floor(maxOutputPixels / candidate.height)) {
      throw rastermillError(
        "RASTERMILL_OUTPUT_TOO_LARGE",
        `Image resize target exceeds the ${maxOutputPixels.toLocaleString("en-US")} pixel output limit: ${candidate.width}x${candidate.height}`,
      );
    }
  }
}

function resizePhotonImage(
  photon: PhotonModule,
  image: PhotonImage,
  resize: NormalizedResizeOptions,
): PhotonImage {
  const source = { width: image.get_width(), height: image.get_height() };
  const size = scaledDimensions(source, resize);
  let resized = image;
  try {
    if (size.width !== source.width || size.height !== source.height) {
      resized = photon.resize(image, size.width, size.height, photon.SamplingFilter.Lanczos3);
      image.free();
    }
    if (resize.fit === "cover") {
      const target = croppedDimensions(size, resize);
      const cropWidth = Math.min(target.width, resized.get_width());
      const cropHeight = Math.min(target.height, resized.get_height());
      const left = Math.max(0, Math.floor((resized.get_width() - cropWidth) / 2));
      const top = Math.max(0, Math.floor((resized.get_height() - cropHeight) / 2));
      const cropped = photon.crop(resized, left, top, left + cropWidth, top + cropHeight);
      resized.free();
      return cropped;
    }
    return resized;
  } catch (error) {
    resized.free();
    throw error;
  }
}

function scanRgbaTransparency(pixels: Uint8Array): boolean {
  for (let offset = 3; offset < pixels.length; offset += 4) {
    if ((pixels[offset] ?? 255) < 255) {
      return true;
    }
  }
  return false;
}

async function readPhotonTransparency(
  buffer: Buffer,
  header: ImageProbe,
  maxInputPixels: number,
): Promise<ImageTransparency> {
  const { image } = await loadOrientedPhotonImage(buffer, maxInputPixels, false, "transparency");
  try {
    const hasTransparentPixels = scanRgbaTransparency(image.get_raw_pixels());
    return {
      hasAlphaChannel: header.hasAlpha === true || hasTransparentPixels,
      hasTransparentPixels,
    };
  } finally {
    image.free();
  }
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/** Encode raw RGBA pixels as PNG. This low-level helper writes no metadata chunks. */
export function encodePngRgba(
  pixels: Uint8Array,
  width: number,
  height: number,
  compressionLevel = 6,
): Buffer {
  normalizePositiveInteger(width, "width");
  normalizePositiveInteger(height, "height");
  if (pixels.byteLength !== width * height * 4) {
    throw rastermillError("RASTERMILL_BAD_OPTION", "pixels length must equal width * height * 4");
  }
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const source = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  for (let row = 0; row < height; row += 1) {
    const rawOffset = row * (stride + 1);
    raw[rawOffset] = 0;
    source.copy(raw, rawOffset + 1, row * stride, row * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: clampInteger(compressionLevel, 0, 9) })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function backendsForFormat(
  format: EncodedImageFormat,
  execution: ImageExecutionMode,
  options: { webpQuality?: boolean } = {},
): ImageBackend[] {
  const backends: ImageBackend[] = [];
  if (execution !== "external" && !(format === "webp" && options.webpQuality)) {
    backends.push("photon");
  }
  if (execution === "internal") return backends;

  if (format !== "webp" && process.platform === "win32") {
    backends.push("windows-native");
  } else if (format !== "webp" && format !== "png" && process.platform === "darwin") {
    backends.push("sips");
  }
  backends.push("imagemagick", "graphicsmagick");
  if (format !== "png") backends.push("ffmpeg");
  return backends;
}

function classifyBackendError(error: unknown): "unavailable" | "undecodable" | "fatal" {
  if (error instanceof RastermillUnavailableError) {
    return "unavailable";
  }
  if (error instanceof RastermillError) {
    return "fatal";
  }
  const messages: string[] = [];
  const seen = new Set<Error>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    messages.push(current.message);
    if ("stderr" in current && typeof current.stderr === "string") messages.push(current.stderr);
    current = current.cause;
  }
  const detail = messages.join("\n").toLowerCase();
  if (
    [
      "cannot decode",
      "decode delegate",
      "decoder not found",
      "not available",
      "command not found",
      "cannot extract image from file",
      "does not convert heic",
      "enoent",
      "photon did not expose",
      "cannot find package '@silvia-odwyer/photon-node'",
      'cannot find package "@silvia-odwyer/photon-node"',
      "cannot find module '@silvia-odwyer/photon-node'",
      'cannot find module "@silvia-odwyer/photon-node"',
      "support for this compression format has not been built in",
      "unsupported image format",
    ].some((message) => detail.includes(message))
  )
    return "unavailable";
  return [
    "corrupt image",
    "improper image header",
    "insufficient image data",
    "invalid data found when processing input",
    "no images defined",
    "unexpected end-of-file",
    "unrecognized compression",
  ].some((message) => detail.includes(message))
    ? "undecodable"
    : "fatal";
}

async function runWithBackends<T>(
  format: EncodedImageFormat,
  options: ResolvedOptions,
  backendOptions: { webpQuality?: boolean; signal?: AbortSignal },
  fn: (backend: ImageBackend) => Promise<T>,
): Promise<T> {
  const errors: unknown[] = [];
  const backends = backendsForFormat(format, options.execution, backendOptions);
  for (const backend of backends) {
    backendOptions.signal?.throwIfAborted();
    try {
      return await fn(backend);
    } catch (error) {
      backendOptions.signal?.throwIfAborted();
      errors.push(error);
      if (backend === "photon") {
        discardPhotonAfterTrap(error);
      }
      const classification = classifyBackendError(error);
      if (classification === "unavailable") continue;
      if (backend !== "photon" && classification === "undecodable")
        throw rastermillError("RASTERMILL_UNDECODABLE", "Native image decoder rejected the input", {
          cause: error,
        });
      throw error;
    }
  }
  throw new RastermillUnavailableError(
    "encode",
    `Image processor unavailable for ${format} encoding; tried: ${backends.join(", ")}`,
    errors,
  );
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function pathCandidates(command: string): string[] {
  if (path.isAbsolute(command)) {
    return [command];
  }
  const paths = process.env.PATH?.split(path.delimiter).filter(Boolean) ?? [];
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT?.split(";").filter(Boolean) ?? [".EXE", ".CMD", ".BAT"])
      : [""];
  return paths.flatMap((dir) => extensions.map((ext) => path.join(dir, `${command}${ext}`)));
}

async function resolveExecutableFromPath(command: string): Promise<string | null> {
  for (const candidate of pathCandidates(command)) {
    try {
      if ((await stat(candidate)).isFile()) {
        if (process.platform !== "win32") await access(candidate, constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return null;
}

async function resolveExternalTool(
  backend: Exclude<ImageBackend, "photon">,
  options: ResolvedOptions,
) {
  for (const flavor of EXTERNAL_COMMANDS[backend]) {
    // Windows ships an unrelated convert.exe.
    if (flavor === "convert" && process.platform === "win32") continue;
    const command = await options.commandResolver(flavor);
    if (command) return { flavor, command };
  }
  return null;
}

function resolveTempPrefix(options: ResolvedOptions): string {
  const prefix =
    typeof options.tempPrefix === "function" ? options.tempPrefix() : options.tempPrefix;
  return validateTempPrefix(prefix);
}

async function withImageTemp<T>(
  options: ResolvedOptions,
  fn: (workspace: {
    path(name: string): string;
    write(name: string, buffer: Buffer): Promise<string>;
    read(name: string): Promise<Buffer>;
  }) => Promise<T>,
): Promise<T> {
  // Join only the directory so "." and ".." stay literal prefixes for mkdtemp.
  const dir = await mkdtemp(
    `${path.join(options.tempRootDir, path.sep)}${resolveTempPrefix(options)}`,
  );
  try {
    return await fn({
      path: (name) => path.join(dir, name),
      write: async (name, buffer) => {
        const target = path.join(dir, name);
        await writeFile(target, buffer);
        return target;
      },
      read: async (name) => await readFile(path.join(dir, name)),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runTool(
  command: string,
  args: string[],
  options: ResolvedOptions,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await execFileAsync(command, args, {
    timeout: options.timeoutMs,
    maxBuffer: options.maxProcessBufferBytes,
    ...(signal === undefined ? {} : { signal }),
  });
  signal?.throwIfAborted();
}

function buildFfmpegResizeFilter(target: ImageMetadata, fit: ResizeFit): string {
  if (fit === "cover") {
    return `scale=w=${target.width}:h=${target.height}:force_original_aspect_ratio=increase,crop=w=${target.width}:h=${target.height}`;
  }
  return `scale=w=${target.width}:h=${target.height}`;
}

function convertResizeArgs(native: NativeEncodeOptions): string[] {
  const size = `${native.target.width}x${native.target.height}`;
  if (native.fit === "cover") {
    return ["-resize", `${size}^`, "-gravity", "center", "-extent", size];
  }
  return ["-resize", `${size}!`];
}

function ffmpegTransformArgs(buffer: Buffer, native: NativeEncodeOptions) {
  const tiff = readTiffEncodedPage(buffer);
  const orientation = native.autoOrient === false ? null : tiff?.orientation;
  const filters: string[] = [];
  switch (orientation) {
    case 2:
      filters.push("hflip");
      break;
    case 3:
      filters.push("hflip", "vflip");
      break;
    case 4:
      filters.push("vflip");
      break;
    case 5:
      filters.push("transpose=clock", "hflip");
      break;
    case 6:
      filters.push("transpose=clock");
      break;
    case 7:
      filters.push("transpose=clock", "vflip");
      break;
    case 8:
      filters.push("transpose=cclock");
      break;
  }
  if (native.resize) {
    filters.push(buildFfmpegResizeFilter(native.target, native.fit));
  }
  return {
    inputArgs: tiff || native.autoOrient === false ? ["-noautorotate"] : [],
    outputArgs: filters.length > 0 ? ["-vf", filters.join(",")] : [],
  };
}

function sipsOrientationArgs(orientation: number): string[] {
  switch (orientation) {
    case 2:
      return ["-f", "horizontal"];
    case 3:
      return ["-r", "180"];
    case 4:
      return ["-f", "vertical"];
    case 5:
      return ["-r", "270", "-f", "horizontal"];
    case 6:
      return ["-r", "90"];
    case 7:
      return ["-r", "90", "-f", "horizontal"];
    case 8:
      return ["-r", "270"];
    default:
      return [];
  }
}

async function sipsApplyOrientation(
  command: string,
  buffer: Buffer,
  options: ResolvedOptions,
  signal?: AbortSignal,
): Promise<Buffer> {
  const orientation = readImageOrientation(buffer);
  const args = orientation ? sipsOrientationArgs(orientation) : [];
  if (args.length === 0) {
    return buffer;
  }
  return await withImageTemp(options, async (workspace) => {
    const input = await workspace.write("in.img", buffer);
    const output = workspace.path("out.jpg");
    await runTool(command, [...args, input, "--out", output], options, signal);
    return await workspace.read("out.jpg");
  });
}

const WINDOWS_NATIVE_RESIZE_SCRIPT = `
param(
  [string]$InputPath,
  [string]$OutputPath,
  [int]$Quality,
  [string]$Format,
  [int]$TargetWidth,
  [int]$TargetHeight,
  [int]$ScaledWidth,
  [int]$ScaledHeight,
  [int]$AutoOrient
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$source = [System.Drawing.Image]::FromFile($InputPath)
$scaled = $null
$bitmap = $null
$graphics = $null
try {
  try {
    if ($AutoOrient -eq 1 -and $source.PropertyIdList -contains 274) {
      $orientation = [BitConverter]::ToUInt16($source.GetPropertyItem(274).Value, 0)
      switch ($orientation) {
        2 { $source.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipX) }
        3 { $source.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }
        4 { $source.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipX) }
        5 { $source.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipX) }
        6 { $source.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }
        7 { $source.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipX) }
        8 { $source.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }
      }
      try { $source.RemovePropertyItem(274) } catch {}
    }
  } catch {}
  $width = $TargetWidth
  $height = $TargetHeight
  if ($width -le 0 -or $height -le 0) { throw 'Invalid image dimensions' }
  $drawWidth = if ($ScaledWidth -gt 0) { $ScaledWidth } else { $width }
  $drawHeight = if ($ScaledHeight -gt 0) { $ScaledHeight } else { $height }
  $pixelFormat = [System.Drawing.Imaging.PixelFormat]::Format24bppRgb
  if ($Format -eq 'png') {
    $pixelFormat = [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
  }
  $scaled = New-Object System.Drawing.Bitmap($drawWidth, $drawHeight, $pixelFormat)
  $graphics = [System.Drawing.Graphics]::FromImage($scaled)
  $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  if ($Format -eq 'png') {
    $graphics.Clear([System.Drawing.Color]::Transparent)
  } else {
    $graphics.Clear([System.Drawing.Color]::White)
  }
  $graphics.DrawImage($source, 0, 0, $drawWidth, $drawHeight)
  $graphics.Dispose()
  $graphics = $null
  $cropWidth = [Math]::Min($width, $drawWidth)
  $cropHeight = [Math]::Min($height, $drawHeight)
  $cropX = [Math]::Max(0, [int][Math]::Floor(($drawWidth - $cropWidth) / 2))
  $cropY = [Math]::Max(0, [int][Math]::Floor(($drawHeight - $cropHeight) / 2))
  if ($cropX -eq 0 -and $cropY -eq 0 -and $cropWidth -eq $drawWidth -and $cropHeight -eq $drawHeight) {
    $bitmap = $scaled
    $scaled = $null
  } else {
    $cropRect = New-Object System.Drawing.Rectangle($cropX, $cropY, $cropWidth, $cropHeight)
    $bitmap = $scaled.Clone($cropRect, $pixelFormat)
  }
  if ($Format -eq 'png') {
    $bitmap.Save($OutputPath, [System.Drawing.Imaging.ImageFormat]::Png)
  } else {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
      Where-Object { $_.MimeType -eq 'image/jpeg' } |
      Select-Object -First 1
    if ($null -eq $codec) { throw 'JPEG encoder not available' }
    $encoder = [System.Drawing.Imaging.Encoder]::Quality
    $encoderParam = New-Object System.Drawing.Imaging.EncoderParameter($encoder, [int64]$Quality)
    $encoderParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
    try {
      $encoderParams.Param[0] = $encoderParam
      $bitmap.Save($OutputPath, $codec, $encoderParams)
    } finally {
      $encoderParam.Dispose()
      $encoderParams.Dispose()
    }
  }
} finally {
  if ($null -ne $graphics) { $graphics.Dispose() }
  if ($null -ne $bitmap) { $bitmap.Dispose() }
  if ($null -ne $scaled) { $scaled.Dispose() }
  $source.Dispose()
}
`;

async function windowsNativeResize(
  command: string,
  buffer: Buffer,
  native: NativeEncodeOptions,
  options: ResolvedOptions,
): Promise<Buffer> {
  const { format } = native;
  const probe = probeBufferHeader(buffer);
  if (probe?.format === "heif" || probe?.format === "avif") {
    throw new Error("Windows native image backend does not convert HEIC to JPEG");
  }
  if (probe?.format === "webp") {
    throw new Error("Windows native image backend cannot decode WebP");
  }
  return await withImageTemp(options, async (workspace) => {
    const scriptPath = await workspace.write(
      "resize.ps1",
      Buffer.from(WINDOWS_NATIVE_RESIZE_SCRIPT, "utf8"),
    );
    const input = await workspace.write("in.img", buffer);
    const outputName = format === "png" ? "out.png" : "out.jpg";
    const output = workspace.path(outputName);
    await runTool(
      command,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        input,
        output,
        String(native.quality),
        format,
        String(native.target.width),
        String(native.target.height),
        String(native.scaledTarget.width),
        String(native.scaledTarget.height),
        native.autoOrient === false ? "0" : "1",
      ],
      options,
      native.signal,
    );
    return await workspace.read(outputName);
  });
}

async function encodeExternal(
  backend: Exclude<ImageBackend, "photon">,
  buffer: Buffer,
  native: NativeEncodeOptions,
  options: ResolvedOptions,
): Promise<Buffer> {
  const { format, quality, resize } = native;
  const tool = await resolveExternalTool(backend, options);
  if (!tool) {
    const suffix =
      format === "jpeg" ? "" : format === "png" ? " for PNG encoding" : " for WebP encoding";
    throw new Error(`Image backend ${backend} is not available${suffix}`);
  }
  if (tool.flavor === "powershell") {
    return await windowsNativeResize(tool.command, buffer, native, options);
  }
  return await withImageTemp(options, async (workspace) => {
    const source =
      tool.flavor === "sips" && native.autoOrient
        ? await sipsApplyOrientation(tool.command, buffer, options, native.signal)
        : buffer;
    const input = await workspace.write("in.img", source);
    const outputName = format === "jpeg" ? "out.jpg" : format === "webp" ? "out.webp" : "out.png";
    const output = workspace.path(outputName);
    if (tool.flavor === "sips") {
      const resizeArgs = !resize
        ? []
        : native.fit === "cover"
          ? [
              "-z",
              String(native.scaledTarget.height),
              String(native.scaledTarget.width),
              "--cropToHeightWidth",
              String(native.target.height),
              String(native.target.width),
            ]
          : ["-z", String(native.target.height), String(native.target.width)];
      const args = [
        ...resizeArgs,
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        String(quality),
        input,
        "--out",
        output,
      ];
      await runTool(tool.command, args, options, native.signal);
    } else if (tool.flavor === "ffmpeg") {
      const qualityArgs =
        format === "jpeg"
          ? ["-q:v", String(clampInteger(31 - quality * 0.29, 2, 31))]
          : ["-quality", String(quality)];
      const transform = ffmpegTransformArgs(buffer, native);
      await runTool(
        tool.command,
        [
          "-nostdin",
          "-y",
          ...transform.inputArgs,
          "-i",
          input,
          "-map_metadata",
          "-1",
          ...transform.outputArgs,
          "-frames:v",
          "1",
          ...qualityArgs,
          output,
        ],
        options,
        native.signal,
      );
    } else {
      const args = [
        ...(tool.flavor === "gm" ? ["convert"] : []),
        `${input}[0]`,
        ...(native.autoOrient ? ["-auto-orient"] : []),
        ...(resize ? convertResizeArgs(native) : []),
      ];
      if (format === "png" && native.compressionLevel !== undefined && tool.flavor !== "gm") {
        args.push(
          "-define",
          `png:compression-level=${clampInteger(native.compressionLevel, 0, 9)}`,
        );
      }
      args.push("-strip");
      if (format !== "png") args.push("-quality", String(quality));
      args.push(output);
      await runTool(tool.command, args, options, native.signal);
    }
    return await workspace.read(outputName);
  });
}

function readRequiredEncodedMetadata(data: Buffer, format: EncodedImageFormat): ImageMetadata {
  const metadata = probeBufferHeader(data);
  if (!metadata) {
    throw rastermillError("RASTERMILL_UNDECODABLE", `Unable to read ${format} output dimensions`);
  }
  if (metadata.format !== format) {
    throw rastermillError(
      "RASTERMILL_UNDECODABLE",
      `Expected ${format} output, received ${metadata.format}`,
    );
  }
  return metadata;
}

function stripJpegMetadata(data: Buffer): Buffer {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    return data;
  }
  const chunks: Buffer[] = [data.subarray(0, 2)];
  let offset = 2;
  while (offset + 1 < data.length) {
    if (data[offset] !== 0xff) {
      chunks.push(data.subarray(offset));
      break;
    }
    let markerOffset = offset;
    while (markerOffset < data.length && data[markerOffset] === 0xff) {
      markerOffset += 1;
    }
    if (markerOffset >= data.length) {
      break;
    }
    const marker = data[markerOffset] ?? 0;
    const segmentStart = offset;
    const payloadStart = markerOffset + 1;
    if (marker === 0xda) {
      chunks.push(data.subarray(segmentStart));
      break;
    }
    if (marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(data.subarray(segmentStart, payloadStart));
      offset = payloadStart;
      continue;
    }
    if (payloadStart + 2 > data.length) {
      chunks.push(data.subarray(segmentStart));
      break;
    }
    const length = data.readUInt16BE(payloadStart);
    const segmentEnd = payloadStart + length;
    if (length < 2 || segmentEnd > data.length) {
      chunks.push(data.subarray(segmentStart));
      break;
    }
    const isMetadataSegment = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
    if (!isMetadataSegment) {
      chunks.push(data.subarray(segmentStart, segmentEnd));
    }
    offset = segmentEnd;
  }
  return chunks.length === 1 ? data : Buffer.concat(chunks);
}

function isEncodedImageFormat(format: unknown): format is EncodedImageFormat {
  return format === "jpeg" || format === "png" || format === "webp";
}

function mimeTypeForEncodedFormat(format: EncodedImageFormat): EncodedImage["mimeType"] {
  return format === "jpeg" ? "image/jpeg" : format === "png" ? "image/png" : "image/webp";
}

function base64EncodedLength(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

function hasByteBudget(options: ByteBudgetOptions): boolean {
  return options.maxBytes !== undefined || options.maxBase64Bytes !== undefined;
}

function normalizeByteBudget(options: ByteBudgetOptions): number {
  const rawBudgets: number[] = [];
  if (options.maxBytes !== undefined) {
    rawBudgets.push(normalizePositiveInteger(options.maxBytes, "maxBytes"));
  }
  if (options.maxBase64Bytes !== undefined) {
    const maxBase64Bytes = normalizePositiveInteger(options.maxBase64Bytes, "maxBase64Bytes");
    rawBudgets.push(Math.floor(maxBase64Bytes / 4) * 3);
  }
  if (rawBudgets.length === 0) {
    throw rastermillError(
      "RASTERMILL_BAD_OPTION",
      "At least one byte budget is required for budgeted encoding",
    );
  }
  return Math.min(...rawBudgets);
}

function encodedImage(
  data: Buffer,
  format: EncodedImageFormat,
  metadataStatus: EncodedImageMetadataStatus,
): EncodedImage {
  const output =
    metadataStatus === "stripped" && format === "jpeg" ? stripJpegMetadata(data) : data;
  const metadata = readRequiredEncodedMetadata(output, format);
  return {
    data: output,
    format,
    mimeType: mimeTypeForEncodedFormat(format),
    width: metadata.width,
    height: metadata.height,
    bytes: output.length,
    base64Bytes: base64EncodedLength(output.length),
    metadata: metadataStatus,
    resized: false,
    chosen: { format },
  };
}

function canReuseInputEncoding(
  header: ImageProbe,
  target: ImageMetadata,
  options: SpecificEncodeOptions,
): boolean {
  if (options.metadata !== "preserve" || header.format !== options.format) {
    return false;
  }
  if (
    options.format === "png"
      ? options.compressionLevel !== undefined
      : options.quality !== undefined
  ) {
    return false;
  }
  if (options.autoOrient !== false && header.orientation !== null && header.orientation !== 1) {
    return false;
  }
  return target.width === header.width && target.height === header.height;
}

function encodeAutoOptions(
  options: AutoPolicyEncodeOptions,
): Required<Pick<AutoPolicyEncodeOptions, "opaque" | "transparent" | "transparency">> &
  Omit<AutoPolicyEncodeOptions, "opaque" | "transparent" | "transparency"> {
  return {
    ...options,
    opaque: options.opaque ?? { format: "jpeg" },
    transparent: options.transparent ?? { format: "png" },
    transparency: options.transparency ?? "auto",
  };
}

function encodeAutoFormatOptions(
  formatOptions: EncodeFormatPreference,
  options: AutoPolicyEncodeOptions,
): BudgetEncodeOptions {
  return {
    ...formatOptions,
    ...(options.resize === undefined ? {} : { resize: options.resize }),
    ...(options.autoOrient === undefined ? {} : { autoOrient: options.autoOrient }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options.maxBase64Bytes === undefined ? {} : { maxBase64Bytes: options.maxBase64Bytes }),
    ...(options.search === undefined ? {} : { search: options.search }),
  };
}

function searchAxis(search: EncodeSearchOptions | undefined, axis: keyof EncodeSearchOptions) {
  const values = search?.[axis];
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.length === 0) {
    throw rastermillError("RASTERMILL_BAD_OPTION", `search.${axis} must be a nonempty list`);
  }
  // Invalid sizes are skipped individually during the resize search.
  if (axis !== "maxSide") {
    for (const value of values) {
      if (!Number.isFinite(value)) {
        throw rastermillError("RASTERMILL_BAD_OPTION", `search.${axis} must contain numbers`);
      }
    }
  }
  return values;
}

function searchSettings(options: BudgetEncodeOptions) {
  const { search } = options;
  if (options.format === "png") {
    const levels = searchAxis(search, "compressionLevel") ?? DEFAULT_PNG_COMPRESSION_LEVELS;
    return levels.map((compressionLevel) => ({ compressionLevel }));
  }
  const qualities = searchAxis(search, "quality");
  if (qualities) return qualities.map((quality) => ({ quality }));
  if (options.format === "webp" && options.quality === undefined) return [{}];
  return [DEFAULT_JPEG_QUALITY, 75, 65, 55, 45, 35].map((quality) => ({ quality }));
}

function resizeForSearchMaxSide(
  resize: ResizeOptions | undefined,
  rawMaxSide: number,
  metadata: ImageMetadata,
): ResizeOptions {
  const maxSide = normalizePositiveInteger(rawMaxSide, "search.maxSide");
  const normalized = normalizeResizeOptions(resize);
  const target = finalDimensions(metadata, normalized);
  const targetMaxSide = Math.max(target.width, target.height);
  if (targetMaxSide <= maxSide) {
    return resize ?? {};
  }
  const scale = maxSide / targetMaxSide;
  return {
    fit: normalized.fit,
    width: Math.max(1, Math.floor(target.width * scale)),
    height: Math.max(1, Math.floor(target.height * scale)),
    enlarge: resize?.enlarge === true,
  };
}

function defaultSearchMaxSides(
  resize: ResizeOptions | undefined,
  metadata: ImageMetadata,
): number[] {
  const normalized = normalizeResizeOptions(resize ?? { maxSide: DEFAULT_SEARCH_SIDES[0] });
  const target = finalDimensions(metadata, normalized);
  const resizeMaxSide = Math.max(target.width, target.height);
  const fractions = [0.75, 0.5, 0.375, 0.25, 0.1875, 0.125];
  const candidates = [
    resizeMaxSide,
    ...DEFAULT_SEARCH_SIDES.filter((side) => side < resizeMaxSide),
    ...fractions.map((fraction) => Math.max(1, Math.floor(resizeMaxSide * fraction))),
  ];
  return [...new Set(candidates)].sort((a, b) => b - a);
}

async function inspectImageTransparency(
  rastermill: Rastermill,
  buffer: Buffer,
  header: ImageProbe | null,
): Promise<ImageTransparency> {
  if (header?.hasAlpha === false) {
    return { hasAlphaChannel: false, hasTransparentPixels: false };
  }
  try {
    return await rastermill.transparency(buffer);
  } catch (error) {
    if (isRastermillUnavailableError(error) && header?.hasAlpha === true) {
      return { hasAlphaChannel: true, hasTransparentPixels: true };
    }
    throw error;
  }
}

function headerTransparencyHint(header: ImageProbe | null): ImageTransparency {
  return {
    hasAlphaChannel: header?.hasAlpha === true,
    hasTransparentPixels: false,
  };
}

function shouldAutoInspectTransparency(header: ImageProbe | null): boolean {
  if (!header || header.hasAlpha === false) {
    return false;
  }
  return header.format === "png" || header.format === "gif" || header.format === "webp";
}

async function resolveAutoTransparency(
  rastermill: Rastermill,
  mode: EncodeTransparencyMode,
  buffer: Buffer,
  header: ImageProbe | null,
): Promise<ImageTransparency> {
  if (mode === "flatten") {
    return headerTransparencyHint(header);
  }
  if (mode === "auto" && !shouldAutoInspectTransparency(header)) {
    return headerTransparencyHint(header);
  }
  return await inspectImageTransparency(rastermill, buffer, header);
}

function bestChosen(
  out: EncodedImage,
  transparency: NonNullable<EncodedImage["chosen"]["transparency"]>,
): EncodedImage {
  return {
    ...out,
    chosen: {
      ...out.chosen,
      transparency,
    },
  };
}

function isAutoEncodeOptions(options: EncodeOptions): options is AutoEncodeOptions {
  return options.format === undefined || options.format === "auto";
}

function resizeForLimits(
  buffer: Buffer,
  requested: ResizeOptions | undefined,
  limits: ImageDimensionLimits,
  autoOrient: boolean,
  maxInputPixels: number,
): ResizeOptions | undefined {
  const metadata = assertHeaderPixelBudget(buffer, maxInputPixels);
  const orientedMetadata = autoOrientedMetadata(buffer, metadata, autoOrient);
  const normalizedLimits = normalizeDimensionLimits(limits);
  const requestedResize = normalizeResizeOptions(requested);
  const requestedDimensions = finalDimensions(orientedMetadata, requestedResize);
  const limitResize = resizeForDimensionLimits(requestedDimensions, normalizedLimits);
  if (limitResize === null) {
    return requested;
  }
  const clampedDimensions = finalDimensions(
    requestedDimensions,
    normalizeResizeOptions(limitResize),
  );
  return {
    fit: requested?.fit ?? "inside",
    width: clampedDimensions.width,
    height: clampedDimensions.height,
    enlarge: requested?.enlarge === true,
  };
}

function validateTuning(preference: EncodeFormatPreference) {
  const value = preference.format === "png" ? preference.compressionLevel : preference.quality;
  if (value !== undefined && !Number.isFinite(value)) {
    throw rastermillError("RASTERMILL_BAD_OPTION", "quality and compressionLevel must be numbers");
  }
}

function validateEncodeOptions(options: EncodeOptions): void {
  function choice(name: string, value: unknown, allowed: readonly string[]) {
    if (value !== undefined && (typeof value !== "string" || !allowed.includes(value))) {
      throw rastermillError(
        "RASTERMILL_BAD_OPTION",
        `${name} must be one of ${allowed.join(", ")}`,
      );
    }
  }
  choice("resize.fit", options.resize?.fit, ["inside", "cover", "fill"]);
  choice("metadata", options.metadata, ["strip", "preserve"]);
  if (isAutoEncodeOptions(options)) {
    choice("transparency", options.transparency, ["auto", "prefer", "preserve", "flatten"]);
    if (options.opaque !== undefined && !isEncodedImageFormat(options.opaque?.format)) {
      throw rastermillError("RASTERMILL_BAD_OPTION", "opaque.format must be jpeg, png, or webp");
    }
    if (
      options.transparent !== undefined &&
      !["png", "webp"].includes(options.transparent?.format)
    ) {
      throw rastermillError("RASTERMILL_BAD_OPTION", "transparent.format must be png or webp");
    }
    if (options.opaque) validateTuning(options.opaque);
    if (options.transparent) validateTuning(options.transparent);
  } else {
    validateTuning(options);
  }
}

function createProcessor(options: ResolvedOptions): Rastermill {
  const rastermill: RastermillInternal = {
    async probe(input) {
      const buffer = toBuffer(input);
      const header = probeBufferHeader(buffer);
      if (header) {
        try {
          validatePixelBudget(header, options.maxInputPixels);
          return header;
        } catch {
          return null;
        }
      }
      return null;
    },

    async transparency(input) {
      const buffer = toBuffer(input);
      const header = assertHeaderPixelBudget(buffer, options.maxInputPixels);
      if (header.hasAlpha === false) {
        return {
          hasAlphaChannel: false,
          hasTransparentPixels: false,
        };
      }
      if (options.execution === "external") {
        throw new RastermillUnavailableError(
          "transparency",
          "Internal image processing is disabled for transparency inspection",
        );
      }
      try {
        return await readPhotonTransparency(buffer, header, options.maxInputPixels);
      } catch (error) {
        if (error instanceof RastermillUnavailableError) {
          throw error;
        }
        if (classifyBackendError(error) === "unavailable") {
          throw new RastermillUnavailableError(
            "transparency",
            "Image processor unavailable for transparency inspection; tried: photon",
            [error],
          );
        }
        throw error;
      }
    },

    async encode(input, rawOptions) {
      const encodeOptions: EncodeOptions = { ...rawOptions };
      encodeOptions.signal?.throwIfAborted();
      validateEncodeOptions(encodeOptions);
      const buffer = toBuffer(input);
      if (isAutoEncodeOptions(encodeOptions)) {
        if (encodeOptions.limits) {
          const { format: _format, ...optionsWithoutFormat } = encodeOptions;
          return await rastermill.encodeWithLimits(buffer, {
            ...optionsWithoutFormat,
            limits: encodeOptions.limits,
          });
        }
        return await rastermill.encodeAuto(buffer, encodeOptions);
      }

      const resize = encodeOptions.limits
        ? resizeForLimits(
            buffer,
            encodeOptions.resize,
            encodeOptions.limits,
            encodeOptions.autoOrient !== false,
            options.maxInputPixels,
          )
        : undefined;
      const exactOptions = resize === undefined ? encodeOptions : { ...encodeOptions, resize };
      if (hasByteBudget(exactOptions)) {
        return await rastermill.encodeWithBudget(buffer, exactOptions);
      }
      return await rastermill.encodeDirect(buffer, exactOptions);
    },

    async encodeDirect(buffer, encodeOptions) {
      encodeOptions.signal?.throwIfAborted();
      if (!isEncodedImageFormat(encodeOptions.format)) {
        throw rastermillError("RASTERMILL_BAD_OPTION", "Output format must be jpeg, png, or webp");
      }
      const header = assertHeaderPixelBudget(buffer, options.maxInputPixels);
      const bmpDisposition = readBmpEncodeDisposition(buffer);
      if (bmpDisposition === "invalid") {
        throw rastermillError("RASTERMILL_UNDECODABLE", "Invalid or truncated BMP input");
      }
      if (Buffer.isBuffer(bmpDisposition) && options.execution !== "external") {
        try {
          const { image } = await loadOrientedPhotonImage(
            bmpDisposition,
            options.maxInputPixels,
            false,
          );
          image.free();
        } catch (error) {
          if (options.execution !== "auto" || classifyBackendError(error) !== "unavailable") {
            throw error;
          }
        }
      }
      const orientedMetadata = autoOrientedMetadata(
        buffer,
        header,
        encodeOptions.autoOrient !== false,
      );
      const resize = normalizeResizeOptions(encodeOptions.resize);
      const scaledTarget = scaledDimensions(orientedMetadata, resize);
      const target = croppedDimensions(scaledTarget, resize);
      assertOutputPixelBudget(scaledTarget, target, options.maxOutputPixels);
      if (canReuseInputEncoding(header, target, encodeOptions)) {
        return encodedImage(buffer, encodeOptions.format, "preserved");
      }
      const out = await runWithBackends(
        encodeOptions.format,
        options,
        {
          webpQuality: encodeOptions.format === "webp" && encodeOptions.quality !== undefined,
          ...(encodeOptions.signal === undefined ? {} : { signal: encodeOptions.signal }),
        },
        async (backend) => {
          if (backend === "photon") {
            const { photon, image } = await loadOrientedPhotonImage(
              buffer,
              options.maxInputPixels,
              encodeOptions.autoOrient !== false,
            );
            if (encodeOptions.signal?.aborted) {
              image.free();
              encodeOptions.signal.throwIfAborted();
            }
            const resized = resizePhotonImage(photon, image, resize);
            try {
              if (encodeOptions.format === "jpeg") {
                return encodedImage(
                  Buffer.from(
                    resized.get_bytes_jpeg(encodeOptions.quality ?? DEFAULT_JPEG_QUALITY),
                  ),
                  "jpeg",
                  "stripped",
                );
              }
              if (encodeOptions.format === "webp") {
                if (typeof resized.get_bytes_webp !== "function") {
                  throw new Error("Photon did not expose WebP encoding");
                }
                return encodedImage(Buffer.from(resized.get_bytes_webp()), "webp", "stripped");
              }
              return encodedImage(
                encodePngRgba(
                  resized.get_raw_pixels(),
                  resized.get_width(),
                  resized.get_height(),
                  encodeOptions.compressionLevel ?? DEFAULT_PNG_COMPRESSION_LEVEL,
                ),
                "png",
                "stripped",
              );
            } finally {
              resized.free();
            }
          }
          const { format, autoOrient, signal } = encodeOptions;
          const quality =
            format === "png"
              ? DEFAULT_JPEG_QUALITY
              : (encodeOptions.quality ?? DEFAULT_JPEG_QUALITY);
          const native: NativeEncodeOptions = {
            target,
            scaledTarget,
            fit: resize.fit,
            format,
            resize: format !== "jpeg" || encodeOptions.resize !== undefined,
            quality: clampInteger(quality, 1, 100),
            compressionLevel: format === "png" ? encodeOptions.compressionLevel : undefined,
            autoOrient: autoOrient !== false,
            signal,
          };
          return encodedImage(
            await encodeExternal(backend, buffer, native, options),
            format,
            "stripped",
          );
        },
      );
      encodeOptions.signal?.throwIfAborted();
      return {
        ...out,
        resized:
          target.width !== orientedMetadata.width || target.height !== orientedMetadata.height,
      };
    },

    async encodeWithBudget(buffer, encodeOptions) {
      const maxBytes = normalizeByteBudget(encodeOptions);
      const metadata = assertHeaderPixelBudget(buffer, options.maxInputPixels);
      const orientedMetadata = autoOrientedMetadata(
        buffer,
        metadata,
        encodeOptions.autoOrient !== false,
      );
      const sides = searchAxis(encodeOptions.search, "maxSide");
      const maxSides = sides
        ? [...sides]
        : defaultSearchMaxSides(encodeOptions.resize, orientedMetadata);
      const settings = searchSettings(encodeOptions);
      let smallest: BudgetEncodedImage | null = null;
      let firstEncodeError: unknown;
      for (const side of maxSides) {
        for (const tuning of settings) {
          try {
            const resize = resizeForSearchMaxSide(encodeOptions.resize, side, orientedMetadata);
            const out = await rastermill.encodeDirect(buffer, {
              ...encodeOptions,
              ...tuning,
              resize,
            });
            const candidate = {
              ...out,
              withinBudget: out.bytes <= maxBytes,
              chosen: { ...out.chosen, maxSide: side, ...tuning },
            };
            if (candidate.withinBudget) return candidate;
            if (!smallest || candidate.bytes < smallest.bytes) smallest = candidate;
          } catch (error) {
            encodeOptions.signal?.throwIfAborted();
            firstEncodeError ??= error;
          }
        }
      }
      if (smallest) {
        return smallest;
      }
      if (firstEncodeError) {
        throw firstEncodeError;
      }
      throw rastermillError("RASTERMILL_UNDECODABLE", "Failed to encode image within byte budget");
    },

    async encodeAuto(buffer, rawOptions) {
      const encodeOptions = encodeAutoOptions(rawOptions);
      const header = probeBufferHeader(buffer);
      const alpha = await resolveAutoTransparency(
        rastermill,
        encodeOptions.transparency,
        buffer,
        header,
      );
      const useTransparent = alpha.hasTransparentPixels && encodeOptions.transparency !== "flatten";
      const firstFormat = useTransparent ? encodeOptions.transparent : encodeOptions.opaque;
      const firstTransparency = useTransparent
        ? "preserved"
        : alpha.hasAlphaChannel
          ? "flattened"
          : "not-present";

      const firstOptions = encodeAutoFormatOptions(firstFormat, encodeOptions);
      if (!hasByteBudget(encodeOptions)) {
        return bestChosen(await rastermill.encodeDirect(buffer, firstOptions), firstTransparency);
      }

      const first = await rastermill.encodeWithBudget(buffer, firstOptions);
      if (!useTransparent || first.withinBudget || encodeOptions.transparency === "preserve") {
        return bestChosen(first, firstTransparency);
      }
      const flattened = await rastermill.encodeWithBudget(
        buffer,
        encodeAutoFormatOptions(encodeOptions.opaque, encodeOptions),
      );
      return bestChosen(flattened, alpha.hasAlphaChannel ? "flattened" : "not-present");
    },

    async encodeWithLimits(buffer, { limits: rawLimits, ...encodeOptions }) {
      const header = probeBufferHeader(buffer);
      const limits = normalizeDimensionLimits(rawLimits);
      const requestedResize = encodeOptions.resize;
      const effectiveResize = resizeForLimits(
        buffer,
        requestedResize,
        limits,
        encodeOptions.autoOrient !== false,
        options.maxInputPixels,
      );
      if (
        !effectiveResize &&
        !hasByteBudget(encodeOptions) &&
        encodeOptions.transparency !== "flatten" &&
        header
      ) {
        if (isEncodedImageFormat(header.format)) {
          const out = await rastermill.encodeDirect(buffer, {
            format: header.format,
            ...(encodeOptions.autoOrient === undefined
              ? {}
              : { autoOrient: encodeOptions.autoOrient }),
            metadata: encodeOptions.metadata ?? "preserve",
            ...(encodeOptions.signal === undefined ? {} : { signal: encodeOptions.signal }),
          });
          return {
            ...bestChosen(out, header.hasAlpha === true ? "preserved" : "not-present"),
            resized: false,
          };
        }
      }
      return await rastermill.encodeAuto(buffer, {
        ...encodeOptions,
        ...(effectiveResize === undefined ? {} : { resize: effectiveResize }),
      });
    },
  };
  return rastermill;
}

/** Create a Rastermill processor with explicit execution, safety limits, temp, timeout, and command-resolution settings. */
export function createRastermill(options: RastermillOptions = {}): Rastermill {
  return createProcessor(normalizeOptions(options));
}

let defaultRastermill: Rastermill | null = null;

function getDefaultRastermill(): Rastermill {
  defaultRastermill ??= createRastermill();
  return defaultRastermill;
}

/** Default-instance `probe`. Use `createRastermill` for custom limits or execution boundaries. */
export async function probe(input: ImageInput): Promise<ImageProbe | null> {
  return await getDefaultRastermill().probe(input);
}

/** Default-instance `transparency`. Uses Photon only and does not spawn native tools. */
export async function transparency(input: ImageInput): Promise<ImageTransparency> {
  return await getDefaultRastermill().transparency(input);
}

/** Default-instance `encode`. Metadata is stripped unless `metadata: "preserve"` can return the original bytes unchanged. */
export async function encode(input: ImageInput, options?: EncodeOptions): Promise<EncodedImage> {
  return await getDefaultRastermill().encode(input, options);
}
