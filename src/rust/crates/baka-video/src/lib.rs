//! Hardware HEVC + Dolby Vision reshaping to SDR BT.709, driven by Chromium audio.
mod container;

use baka_audio_decode::source::AudioSource;
use baka_dovi_core::{
    DoviGpuUniforms, DoviPipeline, OutputTarget, extract_rpu_nalus_from_hvcc_sample,
};
use baka_dovi_gpu::{DoviGpuRenderer, P010FrameView};
use baka_dovi_hwdec::{HevcDecoderConfig, open_native_hevc_decoder};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io::{Read, Seek, SeekFrom},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;

const MAX_PIXELS: u64 = 4096 * 2160;
static WORKERS: AtomicUsize = AtomicUsize::new(0);

/// Monotonic serial orders messages; revision changes only on seeks/discontinuities.
#[derive(Clone, Copy, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClockSnapshot {
    pub current_time: f64,
    pub playing: bool,
    pub speed: f64,
    pub serial: u64,
    pub revision: u64,
    pub visible: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    pub profile: u8,
    pub output: &'static str,
}
fn info(track: &baka_dovi_container::DoviTrack) -> Result<VideoInfo, String> {
    let config = track
        .dovi_config
        .ok_or("Video has no Dolby Vision configuration")?;
    if !matches!(config.dv_profile, 5 | 8) || config.el_present_flag {
        return Err("Native video supports single-layer Dolby Vision Profile 5 and 8".into());
    }
    let width = u32::from(track.width);
    let height = u32::from(track.height);
    if width == 0
        || height == 0
        || width > 4096
        || height > 2160
        || width % 2 != 0
        || height % 2 != 0
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err("SDR frame transport requires even dimensions up to 4096 x 2160 pixels".into());
    }
    if track.samples.is_empty() || track.timescale == 0 {
        return Err("Native Dolby Vision requires an indexed progressive MP4".into());
    }
    if track.companion_audio.is_empty() {
        return Err("Native video requires a Chromium companion audio clock".into());
    }
    Ok(VideoInfo {
        width,
        height,
        duration: track.duration as f64 / f64::from(track.timescale),
        profile: config.dv_profile,
        output: "sdr-bt709",
    })
}

