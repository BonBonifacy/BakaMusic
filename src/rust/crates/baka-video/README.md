# baka-video

Decode single-layer Dolby Vision Profile 5/8 in indexed progressive MP4 with native HEVC, apply RPU reshaping and BT.2390 tone mapping on the GPU, and return SDR BT.709 RGBA8 frames. Chromium supplies the companion audio playback clock; this crate never owns an audio device.

Native HEVC availability depends on the OS and installed codecs: Media Foundation on Windows, VideoToolbox on macOS, and GStreamer hardware decoding on Linux. Unsupported streams or missing decoders return errors. This is SDR presentation, not HDR display output.

`Session::open` starts a bounded worker; await `ready`, publish ordered `ClockSnapshot` values, and consume the latest `frame`. Increment `serial` for each clock delivery and `revision` for each seek. Close explicitly when the source is retired. Hidden and paused presentations release decoder and GPU state; resume reopens at the companion clock.

Run `cargo test -p baka-video`. To exercise actual hardware, set `BAKA_DOVI_FIXTURE` to a local Profile 5/8 MP4 and run the ignored hardware test. Hardware acceptance is separate from deterministic unit tests.
