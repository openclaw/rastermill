# `encode`

`encode(input, options?)` is Rastermill's single write path. Options decide
whether it performs an exact-format encode, automatic opaque-vs-transparent
format selection, byte-budget search, dimension-limit fitting, or a combination
of those.

```ts
const jpeg = await rastermill.encode(input, {
  format: "jpeg",
  resize: { maxSide: 1600 },
  quality: 85,
});
// => { data, format: "jpeg", mimeType: "image/jpeg", width, height, bytes, base64Bytes, metadata, resized, chosen }
```

Calling `encode(input)` or `encode(input, { format: "auto" })` uses the default
automatic policy: opaque output becomes JPEG, transparent output becomes PNG,
and transparency is inspected only when the input format makes that useful.

## Exact Format

Use `format: "jpeg" | "png" | "webp"` to select a specific output format.
Requesting an unsupported output such as GIF or BMP throws
`RASTERMILL_BAD_OPTION` before Rastermill looks for an encoder.

```ts
const png = await rastermill.encode(input, {
  format: "png",
  resize: { width: 512, height: 512, fit: "cover" },
  compressionLevel: 9,
});
```

```ts
type EncodeOptions =
  | {
      format: "jpeg";
      resize?: ResizeOptions;
      quality?: number; // 1-100, default 85
      limits?: ImageDimensionLimits;
      maxBytes?: number;
      maxBase64Bytes?: number;
      search?: EncodeSearchOptions;
      autoOrient?: boolean; // default true
      metadata?: "strip" | "preserve"; // default "strip"
      signal?: AbortSignal;
    }
  | {
      format: "png";
      resize?: ResizeOptions;
      compressionLevel?: number; // 0-9, default 6
      limits?: ImageDimensionLimits;
      maxBytes?: number;
      maxBase64Bytes?: number;
      search?: EncodeSearchOptions;
      autoOrient?: boolean;
      metadata?: "strip" | "preserve";
      signal?: AbortSignal;
    }
  | {
      format: "webp";
      resize?: ResizeOptions;
      quality?: number; // 1-100, requires external execution
      limits?: ImageDimensionLimits;
      maxBytes?: number;
      maxBase64Bytes?: number;
      search?: EncodeSearchOptions;
      autoOrient?: boolean;
      metadata?: "strip" | "preserve";
      signal?: AbortSignal;
    };
```

Format-specific options are part of the discriminated union: `quality` is only
valid for JPEG/WebP, and `compressionLevel` is only valid for PNG. WebP quality
requires `execution: "auto"` with a native backend available, or
`execution: "external"`; Photon's `get_bytes_webp()` has no quality parameter.

## Auto Format

Use `format: "auto"` when Rastermill should pick between an opaque output and a
transparency-preserving output:

```ts
const out = await rastermill.encode(input, {
  format: "auto",
  resize: { maxSide: 1600 },
  opaque: { format: "jpeg", quality: 85 },
  transparent: { format: "png", compressionLevel: 9 },
  transparency: "prefer",
});
```

```ts
type FormatPreference =
  | { format: "jpeg"; quality?: number }
  | { format: "png"; compressionLevel?: number }
  | { format: "webp"; quality?: number };

type TransparentFormatPreference =
  | { format: "png"; compressionLevel?: number }
  | { format: "webp"; quality?: number };

type AutoEncodeOptions = {
  format?: "auto";
  opaque?: FormatPreference;
  transparent?: TransparentFormatPreference;
  transparency?: "auto" | "prefer" | "preserve" | "flatten";
  resize?: ResizeOptions;
  limits?: ImageDimensionLimits;
  maxBytes?: number;
  maxBase64Bytes?: number;
  search?: EncodeSearchOptions;
  autoOrient?: boolean;
  metadata?: "strip" | "preserve";
  signal?: AbortSignal;
};
```

`transparency` controls alpha handling:

- **`auto`** (default) inspects transparent pixels only for known in-process
  alpha-capable formats (`png`, `gif`, `webp`), otherwise uses the header hint
  and chooses the opaque output.
- **`prefer`** tries the transparent format first, then tries the opaque format
  if the first result exceeds the byte budget.
- **`preserve`** keeps the transparent format for transparent inputs. If no candidate fits, the
  result is the smallest transparent candidate with `withinBudget: false`.
- **`flatten`** always uses the opaque output.

`chosen.transparency` reports what happened:

- **`preserved`** means a transparent output format was selected.
- **`flattened`** means the input had an alpha channel or transparent pixels and
  Rastermill chose the opaque output.
- **`not-present`** means no alpha was detected from the inspected/header facts.

For output with no alpha channel, use the default `opaque: { format: "jpeg" }`.
If you select PNG or WebP for `opaque`, transparent pixels can survive encoding
even when `chosen.transparency` is `"flattened"`.

## Byte Budgets

Add `maxBytes` to budget the raw output bytes, or `maxBase64Bytes` to budget the
base64 payload length that messaging/model APIs often enforce. For a given
format, Rastermill returns the first candidate that fits. If none fits, it
returns the smallest candidate for that format with `withinBudget: false`.

When Rastermill detects transparent pixels, `transparency: "auto"` and
`"prefer"` try the opaque format if the transparent format exceeds the
budget. Rastermill returns the opaque result even if it is larger. Use
`transparency: "preserve"` to keep the transparent result.

