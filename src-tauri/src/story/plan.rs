//! The planner snapshot consumed by a canvas projection.
//!
//! There is one ask planner: the Rust implementation also used by
//! `story.plan_job`. This module only freezes its answers and translates the job
//! target names to `StorySlotTarget`. In particular, act segmentation, model
//! ceilings, voice-reference limits, prompt overrides, and current-take lookup
//! are not reimplemented by the projection. The older TypeScript canvas import
//! remains a draft-board importer; where it differs (notably model ceilings and
//! audio references), this Rust snapshot is the production-projection contract.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::ApiState;
use crate::domain::story::{StoryDocument, StorySlotTarget};
use crate::domain::{AssetGenerationInput, Capability};

use super::projection::ProjectionError;

/// One already-planned generation ask. No model or filesystem work is done
/// while projecting a canvas from this value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionAsk {
    pub id: String,
    pub target: StorySlotTarget,
    pub capability: Capability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    #[serde(default)]
    pub inputs: Vec<AssetGenerationInput>,
    #[serde(default)]
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl ProjectionAsk {
    fn from_planned(
        planned: crate::agent::tools::story_plan::Planned,
    ) -> Result<Self, ProjectionError> {
        let value = planned.value;
        let target = value.get("target").cloned().ok_or_else(|| {
            ProjectionError::internal("story planner returned an ask without a target")
        })?;
        let mut target = target;
        let Some(object) = target.as_object_mut() else {
            return Err(ProjectionError::internal(
                "story planner returned an invalid target",
            ));
        };
        let kind = object
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let kind = match kind.as_str() {
            "elementArt" => "element",
            "keyframeArt" => "keyframe",
            "voice" => "actVoice",
            "music" => "actMusic",
            other => other,
        };
        object.insert("kind".to_string(), Value::String(kind.to_string()));

        let id = value
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let prompt = value
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let capability =
            serde_json::from_value(value.get("capability").cloned().unwrap_or(Value::Null))
                .map_err(|error| {
                    ProjectionError::internal(format!("invalid planned capability: {error}"))
                })?;
        let inputs = serde_json::from_value(
            value
                .get("inputs")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new())),
        )
        .map_err(|error| ProjectionError::internal(format!("invalid planned inputs: {error}")))?;
        Ok(Self {
            id,
            target: serde_json::from_value(target).map_err(|error| {
                ProjectionError::internal(format!("invalid planned story target: {error}"))
            })?,
            capability,
            model: planned.model,
            prompt,
            system: value
                .get("system")
                .and_then(Value::as_str)
                .map(str::to_string),
            inputs,
            params: value
                .get("params")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({})),
            name: value
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string),
        })
    }
}

/// An immutable planning result for one story and one chapter scope.
///
/// `elementIds` is part of the scope rather than something projection infers a
/// second time. It comes from the same selector that fed `plan_element_art`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionPlannerSnapshot {
    pub story_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_id: Option<String>,
    #[serde(default)]
    pub element_ids: Vec<String>,
    #[serde(default)]
    pub asks: Vec<ProjectionAsk>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

impl ProjectionPlannerSnapshot {
    /// A manual snapshot is useful for deterministic tests and for callers that
    /// persist planning results before touching the live document.
    pub fn new(
        story_id: impl Into<String>,
        chapter_id: Option<String>,
        asks: Vec<ProjectionAsk>,
    ) -> Self {
        let mut element_ids: Vec<String> = asks
            .iter()
            .filter_map(|ask| match &ask.target {
                StorySlotTarget::Element { element_id, .. } => Some(element_id.clone()),
                _ => None,
            })
            .collect();
        element_ids.sort();
        element_ids.dedup();
        Self {
            story_id: story_id.into(),
            chapter_id,
            element_ids,
            asks,
            warnings: Vec::new(),
        }
    }

    pub fn with_element_ids(mut self, element_ids: Vec<String>) -> Self {
        self.element_ids = element_ids;
        self
    }

    pub fn asks_for<'a>(&'a self, target: &StorySlotTarget) -> Vec<&'a ProjectionAsk> {
        self.asks
            .iter()
            .filter(|ask| &ask.target == target)
            .collect()
    }
}

