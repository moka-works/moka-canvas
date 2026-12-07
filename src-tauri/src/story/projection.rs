//! Pure structural projection from a live story onto a canvas.
//!
//! The input document is always the caller's current `MokaFile`; no story or
//! canvas snapshot is captured here. Asks come from [`super::plan`] and layout
//! is plain numeric data, so this module has no Leafer, model-repository, or
//! wall-clock dependency. IDs and time are injectable for reproducible plans.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::domain::commands::{apply_commands, CommandError};
use crate::domain::story::{
    target_key, StoryAct, StoryChapter, StoryDocument, StoryElement, StoryElementKind,
    StoryElementVariant, StoryElementView, StoryKeyframe, StorySlot, StorySlotTarget, StoryTake,
};
use crate::domain::validate::validate_edge_candidate;
use crate::domain::{
    derive_ports, new_id, now_iso, AssetId, CanvasDocument, CanvasId, DocumentCommand,
    EdgeEndpoint, EdgeId, GenerationInputMode, GenerationMode, GenerationSpec, IsoTimestamp,
    MokaFile, NodeData, NodeId, NodeKind, ProjectionPatch, Rect, ResourceEntry, StoryLinkMode,
    StoryNodeLink, StoryTakeSet, WorkflowEdge, WorkflowNode,
};

use super::plan::{ProjectionAsk, ProjectionPlannerSnapshot};

const PROJECTION_EDGE_PREFIX: &str = "story-projection:";
const DEFAULT_CARD_WIDTH: f64 = 280.0;
const DEFAULT_CARD_HEIGHT: f64 = 200.0;
const DEFAULT_CARD_MAX_HEIGHT: f64 = 480.0;
const MIN_CARD_HEIGHT: f64 = 80.0;

#[derive(Debug, Clone)]
pub struct ProjectionError {
    pub code: String,
    pub message: String,
}

impl ProjectionError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL", message)
    }
}

impl std::fmt::Display for ProjectionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ProjectionError {}

impl From<crate::agent::error::ToolError> for ProjectionError {
    fn from(error: crate::agent::error::ToolError) -> Self {
        Self::new(error.code, error.message)
    }
}

impl From<CommandError> for ProjectionError {
    fn from(error: CommandError) -> Self {
        Self::new(error.code, error.to_string())
    }
}

/// Plain layout preferences. Existing cards are never moved or resized.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectionLayout {
    pub origin_x: f64,
    pub origin_y: f64,
    pub column_pitch: f64,
    pub row_gap: f64,
    pub card_width: f64,
    pub card_height: f64,
    pub card_max_height: f64,
}

impl Default for ProjectionLayout {
    fn default() -> Self {
        Self {
            origin_x: 0.0,
            origin_y: 0.0,
            column_pitch: 400.0,
            row_gap: 60.0,
            card_width: DEFAULT_CARD_WIDTH,
            card_height: DEFAULT_CARD_HEIGHT,
            card_max_height: DEFAULT_CARD_MAX_HEIGHT,
        }
    }
}

