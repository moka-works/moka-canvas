//! Manual adoption of linked canvas results into their live story slots.
//!
//! The planner reads the document handed to the command runner, never a snapshot
//! held by an open menu. It expands multi-file takes, validates every selected
//! card before returning any commands, and merges repeated targets through a
//! working slot so one card cannot overwrite another card's take in the same
//! batch.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::domain::story::{
    current_take, same_take_assets, slot_with_current, target_key, with_take, StoryDocument,
    StorySlot, StorySlotTarget, StoryTake, StoryVoiceRead, MAX_TAKES_PER_SLOT,
};
use crate::domain::{now_iso, DocumentCommand, MokaFile, NodeKind, WorkflowNode};

pub const CANVAS_ADOPT_NOT_LINKED: &str = "CANVAS_ADOPT_NOT_LINKED";
pub const CANVAS_ADOPT_TARGET_INVALID: &str = "CANVAS_ADOPT_TARGET_INVALID";
pub const CANVAS_ADOPT_ASSET_MISSING: &str = "CANVAS_ADOPT_ASSET_MISSING";
pub const CANVAS_ADOPT_MEDIA_MISMATCH: &str = "CANVAS_ADOPT_MEDIA_MISMATCH";
pub const CANVAS_ADOPT_INCOMPLETE: &str = "CANVAS_ADOPT_INCOMPLETE";

#[derive(Debug, Clone)]
pub struct AdoptError {
    pub code: String,
    pub message: String,
    pub details: Value,
}

impl AdoptError {
    fn new(code: &str, message: impl Into<String>, details: Value) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details,
        }
    }
}

#[derive(Debug, Default)]
pub struct AdoptPlan {
    pub commands: Vec<DocumentCommand>,
    pub data: Value,
    pub warnings: Vec<String>,
}

struct Candidate<'a> {
    nodes: Vec<&'a WorkflowNode>,
    target: StorySlotTarget,
    take_set_id: Option<String>,
}

struct WorkingSlot {
    story_id: String,
    target: StorySlotTarget,
    slot: StorySlot,
    read: Option<StoryVoiceRead>,
}

