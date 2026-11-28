//! Measuring how loud each chosen clip already is, so a mix can be levelled.
//!
//! This is ffmpeg's own `loudnorm` meter over the clip's source window, read
//! once per clip and answered as a suggestion. Nothing is written here: the
//! caller decides whether to apply the gains, and applying them is an ordinary
//! volume patch that undoes like any other edit.

use crate::domain::{MokaFile, TimelineClip, TimelineDocument};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

/// What one measured clip asks for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LevelSuggestion {
    pub clip_id: String,
    pub label: String,
    /// Integrated loudness of the clip's own window, in LUFS.
    pub lufs: f64,
    /// True peak of that window, in dBTP.
    pub peak: f64,
    /// The gain that brings it to the rest of the chosen clips.
    pub gain_db: f64,
    /// The linear clip volume that carries that gain.
    pub volume: f64,
}

/// A clip that could not be measured, and ffmpeg's own last words.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LevelFailure {
    pub clip_id: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LevelReport {
    pub suggestions: Vec<LevelSuggestion>,
    pub failures: Vec<LevelFailure>,
}

/// Measures every named clip that carries sound, and the rest of the timeline
/// when no ids were named.
pub async fn balance(
    program: &Path,
    root: &Path,
    moka: &MokaFile,
    timeline: &TimelineDocument,
    clip_ids: &[String],
) -> LevelReport {
    let wanted: Vec<&TimelineClip> = timeline
        .clips
        .iter()
        .filter(|clip| {
            (clip_ids.is_empty() || clip_ids.contains(&clip.id))
                && clip.kind != crate::domain::TrackKind::Text
                && clip.asset_id.is_some()
        })
        .collect();
    let mut measurements: Vec<(String, String, f64, f64, f64)> = Vec::new();
    let mut failures = Vec::new();
    for clip in wanted {
        let Some(asset_id) = clip.asset_id.as_deref() else {
            continue;
        };
        let Some(asset) = moka.resources.find(asset_id) else {
            failures.push(LevelFailure {
                clip_id: clip.id.clone(),
                message: format!("Asset {asset_id} is not in the project"),
            });
            continue;
        };
        let path = root.join(&asset.path);
        if !path.is_file() {
            failures.push(LevelFailure {
                clip_id: clip.id.clone(),
                message: format!("The file for {asset_id} is not in the project"),
            });
            continue;
        }
        match measure(program, &path, clip.in_point_ms, clip.out_point_ms).await {
            Ok((lufs, peak)) => {
                measurements.push((clip.id.clone(), clip.label.clone(), lufs, peak, clip.volume))
            }
            Err(message) => failures.push(LevelFailure {
                clip_id: clip.id.clone(),
                message,
            }),
        }
    }
    if measurements.is_empty() {
        return LevelReport {
            suggestions: Vec::new(),
            failures,
        };
    }
    let mut levels: Vec<f64> = measurements.iter().map(|row| row.2).collect();
    levels.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let target = levels[levels.len() / 2];
    let mut suggestions = Vec::new();
    for (clip_id, label, lufs, peak, volume) in measurements {
        // The gain aims at the median, stays inside a sane range, and never
        // pushes the measured peak past −1 dBTP.
        let mut gain = (target - lufs).clamp(-24.0, 12.0);
        gain = gain.min(-1.0 - peak);
        let wanted = volume * 10f64.powf(gain / 20.0);
        let applied = wanted.clamp(0.0, 2.0);
        let gain_db = if volume > 0.0 {
            20.0 * (applied / volume).log10()
        } else {
            0.0
        };
        suggestions.push(LevelSuggestion {
            clip_id,
            label,
            lufs,
            peak,
            gain_db,
            volume: applied,
        });
    }
    LevelReport {
        suggestions,
        failures,
    }
}

/// Runs the meter over one window and reads integrated loudness and true peak.
async fn measure(
    program: &Path,
    path: &Path,
    in_ms: i64,
    out_ms: i64,
) -> Result<(f64, f64), String> {
    let start = (in_ms.max(0) as f64 / 1_000.0).to_string();
    let duration = ((out_ms - in_ms).max(1) as f64 / 1_000.0).to_string();
    let output = tokio::time::timeout(
        Duration::from_secs(20),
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
                "loudnorm=print_format=json",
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
    .map_err(|_| "The loudness meter ran past its time".to_string())?
    .map_err(|error| format!("The loudness meter could not run: {error}"))?;
    if !output.status.success() {
        let last = String::from_utf8_lossy(&output.stderr)
            .lines()
            .last()
            .unwrap_or("the meter said nothing")
            .to_string();
        return Err(last);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let start = stderr
        .rfind('{')
        .ok_or_else(|| "The meter printed no reading".to_string())?;
    let end = stderr[start..]
        .find('}')
        .map(|end| start + end + 1)
        .ok_or_else(|| "The meter printed an unfinished reading".to_string())?;
    let reading: serde_json::Value = serde_json::from_str(&stderr[start..end])
        .map_err(|error| format!("The meter's reading is unreadable: {error}"))?;
    let number = |field: &str| -> Result<f64, String> {
        reading
            .get(field)
            .and_then(|value| value.as_str())
            .and_then(|text| text.parse::<f64>().ok())
            .filter(|value| value.is_finite())
            .ok_or_else(|| format!("The meter did not report {field}"))
    };
    Ok((number("input_i")?, number("input_tp")?))
}