/// Inspect actual MP4 configuration rather than trusting plugin quality labels.
/// Call from a blocking worker; HTTP input remains Range-based and bounded.
pub fn probe(url: &str, headers: &HashMap<String, String>) -> Result<Option<VideoInfo>, String> {
    let mut source = match AudioSource::open(url, headers) {
        Ok(source) => source,
        // Chromium can stream ordinary non-range media (including HLS/WebM).
        // No Dolby Vision configuration has been detected at this stage.
        Err(error) if error.kind() == std::io::ErrorKind::Unsupported => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let head = source.peek_head(16).map_err(|e| e.to_string())?;
    if !matches!(head.get(4..8), Some(b"ftyp" | b"moov" | b"free" | b"wide")) {
        return Ok(None);
    }
    let total = source.byte_len();
    match container::metadata(&mut source, total) {
        Ok((track, _)) if track.dovi_config.is_none() => Ok(None),
        Ok((track, _)) => info(&track).map(Some),
        Err(error) if error.contains("no HEVC/Dolby Vision video track") => Ok(None),
        Err(error) => Err(error),
    }
}

#[derive(Clone)]
pub struct Frame {
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub rgba: Arc<[u8]>,
    pub time: f64,
    pub revision: u64,
}
struct Clock {
    snapshot: ClockSnapshot,
    received: Instant,
}
#[derive(Clone, Copy, Default)]
struct Picture {
    visible: Option<bool>,
    epoch: u64,
    seek_revision: u64,
    target: Option<f64>,
}
impl Picture {
    fn restart(
        self,
        track: &baka_dovi_container::DoviTrack,
        pts: &[i64],
        audio_time: f64,
        last_pts: f64,
    ) -> (f64, usize) {
        let target = self.target.unwrap_or(audio_time).min(last_pts);
        (target, container::sync_before(track, pts, target))
    }
}
#[derive(Default)]
struct PresentationUpdates {
    revision: Mutex<u64>,
    renderer: Condvar,
    consumer: Notify,
}
impl PresentationUpdates {
    fn current(&self) -> u64 {
        *self.revision.lock().unwrap()
    }
    fn publish(&self) {
        let mut revision = self.revision.lock().unwrap();
        *revision = revision.wrapping_add(1);
        drop(revision);
        self.renderer.notify_one();
        self.consumer.notify_waiters();
    }
    fn park_renderer(&self, seen: u64) {
        drop(
            self.renderer
                .wait_while(self.revision.lock().unwrap(), |revision| *revision == seen)
                .unwrap(),
        );
    }
    fn wait_for_frame_time(&self, seen: u64, seconds: f64) {
        drop(
            self.renderer
                .wait_timeout_while(
                    self.revision.lock().unwrap(),
                    Duration::from_secs_f64(seconds.clamp(0.001, 0.05)),
                    |revision| *revision == seen,
                )
                .unwrap(),
        );
    }
    async fn after(&self, seen: Option<u64>, canceled: &AtomicBool) -> Option<u64> {
        loop {
            let changed = self.consumer.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let revision = self.current();
            if canceled.load(Ordering::Acquire) {
                return None;
            }
            if Some(revision) != seen {
                return Some(revision);
            }
            changed.await;
        }
    }
}
struct Shared {
    clock: Mutex<Clock>,
    frame: Mutex<Option<Frame>>,
    fatal: Mutex<Option<String>>,
    picture: Mutex<Picture>,
    render_finished: AtomicBool,
    ready: AtomicU64,
    changed: Notify,
    presentation: PresentationUpdates,
    canceled: Arc<AtomicBool>,
    info: Mutex<Option<VideoInfo>>,
    eof: AtomicBool,
}
impl Shared {
    fn new(snapshot: ClockSnapshot) -> Self {
        Self {
            clock: Mutex::new(Clock {
                snapshot,
                received: Instant::now(),
            }),
            frame: Mutex::new(None),
            fatal: Mutex::new(None),
            picture: Mutex::new(Picture::default()),
            render_finished: AtomicBool::new(false),
            ready: AtomicU64::new(u64::MAX),
            changed: Notify::new(),
            presentation: PresentationUpdates::default(),
            canceled: Arc::new(AtomicBool::new(false)),
            info: Mutex::new(None),
            eof: AtomicBool::new(false),
        }
    }
    fn visible_picture(&self) -> Option<Picture> {
        let picture = *self.picture.lock().unwrap();
        (picture.visible == Some(true) && !self.canceled.load(Ordering::Acquire)).then_some(picture)
    }
    fn current_picture(&self, epoch: u64) -> bool {
        self.visible_picture()
            .is_some_and(|picture| picture.epoch == epoch)
    }
    fn publish_frame(&self, epoch: u64, frame: Frame, first: bool) -> bool {
        let picture = self.picture.lock().unwrap();
        if picture.epoch != epoch
            || picture.visible != Some(true)
            || self.canceled.load(Ordering::Acquire)
        {
            return false;
        }
        *self.frame.lock().unwrap() = Some(frame);
        if first {
            self.ready.store(picture.seek_revision, Ordering::Release);
            self.changed.notify_waiters();
        }
        drop(picture);
        self.presentation.publish();
        true
    }
    fn fail(&self, error: String) {
        *self.fatal.lock().unwrap() = Some(error);
        self.presentation.publish();
        self.changed.notify_waiters();
    }
    fn cancel(&self) {
        self.canceled.store(true, Ordering::Release);
        self.presentation.publish();
        self.changed.notify_waiters();
    }
    fn finish_render(&self) {
        self.render_finished.store(true, Ordering::Release);
        self.changed.notify_waiters();
    }
    async fn wait_for_render_exit(&self) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.render_finished.load(Ordering::Acquire) {
                return;
            }
            changed.await;
        }
    }
    fn time(&self) -> (bool, f64) {
        let clock = self.clock.lock().unwrap();
        let extra = if clock.snapshot.playing {
            clock.received.elapsed().as_secs_f64().min(0.25) * clock.snapshot.speed
        } else {
            0.0
        };
        (clock.snapshot.playing, clock.snapshot.current_time + extra)
    }
    fn render_time(&self, priming: bool, drained: bool) -> Option<f64> {
        let (state, time) = self.time();
        (!drained && (priming || state)).then_some(time)
    }
}