/// Validates and plans one atomic manual-adoption batch.
pub fn plan(
    moka: &MokaFile,
    canvas_id: &str,
    node_ids: &[String],
) -> Result<AdoptPlan, AdoptError> {
    let canvas = moka.canvas(canvas_id).ok_or_else(|| {
        AdoptError::new(
            "CANVAS_NOT_FOUND",
            format!("canvas {canvas_id} does not exist"),
            json!({"canvasId": canvas_id}),
        )
    })?;
    let story_id = canvas
        .story_id
        .as_deref()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| {
            AdoptError::new(
                CANVAS_ADOPT_NOT_LINKED,
                format!("canvas {canvas_id} is not linked to a story"),
                json!({"canvasId": canvas_id}),
            )
        })?;
    let story = moka
        .stories
        .as_deref()
        .unwrap_or_default()
        .iter()
        .find(|story| story.id == story_id)
        .ok_or_else(|| {
            AdoptError::new(
                "STORY_NOT_FOUND",
                format!("story {story_id} does not exist"),
                json!({"canvasId": canvas_id, "storyId": story_id}),
            )
        })?;
    if node_ids.is_empty() {
        return Err(AdoptError::new(
            "VALIDATION_FAILED",
            "canvas.adopt_story needs at least one node id",
            json!({"canvasId": canvas_id}),
        ));
    }

    let candidates = candidates(canvas, story_id, node_ids)?;
    let mut prepared = Vec::with_capacity(candidates.len());
    for mut candidate in candidates {
        if candidate.take_set_id.is_some() {
            candidate.nodes.sort_by_key(|node| {
                node.story
                    .as_ref()
                    .and_then(|link| link.take_set.as_ref())
                    .map_or(0, |take_set| take_set.part)
            });
        }
        let expected_parts = candidate.nodes[0]
            .story
            .as_ref()
            .and_then(|link| link.take_set.as_ref())
            .map(|take_set| take_set.expected_parts);
        let mut asset_ids = Vec::with_capacity(candidate.nodes.len());
        let mut parts = BTreeSet::new();
        for node in &candidate.nodes {
            let link = checked_link(canvas, story_id, node)?;
            if link.target != candidate.target {
                return Err(incomplete(
                    canvas_id,
                    node,
                    "every card in a take set must name the same target",
                    json!({"takeSetId": candidate.take_set_id}),
                ));
            }
            match (&candidate.take_set_id, link.take_set.as_ref()) {
                (Some(group), Some(take_set)) => {
                    if take_set.id != *group
                        || Some(take_set.expected_parts) != expected_parts
                        || take_set.expected_parts == 0
                        || take_set.part >= take_set.expected_parts
                        || !parts.insert(take_set.part)
                    {
                        return Err(incomplete(
                            canvas_id,
                            node,
                            format!(
                                "take set {group} has missing, duplicate, or inconsistent parts"
                            ),
                            json!({
                                "takeSetId": group,
                                "expectedParts": expected_parts,
                                "part": take_set.part,
                            }),
                        ));
                    }
                }
                (Some(group), None) => {
                    return Err(incomplete(
                        canvas_id,
                        node,
                        format!("take set {group} has a card without take-set metadata"),
                        json!({"takeSetId": group}),
                    ));
                }
                (None, Some(take_set)) => {
                    return Err(incomplete(
                        canvas_id,
                        node,
                        "a take set is valid only for an actVideo target",
                        json!({"takeSetId": take_set.id}),
                    ));
                }
                (None, None) => {}
            }
            asset_ids.push(checked_asset(moka, canvas_id, node, &link.target)?);
        }
        if let Some(expected) = expected_parts {
            let complete = candidate.nodes.len() == expected as usize
                && (0..expected).all(|part| parts.contains(&part));
            if !complete {
                let found: Vec<u32> = parts.into_iter().collect();
                return Err(incomplete(
                    canvas_id,
                    candidate.nodes[0],
                    format!(
                        "take set {} is incomplete: expected {expected} parts, found {}",
                        candidate.take_set_id.as_deref().unwrap_or_default(),
                        candidate.nodes.len()
                    ),
                    json!({
                        "takeSetId": candidate.take_set_id,
                        "expectedParts": expected,
                        "foundParts": found,
                    }),
                ));
            }
        }
        // A deleted element, act, shot, or dialogue line is a live preflight
        // failure, even when an older take remains filed at that address.
        story.strict_target(&candidate.target).map_err(|_| {
            AdoptError::new(
                CANVAS_ADOPT_TARGET_INVALID,
                format!(
                    "story target {} no longer exists for node {}",
                    target_key(&candidate.target),
                    candidate.nodes[0].id
                ),
                json!({
                    "canvasId": canvas_id,
                    "storyId": story_id,
                    "nodeId": candidate.nodes[0].id,
                    "target": candidate.target,
                }),
            )
        })?;
        let read = voice_read(story, &candidate.target, candidate.nodes[0]);
        prepared.push((candidate, asset_ids, read));
    }

    let created_at = now_iso();
    let mut working: BTreeMap<String, WorkingSlot> = BTreeMap::new();
    let mut items = Vec::with_capacity(prepared.len());
    let mut warnings = Vec::new();
    for (candidate, asset_ids, read) in prepared {
        let key = target_key(&candidate.target);
        if !working.contains_key(&key) {
            let slot = story.strict_slot(&candidate.target).map_err(|_| {
                AdoptError::new(
                    CANVAS_ADOPT_TARGET_INVALID,
                    format!("story target {key} no longer exists"),
                    json!({"canvasId": canvas_id, "storyId": story_id, "target": candidate.target}),
                )
            })?;
            working.insert(
                key.clone(),
                WorkingSlot {
                    story_id: story_id.to_string(),
                    target: candidate.target.clone(),
                    slot,
                    read: None,
                },
            );
        }
        let held = working
            .get_mut(&key)
            .expect("the working slot was inserted");
        let status = if current_take(&held.slot)
            .is_some_and(|take| same_take_assets(take, &asset_ids))
        {
            "current"
        } else if held
            .slot
            .takes
            .iter()
            .any(|take| same_take_assets(take, &asset_ids))
        {
            held.slot = slot_with_current(held.slot.clone(), &asset_ids);
            held.read = read.clone();
            "selected"
        } else {
            if held.slot.takes.len() >= MAX_TAKES_PER_SLOT {
                let overflow = held.slot.takes.len() + 1 - MAX_TAKES_PER_SLOT;
                let evicted: Vec<String> = held
                    .slot
                    .takes
                    .iter()
                    .take(overflow)
                    .map(|take| take.asset_ids.join("+"))
                    .collect();
                warnings.push(format!(
                    "Adopting into {key} evicts oldest take(s) {} to keep at most {MAX_TAKES_PER_SLOT} takes",
                    evicted.join(", ")
                ));
            }
            held.slot = with_take(
                held.slot.clone(),
                StoryTake {
                    asset_ids: asset_ids.clone(),
                    job_id: None,
                    item_id: None,
                    note: Some(format!("Adopted from canvas {canvas_id}")),
                    in_ms: None,
                    out_ms: None,
                    created_at: created_at.clone(),
                },
            );
            held.read = read.clone();
            "appended"
        };
        items.push(json!({
            "nodeIds": candidate.nodes.iter().map(|node| node.id.clone()).collect::<Vec<_>>(),
            "storyId": story_id,
            "target": candidate.target,
            "takeSetId": candidate.take_set_id,
            "assetIds": asset_ids,
            "status": status,
        }));
    }

    let mut commands = Vec::new();
    for held in working.into_values() {
        // Comparing with the live slot, rather than with the preceding selected
        // card, also suppresses a batch whose selections return to the original
        // current take. Pending and unrelated takes come through unchanged.
        let original = story.strict_slot(&held.target).map_err(|_| {
            AdoptError::new(
                CANVAS_ADOPT_TARGET_INVALID,
                format!("story target {} no longer exists", target_key(&held.target)),
                json!({"canvasId": canvas_id, "storyId": held.story_id, "target": held.target}),
            )
        })?;
        if original == held.slot {
            continue;
        }
        commands.push(DocumentCommand::SetStorySlot {
            story_id: held.story_id,
            target: held.target,
            slot: held.slot,
            read: held.read,
        });
    }
    Ok(AdoptPlan {
        commands,
        data: json!({
            "canvasId": canvas_id,
            "storyId": story_id,
            "items": items,
        }),
        warnings,
    })
}

