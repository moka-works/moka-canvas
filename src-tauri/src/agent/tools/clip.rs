//! The cutting room's tools.
//!
//! Times are integer milliseconds throughout. A planner here changes only what
//! the caller named: moving a clip does not trim it, trimming it does not move
//! it, and every write checks that the track it lands on is not locked. The
//! command layer remains the last word on geometry; what this module does is
//! hand it a complete, valid intention rather than a guess.

use std::path::PathBuf;

use serde_json::{json, Value};

use crate::api::{ApiState, ProjectSession};
use crate::clip::jobs::ExportRun;
use crate::domain::{
    now_iso, ClipMove, ClipPatch, ClipPatchEntry, ClipSlide, ClipSlip, DocumentCommand, InsertMode,
    MokaFile, RippleScope, TextAlign, TextClipData, TextClipStyle, TextPosition, TimelineClip,
    TimelineDocument, TimelineMarker, TimelineSettingsPatch, TimelineTrack, TimelineTransition,
    TrackKind, TrackPatch, TransitionKind,
};
use crate::generate::{GenerateInput, GenerateRequest, InputRole};
use crate::project::ProjectStore;

use super::super::error::ToolError;
use super::ToolOutcome;
use super::{Args, TaskRef};

pub async fn command(
    state: Option<&ApiState>,
    _root: &std::path::Path,
    moka: &MokaFile,
    name: &str,
    input: &Value,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new(name, input)?;
    match name {
        "timeline.list" => {
            let timelines = moka.timelines.as_deref().unwrap_or_default();
            let list: Vec<Value> = timelines
                .iter()
                .map(|timeline| {
                    json!({
                        "id": timeline.id,
                        "name": timeline.name,
                        "durationMs": duration_of(timeline),
                        "clipCount": timeline.clips.len(),
                        "trackCount": timeline.tracks.len(),
                        "updatedAt": timeline.updated_at,
                    })
                })
                .collect();
            Ok(ToolOutcome::read(
                format!("{} timelines", list.len()),
                json!({"timelines": list}),
            ))
        }
        "timeline.get" => {
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let limit = args.opt_i64("clipLimit").unwrap_or(200).clamp(1, 500) as usize;
            let around = args.opt_i64("aroundMs");
            let window = args.opt_i64("windowMs").unwrap_or(30_000);
            let clips: Vec<Value> = timeline
                .clips
                .iter()
                .filter(|clip| match around {
                    Some(around) => {
                        clip.start_ms <= around + window
                            && clip.start_ms + clip.duration_ms >= around - window
                    }
                    None => true,
                })
                .take(limit)
                .map(clip_value)
                .collect();
            Ok(ToolOutcome::read(
                format!("timeline {} ({})", timeline.name, timeline.clips.len()),
                json!({
                    "timeline": {
                        "id": timeline.id,
                        "name": timeline.name,
                        "settings": timeline.settings,
                        "durationMs": duration_of(timeline),
                        "playheadMs": around,
                    },
                    "tracks": timeline.tracks,
                    "clips": clips,
                    "transitions": timeline.transitions,
                    "truncated": timeline.clips.len() > limit,
                }),
            ))
        }
        "timeline.create" => {
            let timeline_name = args.req_str("name")?.to_string();
            let settings = settings_from(args.opt_object("settings"));
            let tracks = match args.opt_array("tracks") {
                Some(tracks) => tracks
                    .iter()
                    .map(|track| -> Result<TimelineTrack, ToolError> {
                        let kind = track.get("kind").and_then(Value::as_str).unwrap_or("video");
                        let track_name = track.get("name").and_then(Value::as_str).unwrap_or(kind);
                        Ok(track_of(parse_track_kind(kind)?, track_name))
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                None => vec![
                    track_of(TrackKind::Video, "V1"),
                    track_of(TrackKind::Audio, "A1"),
                    track_of(TrackKind::Text, "Text"),
                ],
            };
            let now = now_iso();
            let timeline = TimelineDocument {
                id: crate::domain::new_id(),
                name: timeline_name.clone(),
                schema_version: crate::domain::timeline::TIMELINE_SCHEMA_VERSION,
                settings,
                tracks,
                clips: Vec::new(),
                transitions: Vec::new(),
                markers: None,
                in_point_ms: None,
                out_point_ms: None,
                created_at: now.clone(),
                updated_at: now,
            };
            Ok(ToolOutcome::write(
                format!("Created timeline {timeline_name}"),
                json!({"timelineId": timeline.id}),
                vec![DocumentCommand::AddTimeline {
                    timeline,
                    index: None,
                }],
            ))
        }
        "timeline.update" => {
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let mut commands = Vec::new();
            if let Some(name) = args.opt_str("name") {
                commands.push(DocumentCommand::RenameTimeline {
                    timeline_id: timeline.id.clone(),
                    name: name.to_string(),
                });
            }
            if let Some(settings) = args.opt_object("settings") {
                let patch: TimelineSettingsPatch =
                    serde_json::from_value(Value::Object(settings.clone())).map_err(|error| {
                        ToolError::validation(format!("settings is not valid: {error}"))
                    })?;
                commands.push(DocumentCommand::UpdateTimelineSettings {
                    timeline_id: timeline.id.clone(),
                    settings: patch,
                });
            }
            if commands.is_empty() {
                return Err(ToolError::validation(
                    "timeline.update needs a name or settings",
                ));
            }
            Ok(ToolOutcome::write(
                format!("Updated timeline {}", timeline.name),
                json!({"timelineId": timeline.id}),
                commands,
            ))
        }
        "timeline.delete" => {
            args.confirmed()?;
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            Ok(ToolOutcome::write(
                format!(
                    "Deleted timeline {} ({} clips)",
                    timeline.name,
                    timeline.clips.len()
                ),
                json!({"timelineId": timeline.id, "clips": timeline.clips.len()}),
                vec![DocumentCommand::RemoveTimeline {
                    timeline_id: timeline.id.clone(),
                }],
            ))
        }
        "timeline.add_track" => {
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let kind = parse_track_kind(args.req_str("kind")?)?;
            let track = track_of(
                kind,
                args.opt_str("name")
                    .unwrap_or_else(|| default_track_name(kind)),
            );
            let index = args.opt_i64("index").map(|index| index.max(0) as usize);
            Ok(ToolOutcome::write(
                format!("Added {} track", track.name),
                json!({"trackId": track.id, "kind": kind}),
                vec![DocumentCommand::AddTrack {
                    timeline_id: timeline.id.clone(),
                    track,
                    index,
                }],
            ))
        }
        "timeline.update_track" => {
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let track_id = args.req_str("trackId")?.to_string();
            track_of_id(timeline, &track_id)?;
            let patch = TrackPatch {
                name: args.opt_str("name").map(str::to_string),
                muted: args.raw("muted").and_then(Value::as_bool),
                hidden: args.raw("hidden").and_then(Value::as_bool),
                locked: args.raw("locked").and_then(Value::as_bool),
                collapsed: args.raw("collapsed").and_then(Value::as_bool),
                clear_collapsed: None,
                gain_db: args.raw("gainDb").and_then(Value::as_f64),
                solo: args.raw("solo").and_then(Value::as_bool),
                duck_under: args
                    .raw("duckUnder")
                    .map(|value| value.as_str().map(str::to_string)),
                clear_gain_db: None,
                clear_solo: None,
            };
            Ok(ToolOutcome::write(
                format!("Updated track {track_id}"),
                json!({"trackId": track_id}),
                vec![DocumentCommand::UpdateTrack {
                    timeline_id: timeline.id.clone(),
                    track_id,
                    patch,
                }],
            ))
        }
        "timeline.move_track" => {
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let track_id = args.req_str("trackId")?.to_string();
            track_of_id(timeline, &track_id)?;
            let index = args.req_i64("index")?.max(0) as usize;
            Ok(ToolOutcome::write(
                format!("Moved track {track_id}"),
                json!({"trackId": track_id, "index": index}),
                vec![DocumentCommand::MoveTrack {
                    timeline_id: timeline.id.clone(),
                    track_id,
                    index,
                }],
            ))
        }
        "timeline.remove_track" => {
            args.confirmed()?;
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let track_id = args.req_str("trackId")?.to_string();
            track_of_id(timeline, &track_id)?;
            if timeline.clips.iter().any(|clip| clip.track_id == track_id) {
                return Err(ToolError::new(
                    "TRACK_NOT_EMPTY",
                    "Move or delete the track's clips before removing the track",
                ));
            }
            Ok(ToolOutcome::write(
                format!("Removed track {track_id}"),
                json!({"trackId": track_id}),
                vec![DocumentCommand::RemoveTrack {
                    timeline_id: timeline.id.clone(),
                    track_id,
                }],
            ))
        }
        "clip.add" => clip_add(moka, &args),
        "clip.ripple_delete" => clip_ripple_delete(moka, &args),
        "clip.close_gaps" => clip_close_gaps(moka, &args),
        "clip.delete_gap" => clip_delete_gap(moka, &args),
        "clip.slip" => clip_slip(moka, &args),
        "clip.slide" => clip_slide(moka, &args),
        "clip.roll" => clip_roll(moka, &args),
        "timeline.remove_range" => timeline_remove_range(moka, &args),
        "clip.add_marker" => clip_add_marker(moka, &args),
        "clip.update_marker" => clip_update_marker(moka, &args),
        "clip.remove_markers" => clip_remove_markers(moka, &args),
        "timeline.set_range" => timeline_set_range(moka, &args),
        "clip.reverse" => clip_reverse(moka, &args),
        "clip.freeze" => clip_freeze(moka, &args),
        "clip.update" => clip_update(moka, &args),
        "clip.move" => clip_move(moka, &args),
        "clip.trim" => clip_trim(moka, &args),
        "clip.split" => clip_split(moka, &args),
        "clip.speed_ramp" => clip_speed_ramp(moka, &args),
        "clip.remove" => clip_remove(moka, &args),
        "clip.duplicate" => clip_duplicate(moka, &args),
        "clip.align" => clip_align(moka, &args),
        "clip.link" => clip_link(moka, &args, true),
        "clip.unlink" => clip_link(moka, &args, false),
        "clip.find_speech" => clip_find_speech(moka, &args, false),
        "clip.cut_by_text" => clip_find_speech(moka, &args, true),
        "clip.add_text" => clip_add_text(moka, &args),
        "clip.insert_timeline" => clip_insert_timeline(moka, &args),
        "clip.multicam" => clip_multicam(moka, &args),
        "clip.import_srt" => clip_import_srt(moka, &args),
        "clip.apply_transcript" => {
            let state =
                state.ok_or_else(|| ToolError::new("PROJECT_NOT_OPEN", "No project is open"))?;
            clip_apply_transcript(state, moka, &args).await
        }
        "clip.add_transition" => clip_add_transition(moka, &args),
        "clip.update_transition" => clip_update_transition(moka, &args),
        "clip.detach_audio" => clip_detach_audio(moka, &args),
        "clip.remove_transition" => clip_remove_transition(moka, &args),
        other => Err(ToolError::new(
            "TOOL_NOT_FOUND",
            format!("tool {other} is not a cutting-room command"),
        )),
    }
}

fn duration_of(timeline: &TimelineDocument) -> i64 {
    timeline
        .clips
        .iter()
        .map(|clip| clip.start_ms + clip.duration_ms)
        .max()
        .unwrap_or(0)
}

fn settings_from(
    value: Option<&serde_json::Map<String, Value>>,
) -> crate::domain::TimelineSettings {
    let read = |key: &str, fallback: i64| {
        value
            .and_then(|settings| settings.get(key))
            .and_then(Value::as_i64)
            .unwrap_or(fallback)
    };
    crate::domain::TimelineSettings {
        fps: read("fps", 30) as i32,
        width: read("width", 1920) as i32,
        height: read("height", 1080) as i32,
        background: value
            .and_then(|settings| settings.get("background"))
            .and_then(Value::as_str)
            .unwrap_or("#000000")
            .to_string(),
    }
}

fn parse_track_kind(value: &str) -> Result<TrackKind, ToolError> {
    match value {
        "video" => Ok(TrackKind::Video),
        "audio" => Ok(TrackKind::Audio),
        "text" => Ok(TrackKind::Text),
        other => Err(ToolError::validation(format!(
            "track kind '{other}' is not video, audio, or text"
        ))),
    }
}

fn default_track_name(kind: TrackKind) -> &'static str {
    match kind {
        TrackKind::Video => "V",
        TrackKind::Audio => "A",
        TrackKind::Text => "Text",
    }
}

fn track_of(kind: TrackKind, name: &str) -> TimelineTrack {
    TimelineTrack {
        id: crate::domain::new_id(),
        kind,
        name: name.to_string(),
        muted: false,
        hidden: false,
        locked: false,
        collapsed: None,
        gain_db: None,
        solo: None,
        duck_under: None,
        created_at: now_iso(),
    }
}

fn track_of_id<'a>(
    timeline: &'a TimelineDocument,
    id: &str,
) -> Result<&'a TimelineTrack, ToolError> {
    timeline
        .tracks
        .iter()
        .find(|track| track.id == id)
        .ok_or_else(|| ToolError::new("TRACK_NOT_FOUND", format!("track {id} does not exist")))
}