/// Build the one planner snapshot a production projection consumes.
///
/// Every item is planned with `includeExisting = true`: projection describes
/// the ask belonging to a slot, not only work that is still missing. Picture
/// count is one because a canvas card represents the current take, not a pending
/// choice set.
pub async fn planner_snapshot(
    state: &ApiState,
    story: &StoryDocument,
    chapter_id: Option<&str>,
) -> Result<ProjectionPlannerSnapshot, ProjectionError> {
    use crate::agent::tools::story_plan as planner;

    let chapter = chapter_id.map(str::to_string);
    if let Some(id) = chapter_id {
        if !story.chapters.iter().any(|held| held.id == id) {
            return Err(ProjectionError::new(
                "CHAPTER_NOT_FOUND",
                format!("chapter {id} does not exist"),
            ));
        }
    }
    let element_ids = planner::selected_elements(story, &chapter, &[])?
        .into_iter()
        .map(|element| element.id.clone())
        .collect::<Vec<_>>();
    let mut warnings = Vec::new();
    let mut planned = planner::plan_element_art(
        story,
        &chapter,
        &[],
        &["main".to_string(), "turnaround".to_string()],
        true,
        1,
        "",
        &mut warnings,
    )?;

    for chapter in story
        .chapters
        .iter()
        .filter(|chapter| chapter_id.is_none_or(|id| chapter.id == id))
    {
        planned.extend(planner::plan_keyframe_art(
            story,
            &chapter.id,
            None,
            &[],
            true,
            1,
            "",
            &mut warnings,
        )?);
        planned.extend(
            planner::plan_act_videos(state, story, &chapter.id, None, true, "", &mut warnings)
                .await?,
        );
        planned.extend(
            planner::plan_keyframe_videos(
                state,
                story,
                &chapter.id,
                None,
                &[],
                true,
                "",
                &mut warnings,
            )
            .await?,
        );
        planned.extend(planner::plan_line_voices(
            story,
            &chapter.id,
            None,
            true,
            "",
            &mut warnings,
        ));
        planned.extend(planner::plan_act_voice(story, &chapter.id, None, true, ""));
        planned.extend(planner::plan_music(
            story,
            &chapter.id,
            None,
            true,
            "",
            &mut warnings,
        ));
    }

    let asks = planned
        .into_iter()
        .map(ProjectionAsk::from_planned)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ProjectionPlannerSnapshot {
        story_id: story.id.clone(),
        chapter_id: chapter,
        element_ids,
        asks,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{parse_test_config, RuntimeMode};
    use crate::domain::MokaFile;

    /// This is the drift-locking fixture test: production projection consumes
    /// the actual Rust job planner, including its target spellings, rather than
    /// a test-only prompt builder or the legacy TypeScript importer.
    #[tokio::test]
    async fn snapshot_contains_the_real_rust_plans_for_every_media_family() {
        let temp = tempfile::tempdir().unwrap();
        let config = parse_test_config(temp.path());
        let root = config.metadata.dir.clone().unwrap();
        let state = ApiState::new(config, RuntimeMode::Web, &root).unwrap();
        let mut moka: MokaFile =
            serde_json::from_str(include_str!("../../../fixtures/canvas-story.moka.json")).unwrap();
        let story = &mut moka.stories.as_mut().unwrap()[0];
        // Let the real act-piece planner get past the deliberately undrawn
        // second fixture shot without replacing its segmentation algorithm.
        story.chapters[0].acts[0].keyframes[1].art_not_needed = true;

        let snapshot = planner_snapshot(&state, story, Some("chapter-first"))
            .await
            .unwrap();
        assert_eq!(snapshot.story_id, "story-1");
        assert_eq!(snapshot.chapter_id.as_deref(), Some("chapter-first"));
        assert!(snapshot.element_ids.iter().any(|id| id == "element-hero"));
        for kind in [
            "element",
            "keyframe",
            "actVideo",
            "keyframeVideo",
            "lineVoice",
            "actVoice",
            "actMusic",
        ] {
            assert!(
                snapshot
                    .asks
                    .iter()
                    .any(|ask| { serde_json::to_value(&ask.target).unwrap()["kind"] == kind }),
                "the Rust planner snapshot has no {kind} ask: {:#?}",
                snapshot.asks
            );
        }
        assert!(snapshot.asks.iter().all(|ask| {
            target_chapter_for_test(&ask.target).is_none_or(|chapter| chapter == "chapter-first")
        }));

        // The snapshot is not merely well-shaped JSON: its specs, links, take
        // sets, and wires must survive the real command and document validators.
        moka.canvas[0].nodes.clear();
        moka.canvas[0].edges.clear();
        moka.canvas[0].groups.clear();
        moka.canvas[0].story_id = Some("story-1".to_string());
        let request = crate::story::ProjectionRequest::new("story-1")
            .canvas(moka.canvas[0].id.clone())
            .chapter("chapter-first");
        let mut at = 0_usize;
        let plan = crate::story::plan_story_projection(
            &moka,
            &request,
            &snapshot,
            &"2026-02-03T04:05:06Z".to_string(),
            &mut || {
                at += 1;
                format!("planner-integration-{at}")
            },
        )
        .unwrap();
        let applied =
            crate::story::apply_story_projection(&moka, &moka.canvas[0].id.clone(), &plan).unwrap();
        assert_eq!(
            crate::domain::validate::validate_moka_file(&applied.next),
            Vec::new()
        );
    }

    fn target_chapter_for_test(target: &StorySlotTarget) -> Option<&str> {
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
}