fn candidates<'a>(
    canvas: &'a crate::domain::CanvasDocument,
    story_id: &str,
    node_ids: &[String],
) -> Result<Vec<Candidate<'a>>, AdoptError> {
    let mut selected = BTreeSet::new();
    let mut groups = BTreeSet::new();
    let mut candidates = Vec::new();
    for node_id in node_ids {
        if !selected.insert(node_id.clone()) {
            continue;
        }
        let node = canvas.node(node_id).ok_or_else(|| {
            AdoptError::new(
                "NODE_NOT_FOUND",
                format!("node {node_id} does not exist on canvas {}", canvas.id),
                json!({"canvasId": canvas.id, "nodeId": node_id}),
            )
        })?;
        let link = checked_link(canvas, story_id, node)?;
        if let Some(take_set) = &link.take_set {
            if !matches!(link.target, StorySlotTarget::ActVideo { .. }) {
                return Err(incomplete(
                    &canvas.id,
                    node,
                    "a take set is valid only for an actVideo target",
                    json!({"takeSetId": take_set.id}),
                ));
            }
            let group_key = format!(
                "{}:{}:{}",
                link.story_id,
                target_key(&link.target),
                take_set.id
            );
            if !groups.insert(group_key) {
                continue;
            }
            let nodes = canvas
                .nodes
                .iter()
                .filter(|other| {
                    other.story.as_ref().is_some_and(|other_link| {
                        other_link.story_id == link.story_id
                            && other_link.target == link.target
                            && other_link
                                .take_set
                                .as_ref()
                                .is_some_and(|other_set| other_set.id == take_set.id)
                    })
                })
                .collect();
            candidates.push(Candidate {
                nodes,
                target: link.target.clone(),
                take_set_id: Some(take_set.id.clone()),
            });
        } else {
            candidates.push(Candidate {
                nodes: vec![node],
                target: link.target.clone(),
                take_set_id: None,
            });
        }
    }
    Ok(candidates)
}

fn checked_link<'a>(
    canvas: &crate::domain::CanvasDocument,
    story_id: &str,
    node: &'a WorkflowNode,
) -> Result<&'a crate::domain::StoryNodeLink, AdoptError> {
    let link = node.story.as_ref().ok_or_else(|| {
        AdoptError::new(
            CANVAS_ADOPT_NOT_LINKED,
            format!("node {} is not linked to a story slot", node.id),
            json!({"canvasId": canvas.id, "nodeId": node.id}),
        )
    })?;
    if link.story_id != story_id || canvas.story_id.as_deref() != Some(link.story_id.as_str()) {
        return Err(AdoptError::new(
            CANVAS_ADOPT_NOT_LINKED,
            format!(
                "node {} names story {}, but canvas {} names {story_id}",
                node.id, link.story_id, canvas.id
            ),
            json!({
                "canvasId": canvas.id,
                "nodeId": node.id,
                "canvasStoryId": story_id,
                "nodeStoryId": link.story_id,
            }),
        ));
    }
    Ok(link)
}