fn clip_of<'a>(timeline: &'a TimelineDocument, id: &str) -> Result<&'a TimelineClip, ToolError> {
    timeline
        .clips
        .iter()
        .find(|clip| clip.id == id)
        .ok_or_else(|| ToolError::new("CLIP_NOT_FOUND", format!("clip {id} does not exist")))
}

fn clip_value(clip: &TimelineClip) -> Value {
    json!({
        "id": clip.id,
        "trackId": clip.track_id,
        "kind": clip.kind,
        "label": clip.label,
        "assetId": clip.asset_id,
        "startMs": clip.start_ms,
        "durationMs": clip.duration_ms,
        "inPointMs": clip.in_point_ms,
        "outPointMs": clip.out_point_ms,
        "speed": clip.speed,
        "volume": clip.volume,
        "fadeInMs": clip.fade_in_ms,
        "fadeOutMs": clip.fade_out_ms,
        "muted": clip.muted,
        "opacity": clip.opacity,
        "filter": clip.filter,
        "adjust": clip.adjust,
        "text": clip.text,
    })
}

fn ensure_unlocked(timeline: &TimelineDocument, track_id: &str) -> Result<(), ToolError> {
    let track = track_of_id(timeline, track_id)?;
    if track.locked {
        return Err(ToolError::new(
            "TRACK_LOCKED",
            format!("track {} is locked", track.name),
        ));
    }
    Ok(())
}

fn validate_no_overlap(
    timeline: &TimelineDocument,
    track_id: &str,
    start: i64,
    duration: i64,
    skip: Option<&str>,
) -> Result<(), ToolError> {
    let end = start + duration;
    for clip in &timeline.clips {
        if clip.track_id != track_id || Some(clip.id.as_str()) == skip {
            continue;
        }
        let other_end = clip.start_ms + clip.duration_ms;
        let overlap_start = start.max(clip.start_ms);
        let overlap_end = end.min(other_end);
        if overlap_start < overlap_end {
            // A transition is a deliberate overlap: the follower sits inside
            // the leader's tail by exactly the window the seam names.
            let overlap = overlap_end - overlap_start;
            let covered_by_seam = timeline.transitions.iter().any(|transition| {
                transition.duration_ms >= overlap
                    && (transition.after_clip_id == clip.id || transition.after_clip_id == track_id)
            });
            if !covered_by_seam {
                return Err(ToolError::new(
                    "CLIP_OVERLAP",
                    format!(
                        "that position overlaps \"{}\" on the same track",
                        clip.label
                    ),
                )
                .details(json!({"clipId": clip.id})));
            }
        }
    }
    Ok(())
}

fn pick_track(
    timeline: &TimelineDocument,
    kind: TrackKind,
    start: i64,
    duration: i64,
) -> Result<String, ToolError> {
    for track in &timeline.tracks {
        if track.kind == kind
            && !track.locked
            && validate_no_overlap(timeline, &track.id, start, duration, None).is_ok()
        {
            return Ok(track.id.clone());
        }
    }
    Err(ToolError::new(
        "NO_TRACK_FOR_KIND",
        format!(
            "no free {} track at that position; add a track first",
            kind.as_str()
        ),
    ))
}

fn clip_add(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let kind = match args.req_str("kind")? {
        "video" | "image" => TrackKind::Video,
        "audio" => TrackKind::Audio,
        "text" => TrackKind::Text,
        other => {
            return Err(ToolError::validation(format!(
                "clip kind '{other}' is not video, image, audio, or text"
            )))
        }
    };
    let start = args.req_i64("startMs")?;
    let (label, asset_id, source_duration) = match args.opt_str("assetId") {
        Some(asset_id) => {
            let entry = moka.resources.find(asset_id).ok_or_else(|| {
                ToolError::new(
                    "ASSET_NOT_FOUND",
                    format!("asset {asset_id} is not in this project"),
                )
            })?;
            if !asset_fits(entry.path.as_str(), kind) {
                return Err(ToolError::validation(format!(
                    "{} cannot be placed on a {} track",
                    entry.name,
                    kind.as_str()
                )));
            }
            (
                entry.name.clone(),
                Some(asset_id.to_string()),
                entry
                    .probe
                    .as_ref()
                    .and_then(|probe| probe.duration_ms)
                    .unwrap_or(5_000),
            )
        }
        None => {
            if kind != TrackKind::Text {
                return Err(ToolError::validation("clip.add needs an assetId"));
            }
            ("Text".to_string(), None, 3_000)
        }
    };
    let duration = args
        .opt_i64("durationMs")
        .unwrap_or(source_duration.max(100));
    let in_point = args.opt_i64("inPointMs").unwrap_or(0);
    let speed = args.opt_f64("speed").unwrap_or(1.0);
    let out_point = args
        .opt_i64("outPointMs")
        .unwrap_or(in_point + (duration as f64 * speed).round() as i64);
    if out_point <= in_point {
        return Err(ToolError::validation(
            "a clip's out point must follow its in point",
        ));
    }
    if (duration as f64 * speed).round() as i64 != out_point - in_point {
        return Err(ToolError::validation(
            "duration, speed, and source points must agree: round(duration * speed) = out - in",
        ));
    }
    let placement = args.opt_str("placement").unwrap_or("fit");
    let track_id = match args.opt_str("trackId") {
        Some(track_id) => {
            let track = track_of_id(timeline, track_id)?;
            if track.kind != kind {
                return Err(ToolError::validation(format!(
                    "{} clips cannot go on a {} track",
                    kind.as_str(),
                    track.kind.as_str()
                )));
            }
            ensure_unlocked(timeline, track_id)?;
            if placement == "fit" {
                validate_no_overlap(timeline, track_id, start, duration, None)?;
            }
            track_id.to_string()
        }
        None => match placement {
            "fit" => pick_track(timeline, kind, start, duration)?,
            "overwrite" | "ripple" => timeline
                .tracks
                .iter()
                .find(|track| track.kind == kind && !track.locked)
                .map(|track| track.id.clone())
                .ok_or_else(|| {
                    ToolError::new(
                        "NO_TRACK_FOR_KIND",
                        format!("no unlocked {} track; add a track first", kind.as_str()),
                    )
                })?,
            other => {
                return Err(ToolError::validation(format!(
                    "placement '{other}' is not fit, overwrite, or ripple"
                )))
            }
        },
    };
    let now = now_iso();
    let text = if kind == TrackKind::Text {
        let text = args
            .opt_object("text")
            .ok_or_else(|| ToolError::validation("a text clip needs text"))?;
        Some(text_clip_from(text)?)
    } else {
        None
    };
    let clip = TimelineClip {
        id: crate::domain::new_id(),
        track_id: track_id.clone(),
        kind,
        label,
        start_ms: start,
        duration_ms: duration,
        in_point_ms: in_point,
        out_point_ms: out_point,
        speed,
        volume: args.opt_f64("volume").unwrap_or(1.0),
        fade_in_ms: 0,
        fade_out_ms: 0,
        muted: false,
        opacity: 1.0,
        transform: None,
        mask: None,
        keyframes: None,
        blend: None,
        freeze: None,
        reversed: None,
        link_id: None,
        created_at: now.clone(),
        updated_at: now,
        asset_id,
        adjust: None,
        filter: None,
        look: None,
        look_intensity: None,
        grade_enabled: None,
        text,
    };
    let ripple_scope = match args.opt_str("rippleScope") {
        None => None,
        Some("all") => Some(RippleScope::All),
        Some("track") => Some(RippleScope::Track),
        Some(other) => {
            return Err(ToolError::validation(format!(
                "rippleScope '{other}' is not all or track"
            )))
        }
    };
    let command = match placement {
        "fit" => DocumentCommand::AddClips {
            timeline_id: timeline.id.clone(),
            clips: vec![clip.clone()],
            seams: None,
        },
        "overwrite" | "ripple" => DocumentCommand::InsertClips {
            timeline_id: timeline.id.clone(),
            clips: vec![clip.clone()],
            mode: if placement == "overwrite" {
                InsertMode::Overwrite
            } else {
                InsertMode::Ripple
            },
            ripple_scope,
        },
        other => {
            return Err(ToolError::validation(format!(
                "placement '{other}' is not fit, overwrite, or ripple"
            )))
        }
    };
    Ok(ToolOutcome::write(
        format!("Added \"{}\" at {start} ms ({placement})", clip.label),
        json!({"clipId": clip.id, "trackId": track_id}),
        vec![command],
    ))
}

fn clip_ripple_delete(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    args.confirmed()?;
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_ids = args.req_strings("clipIds")?;
    let scope = match args.opt_str("scope").unwrap_or("all") {
        "all" => RippleScope::All,
        "track" => RippleScope::Track,
        other => {
            return Err(ToolError::validation(format!(
                "scope '{other}' is not all or track"
            )))
        }
    };
    let labels: Vec<&str> = timeline
        .clips
        .iter()
        .filter(|clip| clip_ids.contains(&clip.id))
        .map(|clip| clip.label.as_str())
        .collect();
    Ok(ToolOutcome::write(
        format!(
            "Deleted {} clips and closed the gap: {}",
            clip_ids.len(),
            labels.join(", ")
        ),
        json!({"clipIds": clip_ids}),
        vec![DocumentCommand::RippleDeleteClips {
            timeline_id: timeline.id.clone(),
            clip_ids,
            scope: Some(scope),
        }],
    ))
}

fn clip_close_gaps(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let track_id = args.opt_str("trackId").map(str::to_string);
    if let Some(id) = &track_id {
        track_of_id(timeline, id)?;
    }
    Ok(ToolOutcome::write(
        match &track_id {
            Some(id) => format!("Closed the gaps on {id}"),
            None => "Closed the gaps on every row".to_string(),
        },
        json!({"trackId": track_id}),
        vec![DocumentCommand::CloseGaps {
            timeline_id: timeline.id.clone(),
            track_id,
        }],
    ))
}

fn clip_delete_gap(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let track_id = args.req_str("trackId")?.to_string();
    track_of_id(timeline, &track_id)?;
    let at_ms = args.req_i64("atMs")?;
    let scope = match args.opt_str("scope").unwrap_or("track") {
        "all" => RippleScope::All,
        "track" => RippleScope::Track,
        other => {
            return Err(ToolError::validation(format!(
                "scope '{other}' is not all or track"
            )))
        }
    };
    Ok(ToolOutcome::write(
        format!("Deleted the gap at {at_ms} ms on {track_id}"),
        json!({"trackId": track_id, "atMs": at_ms}),
        vec![DocumentCommand::DeleteGap {
            timeline_id: timeline.id.clone(),
            track_id,
            at_ms,
            scope: Some(scope),
        }],
    ))
}

fn clip_slip(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let mut edits = Vec::new();
    for edit in args.req_array("edits")? {
        let clip_id = edit
            .get("clipId")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::validation("every slip needs clipId"))?;
        let by_ms = edit
            .get("byMs")
            .and_then(Value::as_i64)
            .ok_or_else(|| ToolError::validation("every slip needs byMs"))?;
        edits.push(ClipSlip {
            clip_id: clip_id.to_string(),
            by_ms,
        });
    }
    Ok(ToolOutcome::write(
        format!("Slipped {} clips", edits.len()),
        json!({"edited": edits.len()}),
        vec![DocumentCommand::SlipClips {
            timeline_id: timeline.id.clone(),
            edits,
        }],
    ))
}

fn clip_slide(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let mut moves = Vec::new();
    for movement in args.req_array("moves")? {
        let clip_id = movement
            .get("clipId")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::validation("every slide needs clipId"))?;
        let by_ms = movement
            .get("byMs")
            .and_then(Value::as_i64)
            .ok_or_else(|| ToolError::validation("every slide needs byMs"))?;
        moves.push(ClipSlide {
            clip_id: clip_id.to_string(),
            by_ms,
        });
    }
    Ok(ToolOutcome::write(
        format!("Slid {} clips", moves.len()),
        json!({"moved": moves.len()}),
        vec![DocumentCommand::SlideClips {
            timeline_id: timeline.id.clone(),
            moves,
        }],
    ))
}

fn clip_roll(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let after_clip_id = args.req_str("afterClipId")?.to_string();
    let by_ms = args.req_i64("byMs")?;
    Ok(ToolOutcome::write(
        format!("Rolled the cut after {after_clip_id} by {by_ms} ms"),
        json!({"afterClipId": after_clip_id, "byMs": by_ms}),
        vec![DocumentCommand::RollEdit {
            timeline_id: timeline.id.clone(),
            after_clip_id,
            by_ms,
        }],
    ))
}

fn timeline_remove_range(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    args.confirmed()?;
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let start_ms = args.req_i64("startMs")?;
    let end_ms = args.req_i64("endMs")?;
    let scope = match args.opt_str("scope").unwrap_or("all") {
        "all" => RippleScope::All,
        "track" => RippleScope::Track,
        other => {
            return Err(ToolError::validation(format!(
                "scope '{other}' is not all or track"
            )))
        }
    };
    let track_id = args.opt_str("trackId").map(str::to_string);
    Ok(ToolOutcome::write(
        format!("Removed {start_ms}–{end_ms} ms"),
        json!({"startMs": start_ms, "endMs": end_ms}),
        vec![DocumentCommand::RemoveRange {
            timeline_id: timeline.id.clone(),
            start_ms,
            end_ms,
            scope: Some(scope),
            track_id,
        }],
    ))
}

