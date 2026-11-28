//! Finding the quiet stretches in the chosen clips, so they can be cut.
//!
//! `silencedetect` is the renderer's own meter: it reports start and end
//! moments in the source file, which are turned back into timeline moments
//! here. Nothing is written; removing the ranges is an ordinary `removeRange`.

use crate::domain::{MokaFile, TimelineClip, TimelineDocument, TrackKind};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

/// A stretch of timeline that is quiet enough to cut.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilenceRange {
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilenceSkip {
    pub clip_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SilenceReport {
    pub ranges: Vec<SilenceRange>,
    pub saved_ms: i64,
    pub skipped: Vec<SilenceSkip>,
}

/// Measures the chosen clips, or all sound-carrying clips when none are named.
pub async fn detect(
    program: &Path,
    root: &Path,
    moka: &MokaFile,
    timeline: &TimelineDocument,
    clip_ids: &[String],
) -> SilenceReport {
    let mut ranges = Vec::new();
    let mut skipped = Vec::new();
    for clip in timeline
        .clips
        .iter()
        .filter(|clip| clip_ids.is_empty() || clip_ids.contains(&clip.id))
    {
        if clip.kind == TrackKind::Text || clip.asset_id.is_none() {
            continue;
        }
        if clip.speed != 1.0 || clip.reversed == Some(true) || clip.freeze == Some(true) {
            skipped.push(SilenceSkip {
                clip_id: clip.id.clone(),
                reason: "Only a clip playing forwards at its own pace can be measured".into(),
            });
            continue;
        }
        let Some(asset_id) = clip.asset_id.as_deref() else {
            continue;
        };
        let Some(asset) = moka.resources.find(asset_id) else {
            skipped.push(SilenceSkip {
                clip_id: clip.id.clone(),
                reason: format!("Asset {asset_id} is not in the project"),
            });
            continue;
        };
        let path = root.join(&asset.path);
        if !path.is_file() {
            skipped.push(SilenceSkip {
                clip_id: clip.id.clone(),
                reason: format!("The file for {asset_id} is not in the project"),
            });
            continue;
        }
        match measure(program, &path, clip).await {
            Ok(quiet) => {
                for (start, end) in quiet {
                    let start = clip.start_ms + (start * 1_000.0).round() as i64 - clip.in_point_ms;
                    let end = clip.start_ms + (end * 1_000.0).round() as i64 - clip.in_point_ms;
                    let end = end.min(clip.start_ms + clip.duration_ms);
                    if end > start {
                        ranges.push(SilenceRange {
                            start_ms: start.max(clip.start_ms),
                            end_ms: end,
                        });
                    }
                }
            }
            Err(reason) => skipped.push(SilenceSkip {
                clip_id: clip.id.clone(),
                reason,
            }),
        }
    }
    ranges.sort_by_key(|range| range.start_ms);
    let mut merged: Vec<SilenceRange> = Vec::new();
    for range in ranges {
        match merged.last_mut() {
            Some(last) if range.start_ms <= last.end_ms => {
                last.end_ms = last.end_ms.max(range.end_ms);
            }
            _ => merged.push(range),
        }
    }
    let saved_ms = merged
        .iter()
        .map(|range| (range.end_ms - range.start_ms).max(0))
        .sum();
    SilenceReport {
        ranges: merged,
        saved_ms,
        skipped,
    }
}

async fn measure(
    program: &Path,
    path: &Path,
    clip: &TimelineClip,
) -> Result<Vec<(f64, f64)>, String> {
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
            .arg(path)
            .args([
                "-vn",
                "-af",
                "silencedetect=noise=-35dB:d=0.35",
                "-f",
                "null",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output(),
    )
    .await
    .map_err(|_| "The silence meter ran past its time".to_string())?
    .map_err(|error| format!("The silence meter could not run: {error}"))?;
    if !output.status.success() {
        let last = String::from_utf8_lossy(&output.stderr)
            .lines()
            .last()
            .unwrap_or("the meter said nothing")
            .to_string();
        return Err(last);
    }
    let mut ranges = Vec::new();
    let mut open: Option<f64> = None;
    for line in String::from_utf8_lossy(&output.stderr).lines() {
        if let Some(at) = line.find("silence_start:") {
            if let Ok(value) = line[at + "silence_start:".len()..].trim().parse::<f64>() {
                open = Some(value);
            }
        } else if let Some(at) = line.find("silence_end:") {
            let tail = &line[at + "silence_end:".len()..];
            let value = tail
                .split('|')
                .next()
                .unwrap_or_default()
                .trim()
                .parse::<f64>();
            if let (Some(start), Ok(end)) = (open.take(), value) {
                if end > start {
                    ranges.push((start, end));
                }
            }
        }
    }
    if let Some(start) = open {
        let end = (clip.out_point_ms - clip.in_point_ms) as f64 / 1_000.0;
        if end > start {
            ranges.push((start, end));
        }
    }
    Ok(ranges)
}
