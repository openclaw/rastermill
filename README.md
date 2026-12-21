# Rastermill

![Rastermill banner](docs/assets/readme-banner.jpg)

Inspect, resize and convert images in Node.js 22 or later. Rastermill uses
Photon in process and can fall back to native codecs.

[API documentation](https://rastermill.com/)

```ts
import { createRastermill } from "rastermill";

const rastermill = createRastermill({
  execution: "auto",
  limits: {
    inputPixels: 25_000_000,
    outputPixels: 25_000_000,
  },
});

const info = await rastermill.probe(imageBuffer);
const jpeg = await rastermill.encode(imageBuffer, {
  format: "jpeg",
  resize: { maxSide: 1600 },
  quality: 85,
});
// => { data, format: "jpeg", mimeType: "image/jpeg", width, height, bytes, base64Bytes, metadata: "stripped", resized, chosen }
```

## API

Each method accepts a `Buffer`, `Uint8Array` or `ArrayBuffer`.

- `probe(input)` — read `format`, `width`, `height`, `bytes`, `hasAlpha`, and `orientation` from the header, without a full decode.
- `transparency(input)` — decode common raster formats and report `hasAlphaChannel` separately from `hasTransparentPixels`.
- `encode(input, options?)` — resize, re-encode to an exact format, auto-select opaque vs transparent output, fit dimension limits, and/or search a byte budget.

The same methods are also exported as standalone functions backed by a lazy
default-configured instance:

```ts
import { probe, transparency, encode } from "rastermill";
```

To convert HEIC or AVIF to JPEG at the original size, use
`encode(input, { format: "jpeg" })`. Rastermill reads JPEG EXIF orientation and
HEIF/AVIF primary-image transforms for probing and output geometry. On macOS,
Rastermill applies them explicitly with `sips`. Other native decoders handle
container transforms themselves. Pass `autoOrient: false` to skip explicit
orientation work.

Re-encoding strips metadata. `metadata: "preserve"` can keep metadata only when
Rastermill returns unchanged bytes. Automatic encoding with [dimension
limits](https://rastermill.com/encode.html#dimension-limits) defaults to
preserving an input that already fits. Use `metadata: "strip"` to force
re-encoding in that case.

## Backends

`execution: "auto"` uses Photon in-process for PNG, JPEG, GIF, WebP, and BMP
input, then native tools when a format needs external codec support. Use
`execution: "internal"` to forbid child processes, or `execution: "external"`
to use only native tools. WebP quality control requires an external backend
because Photon's WebP encoder does not accept a quality setting.

Rastermill refuses to decode images with unknown dimensions, images larger than the
configured input pixel budget, or resize targets larger than the configured
output pixel budget.