fn clip_add_marker(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let marker = TimelineMarker {
        id: args
            .opt_str("markerId")
            .map(str::to_string)
            .unwrap_or_else(crate::domain::new_id),
        at_ms: args.req_i64("atMs")?,
        label: args.opt_str("label").unwrap_or("Marker").to_string(),
        color: args.opt_str("color").unwrap_or("white").to_string(),
    };
    Ok(ToolOutcome::write(
        format!("Added marker \"{}\" at {} ms", marker.label, marker.at_ms),
        json!({"markerId": marker.id}),
        vec![DocumentCommand::AddMarkers {
            timeline_id: timeline.id.clone(),
            markers: vec![marker],
        }],
    ))
}

fn clip_update_marker(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let patch = crate::domain::MarkerPatch {
        marker_id: args.req_str("markerId")?.to_string(),
        at_ms: args.opt_i64("atMs"),
        label: args.opt_str("label").map(str::to_string),
        color: args.opt_str("color").map(str::to_string),
    };
    Ok(ToolOutcome::write(
        format!("Updated marker {}", patch.marker_id),
        json!({"markerId": patch.marker_id}),
        vec![DocumentCommand::UpdateMarkers {
            timeline_id: timeline.id.clone(),
            patches: vec![patch],
        }],
    ))
}

fn clip_remove_markers(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let all = args.opt_bool("all", false);
    let marker_ids = if all {
        None
    } else {
        Some(args.req_strings("markerIds")?)
    };
    Ok(ToolOutcome::write(
        if all {
            "Removed every marker".to_string()
        } else {
            format!(
                "Removed {} markers",
                marker_ids.as_ref().map(Vec::len).unwrap_or(0)
            )
        },
        json!({"all": all, "markerIds": marker_ids}),
        vec![DocumentCommand::RemoveMarkers {
            timeline_id: timeline.id.clone(),
            marker_ids,
            all: Some(all),
        }],
    ))
}

fn timeline_set_range(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let in_ms = args.opt_i64("inMs");
    let out_ms = args.opt_i64("outMs");
    Ok(ToolOutcome::write(
        match (in_ms, out_ms) {
            (Some(start), Some(end)) => format!("Set the range to {start}–{end} ms"),
            _ => "Cleared the range".to_string(),
        },
        json!({"inMs": in_ms, "outMs": out_ms}),
        vec![DocumentCommand::SetTimelineRange {
            timeline_id: timeline.id.clone(),
            in_ms,
            out_ms,
        }],
    ))
}

fn clip_reverse(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_ids = args.req_strings("clipIds")?;
    let reversed = args.raw("reversed").and_then(Value::as_bool);
    let mut patches = Vec::new();
    for clip_id in &clip_ids {
        let clip = timeline
            .clips
            .iter()
            .find(|clip| &clip.id == clip_id)
            .ok_or_else(|| ToolError::new("CLIP_NOT_FOUND", "Clip not found"))?;
        if clip.kind == TrackKind::Text {
            return Err(ToolError::validation("a text clip cannot play backwards"));
        }
        patches.push(ClipPatchEntry {
            clip_id: clip.id.clone(),
            patch: ClipPatch {
                reversed: Some(reversed.unwrap_or(clip.reversed != Some(true))),
                ..Default::default()
            },
        });
    }
    Ok(ToolOutcome::write(
        format!("Reversed {} clips", patches.len()),
        json!({"clipIds": clip_ids}),
        vec![DocumentCommand::UpdateClips {
            timeline_id: timeline.id.clone(),
            patches,
        }],
    ))
}

fn clip_freeze(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let at_ms = args.opt_i64("atMs");
    let clip = match args.opt_str("clipId") {
        Some(id) => timeline
            .clips
            .iter()
            .find(|clip| clip.id == id)
            .cloned()
            .ok_or_else(|| ToolError::new("CLIP_NOT_FOUND", "Clip not found"))?,
        None => {
            let at =
                at_ms.ok_or_else(|| ToolError::validation("clip.freeze needs clipId or atMs"))?;
            timeline
                .clips
                .iter()
                .filter(|clip| {
                    !clip.track_id.is_empty()
                        && clip.start_ms <= at
                        && at < clip.start_ms + clip.duration_ms
                })
                .max_by_key(|clip| clip.start_ms)
                .cloned()
                .ok_or_else(|| ToolError::new("CLIP_NOT_FOUND", "No clip under that moment"))?
        }
    };
    if clip.kind != TrackKind::Video {
        return Err(ToolError::validation("only a picture can be frozen"));
    }
    let at = at_ms.unwrap_or(clip.start_ms + clip.duration_ms / 2);
    let offset = (at - clip.start_ms) as f64 * clip.speed;
    let source_ms = if clip.reversed == Some(true) {
        (clip.out_point_ms as f64 - 1.0 - offset).max(clip.in_point_ms as f64) as i64
    } else {
        (clip.in_point_ms as f64 + offset).min((clip.out_point_ms - 1) as f64) as i64
    };
    let duration = args.opt_i64("durationMs").unwrap_or(2_000);
    let now = now_iso();
    let freeze = TimelineClip {
        id: crate::domain::new_id(),
        track_id: clip.track_id.clone(),
        kind: TrackKind::Video,
        label: format!("{} (freeze)", clip.label),
        start_ms: at,
        duration_ms: duration,
        in_point_ms: source_ms,
        out_point_ms: source_ms + 34,
        speed: 1.0,
        volume: clip.volume,
        fade_in_ms: 0,
        fade_out_ms: 0,
        muted: clip.muted,
        opacity: clip.opacity,
        transform: clip.transform.clone(),
        mask: None,
        keyframes: None,
        blend: None,
        freeze: Some(true),
        reversed: None,
        link_id: None,
        created_at: now.clone(),
        updated_at: now,
        asset_id: clip.asset_id.clone(),
        adjust: clip.adjust,
        filter: clip.filter.clone(),
        look: None,
        look_intensity: None,
        grade_enabled: None,
        text: None,
    };
    Ok(ToolOutcome::write(
        format!("Froze a frame of {}", clip.label),
        json!({"clipId": freeze.id}),
        vec![DocumentCommand::InsertClips {
            timeline_id: timeline.id.clone(),
            clips: vec![freeze],
            mode: InsertMode::Ripple,
            ripple_scope: Some(RippleScope::All),
        }],
    ))
}

fn asset_fits(path: &str, kind: TrackKind) -> bool {
    let category = path.split('/').nth(1).unwrap_or_default();
    match kind {
        TrackKind::Video => matches!(category, "videos" | "images"),
        TrackKind::Audio => matches!(category, "music" | "voice"),
        TrackKind::Text => category == "texts",
    }
}

fn text_clip_from(value: &serde_json::Map<String, Value>) -> Result<TextClipData, ToolError> {
    let content = value
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let style = match value.get("style").and_then(Value::as_object) {
        Some(style) => serde_json::from_value(Value::Object(style.clone()))
            .map_err(|error| ToolError::validation(format!("text style is not valid: {error}")))?,
        None => default_text_style(),
    };
    Ok(TextClipData { content, style })
}

fn default_text_style() -> TextClipStyle {
    TextClipStyle {
        font_family: "Inter".into(),
        font_size: 48,
        color: "#ffffff".into(),
        bold: false,
        italic: false,
        align: TextAlign::Center,
        position: TextPosition::Bottom,
        background: None,
        stroke_width: 0,
        stroke_color: "#000000".into(),
        x: None,
        y: None,
        rotation: None,
        letter_spacing: None,
        line_height: None,
        fade_ms: None,
        shadow: None,
        enter: None,
        enter_ms: None,
    }
}

fn clip_update(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_id = args.req_str("clipId")?;
    let clip = clip_of(timeline, clip_id)?;
    ensure_unlocked(timeline, &clip.track_id)?;
    let patch = args
        .opt_object("patch")
        .ok_or_else(|| ToolError::validation("clip.update needs a patch"))?;
    if patch.contains_key("text") && clip.kind != TrackKind::Text {
        return Err(ToolError::validation("text can only be set on a text clip"));
    }
    for forbidden in [
        "startMs",
        "durationMs",
        "inPointMs",
        "outPointMs",
        "speed",
        "trackId",
    ] {
        if patch.contains_key(forbidden) {
            return Err(ToolError::validation(format!(
                "{forbidden} is changed with clip.move or clip.trim, not clip.update"
            )));
        }
    }
    let patch: ClipPatch = serde_json::from_value(Value::Object(patch.clone()))
        .map_err(|error| ToolError::validation(format!("patch is not valid: {error}")))?;
    Ok(ToolOutcome::write(
        format!("Updated clip {}", clip.label),
        json!({"clipId": clip.id}),
        vec![DocumentCommand::UpdateClips {
            timeline_id: timeline.id.clone(),
            patches: vec![ClipPatchEntry {
                clip_id: clip.id.clone(),
                patch,
            }],
        }],
    ))
}

fn clip_move(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let mut moves = Vec::new();
    for movement in args.req_array("moves")? {
        let clip_id = movement
            .get("clipId")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::validation("every move needs clipId"))?;
        let clip = clip_of(timeline, clip_id)?;
        ensure_unlocked(timeline, &clip.track_id)?;
        let start = movement
            .get("startMs")
            .and_then(Value::as_i64)
            .unwrap_or(clip.start_ms);
        if start < 0 {
            return Err(ToolError::validation("a clip cannot start before zero"));
        }
        let track_id = movement
            .get("trackId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| clip.track_id.clone());
        let track = track_of_id(timeline, &track_id)?;
        if track.kind != clip.kind {
            return Err(ToolError::validation(
                "a clip cannot move to a track of another kind",
            ));
        }
        ensure_unlocked(timeline, &track_id)?;
        validate_no_overlap(timeline, &track_id, start, clip.duration_ms, Some(&clip.id))?;
        moves.push(ClipMove {
            clip_id: clip.id.clone(),
            start_ms: start,
            track_id: Some(track_id),
        });
    }
    Ok(ToolOutcome::write(
        format!("Moved {} clips", moves.len()),
        json!({"moved": moves.len()}),
        vec![DocumentCommand::MoveClips {
            timeline_id: timeline.id.clone(),
            moves,
        }],
    ))
}

fn clip_trim(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let mut patches = Vec::new();
    for edit in args.req_array("edits")? {
        let clip_id = edit
            .get("clipId")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::validation("every edit needs clipId"))?;
        let clip = clip_of(timeline, clip_id)?;
        ensure_unlocked(timeline, &clip.track_id)?;
        let in_point = edit
            .get("inPointMs")
            .and_then(Value::as_i64)
            .unwrap_or(clip.in_point_ms);
        let speed = edit
            .get("speed")
            .and_then(Value::as_f64)
            .unwrap_or(clip.speed);
        let (duration, out_point) = match (
            edit.get("durationMs").and_then(Value::as_i64),
            edit.get("outPointMs").and_then(Value::as_i64),
        ) {
            (Some(duration), Some(out)) => (duration, out),
            (Some(duration), None) => (
                duration,
                in_point + (duration as f64 * speed).round() as i64,
            ),
            (None, Some(out)) => {
                if out <= in_point {
                    return Err(ToolError::validation(
                        "clip.trim's out point must follow its in point",
                    ));
                }
                ((((out - in_point) as f64) / speed).round() as i64, out)
            }
            (None, None) => (
                clip.duration_ms,
                in_point + (clip.duration_ms as f64 * speed).round() as i64,
            ),
        };
        if duration < 100 {
            return Err(ToolError::validation(
                "a clip cannot be shorter than 100 ms",
            ));
        }
        if out_point <= in_point {
            return Err(ToolError::validation(
                "a clip's out point must follow its in point",
            ));
        }
        if (duration as f64 * speed).round() as i64 != out_point - in_point {
            return Err(ToolError::validation(
                "duration, speed, and source points must agree",
            ));
        }
        let start = edit
            .get("startMs")
            .and_then(Value::as_i64)
            .unwrap_or(clip.start_ms);
        validate_no_overlap(timeline, &clip.track_id, start, duration, Some(&clip.id))?;
        patches.push(ClipPatchEntry {
            clip_id: clip.id.clone(),
            patch: ClipPatch {
                start_ms: Some(start),
                duration_ms: Some(duration),
                in_point_ms: Some(in_point),
                out_point_ms: Some(out_point),
                speed: Some(speed),
                ..empty_patch()
            },
        });
    }
    Ok(ToolOutcome::write(
        format!("Trimmed {} clips", patches.len()),
        json!({"trimmed": patches.len()}),
        vec![DocumentCommand::UpdateClips {
            timeline_id: timeline.id.clone(),
            patches,
        }],
    ))
}

fn empty_patch() -> ClipPatch {
    serde_json::from_value(json!({})).expect("an empty patch is valid")
}

