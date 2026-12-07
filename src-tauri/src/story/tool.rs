#![allow(clippy::result_large_err)]

use serde_json::json;

use crate::agent::error::ToolError;
use crate::agent::tools::{Args, ToolOutcome};
use crate::api::ApiState;
use crate::domain::commands::make_node;
use crate::domain::{new_id, CanvasDocument, DocumentCommand, MokaFile, NodeKind};

use super::plan::planner_snapshot;
use super::projection::{apply, plan_live, ProjectionError, ProjectionLayout, ProjectionRequest};

fn tool_error(error: ProjectionError) -> ToolError {
    ToolError::new(error.code, error.message)
}

fn layout(args: &Args<'_>) -> Result<ProjectionLayout, ToolError> {
    args.raw("layout")
        .cloned()
        .map(serde_json::from_value::<ProjectionLayout>)
        .transpose()
        .map_err(|error| ToolError::validation(error.to_string()))
        .map(|layout| layout.unwrap_or_default())
}

fn request(moka: &MokaFile, args: &Args<'_>) -> Result<ProjectionRequest, ToolError> {
    let story_id = args.req_str("storyId")?;
    let canvas_id = args.req_str("canvasId")?;
    let story = moka
        .stories
        .iter()
        .flatten()
        .find(|story| story.id == story_id)
        .ok_or_else(|| {
            ToolError::new(
                "STORY_TARGET_INVALID",
                format!("story {story_id} does not exist"),
            )
        })?;
    let canvas = moka
        .canvas(canvas_id)
        .ok_or_else(|| ToolError::not_found(format!("canvas {canvas_id} does not exist")))?;
    if canvas.story_id.as_deref() != Some(story.id.as_str()) {
        return Err(ToolError::new(
            "CANVAS_STORY_LINK_INVALID",
            "the canvas and projection request name different stories",
        ));
    }
    let mut request = ProjectionRequest::new(story.id.clone()).canvas(canvas_id);
    request.layout = layout(args)?;
    if let Some(chapter_id) = args.opt_str("chapterId") {
        request = request.chapter(chapter_id);
    }
    Ok(request)
}

async fn current_plan(
    state: &ApiState,
    moka: &MokaFile,
    args: &Args<'_>,
) -> Result<super::projection::ProjectionPlan, ToolError> {
    let request = request(moka, args)?;
    let story = moka
        .stories
        .iter()
        .flatten()
        .find(|story| story.id == request.story_id)
        .expect("request checked the story");
    let snapshot = planner_snapshot(state, story, request.chapter_id.as_deref())
        .await
        .map_err(tool_error)?;
    plan_live(moka, &request, &snapshot).map_err(tool_error)
}

pub async fn diff(
    state: &ApiState,
    moka: &MokaFile,
    args: &Args<'_>,
) -> Result<ToolOutcome, ToolError> {
    let plan = current_plan(state, moka, args).await?;
    let changes = plan.create_nodes.len()
        + plan.create_edges.len()
        + plan.create_groups.len()
        + plan.update_groups.len()
        + plan.delete_groups.len()
        + plan.update_nodes.len()
        + plan.mark_draft.len()
        + plan.delete_edges.len();
    Ok(ToolOutcome {
        summary: format!("Projection plan contains {changes} changes"),
        data: json!({"plan": &plan, "baseRevision": moka.metadata.revision}),
        warnings: plan.warnings.clone(),
        ..ToolOutcome::default()
    })
}

pub async fn project(
    state: &ApiState,
    moka: &MokaFile,
    args: &Args<'_>,
) -> Result<ToolOutcome, ToolError> {
    let confirmed_revision = args.req_i64("baseRevision")?;
    if confirmed_revision != i64::from(moka.metadata.revision) {
        return Err(ToolError::new(
            "CANVAS_PROJECTION_CONFLICT",
            format!(
                "the projection was previewed at revision {confirmed_revision}, but the document is at {}",
                moka.metadata.revision
            ),
        )
        .details(json!({
            "confirmedRevision": confirmed_revision,
            "currentRevision": moka.metadata.revision
        })));
    }
    let plan = current_plan(state, moka, args).await?;
    let canvas_id = plan.canvas_id.clone().expect("request requires a canvas");
    let applied = apply(moka, &canvas_id, &plan).map_err(tool_error)?;
    let empty = applied.commands.is_empty();
    Ok(ToolOutcome {
        summary: if empty {
            "Projection is already current".to_string()
        } else {
            format!("Applied {} projection commands", applied.commands.len())
        },
        data: json!({"plan": &plan, "empty": empty}),
        commands: applied.commands,
        warnings: plan.warnings,
        ..ToolOutcome::default()
    })
}

pub async fn import_linked(
    state: &ApiState,
    moka: &MokaFile,
    args: &Args<'_>,
) -> Result<ToolOutcome, ToolError> {
    let story_id = args.req_str("storyId")?;
    let story = moka
        .stories
        .iter()
        .flatten()
        .find(|story| story.id == story_id)
        .ok_or_else(|| {
            ToolError::new(
                "STORY_TARGET_INVALID",
                format!("story {story_id} does not exist"),
            )
        })?
        .clone();
    let name = args.opt_str("name").unwrap_or(&story.name).to_string();
    let mut canvas = CanvasDocument::empty(new_id(), name);
    canvas.story_id = Some(story.id.clone());
    if let Some(folder_id) = args.opt_str("folderId") {
        canvas.folder_id = Some(folder_id.to_string());
    }
    let script_title = args.opt_str("scriptTitle").unwrap_or("Script");
    let mut script = make_node(NodeKind::Script, script_title.to_string(), 0.0, 0.0);
    script.data.story_id = Some(story.id.clone());
    canvas.nodes.push(script);

    let mut projected = moka.clone();
    projected.canvas.push(canvas.clone());
    let mut request = ProjectionRequest::new(story.id.clone()).canvas(canvas.id.clone());
    request.layout = layout(args)?;
    if let Some(chapter_id) = args.opt_str("chapterId") {
        request = request.chapter(chapter_id);
    }
    let snapshot = planner_snapshot(state, &story, request.chapter_id.as_deref())
        .await
        .map_err(tool_error)?;
    let plan = plan_live(&projected, &request, &snapshot).map_err(tool_error)?;
    let applied = apply(&projected, &canvas.id, &plan).map_err(tool_error)?;
    let mut commands = vec![DocumentCommand::AddCanvas {
        canvas,
        index: None,
    }];
    commands.extend(applied.commands);
    Ok(ToolOutcome {
        summary: format!(
            "Created a production canvas with {} commands",
            commands.len()
        ),
        data: json!({"canvasId": request.canvas_id, "plan": &plan}),
        commands,
        warnings: plan.warnings,
        ..ToolOutcome::default()
    })
}