impl ProjectionLayout {
    fn validate(&self) -> Result<(), ProjectionError> {
        let values = [
            self.origin_x,
            self.origin_y,
            self.column_pitch,
            self.row_gap,
            self.card_width,
            self.card_height,
            self.card_max_height,
        ];
        if values.into_iter().any(|value| !value.is_finite())
            || self.column_pitch <= 0.0
            || self.row_gap < 0.0
            || self.card_width <= 0.0
            || self.card_height <= 0.0
            || self.card_max_height < self.card_height
        {
            return Err(ProjectionError::new(
                "LAYOUT_INVALID",
                "projection layout must be finite with positive card and column sizes",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionRequest {
    pub story_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_id: Option<CanvasId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_id: Option<String>,
    #[serde(default)]
    pub layout: ProjectionLayout,
}

impl ProjectionRequest {
    pub fn new(story_id: impl Into<String>) -> Self {
        Self {
            story_id: story_id.into(),
            canvas_id: None,
            chapter_id: None,
            layout: ProjectionLayout::default(),
        }
    }

    pub fn canvas(mut self, canvas_id: impl Into<String>) -> Self {
        self.canvas_id = Some(canvas_id.into());
        self
    }

    pub fn chapter(mut self, chapter_id: impl Into<String>) -> Self {
        self.chapter_id = Some(chapter_id.into());
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionNodeUpdate {
    pub id: NodeId,
    pub patch: ProjectionPatch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionDraft {
    pub id: NodeId,
    pub reason: String,
}

/// A complete idempotent diff. `deleteEdges` is explicit: applying a plan never
/// relies on a later pass to notice and remove stale projection-owned wires.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionPlan {
    pub story_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_id: Option<CanvasId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_id: Option<String>,
    #[serde(default)]
    pub create_nodes: Vec<WorkflowNode>,
    #[serde(default)]
    pub create_edges: Vec<WorkflowEdge>,
    #[serde(default)]
    pub update_nodes: Vec<ProjectionNodeUpdate>,
    #[serde(default)]
    pub mark_draft: Vec<ProjectionDraft>,
    #[serde(default)]
    pub delete_edges: Vec<EdgeId>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

impl ProjectionPlan {
    /// Whether the diff changes the document. Reports may still contain
    /// persistent warnings, such as an unprojected transition act.
    pub fn is_empty(&self) -> bool {
        self.create_nodes.is_empty()
            && self.create_edges.is_empty()
            && self.update_nodes.is_empty()
            && self.mark_draft.is_empty()
            && self.delete_edges.is_empty()
    }
}

#[derive(Debug)]
pub struct ProjectionApplied {
    pub next: MokaFile,
    pub inverse: Vec<DocumentCommand>,
    pub commands: Vec<DocumentCommand>,
}

#[derive(Debug, Clone)]
struct Desired {
    target: StorySlotTarget,
    kind: NodeKind,
    title: String,
    asset_id: Option<AssetId>,
    ask: Option<ProjectionAsk>,
    take_set: Option<StoryTakeSet>,
    audio_category: Option<String>,
    row: usize,
    column: usize,
    node_id: Option<NodeId>,
    existing: Option<usize>,
    digest: String,
}

impl Desired {
    #[allow(clippy::too_many_arguments)]
    fn new(
        target: StorySlotTarget,
        kind: NodeKind,
        title: String,
        semantic: Value,
        asset_id: Option<AssetId>,
        ask: Option<ProjectionAsk>,
        take_set: Option<StoryTakeSet>,
        audio_category: Option<&str>,
        row: usize,
        column: usize,
    ) -> Self {
        let digest = projected_digest(&target, &semantic, ask.as_ref());
        Self {
            target,
            kind,
            title,
            asset_id,
            ask,
            take_set,
            audio_category: audio_category.map(str::to_string),
            row,
            column,
            node_id: None,
            existing: None,
            digest,
        }
    }

    fn key(&self, story_id: &str) -> String {
        node_key(
            story_id,
            &self.target,
            self.take_set.as_ref().map_or(0, |set| set.part),
        )
    }

    fn link(&self, story_id: &str) -> StoryNodeLink {
        StoryNodeLink {
            story_id: story_id.to_string(),
            target: self.target.clone(),
            mode: StoryLinkMode::Production,
            take_set: self.take_set.clone(),
            projected_digest: Some(self.digest.clone()),
        }
    }
}

/// Hash only story semantics and the normalized ask. In particular this walks
/// out asset ids, take bookkeeping, timestamps, and layout before hashing.
pub fn projected_digest(
    target: &StorySlotTarget,
    semantic: &Value,
    ask: Option<&ProjectionAsk>,
) -> String {
    let ask = ask.map(|ask| {
        let mut value = serde_json::to_value(ask).unwrap_or(Value::Null);
        strip_nonsemantic(&mut value);
        value
    });
    let mut semantic = semantic.clone();
    strip_nonsemantic(&mut semantic);
    let value = canonical(json!({
        "version": 1,
        "target": target,
        "semantic": semantic,
        "ask": ask,
    }));
    let bytes = serde_json::to_vec(&value).unwrap_or_default();
    format!("{:x}", Sha256::digest(bytes))
}

fn strip_nonsemantic(value: &mut Value) {
    match value {
        Value::Object(object) => {
            let forbidden = [
                "assetId",
                "assetIds",
                "takes",
                "takeSet",
                "pending",
                "createdAt",
                "updatedAt",
                "run",
                "runDismissed",
                "bounds",
                "layout",
                // Voice takes carry a reading's historical text/voice beside
                // the slot. The live dialogue and the normalized ask are the
                // semantic inputs; the take history is not.
                "voices",
            ];
            for key in forbidden {
                object.remove(key);
            }
            for child in object.values_mut() {
                strip_nonsemantic(child);
            }
        }
        Value::Array(items) => {
            for child in items {
                strip_nonsemantic(child);
            }
        }
        _ => {}
    }
}

fn canonical(value: Value) -> Value {
    match value {
        Value::Object(object) => {
            let sorted: BTreeMap<String, Value> = object
                .into_iter()
                .map(|(key, value)| (key, canonical(value)))
                .collect();
            Value::Object(sorted.into_iter().collect::<Map<String, Value>>())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonical).collect()),
        other => other,
    }
}

fn node_key(story_id: &str, target: &StorySlotTarget, part: u32) -> String {
    format!("{story_id}\u{1f}{}\u{1f}{part}", target_key(target))
}

fn target_chapter(target: &StorySlotTarget) -> Option<&str> {
    match target {
        StorySlotTarget::Element { .. } => None,
        StorySlotTarget::Keyframe { chapter_id, .. }
        | StorySlotTarget::ActVideo { chapter_id, .. }
        | StorySlotTarget::KeyframeVideo { chapter_id, .. }
        | StorySlotTarget::ActVoice { chapter_id, .. }
        | StorySlotTarget::LineVoice { chapter_id, .. }
        | StorySlotTarget::ActMusic { chapter_id, .. } => Some(chapter_id),
    }
}

fn target_in_scope(
    target: &StorySlotTarget,
    chapter_id: Option<&str>,
    element_ids: &HashSet<&str>,
) -> bool {
    match target {
        StorySlotTarget::Element { element_id, .. } => {
            chapter_id.is_none() || element_ids.contains(element_id.as_str())
        }
        _ => chapter_id.is_none() || target_chapter(target) == chapter_id,
    }
}

fn current_take(slot: &StorySlot) -> Option<&StoryTake> {
    // The story room's current take is the last one. Do not substitute a node's
    // primary result or a take selected by an older canvas snapshot.
    slot.takes.last()
}

fn current_asset(slot: &StorySlot) -> Option<AssetId> {
    current_take(slot).and_then(|take| take.asset_ids.first().cloned())
}

fn first_ask(
    snapshot: &ProjectionPlannerSnapshot,
    target: &StorySlotTarget,
) -> Option<ProjectionAsk> {
    snapshot.asks_for(target).into_iter().next().cloned()
}

fn element_semantic(element: &StoryElement, form: Option<&StoryElementVariant>) -> Value {
    match form {
        Some(form) => json!({
            "elementId": element.id,
            "kind": element.kind.as_str(),
            "name": form.name,
            "description": form.description,
            "variantId": form.id,
        }),
        None => json!({
            "elementId": element.id,
            "kind": element.kind.as_str(),
            "name": element.name,
            "description": element.description,
        }),
    }
}

fn keyframe_semantic(keyframe: &StoryKeyframe) -> Value {
    let mut value = serde_json::to_value(keyframe).unwrap_or(Value::Null);
    strip_nonsemantic(&mut value);
    value
}

fn act_semantic(act: &StoryAct) -> Value {
    let mut value = serde_json::to_value(act).unwrap_or(Value::Null);
    strip_nonsemantic(&mut value);
    value
}

#[allow(clippy::too_many_arguments)]
fn push_element(
    desired: &mut Vec<Desired>,
    snapshot: &ProjectionPlannerSnapshot,
    element: &StoryElement,
    form: Option<&StoryElementVariant>,
    view: StoryElementView,
    slot: &StorySlot,
    name: &str,
    row: usize,
    column: usize,
) {
    let variant_id = form.map(|form| form.id.clone());
    let target = StorySlotTarget::Element {
        element_id: element.id.clone(),
        view,
        variant_id,
    };
    let suffix = match view {
        StoryElementView::Main => "main",
        StoryElementView::Turnaround => "turn-around",
    };
    desired.push(Desired::new(
        target.clone(),
        NodeKind::Image,
        format!("{name} · {suffix}"),
        element_semantic(element, form),
        current_asset(slot),
        first_ask(snapshot, &target),
        None,
        None,
        row,
        column,
    ));
}

#[allow(clippy::too_many_arguments)]
fn push_keyframe(
    desired: &mut Vec<Desired>,
    snapshot: &ProjectionPlannerSnapshot,
    chapter: &StoryChapter,
    act: &StoryAct,
    keyframe: &StoryKeyframe,
    video: bool,
    row: usize,
) {
    let target = if video {
        StorySlotTarget::KeyframeVideo {
            chapter_id: chapter.id.clone(),
            act_id: act.id.clone(),
            keyframe_id: keyframe.id.clone(),
        }
    } else {
        StorySlotTarget::Keyframe {
            chapter_id: chapter.id.clone(),
            act_id: act.id.clone(),
            keyframe_id: keyframe.id.clone(),
        }
    };
    desired.push(Desired::new(
        target.clone(),
        if video {
            NodeKind::Video
        } else {
            NodeKind::Image
        },
        format!(
            "{} · {}",
            keyframe.title,
            if video { "clip" } else { "frame" }
        ),
        keyframe_semantic(keyframe),
        current_asset(if video {
            &keyframe.video
        } else {
            &keyframe.art
        }),
        first_ask(snapshot, &target),
        None,
        None,
        row,
        if video { 5 } else { 4 },
    ));
}

fn take_set_id(
    target: &StorySlotTarget,
    take: Option<&StoryTake>,
    asks: &[ProjectionAsk],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(target_key(target).as_bytes());
    if let Some(take) = take.filter(|take| take.asset_ids.len() > 1) {
        hasher.update(take.created_at.as_bytes());
        for asset in &take.asset_ids {
            hasher.update([0]);
            hasher.update(asset.as_bytes());
        }
    } else {
        for ask in asks {
            hasher.update([0]);
            hasher.update(ask.id.as_bytes());
        }
    }
    format!("take-{:x}", hasher.finalize())
}

#[allow(clippy::too_many_arguments)]
fn enumerate_act(
    desired: &mut Vec<Desired>,
    warnings: &mut Vec<String>,
    snapshot: &ProjectionPlannerSnapshot,
    chapter: &StoryChapter,
    act: &StoryAct,
    next_row: &mut usize,
) {
    if act.transition.is_some() {
        warnings.push(format!(
            "transition act \"{}\" was not projected; transition cards arrive with C15",
            act.title
        ));
        return;
    }

    for keyframe in &act.keyframes {
        let row = *next_row;
        *next_row += 1;
        if !keyframe.art_not_needed {
            push_keyframe(desired, snapshot, chapter, act, keyframe, false, row);
        }
        push_keyframe(desired, snapshot, chapter, act, keyframe, true, row);
    }

    let act_row = *next_row;
    *next_row += 1;
    let video_target = StorySlotTarget::ActVideo {
        chapter_id: chapter.id.clone(),
        act_id: act.id.clone(),
    };
    let video_asks = snapshot
        .asks_for(&video_target)
        .into_iter()
        .cloned()
        .collect::<Vec<_>>();
    let take = current_take(&act.video);
    let assets = take.map(|take| take.asset_ids.clone()).unwrap_or_default();
    // A current multi-file take is indivisible: its expectedParts is exactly
    // its asset count. With no multi-file take, the planner may introduce the
    // number of cards needed by the next generation.
    let parts = if assets.len() > 1 {
        assets.len()
    } else {
        assets.len().max(video_asks.len()).max(1)
    };
    if assets.len() > 1 && video_asks.len() > assets.len() {
        warnings.push(format!(
            "{} has {} current clip files; {} newly planned pieces beyond the current take were not projected",
            act.title,
            assets.len(),
            video_asks.len() - assets.len()
        ));
    }
    let set = (parts > 1).then(|| StoryTakeSet {
        id: take_set_id(&video_target, take, &video_asks),
        expected_parts: parts as u32,
        part: 0,
    });
    for part in 0..parts {
        let take_set = set.as_ref().map(|set| StoryTakeSet {
            part: part as u32,
            ..set.clone()
        });
        desired.push(Desired::new(
            video_target.clone(),
            NodeKind::Video,
            if parts > 1 {
                format!("{} · clip · part {}", act.title, part + 1)
            } else {
                format!("{} · clip", act.title)
            },
            act_semantic(act),
            assets.get(part).cloned(),
            video_asks.get(part).cloned(),
            take_set,
            None,
            act_row,
            5 + part,
        ));
    }

    let mut spoken = 0_usize;
    let mut current_line_voice = false;
    let mut sound_column = 8_usize.max(5 + parts);
    for keyframe in &act.keyframes {
        for line in &keyframe.dialogue {
            if line.text.trim().is_empty() {
                continue;
            }
            spoken += 1;
            let Some(line_id) = line.id.clone() else {
                warnings.push(format!(
                    "line \"{}\" has no stable id and was not projected",
                    line.text.trim()
                ));
                continue;
            };
            let voice = keyframe
                .voices
                .as_ref()
                .and_then(|voices| voices.iter().find(|voice| voice.line_id == line_id));
            let asset = voice.and_then(|voice| current_asset(&voice.slot));
            current_line_voice |= asset.is_some();
            let target = StorySlotTarget::LineVoice {
                chapter_id: chapter.id.clone(),
                act_id: act.id.clone(),
                keyframe_id: keyframe.id.clone(),
                line_id,
            };
            let speaker = line.speaker.trim();
            desired.push(Desired::new(
                target.clone(),
                NodeKind::Audio,
                format!(
                    "{} · Line {spoken}{}",
                    act.title,
                    if speaker.is_empty() {
                        String::new()
                    } else {
                        format!(" · {speaker}")
                    }
                ),
                serde_json::to_value(line).unwrap_or(Value::Null),
                asset,
                first_ask(snapshot, &target),
                None,
                Some("voice"),
                act_row,
                sound_column,
            ));
            sound_column += 1;
        }
    }

    let voice_target = StorySlotTarget::ActVoice {
        chapter_id: chapter.id.clone(),
        act_id: act.id.clone(),
    };
    // Keep the legacy whole-act reading only when no current per-line reading
    // supersedes it, matching the story room and assembly rule.
    if !current_line_voice && (spoken > 0 || act.voice.as_ref().and_then(current_asset).is_some()) {
        desired.push(Desired::new(
            voice_target.clone(),
            NodeKind::Audio,
            format!("{} · voice-over", act.title),
            act_semantic(act),
            act.voice.as_ref().and_then(current_asset),
            first_ask(snapshot, &voice_target),
            None,
            Some("voice"),
            act_row,
            sound_column,
        ));
        sound_column += 1;
    }

    let music_target = StorySlotTarget::ActMusic {
        chapter_id: chapter.id.clone(),
        act_id: act.id.clone(),
    };
    let music_asset = act.music.as_ref().and_then(current_asset);
    let music_ask = first_ask(snapshot, &music_target);
    if music_asset.is_some()
        || music_ask.is_some()
        || !act.sound.music.trim().is_empty()
        || !act.sound.sfx.trim().is_empty()
        || act
            .sound
            .ambience
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    {
        desired.push(Desired::new(
            music_target,
            NodeKind::Audio,
            format!("{} · score", act.title),
            json!({"actId": act.id, "sound": act.sound}),
            music_asset,
            music_ask,
            None,
            Some("music"),
            act_row,
            sound_column,
        ));
    }
}

fn enumerate(
    story: &StoryDocument,
    snapshot: &ProjectionPlannerSnapshot,
) -> (Vec<Desired>, Vec<String>) {
    let selected: HashSet<&str> = snapshot.element_ids.iter().map(String::as_str).collect();
    let mut desired = Vec::new();
    let mut warnings = snapshot.warnings.clone();
    let mut row = 0_usize;
    for element in story
        .elements
        .iter()
        .filter(|element| selected.contains(element.id.as_str()))
    {
        let forms =
            std::iter::once(None).chain(element.variants.as_ref().into_iter().flatten().map(Some));
        for form in forms {
            let form_row = row;
            row += 1;
            let (name, main, turnaround) = match form {
                Some(form) => (&form.name, &form.main, form.turnaround.as_ref()),
                None => (&element.name, &element.main, element.turnaround.as_ref()),
            };
            push_element(
                &mut desired,
                snapshot,
                element,
                form,
                StoryElementView::Main,
                main,
                name,
                form_row,
                2,
            );
            if element.kind == StoryElementKind::Character {
                if let Some(turnaround) = turnaround {
                    push_element(
                        &mut desired,
                        snapshot,
                        element,
                        form,
                        StoryElementView::Turnaround,
                        turnaround,
                        name,
                        form_row,
                        3,
                    );
                }
            }
        }
    }
    if !desired.is_empty() {
        row += 1;
    }
    for chapter in story.chapters.iter().filter(|chapter| {
        snapshot
            .chapter_id
            .as_deref()
            .is_none_or(|id| chapter.id == id)
    }) {
        for act in &chapter.acts {
            enumerate_act(
                &mut desired,
                &mut warnings,
                snapshot,
                chapter,
                act,
                &mut row,
            );
        }
    }
    (desired, warnings)
}

fn expected_category(kind: NodeKind) -> &'static str {
    match kind {
        NodeKind::Image => "image",
        NodeKind::Video => "video",
        NodeKind::Audio => "audio",
        _ => "other",
    }
}

fn category_matches(category: &str, kind: NodeKind) -> bool {
    match kind {
        NodeKind::Image => category == "images",
        NodeKind::Video => category == "videos",
        NodeKind::Audio => matches!(category, "voice" | "music"),
        _ => false,
    }
}

fn mime_matches(mime: &str, kind: NodeKind) -> bool {
    let expected = expected_category(kind);
    mime.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .starts_with(&format!("{expected}/"))
}

fn resource_error(moka: &MokaFile, asset_id: &str, kind: NodeKind) -> Option<String> {
    let Some(entry) = moka.resources.find(asset_id) else {
        return Some(format!("asset {asset_id} is missing from the project"));
    };
    let category = moka.resources.category_of(asset_id).unwrap_or_default();
    if !category_matches(category, kind) {
        return Some(format!(
            "asset {asset_id} is filed under {category}, not a {} resource",
            expected_category(kind)
        ));
    }
    for mime in [
        entry.mime.as_deref(),
        entry.probe.as_ref().map(|probe| probe.mime.as_str()),
    ]
    .into_iter()
    .flatten()
    {
        if !mime_matches(mime, kind) {
            return Some(format!(
                "asset {asset_id} has MIME {mime}, incompatible with {}",
                expected_category(kind)
            ));
        }
    }
    None
}

fn valid_resource(moka: &MokaFile, asset_id: &str, kind: NodeKind) -> Option<ResourceEntry> {
    if resource_error(moka, asset_id, kind).is_some() {
        return None;
    }
    moka.resources.find(asset_id).cloned()
}

fn material_height(
    layout: &ProjectionLayout,
    entry: Option<&ResourceEntry>,
    kind: NodeKind,
) -> f64 {
    if kind == NodeKind::Audio {
        return layout.card_height;
    }
    let Some(probe) = entry.and_then(|entry| entry.probe.as_ref()) else {
        return layout.card_height;
    };
    let (Some(width), Some(height)) = (probe.width, probe.height) else {
        return layout.card_height;
    };
    if width <= 0 || height <= 0 {
        return layout.card_height;
    }
    ((layout.card_width * height as f64) / width as f64)
        .round()
        .clamp(MIN_CARD_HEIGHT, layout.card_max_height)
}

fn generation_equal_ignoring_time(one: &GenerationSpec, other: &GenerationSpec) -> bool {
    let mut one = one.clone();
    let mut other = other.clone();
    one.updated_at.clear();
    other.updated_at.clear();
    one == other
}

fn mention_token(node_id: &str) -> String {
    format!("@[node:{node_id}]")
}

fn spec_for(
    ask: Option<&ProjectionAsk>,
    now: &str,
    named: &HashMap<AssetId, String>,
    holders: &HashMap<AssetId, NodeId>,
) -> Option<GenerationSpec> {
    let ask = ask?;
    let mut prompt = ask.prompt.clone();
    let mut mentions: Vec<(String, NodeId)> = Vec::new();
    for input in &ask.inputs {
        let (Some(name), Some(holder)) = (named.get(&input.asset_id), holders.get(&input.asset_id))
        else {
            continue;
        };
        if !mentions.iter().any(|(held, _)| held == name) {
            mentions.push((name.clone(), holder.clone()));
        }
    }
    mentions.sort_by(|one, other| other.0.len().cmp(&one.0.len()).then(one.0.cmp(&other.0)));
    for (name, holder) in mentions {
        prompt = prompt.replace(&name, &mention_token(&holder));
    }
    let mut params = ask.params.clone();
    if !params.is_object() {
        params = json!({});
    }
    if let Some(system) = &ask.system {
        params["instructions"] = json!(system);
    }
    Some(GenerationSpec {
        capability: ask.capability,
        mode: GenerationMode::Generate,
        model: ask.model.clone().unwrap_or_default(),
        input_mode: if prompt == ask.prompt {
            GenerationInputMode::Upstream
        } else {
            GenerationInputMode::Mentions
        },
        prompt,
        params: Some(params),
        reference_node_ids: Some(Vec::new()),
        updated_at: now.to_string(),
    })
}

fn role_kind(role: &str) -> Option<NodeKind> {
    match role {
        "reference" | "firstFrame" | "lastFrame" | "mask" => Some(NodeKind::Image),
        "referenceAudio" | "controlAudio" => Some(NodeKind::Audio),
        "controlVideo" => Some(NodeKind::Video),
        _ => None,
    }
}

fn input_kind(role: &str, target: NodeKind) -> Option<NodeKind> {
    // The job protocol historically spells a speech cloning recording
    // `reference`; its modality, not that generic word, makes it audio.
    if target == NodeKind::Audio && matches!(role, "reference" | "referenceAudio" | "controlAudio")
    {
        Some(NodeKind::Audio)
    } else {
        role_kind(role)
    }
}

fn port_for(role: &str, kind: NodeKind) -> Option<&'static str> {
    match (kind, role) {
        (NodeKind::Image, "reference") => Some("images"),
        (NodeKind::Image, "mask") => Some("mask"),
        (NodeKind::Video, "reference") => Some("images"),
        (NodeKind::Video, "firstFrame") => Some("firstFrame"),
        (NodeKind::Video, "lastFrame") => Some("lastFrame"),
        (NodeKind::Video, "referenceAudio" | "controlAudio") => Some("audios"),
        (NodeKind::Video, "controlVideo") => Some("videos"),
        (NodeKind::Audio, "reference" | "referenceAudio" | "controlAudio") => Some("audio"),
        _ => None,
    }
}

fn edge_key(edge: &WorkflowEdge) -> (String, String, String, String) {
    (
        edge.source.node_id.clone(),
        edge.source.port_id.clone(),
        edge.target.node_id.clone(),
        edge.target.port_id.clone(),
    )
}

fn edge_key_parts(source: &str, target: &str, port: &str) -> (String, String, String, String) {
    (
        source.to_string(),
        "out".to_string(),
        target.to_string(),
        port.to_string(),
    )
}

fn mark_draft(
    canvas: &CanvasDocument,
    index: usize,
    reason: String,
    drafted: &mut HashMap<NodeId, String>,
    order: &mut Vec<(usize, ProjectionDraft)>,
    warnings: &mut Vec<String>,
) {
    let node = &canvas.nodes[index];
    if drafted.contains_key(&node.id) {
        return;
    }
    warnings.push(format!(
        "production card \"{}\" becomes draft: {reason}",
        node.title
    ));
    drafted.insert(node.id.clone(), reason.clone());
    order.push((
        index,
        ProjectionDraft {
            id: node.id.clone(),
            reason,
        },
    ));
}

/// Plan with an explicit clock and ID mint. The closure is called only for new
/// node and edge IDs; an idempotent sync calls it zero times.
pub fn plan(
    moka: &MokaFile,
    request: &ProjectionRequest,
    snapshot: &ProjectionPlannerSnapshot,
    now: &IsoTimestamp,
    mint: &mut dyn FnMut() -> String,
) -> Result<ProjectionPlan, ProjectionError> {
    request.layout.validate()?;
    let story = moka
        .stories
        .iter()
        .flatten()
        .find(|story| story.id == request.story_id)
        .ok_or_else(|| {
            ProjectionError::new(
                "STORY_NOT_FOUND",
                format!("story {} does not exist", request.story_id),
            )
        })?;
    if snapshot.story_id != request.story_id || snapshot.chapter_id != request.chapter_id {
        return Err(ProjectionError::new(
            "PLANNER_SNAPSHOT_MISMATCH",
            "planner snapshot must name the same story and chapter scope as the projection",
        ));
    }
    if let Some(chapter_id) = request.chapter_id.as_deref() {
        if !story
            .chapters
            .iter()
            .any(|chapter| chapter.id == chapter_id)
        {
            return Err(ProjectionError::new(
                "CHAPTER_NOT_FOUND",
                format!("chapter {chapter_id} does not exist"),
            ));
        }
    }

    let canvas = match request.canvas_id.as_deref() {
        Some(id) => {
            let canvas = moka.canvas(id).ok_or_else(|| {
                ProjectionError::new("CANVAS_NOT_FOUND", format!("canvas {id} does not exist"))
            })?;
            if canvas.story_id.as_deref() != Some(request.story_id.as_str()) {
                return Err(ProjectionError::new(
                    "CANVAS_STORY_MISMATCH",
                    "a production projection requires the canvas to name the same story",
                ));
            }
            Some(canvas)
        }
        None => {
            let linked = moka
                .canvas
                .iter()
                .filter(|canvas| canvas.story_id.as_deref() == Some(request.story_id.as_str()))
                .collect::<Vec<_>>();
            match linked.as_slice() {
                [] => None,
                [canvas] => Some(*canvas),
                _ => {
                    return Err(ProjectionError::new(
                        "CANVAS_REQUIRED",
                        "more than one production canvas names this story; pass canvasId",
                    ));
                }
            }
        }
    };

    let (mut desired, mut warnings) = enumerate(story, snapshot);
    let empty = CanvasDocument::empty(String::new(), String::new());
    let canvas = canvas.unwrap_or(&empty);
    let element_scope: HashSet<&str> = snapshot.element_ids.iter().map(String::as_str).collect();

    let mut candidates: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (index, node) in canvas.nodes.iter().enumerate() {
        let Some(link) = node.story.as_ref().filter(|link| {
            link.story_id == request.story_id && link.mode == StoryLinkMode::Production
        }) else {
            continue;
        };
        if !target_in_scope(&link.target, request.chapter_id.as_deref(), &element_scope) {
            continue;
        }
        let part = link.take_set.as_ref().map_or(0, |set| set.part);
        candidates
            .entry(node_key(&request.story_id, &link.target, part))
            .or_default()
            .push(index);
    }
    for indexes in candidates.values_mut() {
        indexes.sort_by(|one, other| {
            canvas.nodes[*one]
                .created_at
                .cmp(&canvas.nodes[*other].created_at)
                .then(one.cmp(other))
        });
    }

    let mut drafted: HashMap<NodeId, String> = HashMap::new();
    let mut draft_order = Vec::new();
    let mut used_ids: HashSet<String> = canvas.nodes.iter().map(|node| node.id.clone()).collect();

    let desired_keys: HashSet<String> = desired
        .iter()
        .map(|item| item.key(&request.story_id))
        .collect();
    for item in &mut desired {
        let key = item.key(&request.story_id);
        let indexes = candidates.get(&key).cloned().unwrap_or_default();
        let winner = indexes.iter().copied().find(|index| {
            canvas.nodes[*index].kind == item.kind
                && !drafted.contains_key(&canvas.nodes[*index].id)
        });
        for index in indexes {
            let node = &canvas.nodes[index];
            if Some(index) == winner {
                continue;
            }
            let reason = if node.kind != item.kind {
                "target media kind changed".to_string()
            } else if let Some(winner) = winner {
                format!(
                    "duplicate production; {} is the earliest card",
                    canvas.nodes[winner].id
                )
            } else {
                "target media kind changed".to_string()
            };
            mark_draft(
                canvas,
                index,
                reason,
                &mut drafted,
                &mut draft_order,
                &mut warnings,
            );
        }
        if let Some(index) = winner {
            item.node_id = Some(canvas.nodes[index].id.clone());
            item.existing = Some(index);
        } else {
            let id = mint();
            if id.trim().is_empty() || !used_ids.insert(id.clone()) {
                return Err(ProjectionError::new(
                    "ID_CONFLICT",
                    format!("injected node id {id:?} is empty or already used"),
                ));
            }
            item.node_id = Some(id);
        }
    }

    let assigned_existing: HashSet<usize> =
        desired.iter().filter_map(|item| item.existing).collect();
    let assigned_existing_ids: HashSet<NodeId> = assigned_existing
        .iter()
        .map(|index| canvas.nodes[*index].id.clone())
        .collect();
    let desired_target_keys: HashSet<String> = desired
        .iter()
        .map(|item| target_key(&item.target))
        .collect();
    for (key, indexes) in &candidates {
        for index in indexes {
            let node = &canvas.nodes[*index];
            if drafted.contains_key(&node.id) || assigned_existing.contains(index) {
                continue;
            }
            let reason = if desired_keys.contains(key) {
                "duplicate production".to_string()
            } else {
                let target_exists = desired_target_keys.contains(&target_key(
                    &node.story.as_ref().expect("candidate has a link").target,
                ));
                if target_exists {
                    "take part is no longer in the current projection".to_string()
                } else {
                    "story target no longer exists in this scope".to_string()
                }
            };
            mark_draft(
                canvas,
                *index,
                reason,
                &mut drafted,
                &mut draft_order,
                &mut warnings,
            );
        }
    }

    // Validate each current asset once, and make holders before prompt mention
    // rewriting so a new card can mention another new card in the same batch.
    let mut validated: HashMap<(AssetId, String), Option<ResourceEntry>> = HashMap::new();
    for item in &desired {
        let Some(asset_id) = &item.asset_id else {
            continue;
        };
        let key = (asset_id.clone(), expected_category(item.kind).to_string());
        if validated.contains_key(&key) {
            continue;
        }
        if let Some(message) = resource_error(moka, asset_id, item.kind) {
            warnings.push(format!(
                "{}: {message}; current asset was left empty",
                item.title
            ));
            validated.insert(key, None);
        } else {
            validated.insert(key, moka.resources.find(asset_id).cloned());
        }
    }
    let valid_asset = |item: &Desired| -> Option<ResourceEntry> {
        let id = item.asset_id.as_ref()?;
        validated
            .get(&(id.clone(), expected_category(item.kind).to_string()))
            .cloned()
            .flatten()
    };
    let mut holders: HashMap<AssetId, NodeId> = HashMap::new();
    for item in &desired {
        if valid_asset(item).is_some() {
            if let (Some(asset), Some(id)) = (&item.asset_id, &item.node_id) {
                holders.entry(asset.clone()).or_insert_with(|| id.clone());
            }
        }
    }
    for node in &canvas.nodes {
        if assigned_existing_ids.contains(&node.id) {
            continue;
        }
        let Some(asset) = &node.data.asset_id else {
            continue;
        };
        if valid_resource(moka, asset, node.kind).is_some() {
            holders
                .entry(asset.clone())
                .or_insert_with(|| node.id.clone());
        }
    }

    let mut named: HashMap<AssetId, String> = HashMap::new();
    for element in &story.elements {
        let forms =
            std::iter::once(None).chain(element.variants.as_ref().into_iter().flatten().map(Some));
        for form in forms {
            let (name, main, turnaround) = match form {
                Some(form) => (&form.name, &form.main, form.turnaround.as_ref()),
                None => (&element.name, &element.main, element.turnaround.as_ref()),
            };
            for asset in [current_asset(main), turnaround.and_then(current_asset)]
                .into_iter()
                .flatten()
            {
                named.entry(asset).or_insert_with(|| name.clone());
            }
        }
    }

    let mut row_heights: BTreeMap<usize, f64> = BTreeMap::new();
    for item in &desired {
        let entry = valid_asset(item);
        let height = material_height(&request.layout, entry.as_ref(), item.kind);
        row_heights
            .entry(item.row)
            .and_modify(|held| *held = held.max(height))
            .or_insert(height);
    }
    let last_row = row_heights.keys().next_back().copied().unwrap_or(0);
    let mut row_tops = BTreeMap::new();
    let start_y = request.layout.origin_y
        + if canvas.nodes.is_empty() {
            0.0
        } else {
            canvas
                .nodes
                .iter()
                .map(|node| node.bounds.y + node.bounds.height)
                .fold(f64::NEG_INFINITY, f64::max)
                + request.layout.row_gap
        };
    let mut y = start_y;
    for row in 0..=last_row {
        row_tops.insert(row, y);
        y += row_heights
            .get(&row)
            .copied()
            .unwrap_or(request.layout.card_height)
            + request.layout.row_gap;
    }

    let mut create_nodes = Vec::new();
    let mut update_nodes = Vec::new();
    let mut next_z = canvas
        .nodes
        .iter()
        .map(|node| node.z_index)
        .max()
        .unwrap_or(-1)
        + 1;
    for item in &desired {
        let id = item
            .node_id
            .clone()
            .expect("every desired item was assigned");
        let entry = valid_asset(item);
        let asset_id = entry
            .as_ref()
            .map(|_| item.asset_id.clone().expect("valid entry has an id"));
        let generation = spec_for(item.ask.as_ref(), now, &named, &holders);
        let link = item.link(&request.story_id);
        if let Some(index) = item.existing {
            let node = &canvas.nodes[index];
            let mut patch = ProjectionPatch::default();
            if node.data.asset_id != asset_id {
                patch.asset_id = Some(asset_id);
            }
            if item.kind == NodeKind::Audio && node.data.audio_category != item.audio_category {
                patch.audio_category = Some(item.audio_category.clone());
            }
            match (&node.data.generation, &generation) {
                (Some(old), Some(new)) if generation_equal_ignoring_time(old, new) => {}
                _ if node.data.generation != generation => {
                    patch.generation = Some(generation.clone())
                }
                _ => {}
            }
            if node.story.as_ref() != Some(&link) {
                patch.story = Some(link);
            }
            if patch != ProjectionPatch::default() {
                update_nodes.push(ProjectionNodeUpdate { id, patch });
            }
            continue;
        }
        let height = material_height(&request.layout, entry.as_ref(), item.kind);
        let data = NodeData {
            asset_id,
            audio_category: item.audio_category.clone(),
            generation,
            ..NodeData::default()
        };
        create_nodes.push(WorkflowNode {
            id,
            kind: item.kind,
            title: item.title.clone(),
            bounds: Rect {
                x: request.layout.origin_x + item.column as f64 * request.layout.column_pitch,
                y: row_tops.get(&item.row).copied().unwrap_or(start_y),
                width: request.layout.card_width,
                height,
            },
            z_index: next_z,
            ports: derive_ports(item.kind),
            data,
            story: Some(link),
            run: None,
            run_dismissed: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        });
        next_z += 1;
    }

    // Apply the node diff to a scratch canvas for authoritative port, cardinality,
    // duplicate, and cycle checks. This is still pure; it is not the apply API.
    let mut working = canvas.clone();
    for node in &create_nodes {
        working.nodes.push(node.clone());
    }
    for update in &update_nodes {
        let node = working.node_mut(&update.id);
        if let Some(node) = node {
            if let Some(value) = &update.patch.asset_id {
                node.data.asset_id = value.clone();
            }
            if let Some(value) = &update.patch.audio_category {
                node.data.audio_category = value.clone();
            }
            if let Some(value) = &update.patch.generation {
                node.data.generation = value.clone();
            }
            if let Some(value) = &update.patch.story {
                node.story = Some(value.clone());
            }
        }
    }

    let mut wanted_edges = Vec::new();
    let mut wanted_keys = HashSet::new();
    for item in &desired {
        let Some(ask) = &item.ask else { continue };
        let target_id = item.node_id.clone().expect("assigned above");
        for input in &ask.inputs {
            let Some(port) = port_for(&input.role, item.kind) else {
                warnings.push(format!(
                    "{} has unsupported input role {} for {:?}; no edge was created",
                    item.title, input.role, item.kind
                ));
                continue;
            };
            let Some(kind) = input_kind(&input.role, item.kind) else {
                continue;
            };
            if let Some(message) = resource_error(moka, &input.asset_id, kind) {
                warnings.push(format!(
                    "{} input: {message}; no edge was created",
                    item.title
                ));
                continue;
            }
            let Some(source) = holders.get(&input.asset_id) else {
                warnings.push(format!(
                    "{} input asset {} has no media card; no edge was created",
                    item.title, input.asset_id
                ));
                continue;
            };
            let key = edge_key_parts(source, &target_id, port);
            if wanted_keys.insert(key.clone()) {
                wanted_edges.push((key, input.asset_id.clone()));
            }
        }
    }

    let desired_node_ids: HashSet<&str> = desired
        .iter()
        .filter_map(|item| item.node_id.as_deref())
        .collect();
    let mut delete_edges = Vec::new();
    for edge in &working.edges {
        if edge.id.starts_with(PROJECTION_EDGE_PREFIX)
            && desired_node_ids.contains(edge.target.node_id.as_str())
            && !wanted_keys.contains(&edge_key(edge))
        {
            delete_edges.push(edge.id.clone());
        }
    }
    if !delete_edges.is_empty() {
        let deleting: HashSet<&str> = delete_edges.iter().map(String::as_str).collect();
        working
            .edges
            .retain(|edge| !deleting.contains(edge.id.as_str()));
    }

    let mut create_edges = Vec::new();
    for ((source, source_port, target, target_port), asset_id) in wanted_edges {
        if working.edges.iter().any(|edge| {
            edge.source.node_id == source
                && edge.source.port_id == source_port
                && edge.target.node_id == target
                && edge.target.port_id == target_port
        }) {
            continue;
        }
        let source_endpoint = EdgeEndpoint {
            node_id: source,
            port_id: source_port,
        };
        let target_endpoint = EdgeEndpoint {
            node_id: target,
            port_id: target_port,
        };
        if let Err(rejection) =
            validate_edge_candidate(&working, &source_endpoint, &target_endpoint)
        {
            warnings.push(format!(
                "could not wire asset {asset_id} to {}: {} ({})",
                target_endpoint.node_id, rejection.message, rejection.code
            ));
            continue;
        }
        let id = format!("{PROJECTION_EDGE_PREFIX}{}", mint());
        if working.edges.iter().any(|edge| edge.id == id) {
            return Err(ProjectionError::new(
                "ID_CONFLICT",
                format!("injected edge id {id:?} is already used"),
            ));
        }
        let edge = WorkflowEdge {
            id,
            source: source_endpoint,
            target: target_endpoint,
            created_at: now.clone(),
        };
        working.edges.push(edge.clone());
        create_edges.push(edge);
    }

    draft_order.sort_by_key(|(index, _)| *index);
    Ok(ProjectionPlan {
        story_id: request.story_id.clone(),
        canvas_id: if canvas.id.is_empty() {
            request.canvas_id.clone()
        } else {
            Some(canvas.id.clone())
        },
        chapter_id: request.chapter_id.clone(),
        create_nodes,
        create_edges,
        update_nodes,
        mark_draft: draft_order.into_iter().map(|(_, draft)| draft).collect(),
        delete_edges,
        warnings,
    })
}

/// Production convenience wrapper. Deterministic callers should use [`plan`].
pub fn plan_live(
    moka: &MokaFile,
    request: &ProjectionRequest,
    snapshot: &ProjectionPlannerSnapshot,
) -> Result<ProjectionPlan, ProjectionError> {
    plan(moka, request, snapshot, &now_iso(), &mut || new_id())
}

/// Expand and execute one plan as a single document-command batch.
pub fn apply(
    moka: &MokaFile,
    canvas_id: &str,
    plan: &ProjectionPlan,
) -> Result<ProjectionApplied, ProjectionError> {
    if plan.canvas_id.as_deref().is_some_and(|id| id != canvas_id) {
        return Err(ProjectionError::new(
            "CANVAS_MISMATCH",
            "projection plan belongs to another canvas",
        ));
    }
    let canvas = moka.canvas(canvas_id).ok_or_else(|| {
        ProjectionError::new(
            "CANVAS_NOT_FOUND",
            format!("canvas {canvas_id} does not exist"),
        )
    })?;
    if canvas.story_id.as_deref() != Some(plan.story_id.as_str()) {
        return Err(ProjectionError::new(
            "CANVAS_STORY_MISMATCH",
            "projection can only be applied to a canvas naming the same story",
        ));
    }
    let mut commands = Vec::new();
    if !plan.delete_edges.is_empty() {
        commands.push(DocumentCommand::RemoveEdges {
            canvas_id: canvas_id.to_string(),
            edge_ids: plan.delete_edges.clone(),
        });
    }
    commands.extend(
        plan.create_nodes
            .iter()
            .cloned()
            .map(|node| DocumentCommand::AddNode {
                canvas_id: canvas_id.to_string(),
                node,
            }),
    );
    commands.extend(plan.update_nodes.iter().cloned().map(|update| {
        DocumentCommand::ProjectionPatch {
            canvas_id: canvas_id.to_string(),
            node_id: update.id,
            patch: update.patch,
        }
    }));
    for draft in &plan.mark_draft {
        let node = canvas.node(&draft.id).ok_or_else(|| {
            ProjectionError::new(
                "NODE_NOT_FOUND",
                format!("node {} does not exist", draft.id),
            )
        })?;
        let mut link = node.story.clone().ok_or_else(|| {
            ProjectionError::new(
                "STORY_LINK_INVALID",
                format!("node {} has no story link", draft.id),
            )
        })?;
        link.mode = StoryLinkMode::Draft;
        commands.push(DocumentCommand::ProjectionPatch {
            canvas_id: canvas_id.to_string(),
            node_id: draft.id.clone(),
            patch: ProjectionPatch {
                story: Some(link),
                ..ProjectionPatch::default()
            },
        });
    }
    commands.extend(
        plan.create_edges
            .iter()
            .cloned()
            .map(|edge| DocumentCommand::AddEdge {
                canvas_id: canvas_id.to_string(),
                edge,
            }),
    );
    let (next, inverse) = apply_commands(moka, &commands)?;
    Ok(ProjectionApplied {
        next,
        inverse,
        commands,
    })
}

// Canvas's public read API deliberately exposes only lookup. Projection uses
// this tiny local extension rather than a second mutable document pathway.
trait CanvasNodeMut {
    fn node_mut(&mut self, node_id: &str) -> Option<&mut WorkflowNode>;
}

impl CanvasNodeMut for CanvasDocument {
    fn node_mut(&mut self, node_id: &str) -> Option<&mut WorkflowNode> {
        self.nodes.iter_mut().find(|node| node.id == node_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::commands::make_node;
    use crate::domain::story::StoryVoiceTake;
    use crate::domain::{AssetGenerationInput, Capability, RunStamp};

    const NOW: &str = "2026-02-03T04:05:06Z";

    fn fixture() -> MokaFile {
        serde_json::from_str(include_str!("../../../fixtures/canvas-story.moka.json"))
            .expect("the shared canvas-story fixture decodes")
    }

    fn clean_fixture() -> MokaFile {
        let mut moka = fixture();
        let canvas = &mut moka.canvas[0];
        canvas.nodes.clear();
        canvas.edges.clear();
        canvas.groups.clear();
        canvas.story_id = Some("story-1".to_string());
        moka
    }

    fn mint() -> impl FnMut() -> String {
        let mut at = 0_usize;
        move || {
            at += 1;
            format!("minted-{at}")
        }
    }

    fn snapshot(moka: &MokaFile) -> ProjectionPlannerSnapshot {
        ProjectionPlannerSnapshot::new("story-1", None, Vec::new()).with_element_ids(
            moka.stories.as_ref().unwrap()[0]
                .elements
                .iter()
                .map(|element| element.id.clone())
                .collect(),
        )
    }

    fn request(moka: &MokaFile) -> ProjectionRequest {
        ProjectionRequest::new("story-1").canvas(moka.canvas[0].id.clone())
    }

    fn slot(asset_ids: &[&str]) -> StorySlot {
        serde_json::from_value(json!({
            "takes": [{"assetIds": asset_ids, "createdAt": "2026-01-01T00:00:00Z"}]
        }))
        .unwrap()
    }

    fn audio_resource(id: &str) -> ResourceEntry {
        serde_json::from_value(json!({
            "id": id,
            "name": format!("{id}.mp3"),
            "path": format!("assets/voice/{id}.mp3"),
            "mime": "audio/mpeg",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        }))
        .unwrap()
    }

    fn ask(
        target: StorySlotTarget,
        capability: Capability,
        inputs: Vec<(&str, &str)>,
    ) -> ProjectionAsk {
        ProjectionAsk {
            id: target_key(&target),
            target,
            capability,
            model: Some("model-from-planner".to_string()),
            prompt: "The planned ask".to_string(),
            system: None,
            inputs: inputs
                .into_iter()
                .map(|(role, asset_id)| AssetGenerationInput {
                    role: role.to_string(),
                    asset_id: asset_id.to_string(),
                    frame: None,
                    window: None,
                })
                .collect(),
            params: json!({"size": "1536x1024"}),
            name: None,
        }
    }

    fn linked_node(
        id: &str,
        kind: NodeKind,
        target: StorySlotTarget,
        created_at: &str,
    ) -> WorkflowNode {
        let mut node = make_node(kind, id.to_string(), 0.0, 0.0);
        node.id = id.to_string();
        node.created_at = created_at.to_string();
        node.updated_at = created_at.to_string();
        node.story = Some(StoryNodeLink {
            story_id: "story-1".to_string(),
            target,
            mode: StoryLinkMode::Production,
            take_set: None,
            projected_digest: Some("old".to_string()),
        });
        node
    }

    fn hero_target() -> StorySlotTarget {
        StorySlotTarget::Element {
            element_id: "element-hero".to_string(),
            view: StoryElementView::Main,
            variant_id: None,
        }
    }

    fn created_targets(plan: &ProjectionPlan) -> HashSet<String> {
        plan.create_nodes
            .iter()
            .map(|node| target_key(&node.story.as_ref().unwrap().target))
            .collect()
    }

    #[test]
    fn golden_fixture_is_idempotent_and_reuses_linked_node_ids() {
        let moka = fixture();
        let canvas_id = moka.canvas[0].id.clone();
        let old_hero = moka.canvas[0]
            .nodes
            .iter()
            .find(|node| {
                node.story.as_ref().is_some_and(|link| {
                    link.mode == StoryLinkMode::Production && link.target == hero_target()
                })
            })
            .unwrap()
            .id
            .clone();
        let old_video = moka.canvas[0]
            .nodes
            .iter()
            .find(|node| {
                node.story.as_ref().is_some_and(|link| {
                    link.mode == StoryLinkMode::Production
                        && matches!(link.target, StorySlotTarget::ActVideo { .. })
                })
            })
            .unwrap()
            .id
            .clone();
        let snapshot = snapshot(&moka);
        let first = plan(
            &moka,
            &request(&moka),
            &snapshot,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert!(!first.create_nodes.iter().any(|node| node.id == old_hero));
        assert!(!first.create_nodes.iter().any(|node| node.id == old_video));
        assert!(first
            .update_nodes
            .iter()
            .any(|update| update.id == old_hero));
        assert!(first
            .update_nodes
            .iter()
            .any(|update| update.id == old_video));
        assert!(first.create_nodes.iter().any(|node| {
            node.story
                .as_ref()
                .unwrap()
                .take_set
                .as_ref()
                .is_some_and(|set| set.part == 1)
        }));

        let applied = apply(&moka, &canvas_id, &first).unwrap();
        let second = plan(
            &applied.next,
            &request(&applied.next),
            &snapshot,
            &"2030-01-01T00:00:00Z".to_string(),
            &mut || panic!("an idempotent sync must not mint ids"),
        )
        .unwrap();
        assert!(second.is_empty(), "{second:#?}");
    }

    #[test]
    fn shared_projection_plan_fixture_matches_the_rust_planner() {
        let moka = fixture();
        let first = plan(
            &moka,
            &request(&moka),
            &snapshot(&moka),
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures/story-projection-plan.json");
        if std::env::var_os("UPDATE_FIXTURES").is_some() {
            std::fs::write(
                &path,
                format!("{}\n", serde_json::to_string_pretty(&first).unwrap()),
            )
            .unwrap();
        }
        let expected: ProjectionPlan = serde_json::from_str(
            &std::fs::read_to_string(path).expect("shared projection plan fixture"),
        )
        .unwrap();
        assert_eq!(first, expected);
    }

    #[test]
    fn every_supported_target_and_element_variant_is_projected() {
        let mut moka = clean_fixture();
        let story = &mut moka.stories.as_mut().unwrap()[0];
        let hero = story
            .elements
            .iter_mut()
            .find(|element| element.id == "element-hero")
            .unwrap();
        hero.variants = Some(vec![StoryElementVariant {
            id: "young".to_string(),
            name: "Young Lin".to_string(),
            description: "A younger form".to_string(),
            main: slot(&["asset-hero-main"]),
            turnaround: Some(slot(&["asset-hero-sheet"])),
            image_model: None,
            ratio: None,
            references: None,
        }]);
        let targets = created_targets(
            &plan(
                &moka,
                &request(&moka),
                &snapshot(&moka),
                &NOW.to_string(),
                &mut mint(),
            )
            .unwrap(),
        );
        for expected in [
            "element:main:element-hero",
            "element:turnaround:element-hero",
            "element:main:element-hero:young",
            "element:turnaround:element-hero:young",
            "keyframe:chapter-first:act-1:frame-1",
            "keyframeVideo:chapter-first:act-1:frame-1",
            "actVideo:chapter-first:act-1",
            "lineVoice:chapter-first:act-1:frame-1:line-1",
            "actVoice:chapter-first:act-1",
            "actMusic:chapter-first:act-1",
        ] {
            assert!(
                targets.contains(expected),
                "missing {expected} in {targets:?}"
            );
        }
    }

    #[test]
    fn current_take_and_multi_file_take_set_are_preserved() {
        let mut moka = clean_fixture();
        let story = &mut moka.stories.as_mut().unwrap()[0];
        let hero = story
            .elements
            .iter_mut()
            .find(|element| element.id == "element-hero")
            .unwrap();
        hero.main = serde_json::from_value(json!({
            "takes": [
                {"assetIds": ["asset-hero-main"], "createdAt": "2026-01-01T00:00:00Z"},
                {"assetIds": ["asset-partner-main"], "createdAt": "2026-01-02T00:00:00Z"}
            ]
        }))
        .unwrap();
        let plan = plan(
            &moka,
            &request(&moka),
            &snapshot(&moka),
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let hero = plan
            .create_nodes
            .iter()
            .find(|node| node.story.as_ref().unwrap().target == hero_target())
            .unwrap();
        assert_eq!(hero.data.asset_id.as_deref(), Some("asset-partner-main"));

        let mut parts = plan
            .create_nodes
            .iter()
            .filter_map(|node| node.story.as_ref().unwrap().take_set.as_ref())
            .collect::<Vec<_>>();
        parts.sort_by_key(|set| set.part);
        assert_eq!(parts.len(), 2);
        assert_eq!(parts.iter().map(|set| set.part).collect::<Vec<_>>(), [0, 1]);
        assert!(parts.iter().all(|set| set.expected_parts == 2));
        assert!(parts.iter().all(|set| set.id == parts[0].id));
    }

    #[test]
    fn planner_pieces_create_a_complete_empty_take_set_without_overlapping_sound_cards() {
        let mut moka = clean_fixture();
        moka.stories.as_mut().unwrap()[0].chapters[0].acts[0].video = StorySlot::default();
        let target = StorySlotTarget::ActVideo {
            chapter_id: "chapter-first".to_string(),
            act_id: "act-1".to_string(),
        };
        let mut planner = snapshot(&moka);
        planner.asks = (0..4)
            .map(|part| ProjectionAsk {
                id: format!("actVideo:chapter-first:act-1:{}", part + 1),
                ..ask(target.clone(), Capability::Video, Vec::new())
            })
            .collect();
        let plan = plan(
            &moka,
            &request(&moka),
            &planner,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let mut parts = plan
            .create_nodes
            .iter()
            .filter_map(|node| node.story.as_ref().unwrap().take_set.as_ref())
            .collect::<Vec<_>>();
        parts.sort_by_key(|set| set.part);
        assert_eq!(parts.len(), 4);
        assert!(parts.iter().all(|set| set.expected_parts == 4));
        assert_eq!(
            parts.iter().map(|set| set.part).collect::<Vec<_>>(),
            [0, 1, 2, 3]
        );

        for (at, one) in plan.create_nodes.iter().enumerate() {
            for other in &plan.create_nodes[at + 1..] {
                let a = one.bounds;
                let b = other.bounds;
                assert!(
                    a.x + a.width <= b.x
                        || b.x + b.width <= a.x
                        || a.y + a.height <= b.y
                        || b.y + b.height <= a.y,
                    "{} overlaps {}: {a:?} / {b:?}",
                    one.title,
                    other.title
                );
            }
        }
    }

    #[test]
    fn duplicate_production_keeps_the_earliest_binding() {
        let mut moka = clean_fixture();
        let late = linked_node(
            "late",
            NodeKind::Image,
            hero_target(),
            "2026-01-02T00:00:00Z",
        );
        let early = linked_node(
            "early",
            NodeKind::Image,
            hero_target(),
            "2026-01-01T00:00:00Z",
        );
        moka.canvas[0].nodes.extend([late, early]);
        let plan = plan(
            &moka,
            &request(&moka),
            &snapshot(&moka),
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert!(plan.update_nodes.iter().any(|update| update.id == "early"));
        assert!(plan.mark_draft.iter().any(|draft| draft.id == "late"));
        assert!(!plan
            .create_nodes
            .iter()
            .any(|node| node.story.as_ref().unwrap().target == hero_target()));
        let applied = apply(&moka, &moka.canvas[0].id.clone(), &plan).unwrap();
        let canvas = &applied.next.canvas[0];
        assert_eq!(
            canvas.node("early").unwrap().story.as_ref().unwrap().mode,
            StoryLinkMode::Production
        );
        assert_eq!(
            canvas.node("late").unwrap().story.as_ref().unwrap().mode,
            StoryLinkMode::Draft
        );
    }

    #[test]
    fn a_deleted_target_becomes_draft_without_losing_media() {
        let mut moka = clean_fixture();
        let mut node = linked_node("orphan", NodeKind::Image, hero_target(), NOW);
        node.data.asset_id = Some("asset-hero-main".to_string());
        moka.canvas[0].nodes.push(node);
        moka.stories.as_mut().unwrap()[0]
            .elements
            .retain(|element| element.id != "element-hero");
        let plan = plan(
            &moka,
            &request(&moka),
            &snapshot(&moka),
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert_eq!(
            plan.mark_draft,
            vec![ProjectionDraft {
                id: "orphan".to_string(),
                reason: "story target no longer exists in this scope".to_string(),
            }]
        );
        let applied = apply(&moka, &moka.canvas[0].id.clone(), &plan).unwrap();
        let orphan = applied.next.canvas[0].node("orphan").unwrap();
        assert_eq!(orphan.story.as_ref().unwrap().mode, StoryLinkMode::Draft);
        assert_eq!(orphan.data.asset_id.as_deref(), Some("asset-hero-main"));
        let (restored, _) = apply_commands(&applied.next, &applied.inverse).unwrap();
        assert_eq!(restored, moka);
    }

    #[test]
    fn chapter_scope_does_not_touch_other_chapters() {
        let mut moka = clean_fixture();
        let inside_target = StorySlotTarget::Keyframe {
            chapter_id: "chapter-first".to_string(),
            act_id: "act-1".to_string(),
            keyframe_id: "frame-1".to_string(),
        };
        let outside_target = StorySlotTarget::ActVideo {
            chapter_id: "chapter-second".to_string(),
            act_id: "outside".to_string(),
        };
        moka.canvas[0].nodes.extend([
            linked_node("inside", NodeKind::Image, inside_target, NOW),
            linked_node("outside", NodeKind::Video, outside_target, NOW),
        ]);
        moka.stories.as_mut().unwrap()[0].chapters[0].acts[0].keyframes[0].art_not_needed = true;
        let mut snapshot = snapshot(&moka);
        snapshot.chapter_id = Some("chapter-first".to_string());
        let request = request(&moka).chapter("chapter-first");
        let plan = plan(&moka, &request, &snapshot, &NOW.to_string(), &mut mint()).unwrap();
        assert!(plan.mark_draft.iter().any(|draft| draft.id == "inside"));
        assert!(!plan.mark_draft.iter().any(|draft| draft.id == "outside"));
        assert!(plan.create_nodes.iter().all(|node| {
            target_chapter(&node.story.as_ref().unwrap().target)
                .is_none_or(|chapter| chapter == "chapter-first")
        }));
    }

    #[test]
    fn transition_acts_report_a_warning_and_no_hidden_cards() {
        let mut moka = clean_fixture();
        moka.stories.as_mut().unwrap()[0].chapters[0].acts[0].transition = Some(
            serde_json::from_value(json!({"prompt": "dissolve", "durationMs": 1000})).unwrap(),
        );
        let plan = plan(
            &moka,
            &request(&moka),
            &snapshot(&moka),
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert!(plan
            .warnings
            .iter()
            .any(|warning| warning.contains("transition act")));
        assert!(plan.create_nodes.iter().all(|node| {
            target_chapter(&node.story.as_ref().unwrap().target) != Some("chapter-first")
        }));
    }

    #[test]
    fn reference_sound_uses_audio_ports_and_stale_owned_edges_are_explicitly_deleted() {
        let mut moka = clean_fixture();
        moka.resources.voice.push(audio_resource("voice-reference"));
        let mut source = make_node(NodeKind::Audio, "Reference voice".to_string(), 0.0, 0.0);
        source.id = "reference-source".to_string();
        source.data.asset_id = Some("voice-reference".to_string());
        moka.canvas[0].nodes.push(source);

        let voice_target = StorySlotTarget::ActVoice {
            chapter_id: "chapter-first".to_string(),
            act_id: "act-1".to_string(),
        };
        let video_target = StorySlotTarget::KeyframeVideo {
            chapter_id: "chapter-first".to_string(),
            act_id: "act-1".to_string(),
            keyframe_id: "frame-1".to_string(),
        };
        let frame_target = StorySlotTarget::Keyframe {
            chapter_id: "chapter-first".to_string(),
            act_id: "act-1".to_string(),
            keyframe_id: "frame-1".to_string(),
        };
        let mut planner = snapshot(&moka);
        planner.asks = vec![
            ask(
                voice_target,
                Capability::Speech,
                vec![("reference", "voice-reference")],
            ),
            ask(
                video_target.clone(),
                Capability::Video,
                vec![
                    ("referenceAudio", "voice-reference"),
                    ("firstFrame", "asset-frame-art"),
                ],
            ),
            ask(
                frame_target.clone(),
                Capability::Image,
                vec![("reference", "asset-hero-main")],
            ),
        ];
        let first = plan(
            &moka,
            &request(&moka),
            &planner,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert!(first
            .create_edges
            .iter()
            .any(|edge| edge.target.port_id == "audio"));
        assert!(first
            .create_edges
            .iter()
            .any(|edge| edge.target.port_id == "audios"));
        assert!(first
            .create_edges
            .iter()
            .any(|edge| edge.target.port_id == "firstFrame"));
        assert!(first.create_edges.iter().all(|edge| {
            !(edge.source.node_id == "reference-source" && edge.target.port_id == "images")
        }));
        let applied = apply(&moka, &moka.canvas[0].id.clone(), &first).unwrap();

        let empty = snapshot(&applied.next);
        let second = plan(
            &applied.next,
            &request(&applied.next),
            &empty,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert!(!second.delete_edges.is_empty());
        assert!(second
            .delete_edges
            .iter()
            .all(|id| id.starts_with(PROJECTION_EDGE_PREFIX)));
        let removed = apply(&applied.next, &applied.next.canvas[0].id.clone(), &second).unwrap();
        assert!(removed.next.canvas[0]
            .edges
            .iter()
            .all(|edge| { !second.delete_edges.contains(&edge.id) }));
    }

    #[test]
    fn invalid_or_missing_resources_warn_and_clear_only_the_current_asset() {
        let mut moka = clean_fixture();
        moka.resources.find_mut("asset-hero-main").unwrap().mime = Some("text/plain".to_string());
        moka.stories.as_mut().unwrap()[0]
            .elements
            .iter_mut()
            .find(|element| element.id == "element-partner")
            .unwrap()
            .main = slot(&["missing-asset"]);
        let plan = plan(
            &moka,
            &request(&moka),
            &snapshot(&moka),
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let hero = plan
            .create_nodes
            .iter()
            .find(|node| node.story.as_ref().unwrap().target == hero_target())
            .unwrap();
        assert_eq!(hero.data.asset_id, None);
        assert!(plan
            .warnings
            .iter()
            .any(|warning| warning.contains("MIME text/plain")));
        assert!(plan
            .warnings
            .iter()
            .any(|warning| warning.contains("missing-asset")));
        assert!(plan.create_nodes.iter().any(|node| {
            node.story.as_ref().is_some_and(|link| {
                matches!(&link.target, StorySlotTarget::Element { element_id, .. } if element_id == "element-partner")
            }) && node.data.asset_id.is_none()
        }));
    }

    #[test]
    fn digest_excludes_assets_takes_time_and_layout_but_includes_the_ask() {
        let mut moka = clean_fixture();
        let mut planner = snapshot(&moka);
        planner.asks = vec![ask(
            hero_target(),
            Capability::Image,
            vec![("reference", "asset-scene-main")],
        )];
        let first = plan(
            &moka,
            &request(&moka),
            &planner,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let digest = first
            .create_nodes
            .iter()
            .find(|node| node.story.as_ref().unwrap().target == hero_target())
            .unwrap()
            .story
            .as_ref()
            .unwrap()
            .projected_digest
            .clone()
            .unwrap();

        let story = &mut moka.stories.as_mut().unwrap()[0];
        story.updated_at = "2035-01-01T00:00:00Z".to_string();
        let hero = story
            .elements
            .iter_mut()
            .find(|element| element.id == "element-hero")
            .unwrap();
        hero.main = serde_json::from_value(json!({
            "takes": [{"assetIds": ["asset-partner-main"], "createdAt": "2035-01-01T00:00:00Z"}]
        }))
        .unwrap();
        let mut changed_request = request(&moka);
        changed_request.layout.origin_x = 9000.0;
        changed_request.layout.column_pitch = 777.0;
        let second = plan(
            &moka,
            &changed_request,
            &planner,
            &"2035-01-01T00:00:00Z".to_string(),
            &mut mint(),
        )
        .unwrap();
        assert_eq!(
            second
                .create_nodes
                .iter()
                .find(|node| node.story.as_ref().unwrap().target == hero_target())
                .unwrap()
                .story
                .as_ref()
                .unwrap()
                .projected_digest
                .as_deref(),
            Some(digest.as_str())
        );

        planner.asks[0].prompt = "A changed ask".to_string();
        let third = plan(
            &moka,
            &changed_request,
            &planner,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        assert_ne!(
            third
                .create_nodes
                .iter()
                .find(|node| node.story.as_ref().unwrap().target == hero_target())
                .unwrap()
                .story
                .as_ref()
                .unwrap()
                .projected_digest
                .as_deref(),
            Some(digest.as_str())
        );
    }

    #[test]
    fn projection_patch_undo_is_exact_and_preserves_run_fields() {
        let moka = clean_fixture();
        let mut planner = snapshot(&moka);
        planner.asks = vec![ask(hero_target(), Capability::Image, Vec::new())];
        let first = plan(
            &moka,
            &request(&moka),
            &planner,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let mut before = apply(&moka, &moka.canvas[0].id.clone(), &first)
            .unwrap()
            .next;
        let node = before.canvas[0]
            .nodes
            .iter_mut()
            .find(|node| node.story.as_ref().unwrap().target == hero_target())
            .unwrap();
        node.run = Some(RunStamp {
            digest: "keep-run".to_string(),
            at: NOW.to_string(),
        });
        node.run_dismissed = Some("keep-dismissal".to_string());
        node.data.result_slots = Some(Vec::new());
        let before_node = node.clone();

        before.stories.as_mut().unwrap()[0]
            .elements
            .iter_mut()
            .find(|element| element.id == "element-hero")
            .unwrap()
            .description = "changed semantics".to_string();
        before.stories.as_mut().unwrap()[0]
            .elements
            .iter_mut()
            .find(|element| element.id == "element-hero")
            .unwrap()
            .main = StorySlot::default();
        let planner = snapshot(&before);
        let second = plan(
            &before,
            &request(&before),
            &planner,
            &NOW.to_string(),
            &mut mint(),
        )
        .unwrap();
        let update = second
            .update_nodes
            .iter()
            .find(|update| update.id == before_node.id)
            .unwrap();
        assert!(update.patch.story.is_some());
        assert_eq!(update.patch.generation, Some(None));
        assert_eq!(update.patch.asset_id, Some(None));
        let applied = apply(&before, &before.canvas[0].id.clone(), &second).unwrap();
        let after = applied.next.canvas[0].node(&before_node.id).unwrap();
        assert_eq!(after.run, before_node.run);
        assert_eq!(after.run_dismissed, before_node.run_dismissed);
        assert_eq!(after.data.result_slots, before_node.data.result_slots);
        assert_eq!(after.bounds, before_node.bounds);

        let (restored, _) = apply_commands(&applied.next, &applied.inverse).unwrap();
        assert_eq!(restored, before);
    }

    #[test]
    fn projection_patch_participates_in_touched_canvas_link_validation() {
        let mut moka = clean_fixture();
        moka.canvas[0].nodes.extend([
            linked_node("one", NodeKind::Image, hero_target(), NOW),
            linked_node("two", NodeKind::Image, hero_target(), NOW),
        ]);
        let result = apply_commands(
            &moka,
            &[DocumentCommand::ProjectionPatch {
                canvas_id: moka.canvas[0].id.clone(),
                node_id: "one".to_string(),
                patch: ProjectionPatch {
                    asset_id: Some(Some("asset-hero-main".to_string())),
                    ..ProjectionPatch::default()
                },
            }],
        );
        assert!(result.is_err());
        assert_eq!(result.unwrap_err().code, "VALIDATION_FAILED");
    }

    #[test]
    fn current_line_voice_supersedes_the_legacy_act_voice_card() {
        let mut moka = clean_fixture();
        moka.resources.voice.push(audio_resource("line-reading"));
        let keyframe = &mut moka.stories.as_mut().unwrap()[0].chapters[0].acts[0].keyframes[0];
        keyframe.voices = Some(vec![StoryVoiceTake {
            line_id: "line-1".to_string(),
            text: "车已经停运了。".to_string(),
            voice: "reader".to_string(),
            slot: slot(&["line-reading"]),
        }]);
        let targets = created_targets(
            &plan(
                &moka,
                &request(&moka),
                &snapshot(&moka),
                &NOW.to_string(),
                &mut mint(),
            )
            .unwrap(),
        );
        assert!(targets.contains("lineVoice:chapter-first:act-1:frame-1:line-1"));
        assert!(!targets.contains("actVoice:chapter-first:act-1"));
    }
}