fn clip_split(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let at = args.req_i64("atMs")?;
    let clip_ids = args.req_strings("clipIds")?;
    let keep = args.opt_bool("keepTransitions", true);
    let mut remove_transitions = Vec::new();
    let mut add_transitions = Vec::new();
    let mut remove_clips = Vec::new();
    let mut add_clips = Vec::new();
    let now = now_iso();
    for clip_id in &clip_ids {
        let clip = clip_of(timeline, clip_id)?;
        ensure_unlocked(timeline, &clip.track_id)?;
        if at <= clip.start_ms || at >= clip.start_ms + clip.duration_ms {
            continue;
        }
        let offset = at - clip.start_ms;
        let source_offset = (offset as f64 * clip.speed).round() as i64;
        let mut left = clip.clone();
        left.id = crate::domain::new_id();
        left.duration_ms = offset;
        left.out_point_ms = clip.in_point_ms + source_offset;
        left.updated_at = now.clone();
        let mut right = clip.clone();
        right.id = crate::domain::new_id();
        right.start_ms = at;
        right.in_point_ms = left.out_point_ms;
        right.out_point_ms = clip.out_point_ms;
        right.duration_ms =
            (((right.out_point_ms - right.in_point_ms) as f64) / clip.speed).round() as i64;
        right.updated_at = now.clone();
        if clip.kind == TrackKind::Text {
            // A text clip's source window is its own duration: a split gives
            // each half a fresh window rather than a slice of the other's.
            left.in_point_ms = 0;
            left.out_point_ms = left.duration_ms;
            right.in_point_ms = 0;
            right.out_point_ms = right.duration_ms;
        }
        remove_clips.push(clip.id.clone());
        add_clips.push(left);
        add_clips.push(right.clone());
        for transition in &timeline.transitions {
            if transition.after_clip_id == clip.id {
                remove_transitions.push(transition.id.clone());
                if keep {
                    let mut rebuilt = transition.clone();
                    rebuilt.id = crate::domain::new_id();
                    rebuilt.after_clip_id = right.id.clone();
                    rebuilt.created_at = now.clone();
                    add_transitions.push(rebuilt);
                }
            }
        }
    }
    if add_clips.is_empty() {
        return Err(ToolError::validation(
            "no clip crosses the requested split point",
        ));
    }
    let mut commands = Vec::new();
    if !remove_transitions.is_empty() {
        commands.push(DocumentCommand::RemoveTransitions {
            timeline_id: timeline.id.clone(),
            transition_ids: remove_transitions,
        });
    }
    commands.push(DocumentCommand::RemoveClips {
        timeline_id: timeline.id.clone(),
        clip_ids: remove_clips,
    });
    commands.push(DocumentCommand::AddClips {
        timeline_id: timeline.id.clone(),
        clips: add_clips.clone(),
        seams: None,
    });
    if !add_transitions.is_empty() {
        commands.push(DocumentCommand::AddTransitions {
            timeline_id: timeline.id.clone(),
            transitions: add_transitions,
        });
    }
    Ok(ToolOutcome::write(
        format!("Split {} clips at {at} ms", add_clips.len() / 2),
        json!({"clipIds": add_clips.iter().map(|clip| clip.id.clone()).collect::<Vec<_>>()}),
        commands,
    ))
}

fn clip_speed_ramp(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip = clip_of(timeline, args.req_str("clipId")?)?;
    ensure_unlocked(timeline, &clip.track_id)?;
    if clip.kind == TrackKind::Text {
        return Err(ToolError::validation(
            "a speed ramp needs material with a source window",
        ));
    }
    let from = args.opt_f64("fromSpeed").unwrap_or(0.5);
    let to = args.opt_f64("toSpeed").unwrap_or(2.0);
    let slices = args.opt_i64("segments").unwrap_or(6).clamp(2, 8) as usize;
    let source = clip.out_point_ms - clip.in_point_ms;
    let duration = clip.duration_ms;
    if source <= 0 || duration <= 0 {
        return Err(ToolError::validation("the clip has no window to ramp"));
    }
    let raw: Vec<f64> = (0..slices)
        .map(|index| from + (to - from) * index as f64 / (slices - 1) as f64)
        .collect();
    let mean = raw.iter().sum::<f64>() / raw.len() as f64;
    let shape: Vec<f64> = raw
        .iter()
        .map(|speed| speed * source as f64 / (mean * duration as f64))
        .collect();
    if shape.iter().any(|speed| !(0.25..=4.0).contains(speed)) {
        return Err(ToolError::validation(
            "the ramp's shape falls outside the clip speed range",
        ));
    }

    let now = now_iso();
    let mut segments: Vec<TimelineClip> = Vec::new();
    let mut at = 0i64;
    let mut used = 0i64;
    for (index, speed) in shape.iter().enumerate() {
        let end = if index + 1 == slices {
            duration
        } else {
            (duration as f64 * (index as i64 + 1) as f64 / slices as f64).round() as i64
        };
        let slice = end - at;
        if slice <= 0 {
            continue;
        }
        let span = if index + 1 == slices {
            source - used
        } else {
            ((*speed * slice as f64).round() as i64).max(1)
        };
        if index + 1 < slices && used + span >= source {
            return Err(ToolError::validation(
                "the ramp cannot divide the clip's source window",
            ));
        }
        let mut segment = clip.clone();
        segment.id = crate::domain::new_id();
        segment.start_ms = clip.start_ms + at;
        segment.duration_ms = slice;
        segment.in_point_ms = clip.in_point_ms + used;
        segment.out_point_ms = clip.in_point_ms + used + span;
        segment.speed = span as f64 / slice as f64;
        segment.fade_in_ms = if index == 0 { clip.fade_in_ms } else { 0 };
        segment.fade_out_ms = if index + 1 == slices {
            clip.fade_out_ms
        } else {
            0
        };
        segment.updated_at = now.clone();
        segments.push(segment);
        at = end;
        used += span;
    }
    if segments.len() < 2 {
        return Err(ToolError::validation("the clip is too short to ramp"));
    }

    let last = segments.last().expect("two segments").id.clone();
    let mut commands = Vec::new();
    let after: Vec<TimelineTransition> = timeline
        .transitions
        .iter()
        .filter(|transition| transition.after_clip_id == clip.id)
        .cloned()
        .collect();
    if !after.is_empty() {
        commands.push(DocumentCommand::RemoveTransitions {
            timeline_id: timeline.id.clone(),
            transition_ids: after
                .iter()
                .map(|transition| transition.id.clone())
                .collect(),
        });
    }
    commands.push(DocumentCommand::RemoveClips {
        timeline_id: timeline.id.clone(),
        clip_ids: vec![clip.id.clone()],
    });
    commands.push(DocumentCommand::AddClips {
        timeline_id: timeline.id.clone(),
        clips: segments.clone(),
        seams: None,
    });
    if !after.is_empty() {
        commands.push(DocumentCommand::AddTransitions {
            timeline_id: timeline.id.clone(),
            transitions: after
                .into_iter()
                .map(|mut transition| {
                    transition.id = crate::domain::new_id();
                    transition.after_clip_id = last.clone();
                    transition.created_at = now.clone();
                    transition
                })
                .collect(),
        });
    }
    Ok(ToolOutcome::write(
        format!("Ramped a clip into {} slices", segments.len()),
        json!({"clipIds": segments.iter().map(|clip| clip.id.clone()).collect::<Vec<_>>()}),
        commands,
    ))
}

fn clip_link(moka: &MokaFile, args: &Args<'_>, link: bool) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_ids = args.req_strings("clipIds")?;
    if clip_ids.len() < 2 && link {
        return Err(ToolError::validation("link at least two clips"));
    }
    let made = crate::domain::new_id();
    let mut patches = Vec::new();
    for id in &clip_ids {
        let clip = clip_of(timeline, id)?;
        ensure_unlocked(timeline, &clip.track_id)?;
        patches.push(ClipPatchEntry {
            clip_id: id.clone(),
            patch: ClipPatch {
                link_id: Some(if link { Some(made.clone()) } else { None }),
                ..Default::default()
            },
        });
    }
    Ok(ToolOutcome::write(
        format!(
            "{} {} clips",
            if link { "Linked" } else { "Unlinked" },
            clip_ids.len()
        ),
        json!({"clipIds": clip_ids}),
        vec![DocumentCommand::UpdateClips {
            timeline_id: timeline.id.clone(),
            patches,
        }],
    ))
}

fn clip_find_speech(moka: &MokaFile, args: &Args<'_>, cut: bool) -> Result<ToolOutcome, ToolError> {
    if cut {
        args.confirmed()?;
    }
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let query = args.req_str("query")?.trim().to_lowercase();
    if query.is_empty() {
        return Err(ToolError::validation("the query is empty"));
    }
    let matches: Vec<&TimelineClip> = timeline
        .clips
        .iter()
        .filter(|clip| {
            clip.kind == TrackKind::Text
                && clip
                    .text
                    .as_ref()
                    .is_some_and(|text| text.content.to_lowercase().contains(&query))
        })
        .collect();
    let data = json!({
        "matches": matches.iter().map(|clip| json!({
            "clipId": clip.id,
            "startMs": clip.start_ms,
            "endMs": clip.start_ms + clip.duration_ms,
            "text": clip.text.as_ref().map(|text| text.content.clone()).unwrap_or_default(),
        })).collect::<Vec<_>>()
    });
    if !cut {
        return Ok(ToolOutcome::read(
            format!("Found {} matches", matches.len()),
            data,
        ));
    }
    if matches.is_empty() {
        return Err(ToolError::new("NOT_FOUND", "No words match that query"));
    }
    let keep = args.opt_str("mode") == Some("keep");
    let cut_end = timeline
        .clips
        .iter()
        .map(|clip| clip.start_ms + clip.duration_ms)
        .max()
        .unwrap_or(0);
    let ranges: Vec<(i64, i64)> = if keep {
        let first = matches.iter().map(|clip| clip.start_ms).min().unwrap_or(0);
        let last = matches
            .iter()
            .map(|clip| clip.start_ms + clip.duration_ms)
            .max()
            .unwrap_or(0);
        let mut held = Vec::new();
        if first > 0 {
            held.push((0, first));
        }
        if last < cut_end {
            held.push((last, cut_end));
        }
        held
    } else {
        matches
            .iter()
            .map(|clip| (clip.start_ms, clip.start_ms + clip.duration_ms))
            .collect()
    };
    let mut sorted = ranges;
    sorted.sort_by_key(|(start, _)| std::cmp::Reverse(*start));
    let commands = sorted
        .into_iter()
        .map(|(start_ms, end_ms)| DocumentCommand::RemoveRange {
            timeline_id: timeline.id.clone(),
            start_ms,
            end_ms,
            scope: Some(RippleScope::All),
            track_id: None,
        })
        .collect::<Vec<_>>();
    Ok(ToolOutcome::write(
        format!(
            "{} {} matched stretch(es)",
            if keep { "Kept" } else { "Cut" },
            matches.len()
        ),
        data,
        commands,
    ))
}

fn clip_multicam(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    args.confirmed()?;
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let angle_ids = args.req_strings("clipIds")?;
    if angle_ids.len() < 2 {
        return Err(ToolError::validation("multicam needs at least two angles"));
    }
    let angles: Vec<TimelineClip> = angle_ids
        .iter()
        .map(|id| clip_of(timeline, id).cloned())
        .collect::<Result<_, _>>()?;
    let first = &angles[0];
    if angles.iter().any(|clip| {
        clip.kind != TrackKind::Video
            || clip.start_ms != first.start_ms
            || clip.duration_ms != first.duration_ms
            || clip.reversed == Some(true)
            || clip.freeze == Some(true)
    }) {
        return Err(ToolError::validation(
            "angles must be synchronized, forward-playing pictures",
        ));
    }
    let target_id = args
        .opt_str("trackId")
        .map(str::to_string)
        .unwrap_or_else(|| first.track_id.clone());
    ensure_unlocked(timeline, &target_id)?;
    for angle in &angles {
        ensure_unlocked(timeline, &angle.track_id)?;
    }
    let end = first.start_ms + first.duration_ms;
    let mut switches: Vec<(i64, usize)> = vec![(first.start_ms, 0)];
    if let Some(rows) = args.raw("switches").and_then(Value::as_array) {
        for row in rows {
            let at = row
                .get("atMs")
                .and_then(Value::as_i64)
                .ok_or_else(|| ToolError::validation("a switch needs atMs"))?;
            let angle = row
                .get("angle")
                .and_then(Value::as_u64)
                .ok_or_else(|| ToolError::validation("a switch needs angle"))?
                as usize;
            if angle >= angles.len() || at < first.start_ms || at >= end {
                return Err(ToolError::validation("a switch is outside the angles"));
            }
            switches.push((at, angle));
        }
    }
    switches.sort_by_key(|(at, _)| *at);
    switches.dedup_by_key(|(at, _)| *at);
    let mut segments = Vec::new();
    let now = now_iso();
    for (index, (at, angle_index)) in switches.iter().enumerate() {
        let next = switches
            .get(index + 1)
            .map(|(next, _)| *next)
            .unwrap_or(end);
        if next <= *at {
            continue;
        }
        let angle = &angles[*angle_index];
        let offset = (*at - angle.start_ms) as f64 * angle.speed;
        let duration = next - *at;
        let mut segment = angle.clone();
        segment.id = crate::domain::new_id();
        segment.track_id = target_id.clone();
        segment.start_ms = *at;
        segment.duration_ms = duration;
        segment.in_point_ms = angle.in_point_ms + offset.round() as i64;
        segment.out_point_ms = segment.in_point_ms + (duration as f64 * angle.speed).round() as i64;
        segment.fade_in_ms = 0;
        segment.fade_out_ms = 0;
        segment.updated_at = now.clone();
        segments.push(segment);
    }
    if segments.len() < 2 {
        return Err(ToolError::validation("the switches leave only one angle"));
    }
    let angle_set: std::collections::HashSet<&str> =
        angles.iter().map(|clip| clip.id.as_str()).collect();
    let removing: Vec<String> = angles.iter().map(|clip| clip.id.clone()).collect();
    let mut transitions = Vec::new();
    for transition in &timeline.transitions {
        let follower = timeline
            .clips
            .iter()
            .find(|clip| clip.id == transition.after_clip_id)
            .and_then(|leader| crate::domain::timeline::follower_of(timeline, leader))
            .map(|clip| clip.id.as_str());
        if angle_set.contains(transition.after_clip_id.as_str())
            || follower.is_some_and(|id| angle_set.contains(id))
        {
            transitions.push(transition.id.clone());
        }
    }
    let mut commands = Vec::new();
    if !transitions.is_empty() {
        commands.push(DocumentCommand::RemoveTransitions {
            timeline_id: timeline.id.clone(),
            transition_ids: transitions,
        });
    }
    commands.push(DocumentCommand::RemoveClips {
        timeline_id: timeline.id.clone(),
        clip_ids: removing,
    });
    commands.push(DocumentCommand::AddClips {
        timeline_id: timeline.id.clone(),
        clips: segments.clone(),
        seams: None,
    });
    Ok(ToolOutcome::write(
        format!(
            "Cut between {} angles in {} shots",
            angles.len(),
            segments.len()
        ),
        json!({"clipIds": segments.iter().map(|clip| clip.id.clone()).collect::<Vec<_>>()}),
        commands,
    ))
}

