# Native MAX audio — experimental

## Supported tracks

- **Stereo/mono:** MPEG-4 AAC-LC with a matching AudioSpecificConfig, sound entry and sample rate. Decode uses WebCodecs `AudioDecoder` after an actual configuration-support check. AAC support is independent of HEVC support.
- **Spatial headphones:** original MAX `in32` signed 32-bit little-endian PCM, with explicit `wave/enda` endianness and **SA3D v0, first-order periphonic, ACN/SN3D, identity channel mapping**. The channel sequence is W,Y,Z,X. Four channels or a track label alone never qualify as ambisonics.
- QuickTime files may nest `esds`, `enda` and `SA3D` inside a `wave` box; clips copied by `ffmpeg -c copy -f mov` do. Such a copy usually keeps stereo but loses spatial, because ffmpeg drops SA3D.
- Unknown codecs, spatial metadata conventions, other mappings, PCM packet layouts and complex edit lists are rejected for audio without rejecting otherwise supported video. AAC single-rate edit trims are honored. Audio defaults to stereo when supported; use the mode selector for spatial headphones. Mute starts enabled.

Stereo is **head-locked**, not fake surround. Spatial mode decodes first-order ambisonics to a cube of eight Web Audio HRTF virtual speakers. The same final camera-to-source rotation used for panorama rendering, including drag, headset orientation and available stabilization, updates the audio listener. Translation is ignored. This is an experimental binaural approximation, not discrete 5.1/7.1 speaker output or a calibrated headphone renderer.

### Spatial decoding and level

- **Two bands, split at 1.2 kHz.** Below it the decode is basic (velocity gain 3), which preserves the time difference between the ears. Above it the decode is max-rE (ratio √3), raised by a further √3 because high frequencies from eight speakers add as power, not amplitude. Without that they were a measured 4.6 dB dull. The split is an inverted 2nd-order Linkwitz-Riley pair on all four channels, so W and Y,Z,X keep the same phase. Shelf filters on only some channels made sources drift about twice as far when the head turned.
- **Level** is matched to the stereo path for the same programme. All eight speakers share one limiter that acts only near full scale and applies the same gain to both ears, so it does not move the image. It is a `DynamicsCompressorNode`, which adds its own make-up gain (3.4 dB at these settings): changing a limiter setting also changes loudness.
- **Delay.** The limiter adds 6 ms and the HRTF filters about 6 ms. Neither this nor the device's output latency is compensated in the video. A newly created limiter also fades in over about 0.1 s.

Measured in Chrome 159 with synthetic signals, not by listening:

| | Spatial headphones | One Chrome HRTF source |
|---|---|---|
| Time difference below 700 Hz, source at 30/60/90° | 411/596/638 µs | 388/685/797 µs |
| Time difference below 1.5 kHz, same angles | 266/393/409 µs | 339/643/745 µs |
| Level difference 1.5–10 kHz, same angles | 5.8/10.0/10.6 dB | 9.5/16.0/15.2 dB |
| Loudness against stereo, front/left/back | −0.2/+1.5/−2.1 LU | −1.3/−1.0/−3.5 LU |

First-order ambisonics is blurry by nature: a source at the side sounds less far to the side than it is, and sources are not pinpoint. If a camera records its ambisonic track more quietly than its stereo track, spatial mode is quieter by that amount; the player does not normalize tracks.

## Synchronization and lifecycle

Audio uses the MP4 track timestamps, not independently started playback of a second video element. AAC seek preroll decodes two preceding packets and discards audio before the requested media time. PCM is converted directly to planar float audio without a codec, export step or whole-track decode.

When available, the Web Audio clock drives the video timeline. Scheduling is bounded by **paired video availability**, decoded audio availability, the common video duration, and a 150 ms scheduling horizon. Audio cannot continue to the end while video is stuck on a frame. Slices of decoded audio are cut on whole sample frames, so consecutive slices neither repeat nor drop a sample. A later packet or a completed decoder flush confirms a gap in AAC output. The scheduler treats the gap as silence. If all 24 pending inputs remain unanswered, the decoder has no queued work and the audio buffer is running out, the player waits one scheduling window before requesting a flush. This lets delayed output arrive and frees up space for more input. A long animation-frame interruption drains only the already scheduled horizon, then playback reanchors rather than rushing through the clip. Play requires the user gesture to resume the audio context; pause, seek, track changes, decoder failure and source closure stop scheduled sources. Muting changes output gain without running a different timeline.

Switching audio types starts the new track at the live media clock. It cancels the old audio reads and keeps the video decoders, buffered frames and shared file reads. There can be a short pause while the new audio buffers. An invalid headset pose leaves the listener at its last valid orientation. Tracking resumes on the next valid pose. If Web Audio rejects a valid listener update or fails to schedule a buffer, the player uses the same fallback as a spatial read failure. If the audio track fails to initialize, video can play silently. If the browser refuses to resume the audio device when Play is pressed, the player reports the error so the user can retry.