fn checked_asset(
    moka: &MokaFile,
    canvas_id: &str,
    node: &WorkflowNode,
    target: &StorySlotTarget,
) -> Result<String, AdoptError> {
    let asset_id = node.data.asset_id.as_deref().ok_or_else(|| {
        AdoptError::new(
            CANVAS_ADOPT_ASSET_MISSING,
            format!("node {} has no current result asset", node.id),
            json!({"canvasId": canvas_id, "nodeId": node.id}),
        )
    })?;
    let asset = moka.resources.find(asset_id).ok_or_else(|| {
        AdoptError::new(
            CANVAS_ADOPT_ASSET_MISSING,
            format!("asset {asset_id} for node {} is not registered", node.id),
            json!({"canvasId": canvas_id, "nodeId": node.id, "assetId": asset_id}),
        )
    })?;
    let (kind, medium) = match target {
        StorySlotTarget::Element { .. } | StorySlotTarget::Keyframe { .. } => {
            (NodeKind::Image, "image")
        }
        StorySlotTarget::ActVideo { .. } | StorySlotTarget::KeyframeVideo { .. } => {
            (NodeKind::Video, "video")
        }
        StorySlotTarget::ActVoice { .. }
        | StorySlotTarget::LineVoice { .. }
        | StorySlotTarget::ActMusic { .. } => (NodeKind::Audio, "audio"),
    };
    let mime = asset
        .mime
        .as_deref()
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut pieces = mime.split('/');
    let mime_matches = pieces.next() == Some(medium)
        && pieces.next().is_some_and(|subtype| !subtype.is_empty())
        && pieces.next().is_none();
    if node.kind != kind || !mime_matches {
        return Err(AdoptError::new(
            CANVAS_ADOPT_MEDIA_MISMATCH,
            format!(
                "node {} ({}) with asset {asset_id} (MIME {}) cannot fill a {medium} target",
                node.id,
                node.kind.as_str(),
                asset.mime.as_deref().unwrap_or("unknown")
            ),
            json!({
                "canvasId": canvas_id,
                "nodeId": node.id,
                "assetId": asset_id,
                "nodeKind": node.kind.as_str(),
                "expectedNodeKind": kind.as_str(),
                "expectedMedium": medium,
                "actualMime": asset.mime,
            }),
        ));
    }
    Ok(asset_id.to_string())
}