/// Copies one timeline's clips into another at a chosen moment.
///
/// The copy is materialised: new ids, the source's relative spacing kept, and
/// linked pairs kept linked. Tracks are matched by kind in order, so a two-
/// camera sequence lands on the destination's two video rows. A source with
/// transitions is refused rather than silently losing its crossfades — the
/// insert command cannot carry a legal seam.
fn flatten_sequence(
    source: &TimelineDocument,
    target: &TimelineDocument,
    at_ms: i64,
) -> Result<(Vec<TimelineClip>, i64), ToolError> {
    if at_ms < 0 {
        return Err(ToolError::validation("the insert point is before zero"));
    }
    if source.id == target.id {
        return Err(ToolError::validation(
            "a sequence cannot be inserted into itself",
        ));
    }
    if source.clips.is_empty() {
        return Err(ToolError::validation("the sequence has no clips"));
    }
    if !source.transitions.is_empty() {
        return Err(ToolError::validation(
            "the sequence has transitions; remove them before inserting it",
        ));
    }
    if source.clips.len() > crate::domain::timeline::MAX_CLIPS_PER_COMMAND {
        return Err(ToolError::validation(format!(
            "the sequence carries more than {} clips",
            crate::domain::timeline::MAX_CLIPS_PER_COMMAND
        )));
    }

    let used: std::collections::HashSet<&str> = source
        .clips
        .iter()
        .map(|clip| clip.track_id.as_str())
        .collect();
    let mut spare: std::collections::HashMap<TrackKind, Vec<&TimelineTrack>> =
        std::collections::HashMap::new();
    for track in &target.tracks {
        spare.entry(track.kind).or_default().push(track);
    }
    let mut tracks = std::collections::HashMap::<&str, String>::new();
    for track in &source.tracks {
        if !used.contains(track.id.as_str()) {
            continue;
        }
        let landing = spare
            .get_mut(&track.kind)
            .and_then(|rows| rows.first().copied())
            .ok_or_else(|| {
                ToolError::validation(format!(
                    "the destination needs another {} track",
                    match track.kind {
                        TrackKind::Video => "video",
                        TrackKind::Audio => "audio",
                        TrackKind::Text => "text",
                    }
                ))
            })?;
        tracks.insert(track.id.as_str(), landing.id.clone());
        if let Some(rows) = spare.get_mut(&track.kind) {
            rows.remove(0);
        }
    }

    let anchor = source
        .clips
        .iter()
        .map(|clip| clip.start_ms)
        .min()
        .unwrap_or(0);
    let end = source
        .clips
        .iter()
        .map(|clip| clip.start_ms + clip.duration_ms)
        .max()
        .unwrap_or(anchor);
    let now = now_iso();
    let mut links = std::collections::HashMap::<String, String>::new();
    let clips = source
        .clips
        .iter()
        .map(|clip| {
            let mut copy = clip.clone();
            copy.id = crate::domain::new_id();
            copy.track_id = tracks
                .get(clip.track_id.as_str())
                .cloned()
                .ok_or_else(|| ToolError::validation("a clip names an unknown track"))?;
            copy.start_ms = at_ms + (clip.start_ms - anchor);
            if let Some(link) = &clip.link_id {
                let made = links
                    .entry(link.clone())
                    .or_insert_with(crate::domain::new_id);
                copy.link_id = Some(made.clone());
            }
            copy.created_at = now.clone();
            copy.updated_at = now.clone();
            Ok(copy)
        })
        .collect::<Result<Vec<_>, ToolError>>()?;
    Ok((clips, end - anchor))
}

fn clip_insert_timeline(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    args.confirmed()?;
    let target = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let source_id = args.req_str("sourceTimelineId")?;
    let source = moka
        .timelines
        .as_deref()
        .unwrap_or_default()
        .iter()
        .find(|timeline| timeline.id == source_id)
        .ok_or_else(|| {
            ToolError::new(
                "TIMELINE_NOT_FOUND",
                format!("timeline {source_id} was not found"),
            )
        })?;
    let at_ms = args.opt_i64("atMs").unwrap_or(0);
    let (clips, duration_ms) = flatten_sequence(source, target, at_ms)?;
    let ids: Vec<String> = clips.iter().map(|clip| clip.id.clone()).collect();
    Ok(ToolOutcome::write(
        format!(
            "Inserted {} ({} clips, {:.1}s)",
            source.name,
            clips.len(),
            duration_ms as f64 / 1000.0
        ),
        json!({
            "clipIds": ids,
            "sourceTimelineId": source.id,
            "durationMs": duration_ms,
        }),
        vec![DocumentCommand::InsertClips {
            timeline_id: target.id.clone(),
            clips,
            mode: InsertMode::Ripple,
            ripple_scope: Some(RippleScope::All),
        }],
    ))
}

fn clip_remove(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    args.confirmed()?;
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_ids = args.req_strings("clipIds")?;
    for id in &clip_ids {
        let clip = clip_of(timeline, id)?;
        ensure_unlocked(timeline, &clip.track_id)?;
    }
    let labels: Vec<&str> = timeline
        .clips
        .iter()
        .filter(|clip| clip_ids.contains(&clip.id))
        .map(|clip| clip.label.as_str())
        .collect();
    let transition_ids: Vec<String> = timeline
        .transitions
        .iter()
        .filter(|transition| clip_ids.contains(&transition.after_clip_id))
        .map(|transition| transition.id.clone())
        .collect();
    let mut commands = Vec::new();
    if !transition_ids.is_empty() {
        commands.push(DocumentCommand::RemoveTransitions {
            timeline_id: timeline.id.clone(),
            transition_ids,
        });
    }
    commands.push(DocumentCommand::RemoveClips {
        timeline_id: timeline.id.clone(),
        clip_ids: clip_ids.clone(),
    });
    Ok(ToolOutcome::write(
        format!("Deleted {} clips: {}", clip_ids.len(), labels.join(", ")),
        json!({"clipIds": clip_ids}),
        commands,
    ))
}

fn clip_duplicate(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_ids = args.req_strings("clipIds")?;
    let target = args.opt_str("trackId");
    let now = now_iso();
    let mut copies = Vec::new();
    for clip_id in &clip_ids {
        let clip = clip_of(timeline, clip_id)?;
        ensure_unlocked(timeline, &clip.track_id)?;
        let track_id = target.unwrap_or(&clip.track_id).to_string();
        let track = track_of_id(timeline, &track_id)?;
        if track.kind != clip.kind {
            return Err(ToolError::validation(
                "a copy must land on a track of the same kind",
            ));
        }
        let start = match args.opt_i64("offsetMs") {
            Some(offset) => clip.start_ms + offset,
            None => next_free_start(
                timeline,
                &track_id,
                clip.start_ms + clip.duration_ms,
                clip.duration_ms,
            ),
        };
        validate_no_overlap(timeline, &track_id, start, clip.duration_ms, None)?;
        let mut copy = clip.clone();
        copy.id = crate::domain::new_id();
        copy.track_id = track_id;
        copy.start_ms = start;
        copy.created_at = now.clone();
        copy.updated_at = now.clone();
        copies.push(copy);
    }
    let ids: Vec<String> = copies.iter().map(|clip| clip.id.clone()).collect();
    Ok(ToolOutcome::write(
        format!("Copied {} clips", copies.len()),
        json!({"clipIds": ids}),
        vec![DocumentCommand::AddClips {
            timeline_id: timeline.id.clone(),
            clips: copies,
            seams: None,
        }],
    ))
}

/// The first moment at or after `from` where a clip of this length fits.
fn next_free_start(timeline: &TimelineDocument, track_id: &str, from: i64, duration: i64) -> i64 {
    let mut start = from;
    loop {
        let hit = timeline
            .clips
            .iter()
            .filter(|clip| clip.track_id == track_id && clip.start_ms < start + duration)
            .max_by_key(|clip| clip.start_ms);
        match hit {
            Some(clip) if clip.start_ms + clip.duration_ms > start => {
                start = clip.start_ms + clip.duration_ms;
            }
            _ => return start,
        }
    }
}

fn clip_align(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip_ids = args.req_strings("clipIds")?;
    let mode = args.req_str("mode")?;
    let clips: Vec<&TimelineClip> = clip_ids
        .iter()
        .map(|id| clip_of(timeline, id))
        .collect::<Result<Vec<_>, _>>()?;
    for clip in &clips {
        ensure_unlocked(timeline, &clip.track_id)?;
    }
    let target = match mode {
        "start" => clips.iter().map(|clip| clip.start_ms).min().unwrap_or(0),
        "end" => {
            let end = clips
                .iter()
                .map(|clip| clip.start_ms + clip.duration_ms)
                .max()
                .unwrap_or(0);
            end - clips.iter().map(|clip| clip.duration_ms).max().unwrap_or(0)
        }
        "playhead" => args.req_i64("anchorMs")?,
        other => {
            return Err(ToolError::validation(format!(
                "align mode '{other}' is not start, end, or playhead"
            )))
        }
    };
    let moves = clips
        .iter()
        .map(|clip| ClipMove {
            clip_id: clip.id.clone(),
            start_ms: target.max(0),
            track_id: None,
        })
        .collect::<Vec<_>>();
    Ok(ToolOutcome::write(
        format!("Aligned {} clips", moves.len()),
        json!({"moved": moves.len()}),
        vec![DocumentCommand::MoveClips {
            timeline_id: timeline.id.clone(),
            moves,
        }],
    ))
}

fn clip_add_text(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let start = args.req_i64("startMs")?;
    let duration = args.req_i64("durationMs")?;
    if duration < 100 {
        return Err(ToolError::validation(
            "a text clip cannot be shorter than 100 ms",
        ));
    }
    let track_id = match args.opt_str("trackId") {
        Some(track_id) => {
            let track = track_of_id(timeline, track_id)?;
            if track.kind != TrackKind::Text {
                return Err(ToolError::validation("a text clip needs a text track"));
            }
            ensure_unlocked(timeline, track_id)?;
            validate_no_overlap(timeline, track_id, start, duration, None)?;
            track_id.to_string()
        }
        None => pick_track(timeline, TrackKind::Text, start, duration)?,
    };
    let text = TextClipData {
        content: args.req_str("content")?.to_string(),
        style: match args.opt_object("style") {
            Some(style) => serde_json::from_value(Value::Object(style.clone()))
                .map_err(|error| ToolError::validation(format!("style is not valid: {error}")))?,
            None => default_text_style(),
        },
    };
    let now = now_iso();
    let clip = TimelineClip {
        id: crate::domain::new_id(),
        track_id: track_id.clone(),
        kind: TrackKind::Text,
        label: text.content.chars().take(30).collect(),
        start_ms: start,
        duration_ms: duration,
        in_point_ms: 0,
        out_point_ms: duration,
        speed: 1.0,
        volume: 1.0,
        fade_in_ms: 0,
        fade_out_ms: 0,
        muted: false,
        opacity: 1.0,
        transform: None,
        mask: None,
        keyframes: None,
        blend: None,
        freeze: None,
        reversed: None,
        link_id: None,
        created_at: now.clone(),
        updated_at: now,
        asset_id: None,
        adjust: None,
        filter: None,
        look: None,
        look_intensity: None,
        grade_enabled: None,
        text: Some(text),
    };
    Ok(ToolOutcome::write(
        format!("Added text \"{}\"", clip.label),
        json!({"clipId": clip.id, "trackId": track_id}),
        vec![DocumentCommand::AddClips {
            timeline_id: timeline.id.clone(),
            clips: vec![clip],
            seams: None,
        }],
    ))
}