/// Latest-frame session. This component never opens an audio output device.
pub struct Session {
    shared: Arc<Shared>,
}
impl Session {
    pub fn open(url: String, headers: HashMap<String, String>) -> Result<Self, String> {
        if WORKERS.fetch_add(1, Ordering::AcqRel) >= 2 {
            WORKERS.fetch_sub(1, Ordering::AcqRel);
            return Err("Previous video decoder is still stopping".into());
        }
        let shared = Arc::new(Shared::new(ClockSnapshot {
            speed: 1.0,
            visible: true,
            ..Default::default()
        }));
        shared.picture.lock().unwrap().visible = Some(true);
        let worker = shared.clone();
        if let Err(error) = std::thread::Builder::new()
            .name("baka-dovi-video".into())
            .stack_size(16 * 1024 * 1024)
            .spawn(move || {
                struct Permit(Arc<Shared>);
                impl Drop for Permit {
                    fn drop(&mut self) {
                        WORKERS.fetch_sub(1, Ordering::AcqRel);
                        self.0.finish_render();
                    }
                }
                let _permit = Permit(worker.clone());
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    render(&worker, &url, &headers)
                })) {
                    Ok(Err(error)) if !worker.canceled.load(Ordering::Acquire) => {
                        worker.fail(error)
                    }
                    Err(_) => worker.fail("Dolby Vision renderer panicked".into()),
                    _ => {}
                }
            })
        {
            WORKERS.fetch_sub(1, Ordering::AcqRel);
            return Err(error.to_string());
        }
        Ok(Self { shared })
    }
    pub async fn ready(&self) -> Result<VideoInfo, String> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let changed = self.shared.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if let Some(error) = self.error() {
                return Err(error);
            }
            if self.shared.canceled.load(Ordering::Acquire) {
                return Err("Video closed".into());
            }
            if self.shared.ready.load(Ordering::Acquire) == 0 {
                return self
                    .shared
                    .info
                    .lock()
                    .unwrap()
                    .clone()
                    .ok_or("Missing video metadata".into());
            }
            tokio::time::timeout_at(deadline, changed)
                .await
                .map_err(|_| "Timed out preparing Dolby Vision frame")?;
        }
    }
    pub fn control(&self, snapshot: ClockSnapshot) -> Result<(), String> {
        if !snapshot.current_time.is_finite()
            || snapshot.current_time < 0.0
            || !snapshot.speed.is_finite()
            || snapshot.speed <= 0.0
            || snapshot.speed > 16.0
        {
            return Err("Invalid Chromium audio clock".into());
        }
        if self.shared.canceled.load(Ordering::Acquire) {
            return Err("Video closed".into());
        }
        let mut clock = self.shared.clock.lock().unwrap();
        if snapshot.serial <= clock.snapshot.serial {
            return Ok(());
        }
        if snapshot.revision < clock.snapshot.revision {
            return Err("Stale video seek revision".into());
        }
        let mut picture = self.shared.picture.lock().unwrap();
        let restart = snapshot.revision != clock.snapshot.revision
            || picture.visible != Some(snapshot.visible);
        if restart {
            picture.epoch = picture.epoch.wrapping_add(1);
            picture.seek_revision = snapshot.revision;
            picture.target = Some(snapshot.current_time);
            self.shared.eof.store(false, Ordering::Release);
            *self.shared.frame.lock().unwrap() = None;
        }
        picture.visible = Some(snapshot.visible);
        *clock = Clock {
            snapshot,
            received: Instant::now(),
        };
        drop(picture);
        drop(clock);
        self.shared.presentation.publish();
        Ok(())
    }
    pub fn frame(&self) -> Option<Frame> {
        self.shared.frame.lock().unwrap().clone()
    }
    pub fn error(&self) -> Option<String> {
        self.shared.fatal.lock().unwrap().clone()
    }
    pub fn eof(&self) -> bool {
        self.shared.eof.load(Ordering::Acquire)
    }
    pub fn is_closed(&self) -> bool {
        self.shared.canceled.load(Ordering::Acquire)
    }
    pub fn close(&self) {
        self.shared.cancel();
        *self.shared.frame.lock().unwrap() = None;
    }
    pub async fn presentation_after(&self, seen: Option<u64>) -> Option<u64> {
        self.shared
            .presentation
            .after(seen, &self.shared.canceled)
            .await
    }
    pub async fn wait_closed(&self) {
        self.shared.wait_for_render_exit().await;
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.close();
    }
}