The active desktop or immersive-XR render loop advances native playback; it does not depend on window animation callbacks continuing during immersion. The two video tracks determine playback duration. A longer audio track is clipped at that endpoint; a shorter audio track produces silence for the remaining video rather than ending the video early. If the selected spatial track fails while in use, playback continues with the stereo or mono track at the same media time; only an explicit mode choice tries spatial again. If that track fails too, or none exists, playback continues without sound. The audio state reports `reason` (why spatial or all audio is missing, failed or fell back, otherwise null) and `fallback` (true only after such a switch). A suspended audio context preserves its actual elapsed media time before buffering, rather than rewinding to the preceding video tick. Video-decoder failure closes audio too.

## Bounds and privacy

- Audio reads reuse the same shared small-file buffer / 64 MiB chunk cache as video. The existing **256 MiB cached-plus-in-flight compressed-input ceiling** remains in place; the budget is not a total process-memory bound.
- Compressed AAC has at most 24 outstanding decoder inputs. Decoded audio plus pending inputs is bounded; the scheduler retains about one second of decoded media, not the whole recording. PCM packets are grouped to at most 4096 frames each, avoiding per-frame objects for a long PCM track.
- Shared-cache demand eviction can replace an inactive old-current audio region; active sample reads remain protected. At most two physical chunk reads run simultaneously. Telemetry is a dedicated consumer of the same shared input cache, with a separate bounded parsed-orientation cache.
- In **Save playback diagnostics**, `playback.audio.stallRecoveries` counts completed AAC stall recovery flushes for the clip. End-of-track flushes and recoveries canceled by a seek or mode switch are excluded.
- Playback diagnostics v7 includes only technical audio mode, format, clock, scheduling and queue counters, and failure reasons. For a rejected track the reason describes only the file's structure. For a run-time failure it is a fixed text from this project or just the type of a browser error, whose message could quote a file name. No audio samples, footage, filenames, paths, raw metadata or automatic uploads.

## Evidence and remaining gates

Demux verification compares packet offsets, byte sizes, timestamps and durations against an independent parser such as ffprobe, checks explicit SA3D metadata, and exercises interleaved video/audio reads through the shared cache. Such checks establish container/read behavior, **not real-time decode, acoustic alignment, headphone localization or hardware performance**. Private recordings, derived measurements and extracted metadata are not part of the published evidence.

Synthetic tests cover channel/axis mapping, decode gains and phase in both bands, slice continuity, lost packets, end of clip, fallback, packet tables, edit trimming, stale output, seek/pause/close, bounded scheduling, muted clocks, audio/video starvation and cache contention. The figures above and the slice, level, end-of-clip and fallback behaviour were also measured in desktop Chrome 159 on Linux with real AAC decoding and Web Audio, but with synthetic clips and a mocked video decoder. Separate offline checks with original MAX recordings compared the scheduled spatial samples against FFmpeg and evaluated view rotation with an independent headphone model. These checks used a simulated Web Audio clock. The Chrome measurements above still need confirmation with camera originals, other browsers and human listeners. Real HEVC playback, audio-device latency, perceived A/V alignment and head-relative headphone listening still require a supported browser/device. Native playback in VR has since been confirmed through Quest Link on Windows; the detailed audio checks above and standalone Quest performance are not established by that confirmation.

## Primary references

- [Google Spatial Audio RFC](https://github.com/google/spatial-media/blob/master/docs/spatial-audio-rfc.md): explicit SA3D channel ordering/normalization and coordinate semantics.
- [W3C AAC WebCodecs registration](https://www.w3.org/TR/webcodecs-aac-codec-registration/): AAC configuration and encoded chunks.
- [W3C WebCodecs](https://www.w3.org/TR/webcodecs/): media presentation timestamps and decoded AudioData.
- [W3C Web Audio](https://www.w3.org/TR/webaudio/): scheduled buffer sources, channel routing, listener orientation and HRTF panners.


## User audio preferences across clips

The app retains mute, normalized volume (0–1), and preferred native audio mode in page-session memory. Native and flat browser-video audio share mute/volume. A clip without a requested native mode uses its available default but does not overwrite the preference; silent/unsupported audio similarly leaves preferences intact. New clips remain paused. Native gain is `muted ? 0 : volume`, including after mode switches and context startup. Volume changes never implicitly unmute. Audio preferences are not written to localStorage, and no media persistence or network transfer is added. (Only the two explicit gallery checkbox choices use local storage; see PLAYER_GUIDE.md.)

Audio type is selected under the browser-only **Experimental settings**. The preference can be chosen before loading a clip; the setting explains when a loaded clip uses a supported fallback. Changing audio type never silently unmutes playback.