struct Cue {
    start_ms: i64,
    end_ms: i64,
    text: String,
}

fn parse_srt(srt: &str) -> Result<Vec<Cue>, ToolError> {
    let mut cues = Vec::new();
    for block in srt.replace("\r\n", "\n").split("\n\n") {
        let block = block.trim();
        if block.is_empty() {
            continue;
        }
        let mut lines = block.lines();
        let first = lines.next().unwrap_or_default().trim();
        let time_line = if first.contains("-->") {
            first
        } else {
            lines.next().unwrap_or_default().trim()
        };
        let Some((start, end)) = time_line.split_once("-->") else {
            return Err(ToolError::validation(format!(
                "a subtitle block has no time range: {block}"
            )));
        };
        let start_ms = parse_srt_time(start.trim())?;
        let end_ms = parse_srt_time(end.trim())?;
        if end_ms <= start_ms {
            return Err(ToolError::validation("a subtitle ends before it starts"));
        }
        let text = lines.collect::<Vec<_>>().join("\n").trim().to_string();
        if text.is_empty() {
            continue;
        }
        cues.push(Cue {
            start_ms,
            end_ms,
            text,
        });
    }
    if cues.is_empty() {
        return Err(ToolError::validation("the SRT has no subtitles"));
    }
    Ok(cues)
}

fn parse_srt_time(value: &str) -> Result<i64, ToolError> {
    let value = value.replace(',', ".");
    let parts: Vec<&str> = value.split(':').collect();
    if parts.len() != 3 {
        return Err(ToolError::validation(format!(
            "'{value}' is not a subtitle time"
        )));
    }
    let hours: i64 = parts[0]
        .parse()
        .map_err(|_| ToolError::validation("bad subtitle hours"))?;
    let minutes: i64 = parts[1]
        .parse()
        .map_err(|_| ToolError::validation("bad subtitle minutes"))?;
    let seconds: f64 = parts[2]
        .parse()
        .map_err(|_| ToolError::validation("bad subtitle seconds"))?;
    Ok(hours * 3_600_000 + minutes * 60_000 + (seconds * 1000.0).round() as i64)
}

fn serialize_srt(timeline: &TimelineDocument, track_id: &str) -> Result<String, ToolError> {
    let mut clips: Vec<&TimelineClip> = timeline
        .clips
        .iter()
        .filter(|clip| clip.track_id == track_id && clip.kind == TrackKind::Text)
        .collect();
    if clips.is_empty() {
        return Err(ToolError::new(
            "NO_TEXT_CLIPS",
            "That track holds no text clips",
        ));
    }
    clips.sort_by_key(|clip| clip.start_ms);
    let mut out = String::new();
    for (index, clip) in clips.iter().enumerate() {
        let content = clip
            .text
            .as_ref()
            .map(|text| text.content.as_str())
            .unwrap_or(&clip.label);
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            index + 1,
            srt_time(clip.start_ms),
            srt_time(clip.start_ms + clip.duration_ms),
            content
        ));
    }
    Ok(out)
}

fn srt_time(ms: i64) -> String {
    let ms = ms.max(0);
    let hours = ms / 3_600_000;
    let minutes = (ms % 3_600_000) / 60_000;
    let seconds = (ms % 60_000) / 1000;
    let millis = ms % 1000;
    format!("{hours:02}:{minutes:02}:{seconds:02},{millis:03}")
}

fn clip_import_srt(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let srt = args.req_str("srt")?;
    if srt.len() > 1024 * 1024 {
        return Err(ToolError::validation("the SRT is larger than 1 MB"));
    }
    let cues = parse_srt(srt)?;
    let track_name = args.opt_str("trackName").unwrap_or("Subtitles");
    let track = timeline
        .tracks
        .iter()
        .find(|track| track.kind == TrackKind::Text && track.name == track_name)
        .cloned()
        .unwrap_or_else(|| track_of(TrackKind::Text, track_name));
    let now = now_iso();
    let clips: Vec<TimelineClip> = cues
        .into_iter()
        .map(|cue| TimelineClip {
            id: crate::domain::new_id(),
            track_id: track.id.clone(),
            kind: TrackKind::Text,
            label: cue.text.chars().take(30).collect(),
            start_ms: cue.start_ms,
            duration_ms: cue.end_ms - cue.start_ms,
            in_point_ms: 0,
            out_point_ms: cue.end_ms - cue.start_ms,
            speed: 1.0,
            volume: 1.0,
            fade_in_ms: 0,
            fade_out_ms: 0,
            muted: false,
            opacity: 1.0,
            transform: None,
            mask: None,
            keyframes: None,
            blend: None,
            freeze: None,
            reversed: None,
            link_id: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            asset_id: None,
            adjust: None,
            filter: None,
            look: None,
            look_intensity: None,
            grade_enabled: None,
            text: Some(TextClipData {
                content: cue.text,
                style: default_text_style(),
            }),
        })
        .collect();
    let mut commands = Vec::new();
    if !timeline
        .tracks
        .iter()
        .any(|existing| existing.id == track.id)
    {
        commands.push(DocumentCommand::AddTrack {
            timeline_id: timeline.id.clone(),
            track: track.clone(),
            index: None,
        });
    }
    let count = clips.len();
    commands.push(DocumentCommand::AddClips {
        timeline_id: timeline.id.clone(),
        clips,
        seams: None,
    });
    Ok(ToolOutcome::write(
        format!("Imported {count} subtitles"),
        json!({"trackId": track.id, "cues": count}),
        commands,
    ))
}

