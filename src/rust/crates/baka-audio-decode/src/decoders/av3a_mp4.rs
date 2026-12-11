//! Sparse AV3A indexing with one-packet PCM and independent presentation edits.
use super::av3a_dec::{load_av3a_assets, wave_channel_mask, wave_channel_order};
use super::{AudioDecoder, DecoderRuntimeConfig};
use crate::{PlaybackError, Result, source::AudioSource};
use baka_av3a_container::range::{RangeProbe, RangeTrack};
use baka_av3a_core::{FrameHeader, decoder::Decoder};
use std::io::{Read, Seek, SeekFrom};
#[path = "av3a_timeline.rs"]
mod timeline;
use timeline::{Segment, Timeline};
pub struct Av3aMp4Decoder {
    source: AudioSource,
    track: RangeTrack,
    decoder: Decoder,
    segments: Vec<Segment>,
    rate: u32,
    channels: usize,
    mask: u32,
    frames: u64,
    position: u64,
    next_packet: usize,
    packet: Vec<u8>,
    pcm: Vec<f32>,
    pcm_start: u64,
}
fn failure(message: impl ToString) -> PlaybackError {
    PlaybackError::new("AV3A_INVALID_STREAM", message.to_string())
}
impl Av3aMp4Decoder {
    pub fn open(mut source: AudioSource, config: &DecoderRuntimeConfig) -> Result<Self> {
        let total = source.byte_len();
        let mut probe =
            RangeProbe::new(usize::try_from(total).map_err(failure)?).map_err(failure)?;
        let mut timeline = None;
        while let Some(request) = probe.next_request().map_err(failure)? {
            source
                .seek(SeekFrom::Start(request.bytes.start as u64))
                .map_err(failure)?;
            let mut bytes = vec![0; request.bytes.len()];
            source.read_exact(&mut bytes).map_err(failure)?;
            if let Some(found) =
                Timeline::inspect(&bytes, total - request.bytes.start as u64).map_err(failure)?
            {
                timeline = Some(found);
            }
            probe.accept(&request, &bytes).map_err(failure)?;
        }
        let track = probe.into_track().map_err(failure)?;
        let info = track.info();
        let rate = info.sample_rate;
        let channels = usize::from(info.channels);
        let coded_frames = track.packet_count() as u64 * u64::from(FrameHeader::SAMPLES);
        let segments = timeline
            .ok_or_else(|| failure("missing AV3A presentation metadata"))?
            .segments(rate, coded_frames)
            .map_err(failure)?;
        let frames = segments
            .iter()
            .try_fold(0u64, |n, s| n.checked_add(s.frames))
            .ok_or_else(|| failure("AV3A presentation overflow"))?;
        let assets = load_av3a_assets(config)?;
        let mut result = Self {
            source,
            track,
            decoder: Decoder::new(assets.model, assets.lsf),
            segments,
            rate,
            channels,
            mask: 0,
            frames,
            position: 0,
            next_packet: 0,
            packet: Vec::new(),
            pcm: Vec::new(),
            pcm_start: 0,
        };
        // A presentation may start with silence; its layout still comes from coded PCM.
        result.decode_packet()?;
        Ok(result)
    }
    fn decode_packet(&mut self) -> Result<()> {
        let range = self
            .track
            .packet_range(self.next_packet)
            .ok_or_else(|| failure("AV3A presentation exceeds coded samples"))?;
        if range.len() > 1024 * 1024 {
            return Err(failure("AV3A packet exceeds limit"));
        }
        self.packet.resize(range.len(), 0);
        self.source
            .seek(SeekFrom::Start(range.start as u64))
            .map_err(failure)?;
        self.source.read_exact(&mut self.packet).map_err(failure)?;
        self.track
            .validate_packet(self.next_packet, &self.packet)
            .map_err(failure)?;
        let header = FrameHeader::validate_crc(&self.packet).map_err(failure)?;
        let order = wave_channel_order(header.profile)?;
        let mask = wave_channel_mask(header.profile)?;
        let frame = self.decoder.decode(&self.packet).map_err(failure)?;
        if frame.sample_rate != self.rate
            || usize::from(frame.channels) != self.channels
            || order.len() != self.channels
            || frame.samples.len() != 1024 * self.channels
            || frame.samples.iter().any(|v| !v.is_finite())
            || (self.mask != 0 && self.mask != mask)
        {
            return Err(failure("AV3A PCM format changed or is invalid"));
        }
        self.mask = mask;
        self.pcm.clear();
        for samples in frame.samples.chunks_exact(self.channels) {
            self.pcm.extend(order.iter().map(|&i| samples[i]));
        }
        self.pcm_start = self.next_packet as u64 * 1024;
        self.next_packet += 1;
        Ok(())
    }
}
impl AudioDecoder for Av3aMp4Decoder {
    fn codec_name(&self) -> &'static str {
        "av3a"
    }
    fn sample_rate(&self) -> u32 {
        self.rate
    }
    fn channels(&self) -> usize {
        self.channels
    }
    fn channel_mask(&self) -> Option<u32> {
        Some(self.mask)
    }
    fn duration_secs(&self) -> f64 {
        self.frames as f64 / f64::from(self.rate)
    }
    fn position_secs(&self) -> f64 {
        self.position as f64 / f64::from(self.rate)
    }
    fn seek_secs(&mut self, seconds: f64) -> Result<f64> {
        if !seconds.is_finite() {
            return Err(failure("non-finite AV3A seek"));
        }
        self.position = (seconds.max(0.0) * f64::from(self.rate))
            .round()
            .min(self.frames as f64) as u64;
        Ok(self.position_secs())
    }
    fn next_frame(&mut self, out: &mut Vec<f32>) -> Result<bool> {
        out.clear();
        if self.position >= self.frames {
            return Ok(false);
        }
        let mut offset = self.position;
        let segment = self
            .segments
            .iter()
            .find(|s| {
                if offset < s.frames {
                    true
                } else {
                    offset -= s.frames;
                    false
                }
            })
            .ok_or_else(|| failure("AV3A presentation segment missing"))?;
        let remaining = segment.frames - offset;
        let count = if let Some(start) = segment.media_start {
            let target = start + offset;
            if target < self.pcm_start {
                self.decoder.reset();
                self.next_packet = 0;
                self.pcm.clear();
            }
            while self.pcm.is_empty() || target >= self.pcm_start + 1024 {
                self.decode_packet()?;
            }
            let skip = (target - self.pcm_start) as usize;
            let count = remaining.min((1024 - skip) as u64) as usize;
            out.extend_from_slice(&self.pcm[skip * self.channels..(skip + count) * self.channels]);
            count
        } else {
            let count = remaining.min(1024) as usize;
            out.resize(count * self.channels, 0.0);
            count
        };
        self.position += count as u64;
        Ok(true)
    }
}