```ts
const out = await rastermill.encode(input, {
  format: "jpeg",
  maxBytes: 500_000,
  search: {
    maxSide: [1600, 1280, 1024],
    quality: [85, 75, 65],
  },
});
```

```ts
const modelPayload = await rastermill.encode(input, {
  format: "auto",
  maxBase64Bytes: 4_500_000,
  limits: { maxWidth: 2000, maxHeight: 2000 },
  opaque: { format: "jpeg", quality: 80 },
  transparency: "flatten",
});
```

With the default size search and no `resize` option, Rastermill starts at the
input’s longest side, capped at 2048 pixels, and tries smaller sizes as needed.

Omit a search axis for its default candidates. Supply a nonempty list of numbers for each axis used by the chosen format. Individual invalid sizes are skipped when another size works. Quality and compression settings must be finite numbers. Blank resize, metadata, format and transparency choices throw `RASTERMILL_BAD_OPTION` before codec selection.

The output format determines which axes apply.

- JPEG/WebP search `quality` and `maxSide`.
- PNG searches `compressionLevel` and `maxSide`.
- WebP quality search requires an external backend; internal Photon WebP can
  only participate in resize-only searches. Omit both `quality` and
  `search.quality` to search dimensions using Photon's fixed-quality encoder.

Every result includes `bytes`, `base64Bytes`, and `chosen`. Only requests with
`maxBytes` or `maxBase64Bytes` also return `withinBudget`.

## Dimension Limits

Add `limits` when dimensions are the primary constraint:

```ts
const out = await rastermill.encode(input, {
  format: "auto",
  limits: { maxWidth: 4096, maxHeight: 4096, maxPixels: 20_000_000 },
  opaque: { format: "jpeg", quality: 92 },
  transparent: { format: "png", compressionLevel: 9 },
});
```

At least one of `limits.maxWidth`, `limits.maxHeight`, or `limits.maxPixels` is
required. If a JPEG, PNG, or WebP already fits, auto mode can return the
original bytes with `metadata: "preserved"` and `resized: false`. This applies
when no resize, byte budget, flattening, or orientation correction is needed.
Pass `metadata: "strip"` to force re-encoding.

Exact-format mode may also use `limits`; Rastermill combines explicit `resize`
with the computed non-enlarging limit resize before encoding.

## Resize

```ts
type ResizeOptions = {
  fit?: "inside" | "cover" | "fill";
  maxSide?: number;
  width?: number;
  height?: number;
  enlarge?: boolean; // default false
};
```

- **`inside`** (default) scales to fit within the given box (`maxSide`, or
  `width`/`height`), preserving aspect ratio.
- **`cover`** scales to cover the target box, then center-crops. Use `maxSide`
  for a square crop, or pass both `width` and `height`.
- **`fill`** stretches to exactly `width x height`.
- Omit `resize` entirely to re-encode at the original size. This is how you do a
  straight format conversion.

Windows-native JPEG conversion also works without `resize`; supported inputs
keep their dimensions unless auto-orientation swaps the axes. HEIC/AVIF and WebP
fall through to a compatible external codec.

By default the image is never enlarged; set `enlarge: true` to allow upscaling.
Cover crops are centered on both axes, including with the Windows-native backend.
Use `fill` when stretching to the requested dimensions is intentional.

## Metadata

Metadata is stripped by default. `metadata: "preserve"` is deliberately narrow:
it only preserves metadata when Rastermill can return the original bytes
unchanged. Photon does not expose EXIF/GPS/ICC/XMP read, write, or copy APIs, so
any actual decode, resize, orientation, conversion, or quality/compression
change returns fresh bytes with `metadata: "stripped"`.

## Format Conversion

There is no separate convert method. Decode-and-encode is just `encode` with no
resize:

```ts
const jpeg = await rastermill.encode(heicBuffer, { format: "jpeg" });
```

Photon can't decode HEIC/AVIF, so `execution: "auto"` falls through to a native
tool (`sips`, ImageMagick, GraphicsMagick, or ffmpeg). If none is available you
get a [`RastermillUnavailableError`](./error-handling.md).

## Orientation

JPEG EXIF and TIFF orientation are applied by default so the output pixels are
upright. For a multi-page TIFF, encoding uses the first page's dimensions and
orientation, while the input pixel budget still checks the largest page. FFmpeg applies TIFF
rotation and reflection explicitly before resizing.
Pass `autoOrient: false` to keep the original pixel layout. HEIC/AVIF orientation
is delegated to the native backend and may vary by tool.

Orientation is pixel work, not metadata preservation. If Rastermill applies
orientation, the output is re-encoded and reports `metadata: "stripped"`.

## Cancellation

Pass an `AbortSignal` in `signal` to cancel encoding. An already-aborted signal
rejects before processing, including metadata passthrough. Cancellation stops
native processes and byte-budget searches; a cancelled search rejects instead
of returning a candidate produced before cancellation. In-process pixel work is
synchronous, so cancellation is checked at asynchronous boundaries.

## Pixel Budgets

`encode` enforces both budgets: the decoded input must be within
`limits.inputPixels`, and the projected resize target must be within
`limits.outputPixels`. Violations throw before any backend runs. See
[Configuration](./configuration.md).