async fn clip_apply_transcript(
    state: &ApiState,
    moka: &MokaFile,
    args: &Args<'_>,
) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let source = clip_of(timeline, args.req_str("sourceClipId")?)?;
    let task_id = args.req_str("taskId")?;
    let cached = state.agent_tasks.lock().await.get(task_id).cloned();
    let text = args
        .opt_str("text")
        .map(str::to_string)
        .or_else(|| {
            cached
                .as_ref()
                .and_then(|status| status.pointer("/result/text"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .ok_or_else(|| {
            ToolError::validation(format!(
                "task {task_id} has no transcript yet; poll task.get until it succeeds"
            ))
        })?;
    let text = &text;
    let cues = split_cues(text, source.start_ms, source.duration_ms);
    if cues.is_empty() {
        return Err(ToolError::new("NO_TEXT_CLIPS", "the transcript is empty"));
    }
    let track_name = args.opt_str("trackName").unwrap_or("Subtitles");
    let existing = timeline
        .tracks
        .iter()
        .find(|track| track.kind == TrackKind::Text && track.name == track_name)
        .cloned();
    let track = existing
        .clone()
        .unwrap_or_else(|| track_of(TrackKind::Text, track_name));
    let mut commands = Vec::new();
    if existing.is_none() {
        commands.push(DocumentCommand::AddTrack {
            timeline_id: timeline.id.clone(),
            track: track.clone(),
            index: None,
        });
    } else if args.opt_bool("replaceExisting", false) {
        args.confirmed()?;
        let old: Vec<String> = timeline
            .clips
            .iter()
            .filter(|clip| clip.track_id == track.id)
            .map(|clip| clip.id.clone())
            .collect();
        if !old.is_empty() {
            commands.push(DocumentCommand::RemoveClips {
                timeline_id: timeline.id.clone(),
                clip_ids: old,
            });
        }
    }
    let now = now_iso();
    let clips: Vec<TimelineClip> = cues
        .into_iter()
        .map(|cue| TimelineClip {
            id: crate::domain::new_id(),
            track_id: track.id.clone(),
            kind: TrackKind::Text,
            label: cue.text.chars().take(30).collect(),
            start_ms: cue.start_ms,
            duration_ms: cue.end_ms - cue.start_ms,
            in_point_ms: 0,
            out_point_ms: cue.end_ms - cue.start_ms,
            speed: 1.0,
            volume: 1.0,
            fade_in_ms: 0,
            fade_out_ms: 0,
            muted: false,
            opacity: 1.0,
            transform: None,
            mask: None,
            keyframes: None,
            blend: None,
            freeze: None,
            reversed: None,
            link_id: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            asset_id: None,
            adjust: None,
            filter: None,
            look: None,
            look_intensity: None,
            grade_enabled: None,
            text: Some(TextClipData {
                content: cue.text,
                style: default_text_style(),
            }),
        })
        .collect();
    let count = clips.len();
    commands.push(DocumentCommand::AddClips {
        timeline_id: timeline.id.clone(),
        clips,
        seams: None,
    });
    Ok(ToolOutcome::write(
        format!("Wrote {count} subtitle cues"),
        json!({"trackId": track.id, "cues": count}),
        commands,
    ))
}

fn split_cues(text: &str, start_ms: i64, duration_ms: i64) -> Vec<Cue> {
    let sentences: Vec<String> = text
        .split(['。', '！', '？', '!', '?', '\n'])
        .map(str::trim)
        .filter(|sentence| !sentence.is_empty())
        .map(str::to_string)
        .collect();
    let sentences = if sentences.is_empty() {
        vec![text.trim().to_string()]
    } else {
        sentences
    };
    let total: usize = sentences
        .iter()
        .map(|sentence| sentence.chars().count().max(1))
        .sum();
    let mut cursor = start_ms;
    let mut cues = Vec::new();
    for sentence in sentences {
        let share = sentence.chars().count().max(1) as f64 / total as f64;
        let cue_duration = ((duration_ms as f64 * share).round() as i64).max(300);
        cues.push(Cue {
            start_ms: cursor,
            end_ms: (cursor + cue_duration).min(start_ms + duration_ms),
            text: sentence,
        });
        cursor += cue_duration;
    }
    cues
}

fn clip_add_transition(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let after = clip_of(timeline, args.req_str("afterClipId")?)?;
    ensure_unlocked(timeline, &after.track_id)?;
    let duration = args.opt_i64("durationMs").unwrap_or(600);
    if !(200..=2000).contains(&duration) {
        return Err(ToolError::validation(
            "a transition window is between 200 and 2000 ms",
        ));
    }
    let kind: TransitionKind = serde_json::from_value(json!(args.req_str("kind")?))
        .map_err(|_| ToolError::validation("unknown transition kind"))?;
    let transition = TimelineTransition {
        id: crate::domain::new_id(),
        after_clip_id: after.id.clone(),
        kind,
        duration_ms: duration,
        created_at: now_iso(),
    };
    Ok(ToolOutcome::write(
        format!("Added a {} ms transition", duration),
        json!({"transitionId": transition.id}),
        vec![DocumentCommand::AddTransitions {
            timeline_id: timeline.id.clone(),
            transitions: vec![transition],
        }],
    ))
}

fn clip_update_transition(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let id = args.req_str("transitionId")?.to_string();
    let existing = timeline
        .transitions
        .iter()
        .find(|transition| transition.id == id)
        .ok_or_else(|| {
            ToolError::new(
                "TRANSITION_NOT_FOUND",
                format!("transition {id} does not exist"),
            )
        })?;
    let after_clip_id = existing.after_clip_id.clone();
    if let Some(clip) = timeline.clips.iter().find(|clip| clip.id == after_clip_id) {
        ensure_unlocked(timeline, &clip.track_id)?;
    }
    let duration = args.opt_i64("durationMs").unwrap_or(existing.duration_ms);
    if !(200..=2000).contains(&duration) {
        return Err(ToolError::validation(
            "a transition window is between 200 and 2000 ms",
        ));
    }
    let kind: TransitionKind = match args.opt_str("kind") {
        Some(kind) => serde_json::from_value(json!(kind))
            .map_err(|_| ToolError::validation("unknown transition kind"))?,
        None => existing.kind,
    };
    let mut next = existing.clone();
    next.id = crate::domain::new_id();
    next.kind = kind;
    next.duration_ms = duration;
    next.created_at = now_iso();
    Ok(ToolOutcome::write(
        format!("Changed the transition to {} ms", duration),
        json!({"transitionId": next.id}),
        vec![
            DocumentCommand::RemoveTransitions {
                timeline_id: timeline.id.clone(),
                transition_ids: vec![id],
            },
            DocumentCommand::AddTransitions {
                timeline_id: timeline.id.clone(),
                transitions: vec![next],
            },
        ],
    ))
}

fn clip_detach_audio(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let clip = clip_of(timeline, args.req_str("clipId")?)?;
    if clip.kind != TrackKind::Video {
        return Err(ToolError::validation(
            "only a video clip carries sound to detach",
        ));
    }
    let Some(asset_id) = clip.asset_id.clone() else {
        return Err(ToolError::validation("the clip holds no material"));
    };
    ensure_unlocked(timeline, &clip.track_id)?;
    let existing = timeline
        .tracks
        .iter()
        .find(|track| track.kind == TrackKind::Audio && !track.locked)
        .cloned();
    let track = match existing {
        Some(track) => track,
        None => track_of(TrackKind::Audio, args.opt_str("trackName").unwrap_or("A1")),
    };
    validate_no_overlap(timeline, &track.id, clip.start_ms, clip.duration_ms, None)?;
    let now = now_iso();
    let audio = TimelineClip {
        id: crate::domain::new_id(),
        track_id: track.id.clone(),
        kind: TrackKind::Audio,
        label: format!("Audio · {}", clip.label),
        start_ms: clip.start_ms,
        duration_ms: clip.duration_ms,
        in_point_ms: clip.in_point_ms,
        out_point_ms: clip.out_point_ms,
        speed: clip.speed,
        volume: clip.volume,
        fade_in_ms: clip.fade_in_ms,
        fade_out_ms: clip.fade_out_ms,
        muted: false,
        opacity: 1.0,
        transform: None,
        mask: None,
        keyframes: None,
        blend: None,
        freeze: None,
        reversed: None,
        link_id: None,
        created_at: now.clone(),
        updated_at: now,
        asset_id: Some(asset_id),
        adjust: None,
        filter: None,
        look: None,
        look_intensity: None,
        grade_enabled: None,
        text: None,
    };
    let audio_id = audio.id.clone();
    let audio_track_id = track.id.clone();
    let mut commands = Vec::new();
    if !timeline.tracks.iter().any(|each| each.id == track.id) {
        commands.push(DocumentCommand::AddTrack {
            timeline_id: timeline.id.clone(),
            track,
            index: None,
        });
    }
    commands.push(DocumentCommand::AddClips {
        timeline_id: timeline.id.clone(),
        clips: vec![audio],
        seams: None,
    });
    commands.push(DocumentCommand::UpdateClips {
        timeline_id: timeline.id.clone(),
        patches: vec![ClipPatchEntry {
            clip_id: clip.id.clone(),
            patch: ClipPatch {
                muted: Some(true),
                ..empty_patch()
            },
        }],
    });
    Ok(ToolOutcome::write(
        format!("Detached the sound of {}", clip.label),
        json!({"clipId": audio_id, "trackId": audio_track_id}),
        commands,
    ))
}

fn clip_remove_transition(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
    let id = args.req_str("transitionId")?.to_string();
    let transition = timeline
        .transitions
        .iter()
        .find(|transition| transition.id == id)
        .ok_or_else(|| {
            ToolError::new(
                "TRANSITION_NOT_FOUND",
                format!("transition {id} does not exist"),
            )
        })?;
    if let Some(clip) = timeline
        .clips
        .iter()
        .find(|clip| clip.id == transition.after_clip_id)
    {
        ensure_unlocked(timeline, &clip.track_id)?;
    }
    Ok(ToolOutcome::write(
        "Removed the transition",
        json!({"transitionId": id}),
        vec![DocumentCommand::RemoveTransitions {
            timeline_id: timeline.id.clone(),
            transition_ids: vec![id],
        }],
    ))
}

/// Effects in the cutting room: recognition, export, and a path import that
/// belongs to the asset tools but is served by the same clip capability probe.
pub async fn effect(
    state: &ApiState,
    session: &ProjectSession,
    name: &str,
    input: &Value,
    moka: &MokaFile,
) -> Result<ToolOutcome, ToolError> {
    match name {
        "clip.transcribe" => {
            let args = Args::new(name, input)?;
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let clip = clip_of(timeline, args.req_str("clipId")?)?;
            let Some(asset_id) = clip.asset_id.clone() else {
                return Err(ToolError::validation("the clip has no audio"));
            };
            if clip.kind == TrackKind::Text {
                return Err(ToolError::validation("a text clip has no audio"));
            }
            let request = GenerateRequest {
                capability: crate::domain::Capability::Asr,
                model: String::new(),
                inputs: vec![GenerateInput {
                    role: InputRole::Reference,
                    asset_id,
                    window: Some(crate::generate::InputWindow {
                        start_ms: clip.in_point_ms.max(0) as u64,
                        duration_ms: (clip.out_point_ms - clip.in_point_ms).max(0) as u64,
                    }),
                    frame: None,
                }],
                params: args
                    .opt_str("language")
                    .map(|language| {
                        let mut params = serde_json::Map::new();
                        params.insert("language".into(), json!(language));
                        params
                    })
                    .unwrap_or_default(),
                ..GenerateRequest::default()
            };
            let task = state
                .gateway
                .transcribe(&session.0, request, &crate::generate::Cancel::new())
                .await?;
            Ok(ToolOutcome {
                summary: "Started speech recognition".into(),
                data: json!({"clipId": clip.id, "taskId": task.id}),
                task: Some(TaskRef {
                    kind: "asr".into(),
                    id: task.id,
                }),
                ..ToolOutcome::default()
            })
        }
        "clip.export_srt" => {
            let args = Args::new(name, input)?;
            let timeline = super::timeline_of(moka, args.req_str("timelineId")?)?;
            let track_id = match args.opt_str("trackId") {
                Some(track_id) => track_id.to_string(),
                None => timeline
                    .tracks
                    .iter()
                    .find(|track| track.kind == TrackKind::Text)
                    .map(|track| track.id.clone())
                    .ok_or_else(|| {
                        ToolError::new("NO_TEXT_CLIPS", "the timeline has no text track")
                    })?,
            };
            let srt = serialize_srt(timeline, &track_id)?;
            if let Some(destination) = args.opt_str("destination") {
                let destination = PathBuf::from(destination);
                if destination.exists() && !args.opt_bool("overwrite", false) {
                    return Err(ToolError::new(
                        "DESTINATION_EXISTS",
                        format!("{} already exists", destination.display()),
                    ));
                }
                std::fs::write(&destination, srt.as_bytes()).map_err(|error| {
                    ToolError::new(
                        "DESTINATION_NOT_FOUND",
                        format!("the subtitles could not be written: {error}"),
                    )
                })?;
                return Ok(ToolOutcome::effect(
                    format!("Wrote subtitles to {}", destination.display()),
                    json!({"path": destination, "bytes": srt.len()}),
                ));
            }
            Ok(ToolOutcome::effect(
                "Read the subtitle track",
                json!({"srt": srt}),
            ))
        }
        "timeline.export" => export(state, session, input).await,
        "clip.balance_levels" => balance_levels(state, session, input).await,
        "clip.detect_silence" => detect_silence(state, session, input, false).await,
        "clip.detect_beats" => detect_beats(state, session, input, false).await,
        "clip.add_beats" => detect_beats(state, session, input, true).await,
        "clip.cut_to_beats" => cut_to_beats(state, session, input).await,
        "clip.multicam" => clip_multicam(moka, &Args::new("clip.multicam", input)?),
        "clip.insert_timeline" => {
            clip_insert_timeline(moka, &Args::new("clip.insert_timeline", input)?)
        }
        "clip.remove_silences" => detect_silence(state, session, input, true).await,
        other => Err(ToolError::new(
            "TOOL_NOT_FOUND",
            format!("tool {other} is not a cutting-room effect"),
        )),
    }
}

async fn cut_to_beats(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new("clip.cut_to_beats", input)?;
    args.confirmed()?;
    let timeline_id = args.req_str("timelineId")?.to_string();
    let beat_clip_id = args.req_str("beatClipId")?.to_string();
    let targets = args.opt_strings("clipIds");
    let every = args.opt_i64("everyN").unwrap_or(1).max(1) as usize;
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        ToolError::new(
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let opened = session
        .0
        .current()
        .await?
        .ok_or_else(|| ToolError::new("PROJECT_NOT_OPEN", "No project is open"))?;
    let timeline = super::timeline_of(&opened.moka, &timeline_id)?.clone();
    let beat_clip = clip_of(&timeline, &beat_clip_id)?.clone();
    let beats = crate::clip::beats::detect(&program, &opened.root, &opened.moka, &beat_clip)
        .await
        .map_err(|error| ToolError::new("BEAT_METER_FAILED", error))?;
    let beats: Vec<i64> = beats.beats_ms.iter().copied().step_by(every).collect();
    let min = crate::domain::timeline::MIN_CLIP_DURATION_MS;
    let now = now_iso();
    let mut commands = Vec::new();
    let mut cut = 0usize;
    for clip in timeline.clips.iter().filter(|clip| {
        clip.kind != TrackKind::Text
            && (targets.is_empty() || targets.contains(&clip.id))
            && clip.reversed != Some(true)
            && clip.freeze != Some(true)
            && !(clip.in_point_ms == 0 && clip.out_point_ms == clip.duration_ms)
    }) {
        let end = clip.start_ms + clip.duration_ms;
        let mut points: Vec<i64> = Vec::new();
        for beat in &beats {
            if *beat < clip.start_ms + min || *beat > end - min {
                continue;
            }
            if points.last().is_none_or(|last| *beat - *last >= min) {
                points.push(*beat);
            }
        }
        if points.is_empty() {
            continue;
        }
        let mut segments = Vec::new();
        let mut at = clip.start_ms;
        let mut source = clip.in_point_ms;
        for (index, point) in points.iter().enumerate() {
            let duration = *point - at;
            let span = (duration as f64 * clip.speed).round() as i64;
            let mut segment = clip.clone();
            segment.id = crate::domain::new_id();
            segment.start_ms = at;
            segment.duration_ms = duration;
            segment.in_point_ms = source;
            segment.out_point_ms = source + span;
            segment.fade_in_ms = if index == 0 { clip.fade_in_ms } else { 0 };
            segment.fade_out_ms = 0;
            segment.updated_at = now.clone();
            segments.push(segment);
            at = *point;
            source += span;
        }
        let remaining = clip.out_point_ms - source;
        if remaining < min {
            continue;
        }
        let mut last = clip.clone();
        last.id = crate::domain::new_id();
        last.start_ms = at;
        last.duration_ms = ((remaining as f64) / clip.speed).round() as i64;
        last.in_point_ms = source;
        last.out_point_ms = source + (last.duration_ms as f64 * clip.speed).round() as i64;
        last.fade_in_ms = 0;
        last.updated_at = now.clone();
        if last.duration_ms < min {
            continue;
        }
        segments.push(last);
        if segments.len() < 2 {
            continue;
        }
        let last_id = segments.last().expect("two segments").id.clone();
        let after: Vec<TimelineTransition> = timeline
            .transitions
            .iter()
            .filter(|transition| transition.after_clip_id == clip.id)
            .cloned()
            .collect();
        if !after.is_empty() {
            commands.push(DocumentCommand::RemoveTransitions {
                timeline_id: timeline.id.clone(),
                transition_ids: after
                    .iter()
                    .map(|transition| transition.id.clone())
                    .collect(),
            });
        }
        commands.push(DocumentCommand::RemoveClips {
            timeline_id: timeline.id.clone(),
            clip_ids: vec![clip.id.clone()],
        });
        commands.push(DocumentCommand::AddClips {
            timeline_id: timeline.id.clone(),
            clips: segments.clone(),
            seams: None,
        });
        if !after.is_empty() {
            commands.push(DocumentCommand::AddTransitions {
                timeline_id: timeline.id.clone(),
                transitions: after
                    .into_iter()
                    .map(|mut transition| {
                        transition.id = crate::domain::new_id();
                        transition.after_clip_id = last_id.clone();
                        transition.created_at = now.clone();
                        transition
                    })
                    .collect(),
            });
        }
        cut += 1;
    }
    if cut == 0 {
        return Err(ToolError::new("NOT_FOUND", "No chosen clip crosses a beat"));
    }
    Ok(ToolOutcome::write(
        format!("Cut {cut} clips on the beat"),
        json!({"clips": cut, "bpm": beats.len()}),
        commands,
    ))
}

async fn detect_beats(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
    add: bool,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new(
        if add {
            "clip.add_beats"
        } else {
            "clip.detect_beats"
        },
        input,
    )?;
    let timeline_id = args.req_str("timelineId")?.to_string();
    let clip_id = args.req_str("clipId")?.to_string();
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        ToolError::new(
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let opened = session
        .0
        .current()
        .await?
        .ok_or_else(|| ToolError::new("PROJECT_NOT_OPEN", "No project is open"))?;
    let timeline = super::timeline_of(&opened.moka, &timeline_id)?.clone();
    let clip = clip_of(&timeline, &clip_id)?;
    let report = crate::clip::beats::detect(&program, &opened.root, &opened.moka, clip)
        .await
        .map_err(|error| ToolError::new("BEAT_METER_FAILED", error))?;
    let data = serde_json::to_value(&report)
        .map_err(|error| ToolError::new("INTERNAL", error.to_string()))?;
    if !add {
        return Ok(ToolOutcome::read(
            format!(
                "Found {} beats at {:.1} BPM",
                report.beats_ms.len(),
                report.bpm
            ),
            data,
        ));
    }
    let markers = report
        .beats_ms
        .iter()
        .take(
            crate::domain::timeline::MAX_MARKERS_PER_TIMELINE
                - timeline.markers.as_ref().map_or(0, Vec::len),
        )
        .map(|at| crate::domain::TimelineMarker {
            id: crate::domain::new_id(),
            at_ms: *at,
            label: format!("{:.1} BPM", report.bpm),
            color: "yellow".to_string(),
        })
        .collect::<Vec<_>>();
    Ok(ToolOutcome::write(
        format!("Wrote {} beat markers", markers.len()),
        data,
        vec![DocumentCommand::AddMarkers {
            timeline_id: timeline_id.clone(),
            markers,
        }],
    ))
}

async fn detect_silence(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
    remove: bool,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new(
        if remove {
            "clip.remove_silences"
        } else {
            "clip.detect_silence"
        },
        input,
    )?;
    if remove {
        args.confirmed()?;
    }
    let timeline_id = args.req_str("timelineId")?.to_string();
    let clip_ids = args.opt_strings("clipIds");
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        ToolError::new(
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let opened = session
        .0
        .current()
        .await?
        .ok_or_else(|| ToolError::new("PROJECT_NOT_OPEN", "No project is open"))?;
    let timeline = super::timeline_of(&opened.moka, &timeline_id)?.clone();
    let report =
        crate::clip::silence::detect(&program, &opened.root, &opened.moka, &timeline, &clip_ids)
            .await;
    let data = serde_json::to_value(&report)
        .map_err(|error| ToolError::new("INTERNAL", error.to_string()))?;
    if !remove {
        return Ok(ToolOutcome::read(
            format!(
                "Found {} quiet stretches saving {}ms",
                report.ranges.len(),
                report.saved_ms
            ),
            data,
        ));
    }
    let scope = match args.opt_str("scope") {
        None | Some("all") => RippleScope::All,
        Some("track") => RippleScope::Track,
        Some(other) => {
            return Err(ToolError::validation(format!(
                "Unknown ripple scope \"{other}\""
            )))
        }
    };
    let track_id = if scope == RippleScope::Track {
        let first = clip_ids
            .first()
            .and_then(|id| timeline.clips.iter().find(|clip| &clip.id == id))
            .map(|clip| clip.track_id.clone())
            .ok_or_else(|| ToolError::validation("a track scope needs one track's clips"))?;
        if timeline
            .clips
            .iter()
            .filter(|clip| clip_ids.contains(&clip.id))
            .any(|clip| clip.track_id != first)
        {
            return Err(ToolError::validation(
                "a track-scoped cut cannot span several tracks",
            ));
        }
        Some(first)
    } else {
        None
    };
    let mut ranges = report.ranges.clone();
    ranges.sort_by_key(|range| std::cmp::Reverse(range.start_ms));
    let commands = ranges
        .into_iter()
        .map(|range| DocumentCommand::RemoveRange {
            timeline_id: timeline_id.clone(),
            start_ms: range.start_ms,
            end_ms: range.end_ms,
            scope: Some(scope),
            track_id: track_id.clone(),
        })
        .collect::<Vec<_>>();
    Ok(ToolOutcome::write(
        format!("Removed {} quiet stretches", report.ranges.len()),
        data,
        commands,
    ))
}

async fn balance_levels(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new("clip.balance_levels", input)?;
    let timeline_id = args.req_str("timelineId")?.to_string();
    let clip_ids = args.opt_strings("clipIds");
    let apply = args.opt_bool("apply", false);
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        ToolError::new(
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let opened = session
        .0
        .current()
        .await?
        .ok_or_else(|| ToolError::new("PROJECT_NOT_OPEN", "No project is open"))?;
    let timeline = super::timeline_of(&opened.moka, &timeline_id)?.clone();
    let report =
        crate::clip::levels::balance(&program, &opened.root, &opened.moka, &timeline, &clip_ids)
            .await;
    let data = serde_json::to_value(&report)
        .map_err(|error| ToolError::new("INTERNAL", error.to_string()))?;
    if apply && !report.suggestions.is_empty() {
        let commands = vec![DocumentCommand::UpdateClips {
            timeline_id,
            patches: report
                .suggestions
                .iter()
                .map(|suggestion| ClipPatchEntry {
                    clip_id: suggestion.clip_id.clone(),
                    patch: ClipPatch {
                        volume: Some(suggestion.volume),
                        ..Default::default()
                    },
                })
                .collect(),
        }];
        return Ok(ToolOutcome::write(
            format!("Levelled {} clips", report.suggestions.len()),
            data,
            commands,
        ));
    }
    Ok(ToolOutcome::read(
        format!(
            "Measured {} clips; {} could not be read",
            report.suggestions.len(),
            report.failures.len()
        ),
        data,
    ))
}

async fn export(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new("timeline.export", input)?;
    let timeline_id = args.req_str("timelineId")?.to_string();
    let asked = PathBuf::from(args.req_str("destination")?);
    if asked.is_relative() {
        return Err(ToolError::validation(
            "the destination must be an absolute path",
        ));
    }
    if asked.is_dir() {
        return Err(ToolError::validation("the destination is a directory"));
    }
    if !asked.parent().is_some_and(|parent| parent.is_dir()) {
        return Err(ToolError::new(
            "DESTINATION_NOT_FOUND",
            "The destination's folder does not exist",
        ));
    }
    if asked.exists() && !args.opt_bool("overwrite", false) {
        return Err(ToolError::new(
            "DESTINATION_EXISTS",
            format!("{} already exists", asked.display()),
        ));
    }
    let capabilities = state.clip_capabilities();
    if !capabilities.available {
        return Err(ToolError::new(
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        ));
    }
    let opened = session
        .0
        .current()
        .await
        .map_err(ToolError::from)?
        .ok_or_else(|| ToolError::new("PROJECT_NOT_OPEN", "No project is open"))?;
    let timeline = super::timeline_of(&opened.moka, &timeline_id)?.clone();
    let sources = crate::clip::sources_for(&opened.root, &opened.moka, &timeline);
    let loudness = match args.opt_i64("loudness") {
        None => None,
        Some(value) if [-14, -16, -23].contains(&value) => Some(value as f64),
        Some(other) => {
            return Err(ToolError::validation(format!(
                "Unknown loudness target {other}; use -14, -16 or -23 LUFS"
            )))
        }
    };
    let audio_only = match args.opt_str("format") {
        None | Some("mp4") => false,
        Some("wav") => true,
        Some(other) => {
            return Err(ToolError::validation(format!(
                "Unknown export format \"{other}\""
            )))
        }
    };
    let subtitles = match args.opt_str("subtitles") {
        None | Some("burn") => crate::clip::plan::SubtitleMode::Burn,
        Some("soft") => crate::clip::plan::SubtitleMode::Soft,
        Some("none") => crate::clip::plan::SubtitleMode::None,
        Some(other) => {
            return Err(ToolError::validation(format!(
                "Unknown subtitle mode \"{other}\""
            )))
        }
    };
    if subtitles == crate::clip::plan::SubtitleMode::Soft && audio_only {
        return Err(ToolError::validation("A WAV export cannot carry subtitles"));
    }
    let width = args.opt_i64("width").map(|value| value as i32);
    let height = args.opt_i64("height").map(|value| value as i32);
    if let (Some(width), Some(height)) = (width, height) {
        let even = |value: i32| value % 2 == 0;
        if !even(width)
            || !even(height)
            || !(144..=4320).contains(&width)
            || !(144..=4320).contains(&height)
        {
            return Err(ToolError::validation(
                "An export frame is even and between 144 and 4320 pixels",
            ));
        }
    } else if width.is_some() || height.is_some() {
        return Err(ToolError::validation("Width and height are given together"));
    }
    let fps = args.opt_i64("fps").map(|value| value as i32);
    if fps.is_some_and(|value| ![24, 25, 30, 60].contains(&value)) {
        return Err(ToolError::validation("Frame rate is 24, 25, 30 or 60"));
    }
    let reframe_x = args.opt_f64("reframeX");
    let reframe_y = args.opt_f64("reframeY");
    if let (Some(x), Some(y)) = (reframe_x, reframe_y) {
        if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
            return Err(ToolError::validation(
                "The reframe runs from 0 to 1 on each axis",
            ));
        }
    } else if reframe_x.is_some() || reframe_y.is_some() {
        return Err(ToolError::validation("Reframe x and y are given together"));
    }
    let plan = crate::clip::plan::build_plan_with(
        &sources,
        &timeline,
        &opened.moka,
        &capabilities,
        &crate::clip::plan::PlanOptions {
            loudness_lufs: loudness,
            subtitles,
            width,
            height,
            fps,
            reframe_x,
            reframe_y,
        },
    )
    .map_err(|error| ToolError::new("CLIP_EXPORT_FAILED", error.to_string()))?;
    let Some(program) = capabilities.path.clone() else {
        return Err(ToolError::new(
            "FFMPEG_UNAVAILABLE",
            crate::clip::locate::UNAVAILABLE_REASON,
        ));
    };
    if audio_only && !plan.audio {
        return Err(ToolError::validation(
            "This timeline has no sound to export",
        ));
    }
    let crf = match args.opt_str("quality") {
        None | Some("high") => 18,
        Some("web") => 23,
        Some(other) => {
            return Err(ToolError::validation(format!(
                "Unknown export quality \"{other}\""
            )))
        }
    };
    let reservation = state
        .exports
        .begin(&timeline_id)
        .map_err(|error| ToolError::new("CLIP_EXPORT_FAILED", error.to_string()))?;
    let run = ExportRun {
        id: reservation.task.id.clone(),
        timeline_id: timeline_id.clone(),
        plan,
        program,
        encoder: capabilities
            .video_encoder
            .unwrap_or_else(|| "libx264".to_string()),
        crf,
        audio_only,
        temp_root: opened.root.join("tmp"),
        destination: asked.clone(),
        timeout: state.config.clip.timeout(),
    };
    let registry = std::sync::Arc::clone(&state.exports);
    tokio::spawn(async move {
        crate::clip::jobs::drive(registry, run, reservation.cancel).await;
    });
    Ok(ToolOutcome {
        summary: format!("Started a render to {}", asked.display()),
        data: json!({"timelineId": timeline_id, "destination": asked}),
        task: Some(TaskRef {
            kind: "clipExport".into(),
            id: reservation.task.id,
        }),
        ..ToolOutcome::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-01-01T00:00:00.000Z";

    fn track(id: &str, kind: &str) -> Value {
        json!({
            "id": id,
            "kind": kind,
            "name": id,
            "muted": false,
            "hidden": false,
            "locked": false,
            "createdAt": NOW,
        })
    }

    fn clip(id: &str, track_id: &str, kind: &str, start_ms: i64, duration_ms: i64) -> Value {
        json!({
            "id": id,
            "trackId": track_id,
            "kind": kind,
            "label": id,
            "startMs": start_ms,
            "durationMs": duration_ms,
            "inPointMs": 0,
            "outPointMs": duration_ms,
            "speed": 1.0,
            "volume": 1.0,
            "fadeInMs": 0,
            "fadeOutMs": 0,
            "muted": false,
            "opacity": 1.0,
            "linkId": "pair",
            "createdAt": NOW,
            "updatedAt": NOW,
        })
    }

    fn timeline(
        id: &str,
        tracks: Vec<Value>,
        clips: Vec<Value>,
        transitions: Vec<Value>,
    ) -> TimelineDocument {
        serde_json::from_value(json!({
            "id": id,
            "name": id,
            "schemaVersion": 2,
            "settings": {"fps": 30, "width": 1920, "height": 1080, "background": "#000000"},
            "tracks": tracks,
            "clips": clips,
            "transitions": transitions,
            "createdAt": NOW,
            "updatedAt": NOW,
        }))
        .expect("a test timeline")
    }

    fn source() -> TimelineDocument {
        timeline(
            "source",
            vec![track("sv", "video"), track("sa", "audio")],
            vec![
                clip("v", "sv", "video", 1_000, 2_000),
                clip("a", "sa", "audio", 1_000, 1_000),
            ],
            Vec::new(),
        )
    }

    #[test]
    fn copies_a_sequence_onto_matching_rows_and_keeps_its_shape() {
        let target = timeline(
            "target",
            vec![track("tv", "video"), track("ta", "audio")],
            Vec::new(),
            Vec::new(),
        );
        let (clips, duration) = flatten_sequence(&source(), &target, 5_000).expect("a copy");
        assert_eq!(duration, 2_000);
        assert_eq!(clips.len(), 2);
        let video = clips
            .iter()
            .find(|clip| clip.kind == TrackKind::Video)
            .unwrap();
        let audio = clips
            .iter()
            .find(|clip| clip.kind == TrackKind::Audio)
            .unwrap();
        assert_eq!(video.track_id, "tv");
        assert_eq!(video.start_ms, 5_000);
        assert_eq!(audio.track_id, "ta");
        assert_eq!(audio.start_ms, 5_000);
        assert!(!clips.iter().any(|clip| clip.id == "v" || clip.id == "a"));
        assert_eq!(video.link_id, audio.link_id);
        assert_ne!(video.link_id.as_deref(), Some("pair"));
    }

    #[test]
    fn refuses_a_sequence_that_has_nowhere_to_land() {
        let target = timeline("target", vec![track("tv", "video")], Vec::new(), Vec::new());
        let error = flatten_sequence(&source(), &target, 0).expect_err("no audio row");
        assert!(error.message.contains("audio"));
    }

    #[test]
    fn refuses_a_sequence_with_transitions_and_itself() {
        let with_seam = timeline(
            "seam",
            vec![track("sv", "video")],
            vec![clip("v", "sv", "video", 0, 2_000)],
            vec![json!({
                "id": "t",
                "afterClipId": "v",
                "kind": "crossfade",
                "durationMs": 500,
                "createdAt": NOW,
            })],
        );
        let target = timeline("target", vec![track("tv", "video")], Vec::new(), Vec::new());
        assert!(flatten_sequence(&with_seam, &target, 0).is_err());
        assert!(flatten_sequence(&target, &target, 0).is_err());
    }
}