fn render(shared: &Shared, url: &str, headers: &HashMap<String, String>) -> Result<(), String> {
    if shared.canceled.load(Ordering::Acquire) {
        return Ok(());
    }
    let mut source = AudioSource::open(url, headers)
        .map_err(|e| e.to_string())?
        .with_cancellation(shared.canceled.clone());
    let total = source.byte_len();
    let (track, pts) = container::metadata(&mut source, total)?;
    if track.samples.is_empty() {
        return Err("Native Dolby Vision requires an indexed progressive MP4".into());
    }
    let details = info(&track)?;
    let config = track.dovi_config.unwrap();
    *shared.info.lock().unwrap() = Some(details);
    let decoder_config = || HevcDecoderConfig {
        width: track.width.into(),
        height: track.height.into(),
        hvcc: track.hvcc_bytes.clone(),
        nal_length_size: track.nal_length_size as u8,
        full_range: config.dv_profile == 5,
    };
    if shared.canceled.load(Ordering::Acquire) {
        return Ok(());
    }
    let last_pts = pts.iter().copied().max().unwrap_or(0) as f64 / 10_000_000.0;
    let mut decoder = None;
    let mut gpu = None;
    let mut pipeline = DoviPipeline::new();
    let mut uniforms = BTreeMap::<i64, DoviGpuUniforms>::new();
    let mut queue = VecDeque::new();
    let mut input = 0usize;
    let mut epoch = None;
    let mut target = 0.0;
    let mut first = true;
    let mut flushed = false;
    let mut frame_id = 0u64;
    let mut sample = Vec::new();
    loop {
        let seen = shared.presentation.current();
        if shared.canceled.load(Ordering::Acquire) {
            return Ok(());
        }
        let Some(picture) = shared.visible_picture() else {
            if epoch.take().is_some() {
                decoder = None;
                gpu = None;
                queue.clear();
                uniforms.clear();
            }
            shared.presentation.park_renderer(seen);
            continue;
        };
        if !first && !shared.time().0 && epoch == Some(picture.epoch) {
            decoder = None;
            gpu = None;
            queue.clear();
            uniforms.clear();
            shared.presentation.park_renderer(seen);
            continue;
        }
        if Some(picture.epoch) != epoch || decoder.is_none() {
            epoch = Some(picture.epoch);
            first = true;
            decoder = Some(open_native_hevc_decoder(decoder_config()).map_err(|e| e.to_string())?);
            pipeline.reset();
            uniforms.clear();
            queue.clear();
            flushed = false;
            shared.eof.store(false, Ordering::Release);
            (target, input) = picture.restart(&track, &pts, shared.time().1, last_pts);
            // A seek target is one-shot. Later pause/resume uses the current audio clock.
            let mut current = shared.picture.lock().unwrap();
            if current.epoch == picture.epoch {
                current.target = None;
            }
            drop(current);
            continue;
        }
        let decoder = decoder.as_mut().unwrap();
        if flushed && queue.is_empty() && !shared.eof.swap(true, Ordering::AcqRel) {
            shared.presentation.publish();
        }
        let Some(clock) = shared.render_time(first, flushed && queue.is_empty()) else {
            shared.presentation.park_renderer(seen);
            continue;
        };
        if queue.is_empty() {
            if let Some(entry) = track.samples.get(input) {
                if entry.size as usize > container::MAX_SAMPLE
                    || entry
                        .offset
                        .checked_add(entry.size as u64)
                        .is_none_or(|end| end > total)
                {
                    return Err("Video sample exceeds bounded source extent".into());
                }
                sample.resize(entry.size as usize, 0);
                source
                    .seek(SeekFrom::Start(entry.offset))
                    .map_err(|e| e.to_string())?;
                source.read_exact(&mut sample).map_err(|e| e.to_string())?;
                if !shared.current_picture(picture.epoch) {
                    continue;
                }
                for rpu in extract_rpu_nalus_from_hvcc_sample(&sample, track.nal_length_size) {
                    pipeline.push_rpu_nalu(rpu).map_err(|e| e.to_string())?;
                }
                let uniform = pipeline
                    .build_gpu_uniforms(OutputTarget::SdrBt709 { peak_nits: 203.0 })
                    .ok_or("Video sample has no reusable Dolby Vision RPU metadata")?;
                uniforms.insert(pts[input], uniform);
                if uniforms.len() > 128 {
                    return Err("Hardware decoder retained too many pending frames".into());
                }
                queue.extend(
                    decoder
                        .push_access_unit(&sample, pts[input])
                        .map_err(|e| e.to_string())?,
                );
                input += 1;
            } else {
                queue.extend(decoder.flush().map_err(|e| e.to_string())?);
                flushed = true;
            }
            if queue.len() > 64 {
                return Err("Hardware decoder returned too many frames".into());
            }
            continue;
        }
        let decoded = queue.front().unwrap();
        let seconds = decoded.pts as f64 / 10_000_000.0;
        if seconds + 0.001 < target || (!first && seconds < clock - 0.12) {
            let discarded = queue.pop_front().unwrap();
            uniforms.remove(&discarded.pts);
            decoder.recycle_frame(discarded);
            continue;
        }
        if !first && seconds > clock + 0.015 {
            shared
                .presentation
                .wait_for_frame_time(seen, seconds - clock - 0.015);
            continue;
        }
        let decoded = queue.pop_front().unwrap();
        if decoded.width != u32::from(track.width) || decoded.height != u32::from(track.height) {
            return Err("Video dimensions changed during decoding".into());
        }
        let uniform = uniforms
            .remove(&decoded.pts)
            .ok_or("Decoded frame has no matching Dolby Vision metadata timestamp")?;
        let mut rgba = Vec::new();
        if !shared.current_picture(picture.epoch) {
            decoder.recycle_frame(decoded);
            continue;
        }
        if gpu.is_none() {
            gpu = Some(
                DoviGpuRenderer::new_headless(wgpu::TextureFormat::Rgba8Unorm)
                    .map_err(|e| e.to_string())?,
            );
            if !shared.current_picture(picture.epoch) {
                decoder.recycle_frame(decoded);
                continue;
            }
        }
        let gpu = gpu.as_mut().unwrap();
        gpu.render_to_rgba8_into(
            &P010FrameView {
                width: decoded.width,
                height: decoded.height,
                y_plane: &decoded.y_plane,
                y_stride_px: decoded.y_stride_px,
                uv_plane: &decoded.uv_plane,
                uv_stride_px: decoded.uv_stride_px,
            },
            &uniform,
            &mut rgba,
        )
        .map_err(|e| e.to_string())?;
        frame_id += 1;
        let published = shared.publish_frame(
            picture.epoch,
            Frame {
                id: frame_id,
                width: decoded.width,
                height: decoded.height,
                rgba: rgba.into(),
                time: seconds,
                revision: picture.seek_revision,
            },
            first,
        );
        decoder.recycle_frame(decoded);
        if published {
            first = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session() -> Session {
        Session {
            shared: Arc::new(Shared::new(ClockSnapshot {
                speed: 1.0,
                visible: true,
                ..Default::default()
            })),
        }
    }
    fn clock(serial: u64, revision: u64) -> ClockSnapshot {
        ClockSnapshot {
            current_time: 5.0,
            playing: true,
            speed: 2.0,
            visible: true,
            serial,
            revision,
        }
    }
    #[test]
    fn clock_caps_stale_extrapolation_and_freezes_when_paused() {
        let shared = Shared::new(clock(1, 0));
        shared.clock.lock().unwrap().received = Instant::now() - Duration::from_secs(2);
        assert_eq!(shared.time(), (true, 5.5));
        shared.clock.lock().unwrap().snapshot.playing = false;
        assert_eq!(shared.time(), (false, 5.0));
    }
    #[test]
    fn clock_rejects_invalid_values_and_orders_serial_and_seek_generations() {
        let session = session();
        session.control(clock(2, 1)).unwrap();
        session.control(clock(1, 0)).unwrap(); // Older delivery cannot rewind the clock.
        assert_eq!(session.shared.clock.lock().unwrap().snapshot.revision, 1);
        assert!(session.control(clock(3, 0)).is_err());
        let mut invalid = clock(3, 1);
        invalid.current_time = f64::NAN;
        assert!(session.control(invalid).is_err());
        assert_eq!(session.shared.clock.lock().unwrap().snapshot.serial, 2);
    }
    #[test]
    fn seek_and_hidden_epoch_fence_frames_already_in_flight() {
        let session = session();
        session.control(clock(1, 0)).unwrap();
        let original = session.shared.visible_picture().unwrap();
        let frame = || Frame {
            id: 1,
            width: 2,
            height: 2,
            rgba: Arc::from([0; 16]),
            time: 0.0,
            revision: 0,
        };
        assert!(session.shared.publish_frame(original.epoch, frame(), true));
        session.control(clock(2, 1)).unwrap();
        assert!(session.frame().is_none());
        assert!(!session.shared.publish_frame(original.epoch, frame(), false));
        let mut hidden = clock(3, 1);
        hidden.visible = false;
        session.control(hidden).unwrap();
        assert!(session.shared.visible_picture().is_none());
        session.close();
        assert!(session.control(clock(4, 1)).is_err());
    }
    #[tokio::test]
    async fn notification_predicate_survives_races_and_close_wakes_waiter() {
        let session = session();
        let current = session.presentation_after(None).await.unwrap();
        let pending = session.presentation_after(Some(current));
        session.close();
        assert_eq!(pending.await, None);
    }
    #[test]
    fn ordinary_non_range_http_media_remains_on_chromium_path() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/ordinary.webm", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let _ = stream.read(&mut request).unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nContent-Type: video/webm\r\nConnection: close\r\n\r\nWEBM").unwrap();
        });
        assert!(probe(&url, &HashMap::new()).unwrap().is_none());
        server.join().unwrap();
    }
    #[test]
    fn cancellation_before_worker_start_never_opens_source_or_gpu() {
        let shared = Shared::new(ClockSnapshot::default());
        shared.cancel();
        assert_eq!(render(&shared, "", &HashMap::new()), Ok(()));
    }
    #[tokio::test]
    #[ignore = "requires BAKA_DOVI_FIXTURE and native HEVC/GPU hardware"]
    async fn hardware_profile5_or_8_decodes_tonemaps_seeks_and_closes() {
        let fixture = std::env::var("BAKA_DOVI_FIXTURE")
            .expect("set BAKA_DOVI_FIXTURE to indexed Dolby Vision MP4");
        let session = Session::open(fixture, HashMap::new()).unwrap();
        let info = session.ready().await.unwrap();
        assert!(matches!(info.profile, 5 | 8));
        let first = session.frame().unwrap();
        assert_eq!(
            first.rgba.len(),
            info.width as usize * info.height as usize * 4
        );
        assert!(
            first
                .rgba
                .as_chunks::<4>()
                .0
                .iter()
                .all(|pixel| pixel[3] == 255)
        );
        // Paused seek primes exactly the requested revision without an audio device.
        session
            .control(ClockSnapshot {
                current_time: 1.0,
                playing: false,
                speed: 1.0,
                serial: 1,
                revision: 1,
                visible: true,
            })
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(error) = session.error() {
                panic!("{error}");
            }
            if session
                .frame()
                .is_some_and(|frame| frame.revision == 1 && frame.time >= 0.999)
            {
                break;
            }
            tokio::time::timeout_at(deadline, tokio::time::sleep(Duration::from_millis(10)))
                .await
                .unwrap();
        }
        session
            .control(ClockSnapshot {
                current_time: 2.0,
                playing: true,
                speed: 1.0,
                serial: 2,
                revision: 1,
                visible: true,
            })
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(error) = session.error() {
                panic!("{error}");
            }
            if session.frame().is_some_and(|frame| frame.time >= 1.99) {
                break;
            }
            tokio::time::timeout_at(deadline, tokio::time::sleep(Duration::from_millis(10)))
                .await
                .unwrap();
        }
        session
            .control(ClockSnapshot {
                current_time: 2.0,
                playing: false,
                speed: 1.0,
                serial: 3,
                revision: 1,
                visible: false,
            })
            .unwrap();
        assert!(session.frame().is_none());
        session.close();
        tokio::time::timeout(Duration::from_secs(10), session.wait_closed())
            .await
            .unwrap();
        assert!(session.frame().is_none());
    }
}