fn voice_read(
    story: &StoryDocument,
    target: &StorySlotTarget,
    node: &WorkflowNode,
) -> Option<StoryVoiceRead> {
    let StorySlotTarget::LineVoice {
        chapter_id,
        act_id,
        keyframe_id,
        line_id,
    } = target
    else {
        return None;
    };
    let text = story
        .act(chapter_id, act_id)?
        .keyframes
        .iter()
        .find(|keyframe| keyframe.id == *keyframe_id)?
        .dialogue
        .iter()
        .find(|line| line.id.as_deref() == Some(line_id.as_str()))?
        .text
        .trim()
        .to_string();
    let voice = node
        .data
        .generation
        .as_ref()
        .and_then(|generation| generation.params.as_ref())
        .and_then(|params| params.get("voice"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Some(StoryVoiceRead { text, voice })
}

fn incomplete(
    canvas_id: &str,
    node: &WorkflowNode,
    message: impl Into<String>,
    details: Value,
) -> AdoptError {
    let mut details = details;
    if let Some(map) = details.as_object_mut() {
        map.insert("canvasId".into(), json!(canvas_id));
        map.insert("nodeId".into(), json!(node.id));
    }
    AdoptError::new(CANVAS_ADOPT_INCOMPLETE, message, details)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::commands::{apply_commands, make_node};
    use crate::domain::story::{
        StoryAct, StoryActSound, StoryAspect, StoryBrief, StoryCameraAngle, StoryCameraMove,
        StoryChapter, StoryDialogueLine, StoryDocument, StoryEdit, StoryElement, StoryElementKind,
        StoryElementView, StoryFilmRole, StoryKeyframe, StoryPending, StoryShotGranularity,
        StoryShotSize,
    };
    use crate::domain::{
        CanvasDocument, GenerationSpec, ProjectMetadata, ResourceEntry, ResourceRegistry,
        StoryLinkMode, StoryNodeLink, StoryTakeSet, MOKA_FILE_VERSION,
    };

    const NOW: &str = "2026-01-01T00:00:00.000Z";

    fn take(asset_ids: &[&str]) -> StoryTake {
        StoryTake {
            asset_ids: asset_ids.iter().map(|id| (*id).to_string()).collect(),
            job_id: None,
            item_id: None,
            note: None,
            in_ms: None,
            out_ms: None,
            created_at: NOW.into(),
        }
    }

    fn element_target() -> StorySlotTarget {
        StorySlotTarget::Element {
            element_id: "element-1".into(),
            view: StoryElementView::Main,
            variant_id: None,
        }
    }

    fn act_video_target() -> StorySlotTarget {
        StorySlotTarget::ActVideo {
            chapter_id: "chapter-1".into(),
            act_id: "act-1".into(),
        }
    }

    fn line_target() -> StorySlotTarget {
        StorySlotTarget::LineVoice {
            chapter_id: "chapter-1".into(),
            act_id: "act-1".into(),
            keyframe_id: "frame-1".into(),
            line_id: "line-1".into(),
        }
    }

    fn story() -> StoryDocument {
        StoryDocument {
            id: "story-1".into(),
            name: "Story".into(),
            schema_version: 1,
            brief: StoryBrief {
                idea: "Idea".into(),
                source_asset_id: None,
                source_name: None,
                source_split: None,
                total_duration_ms: 60_000,
                chapter_ms: 60_000,
                aspect: StoryAspect::Widescreen,
                genre: String::new(),
                style: String::new(),
            },
            overview: None,
            chapters: vec![StoryChapter {
                id: "chapter-1".into(),
                title: "Chapter".into(),
                synopsis: "Synopsis".into(),
                target_duration_ms: 60_000,
                acts: vec![StoryAct {
                    id: "act-1".into(),
                    title: "Act".into(),
                    summary: String::new(),
                    plan: None,
                    continue_from_previous: false,
                    character_ids: Vec::new(),
                    scene_id: None,
                    prop_ids: Vec::new(),
                    sound: StoryActSound {
                        music: String::new(),
                        sfx: String::new(),
                        ambience: None,
                    },
                    keyframes: vec![StoryKeyframe {
                        id: "frame-1".into(),
                        title: "Frame".into(),
                        shot_size: StoryShotSize::Medium,
                        camera_move: StoryCameraMove::Static,
                        angle: StoryCameraAngle::EyeLevel,
                        film_role: StoryFilmRole::Reference,
                        content: "Content".into(),
                        motion: None,
                        dialogue: vec![StoryDialogueLine {
                            id: Some("line-1".into()),
                            character_id: None,
                            speaker: "Narrator".into(),
                            text: "  Live words  ".into(),
                            tone: None,
                        }],
                        duration_ms: 1_000,
                        art: StorySlot::default(),
                        art_not_needed: false,
                        video: StorySlot::default(),
                        voices: None,
                        variant_choices: BTreeMap::new(),
                        image_model: None,
                        references: None,
                    }],
                    video: StorySlot::default(),
                    transition: None,
                    shot_granularity: None,
                    voice: None,
                    music: None,
                    video_model: None,
                    voice_references: None,
                }],
                revision: 1,
                board_revision: None,
                board_outline: None,
                outline_locked: false,
            }],
            elements: vec![StoryElement {
                id: "element-1".into(),
                kind: StoryElementKind::Character,
                name: "Hero".into(),
                description: String::new(),
                chapter_ids: Vec::new(),
                main: StorySlot::default(),
                turnaround: None,
                variants: None,
                references: None,
                voice: None,
                image_model: None,
                ratio: None,
            }],
            shot_granularity: StoryShotGranularity::Act,
            max_reference_images: 3,
            confirmed_steps: Vec::new(),
            edit: StoryEdit::default(),
            narrator: None,
            video_prompt_overrides: None,
            image_prompt_overrides: None,
            created_at: NOW.into(),
            updated_at: NOW.into(),
        }
    }

    fn resource(id: &str, mime: &str) -> ResourceEntry {
        serde_json::from_value(json!({
            "id": id,
            "name": format!("{id}.media"),
            "path": format!("assets/media/{id}.media"),
            "mime": mime,
            "createdAt": NOW,
            "updatedAt": NOW,
        }))
        .unwrap()
    }

    fn linked(id: &str, kind: NodeKind, asset_id: &str, target: StorySlotTarget) -> WorkflowNode {
        let mut node = make_node(kind, id.into(), 0.0, 0.0);
        node.id = id.into();
        node.data.asset_id = Some(asset_id.into());
        node.story = Some(StoryNodeLink {
            story_id: "story-1".into(),
            target,
            mode: StoryLinkMode::Production,
            take_set: None,
            projected_digest: None,
        });
        node
    }

    fn project(nodes: Vec<WorkflowNode>) -> MokaFile {
        let mut canvas = CanvasDocument::empty("canvas-1".into(), "Canvas".into());
        canvas.story_id = Some("story-1".into());
        canvas.nodes = nodes;
        let resources = ResourceRegistry {
            images: vec![
                resource("image-0", "image/png"),
                resource("image-1", "image/webp"),
            ],
            videos: vec![
                resource("video-0", "video/mp4"),
                resource("video-1", "video/webm"),
            ],
            voice: vec![
                resource("audio-0", "audio/mpeg"),
                resource("audio-1", "audio/wav"),
            ],
            music: vec![resource("audio-2", "audio/ogg")],
            ..ResourceRegistry::default()
        };
        MokaFile {
            version: MOKA_FILE_VERSION.into(),
            metadata: ProjectMetadata {
                id: "project-1".into(),
                name: "Project".into(),
                description: None,
                cover_path: None,
                revision: 1,
                created_at: NOW.into(),
                updated_at: NOW.into(),
            },
            resources,
            folders: None,
            timelines: None,
            stories: Some(vec![story()]),
            director_scenes: None,
            canvas: vec![canvas],
        }
    }

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|id| (*id).to_string()).collect()
    }

    fn current_assets(story: &StoryDocument, target: &StorySlotTarget) -> Vec<String> {
        current_take(&story.strict_slot(target).unwrap())
            .unwrap()
            .asset_ids
            .clone()
    }

    #[test]
    fn adopts_all_seven_target_kinds_in_one_batch() {
        let targets = [
            element_target(),
            StorySlotTarget::Keyframe {
                chapter_id: "chapter-1".into(),
                act_id: "act-1".into(),
                keyframe_id: "frame-1".into(),
            },
            act_video_target(),
            StorySlotTarget::KeyframeVideo {
                chapter_id: "chapter-1".into(),
                act_id: "act-1".into(),
                keyframe_id: "frame-1".into(),
            },
            StorySlotTarget::ActVoice {
                chapter_id: "chapter-1".into(),
                act_id: "act-1".into(),
            },
            line_target(),
            StorySlotTarget::ActMusic {
                chapter_id: "chapter-1".into(),
                act_id: "act-1".into(),
            },
        ];
        let kinds = [
            NodeKind::Image,
            NodeKind::Image,
            NodeKind::Video,
            NodeKind::Video,
            NodeKind::Audio,
            NodeKind::Audio,
            NodeKind::Audio,
        ];
        let assets = [
            "image-0", "image-1", "video-0", "video-1", "audio-0", "audio-1", "audio-2",
        ];
        let nodes: Vec<WorkflowNode> = targets
            .iter()
            .cloned()
            .zip(kinds)
            .zip(assets)
            .enumerate()
            .map(|(index, ((target, kind), asset))| {
                linked(&format!("node-{index}"), kind, asset, target)
            })
            .collect();
        let moka = project(nodes);
        let planned = plan(
            &moka,
            "canvas-1",
            &ids(&[
                "node-0", "node-1", "node-2", "node-3", "node-4", "node-5", "node-6",
            ]),
        )
        .unwrap();
        assert_eq!(planned.commands.len(), 7);
        let (next, _) = apply_commands(&moka, &planned.commands).unwrap();
        let adopted = &next.stories.as_ref().unwrap()[0];
        for (target, asset) in targets.iter().zip(assets) {
            assert_eq!(current_assets(adopted, target), vec![asset.to_string()]);
        }
    }

    #[test]
    fn draft_cards_can_be_adopted_but_unlinked_cards_are_refused() {
        let mut node = linked("draft", NodeKind::Image, "image-0", element_target());
        node.story.as_mut().unwrap().mode = StoryLinkMode::Draft;
        let moka = project(vec![node]);
        assert_eq!(
            plan(&moka, "canvas-1", &ids(&["draft"]))
                .unwrap()
                .commands
                .len(),
            1
        );

        let unlinked = make_node(NodeKind::Image, "plain".into(), 0.0, 0.0);
        let moka = project(vec![unlinked]);
        assert_eq!(
            plan(&moka, "canvas-1", &[moka.canvas[0].nodes[0].id.clone()],)
                .unwrap_err()
                .code,
            CANVAS_ADOPT_NOT_LINKED
        );
    }

    #[test]
    fn refuses_deleted_targets_and_mime_or_node_kind_mismatches() {
        let node = linked("image", NodeKind::Image, "image-0", element_target());
        let mut deleted = project(vec![node.clone()]);
        deleted.stories.as_mut().unwrap()[0].elements.clear();
        assert_eq!(
            plan(&deleted, "canvas-1", &ids(&["image"]))
                .unwrap_err()
                .code,
            CANVAS_ADOPT_TARGET_INVALID
        );

        let mut wrong_mime = project(vec![node.clone()]);
        wrong_mime.resources.images[0].mime = Some("video/mp4".into());
        assert_eq!(
            plan(&wrong_mime, "canvas-1", &ids(&["image"]))
                .unwrap_err()
                .code,
            CANVAS_ADOPT_MEDIA_MISMATCH
        );
        let mut wrong_kind = project(vec![node]);
        wrong_kind.canvas[0].nodes[0].kind = NodeKind::Video;
        assert_eq!(
            plan(&wrong_kind, "canvas-1", &ids(&["image"]))
                .unwrap_err()
                .code,
            CANVAS_ADOPT_MEDIA_MISMATCH
        );
    }

    #[test]
    fn current_is_a_noop_history_is_selected_and_the_twelve_take_warning_is_explicit() {
        let node = linked("image", NodeKind::Image, "image-0", element_target());
        let mut moka = project(vec![node]);
        let slot = &mut moka.stories.as_mut().unwrap()[0].elements[0].main;
        slot.takes = vec![take(&["image-1"]), take(&["image-0"])];
        assert!(plan(&moka, "canvas-1", &ids(&["image"]))
            .unwrap()
            .commands
            .is_empty());

        moka.canvas[0].nodes[0].data.asset_id = Some("image-1".into());
        let historical = plan(&moka, "canvas-1", &ids(&["image"])).unwrap();
        assert_eq!(historical.commands.len(), 1);
        let (next, _) = apply_commands(&moka, &historical.commands).unwrap();
        assert_eq!(
            current_assets(&next.stories.as_ref().unwrap()[0], &element_target()),
            vec!["image-1"]
        );
        assert_eq!(
            next.stories.as_ref().unwrap()[0].elements[0]
                .main
                .takes
                .len(),
            2
        );

        moka.canvas[0].nodes[0].data.asset_id = Some("image-0".into());
        let slot = &mut moka.stories.as_mut().unwrap()[0].elements[0].main;
        slot.takes = (0..MAX_TAKES_PER_SLOT)
            .map(|index| take(&[&format!("old-{index}")]))
            .collect();
        slot.pending = Some(StoryPending {
            job_id: "job-1".into(),
            count: 1,
            takes: vec![take(&["pending"])],
        });
        let pending = slot.pending.clone();
        let full = plan(&moka, "canvas-1", &ids(&["image"])).unwrap();
        assert_eq!(full.warnings.len(), 1);
        assert!(full.warnings[0].contains("old-0"));
        let (next, _) = apply_commands(&moka, &full.commands).unwrap();
        let slot = &next.stories.as_ref().unwrap()[0].elements[0].main;
        assert_eq!(slot.takes.len(), MAX_TAKES_PER_SLOT);
        assert_eq!(slot.takes[0].asset_ids, vec!["old-1"]);
        assert_eq!(slot.pending, pending);
        assert!(plan(&next, "canvas-1", &ids(&["image"]))
            .unwrap()
            .commands
            .is_empty());
    }

    #[test]
    fn line_voice_uses_live_trimmed_words_and_voice_and_undoes_wholes() {
        let mut node = linked("voice", NodeKind::Audio, "audio-0", line_target());
        node.data.generation = Some(GenerationSpec {
            params: Some(json!({"voice": "velvet"})),
            ..GenerationSpec::default()
        });
        let moka = project(vec![node]);
        let planned = plan(&moka, "canvas-1", &ids(&["voice"])).unwrap();
        let (next, inverse) = apply_commands(&moka, &planned.commands).unwrap();
        let reading = &next.stories.as_ref().unwrap()[0].chapters[0].acts[0].keyframes[0]
            .voices
            .as_ref()
            .unwrap()[0];
        assert_eq!(reading.text, "Live words");
        assert_eq!(reading.voice, "velvet");
        let (undone, _) = apply_commands(&next, &inverse).unwrap();
        assert_eq!(undone, moka);

        let mut without_voice = project(vec![linked(
            "voice",
            NodeKind::Audio,
            "audio-0",
            line_target(),
        )]);
        let planned = plan(&without_voice, "canvas-1", &ids(&["voice"])).unwrap();
        let DocumentCommand::SetStorySlot { read, .. } = &planned.commands[0] else {
            panic!("adoption returned another command");
        };
        assert_eq!(read.as_ref().unwrap().voice, "");
        without_voice.stories.as_mut().unwrap()[0].chapters[0].acts[0].keyframes[0]
            .dialogue
            .clear();
        assert_eq!(
            plan(&without_voice, "canvas-1", &ids(&["voice"]))
                .unwrap_err()
                .code,
            CANVAS_ADOPT_TARGET_INVALID
        );
    }

    #[test]
    fn act_video_take_sets_expand_in_order_and_compare_complete_asset_lists() {
        let mut first = linked("part-0", NodeKind::Video, "video-0", act_video_target());
        first.story.as_mut().unwrap().take_set = Some(StoryTakeSet {
            id: "set-1".into(),
            expected_parts: 2,
            part: 0,
        });
        let mut second = linked("part-1", NodeKind::Video, "video-1", act_video_target());
        second.story.as_mut().unwrap().take_set = Some(StoryTakeSet {
            id: "set-1".into(),
            expected_parts: 2,
            part: 1,
        });
        let moka = project(vec![first, second]);
        let planned = plan(&moka, "canvas-1", &ids(&["part-1"])).unwrap();
        assert_eq!(planned.commands.len(), 1);
        let (next, _) = apply_commands(&moka, &planned.commands).unwrap();
        assert_eq!(
            current_assets(&next.stories.as_ref().unwrap()[0], &act_video_target()),
            vec!["video-0", "video-1"]
        );
        assert!(plan(&next, "canvas-1", &ids(&["part-0"]))
            .unwrap()
            .commands
            .is_empty());

        let mut historical = next.clone();
        historical.stories.as_mut().unwrap()[0].chapters[0].acts[0]
            .video
            .takes
            .push(take(&["video-0"]));
        let selected = plan(&historical, "canvas-1", &ids(&["part-0"])).unwrap();
        assert_eq!(selected.commands.len(), 1);
        let (selected, _) = apply_commands(&historical, &selected.commands).unwrap();
        let takes = &selected.stories.as_ref().unwrap()[0].chapters[0].acts[0]
            .video
            .takes;
        assert_eq!(takes.len(), 2);
        assert_eq!(takes[1].asset_ids, vec!["video-0", "video-1"]);

        let mut missing = moka;
        missing.canvas[0].nodes.retain(|node| node.id != "part-1");
        let error = plan(&missing, "canvas-1", &ids(&["part-0"])).unwrap_err();
        assert_eq!(error.code, CANVAS_ADOPT_INCOMPLETE);
        assert_eq!(error.details["expectedParts"], 2);
    }

    #[test]
    fn multi_selection_is_atomic_and_repeated_targets_use_a_working_overlay() {
        let first = linked("first", NodeKind::Image, "image-0", element_target());
        let second = linked("second", NodeKind::Image, "image-1", element_target());
        let moka = project(vec![first, second]);
        let planned = plan(&moka, "canvas-1", &ids(&["first", "second"])).unwrap();
        assert_eq!(planned.commands.len(), 1);
        let DocumentCommand::SetStorySlot { slot, .. } = &planned.commands[0] else {
            panic!("adoption returned another command");
        };
        assert_eq!(slot.takes.len(), 2);
        assert_eq!(slot.takes[0].asset_ids, vec!["image-0"]);
        assert_eq!(slot.takes[1].asset_ids, vec!["image-1"]);

        let mut missing = project(vec![
            linked("good", NodeKind::Image, "image-0", element_target()),
            linked("bad", NodeKind::Video, "not-registered", act_video_target()),
        ]);
        let before = missing.clone();
        assert!(plan(&missing, "canvas-1", &ids(&["good", "bad"])).is_err());
        assert_eq!(missing, before);
        missing.canvas[0].nodes.pop();
        assert_eq!(
            plan(&missing, "canvas-1", &ids(&["good"]))
                .unwrap()
                .commands
                .len(),
            1
        );
    }
}
