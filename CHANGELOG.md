# Changelog

## Unreleased

- Pin CI actions to release commits and wait seven days before proposing routine Actions updates.

## 0.4.4 - 2026-12-22

**Highlights:** Two security fixes in #65 address cases where an empty `execution` setting could enable native tools (since 0.3.0) and a `.` or `..` prefix could create a workspace outside the configured temporary folder (since 0.2.0).

- Reject blank execution modes, temporary paths and encoding choices with `RASTERMILL_BAD_OPTION` so an empty setting cannot enable native tools or change output policy. Reject empty search lists instead of silently searching default candidates.
- Keep native processing workspaces inside `temp.rootDir` when a prefix is `.` or `..`.

## 0.4.3 - 2026-12-21

**Highlights:** Prevent hangs when a custom command resolver throws an error with a circular cause, fix HEIF and AVIF detection, and report invalid output formats before encoder lookup.

- Stop inspecting circular error causes so a failed custom command resolver can return control to the caller.
- Identify HEIF and AVIF by their file type brands, ignoring the numeric minor version even in extended-size boxes.
- Report unsupported output formats as `RASTERMILL_BAD_OPTION` before looking for an encoder.
- Refresh the build and test tools, including pnpm 12, Vite 8 and TypeScript 7.1. Use the same compiler for type checks and package builds.

## 0.4.2 - 2026-12-05

**Highlights:** Fit byte-limited images without an explicit resize, preserve requested JPEG orientation, reject mismatched encoder output, and clear Vite development-tool security advisories.

- Use the input dimensions to search smaller encodes when a byte budget is set without an explicit resize.
- Honor `autoOrient: false` on JPEG inputs when FFmpeg performs the encoding.
- Reject encoder output whose image format differs from the requested format.
- Recognize simple lossy WebP as opaque so external-only encoding can select its output format without loading Photon.
- Skip directories and non-executable POSIX files when searching PATH for an external image tool.
- Reduce memory allocations during encoding by reusing the input snapshot across format selection and byte-budget attempts.
- Clarify which format automatic encoding returns when neither format fits the byte budget.
- Update the Vite 7 test dependency to 7.3.8.
- Pin the reusable npm release workflow so retries find existing drafts and validate every release/asset listing page before writing.

## 0.4.1 - 2026-10-23

**Highlights:** Recover cleanly after Photon WASM traps, preserve per-page TIFF orientation, and clear development-tool security advisories.

- Replace the shared Photon WebAssembly instance after a trap (for example a Rust panic on malformed input) so rejected images cannot break later encode or transparency calls (thanks @parth-garg01, #23).
- Keep TIFF orientation paired with each page's dimensions, size encodes from the first page while checking the largest page against input limits, and apply TIFF transforms explicitly with FFmpeg (thanks @SebTardif, #20).
- Refresh pnpm 11, Node 22 types, Vitest, formatting/linting tools, and the Vite 7 peer; update transitive dependencies to clear development-tool security advisories.

## 0.4.0 - 2026-09-24

**Highlights:** BMP inputs are now supported, Windows-native JPEG conversion works without resizing, and failed Photon transforms release their image memory.

- Decode supported BMP input through the bounded Photon encode path, validate embedded JPEG/PNG payloads before native fallback, and report native decoder rejections as undecodable input (thanks @vincentkoc, #10).
- Fix Windows-native JPEG conversions without resize, use the documented default quality of 85, and keep WebP input on compatible codec fallbacks (#16).
- Free Photon images when resize or crop fails, including intermediate images allocated before a failed crop (#17).
- Honor aborted encode signals in internal processing and metadata passthrough, and stop byte-budget searches without returning an earlier candidate after cancellation (#12).
- Reject duplicate grayscale-alpha PNG headers before fallback decoding and report corrupt or oversized compressed scanlines as undecodable input (#13).
- Allow WebP byte-budget searches to resize through Photon when no quality control is requested (#12).
- Stop shipping the declaration map for unpublished TypeScript sources; preserve declarations and the runtime source map (#14).

## 0.3.3 - 2026-09-05

**Highlights:** Windows resizing preserves image proportions for cover crops and reaches compatible codecs for HEIC/AVIF input.

- Preserve image proportions with centered Windows-native `fit: "cover"` crops instead of stretching to the target box (thanks @SebTardif, #8).
- Let Windows HEIC/AVIF resizing fall through to compatible native codecs instead of failing in GDI+ (thanks @SebTardif, #7).
- Prevent FFmpeg fallback encodes from hanging on an unused stdin pipe (thanks @SebTardif, #3).
- Free Photon images when decoded dimensions exceed the input pixel budget (thanks @SebTardif, #3).
- Fix documentation table-of-contents labels and links for formatted headings (thanks @vincentkoc, #4).
- Refresh TypeScript, Node 22 types, pnpm, formatting/linting tools, CI actions, and Vitest 5 validation.
- Synchronize the checked-in package build with source fixes, check build drift in CI, and verify real image processing from an installed tarball.

## 0.3.2 - 2026-08-09

**Highlight:** HEIF and AVIF images now keep their orientation. Rotated or
mirrored photos from Apple devices previously came out untransformed.

- Auto-orient primary-image HEIF/AVIF `irot` and `imir` transforms. Container transforms were read for dimensions but never applied to pixels, so all eight orientation classes produced identical, unrotated output. Probe and output geometry now stay bound to the same image item, so a file carrying a larger auxiliary image no longer reports that image's dimensions (thanks @lockhartheavyindustries)
- Update the TypeScript, Node types, formatter, linter, and Vitest 3 validation toolchain.

## 0.3.1 - 2026-05-30

- Add `maxBase64Bytes` encode budgets and `base64Bytes` output metadata for model and messaging payload limits.
- Expand coverage for malformed image headers, EXIF orientation handling, native fallback selection, and external encoder error paths.
- Require Node 22 or newer and add a tarball install/import smoke gate to CI.

## 0.3.0 - 2026-05-26

- Add `transparency(input)` for alpha-channel and transparent-pixel inspection across common raster formats.
- Add `execution: "auto" | "internal" | "external"` so callers can keep work in-process, force native tools, or use automatic fallback.
- Collapse writing into `encode(input, options?)` for exact formats, auto format choice, dimension limits, and byte-budget search.
- Remove the documented `encodeWithinBytes` export; migrate `encodeWithinBytes(input, { maxBytes, ...options })` to `encode(input, { maxBytes, ...options })`.
- Add metadata policy controls: transformed outputs strip metadata by default; no-op within-limit auto encodes preserve original bytes unless callers pass `metadata: "strip"`.
- Improve default byte-budget searches so small dimension limits can keep downscaling without explicit `search.maxSide`.
- Add `tsgo`, `oxlint`, `oxfmt`, and an 80% Vitest coverage gate to package validation.
- Keep Photon loading lazy, including default-instance and external-execution paths.
- Expand docs for transparency, execution modes, metadata behavior, and unified `encode`.

## 0.2.0 - 2026-05-26

- Introduce Rastermill as the unscoped Node image-processing package, renamed from the original Prism prototype.
- Add the unified encode API for probing, resizing, re-encoding, and byte-budget searches.
- Add native fallback support through macOS `sips`, ImageMagick, GraphicsMagick, ffmpeg, and Windows native tooling.
- Add configurable temp workspace roots, command resolution, timeouts, process-buffer limits, and pixel-budget safety checks.
- Preserve native fallback parity, byte-search caps, normalized error handling, and the default package export.
- Include built package output and publish the documentation site at `rastermill.com`.
