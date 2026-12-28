# Original MAX orientation stabilization

The native pipeline uses embedded **CORI + IORI quaternions**, not an uncalibrated integration of raw GYRO samples. It rotates the sampling ray before EAC projection, leaving the original frames untouched. The first encoded frame is the reference orientation; this removes camera rotation while preserving the starting view and tilt. It is **not gravity-based horizon leveling**.

## Timing and conventions

- GoPro describes CORI as camera orientation since capture start and IORI as image orientation relative to the body. Both are frame-rate streams. [GoPro GPMF documentation](https://github.com/gopro/gpmf-parser/blob/main/docs/README.md).
- A GoPro collaborator confirms one orientation sample per encoded frame: first sample → first frame. STMP is not a video presentation offset. TSMP identifies the frame ordinal within packetized metadata. In particular, do not distribute the final orientation samples over a padded final metadata-packet duration. [GoPro timing clarification](https://github.com/gopro/gpmf-parser/issues/125).
- Our shader uses right-handed viewer coordinates: X right, Y up, −Z forward. Quaternions are scalar first. With raw telemetry `C=CORI`, `I=IORI`, the sampling rotation is `S=B(I*C)`, where `B(w,x,y,z)=(w,x,-y,-z)`. Stabilization relative to the first frame is `S(t)*inverse(S(0))`.
- The nonidentity IORI composition is an algebraic translation of telemetry-parser’s camera-orientation calculation (negated raw X, then CORI × IORI), inverted for sampling rays. It is not copied implementation code. [Primary implementation reference](https://github.com/AdrianEddy/telemetry-parser/blob/master/src/gopro/mod.rs).

The same final camera-to-source matrix is exposed to the local ambisonic listener. Desktop panning and WebXR head orientation are applied before the source-space correction, so moving your view still works.

Video and telemetry may stop on slightly different frames. Frames after the last orientation sample keep that sample's correction, so the view does not snap back, and samples after the last frame are ignored. Both are limited to the size of the first telemetry packet (about one second), and to a quarter of the clip when it is very short, but never less than two frames. This limit is a design choice, not a documented GoPro rule: the timing thread linked above reports 60 samples against 58 or 59 frames, without an official explanation. Anything larger, a gap between packets, or a malformed packet still disables stabilization for the clip.

## Bounds and lifecycle

Only orientation fields are retained; GPS and other camera identifiers are not returned or included in playback diagnostics. GPMF reads are local and lazy, with a 1 MiB packet ceiling, one current packet read, and four cached parsed packets. Native playback gives telemetry its own input consumer and sample-table lookahead within the same prepared small-file buffer / bounded 256 MiB video/audio chunk cache. Cached telemetry no longer makes a separate physical Blob read at each packet boundary. The standalone verification helper retains exact packet reads. No whole-recording telemetry scan is needed at startup.

Malformed, absent, unsupported, or non-frame-aligned telemetry disables this correction and records a technical reason rather than breaking video playback. Nonzero metadata edit offsets are unsupported. Seek uses the original first-frame reference, not a new reference, avoiding a view reset on every seek. Seeking cancels pending preparation generations along with shared input consumers while retaining valid parsed packets and the original first-frame reference. Stale completions cannot repopulate caches, remove a newer request, or disable current stabilization. Close prevents late input from repopulating the cache.

## Verification and limits

Orientation validation can compare decoded EAC scene regions across candidate quaternion axis/sign mappings and nearby frame offsets. This is a local CPU methodology, **not a general stabilization-quality score or browser-performance benchmark**. Translation, independently moving objects, stitching differences, rolling shutter, and motion blur remain; camera-fixed foreground cannot be stabilized with the distant world. Private footage, derived images, per-recording measurements and extracted telemetry are not published.

The optional `node scripts/verify-stabilization.mjs /private/path/to/clip.360` check reads a local recording and prints technical coverage/cache counters, not filenames or raw telemetry. It does not decode video.

Diagnostics v7 identifies the shared-input strategy and measures telemetry preparation read latency without including raw metadata. `heldTailFrames` counts prepared frames that reused the final sample.

Synthetic tests cover cached packet-boundary playback, concurrent audio/video/telemetry cache contention, pending-read seek storms, GPMF bounds/scaling, noncommuting CORI/IORI composition, quaternion math, frame-ordinal timing, padded final packets, chapter-counter baselines, telemetry that ends before or after the video, lazy caching, repeated seeks, cancellation, missing metadata, and close during pending reads. Real nonidentity IORI, other capture modes/firmware, GPU shader execution, and headset stabilization still need target-device verification. The local Chromium smoke test could not launch in the execution environment; unit and CPU image checks do not substitute for real browser/headset playback.
