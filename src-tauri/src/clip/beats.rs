//! Finding a track's pulse, so cuts can be laid on it.
//!
//! The renderer decodes one clip to mono float PCM; the beat is the strongest
//! repeating energy rise in the 60–180 BPM band, found by a comb over onset
//! strength. No model takes part, and the same file always answers the same
//! tempo.

use crate::domain::{MokaFile, TimelineClip};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const SAMPLE_RATE: usize = 44_100;
const HOP: usize = 512;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeatReport {
    pub bpm: f64,
    /// Absolute timeline moments of the beats, in milliseconds.
    pub beats_ms: Vec<i64>,
}

pub async fn detect(
    program: &Path,
    root: &Path,
    moka: &MokaFile,
    clip: &TimelineClip,
) -> Result<BeatReport, String> {
    if clip.speed != 1.0 || clip.reversed == Some(true) || clip.freeze == Some(true) {
        return Err("Only a clip playing forwards at its own pace can be measured".into());
    }
    let asset_id = clip
        .asset_id
        .as_deref()
        .ok_or_else(|| "The clip names no sound".to_string())?;
    let asset = moka
        .resources
        .find(asset_id)
        .ok_or_else(|| format!("Asset {asset_id} is not in the project"))?;
    let path = root.join(&asset.path);
    let start = (clip.in_point_ms.max(0) as f64 / 1_000.0).to_string();
    let duration = ((clip.out_point_ms - clip.in_point_ms).max(1) as f64 / 1_000.0).to_string();
    let output = tokio::time::timeout(
        Duration::from_secs(60),
        Command::new(program)
            .args([
                "-hide_banner",
                "-nostats",
                "-ss",
                &start,
                "-t",
                &duration,
                "-i",
            ])
            .arg(&path)
            .args([
                "-vn",
                "-ac",
                "1",
                "-ar",
                &SAMPLE_RATE.to_string(),
                "-f",
                "f32le",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| "The beat meter ran past its time".to_string())?
    .map_err(|error| format!("The beat meter could not run: {error}"))?;
    if !output.status.success() {
        return Err("The beat meter could not read this sound".into());
    }
    let (words, _) = output.stdout.as_chunks::<4>();
    let samples: Vec<f32> = words
        .iter()
        .map(|bytes| f32::from_le_bytes(*bytes))
        .collect();
    let energy: Vec<f32> = samples
        .chunks(HOP)
        .map(|frame| frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32)
        .collect();
    let onsets: Vec<f32> = energy
        .windows(2)
        .map(|pair| (pair[1] - pair[0]).max(0.0))
        .collect();
    if onsets.len() < 16 {
        return Err("The clip is too short to find a pulse".into());
    }
    let frames_per_second = SAMPLE_RATE as f64 / HOP as f64;
    let (bpm, period, phase) = find_pulse(&onsets, frames_per_second);
    let mut beats_ms = Vec::new();
    let mut frame = phase;
    while frame < onsets.len() {
        let source_ms = frame as f64 * HOP as f64 / SAMPLE_RATE as f64 * 1_000.0;
        let at = clip.start_ms + source_ms.round() as i64 - clip.in_point_ms;
        if at >= clip.start_ms && at < clip.start_ms + clip.duration_ms {
            beats_ms.push(at);
        }
        frame += period;
    }
    if beats_ms.is_empty() {
        return Err("No pulse stood out in this clip".into());
    }
    Ok(BeatReport { bpm, beats_ms })
}

/// The strongest repeating rise in the 60–180 BPM band.
fn find_pulse(onsets: &[f32], frames_per_second: f64) -> (f64, usize, usize) {
    let mut best = (120.0_f64, 1usize, 0usize, f64::MIN);
    for tenth in 600..=1_800 {
        let bpm = tenth as f64 / 10.0;
        let period = (60.0 / bpm * frames_per_second).round().max(1.0) as usize;
        for phase in 0..period {
            let mut score = 0.0;
            let mut at = phase;
            while at < onsets.len() {
                score += onsets[at] as f64;
                at += period;
            }
            if score > best.3 {
                best = (bpm, period, phase, score);
            }
        }
    }
    (60.0 * frames_per_second / best.1 as f64, best.1, best.2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pulse_of_pulses_reads_its_own_tempo() {
        let fps = SAMPLE_RATE as f64 / HOP as f64;
        let period = (60.0 / 120.0 * fps).round() as usize;
        let mut onsets = vec![0.0_f32; period * 9];
        for at in (0..onsets.len()).step_by(period) {
            onsets[at] = 1.0;
        }
        let (bpm, found, _) = find_pulse(&onsets, fps);
        assert!((bpm - 120.0).abs() <= 1.0, "{bpm}");
        assert_eq!(found, period);
    }
}
