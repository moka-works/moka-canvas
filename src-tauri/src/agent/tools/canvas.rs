//! Canvas tools: the boards, their cards, the edges between them, and a run.
//!
//! Everything except `canvas.run` plans `DocumentCommand`s, so every change
//! is exactly what the reader's own gesture would have produced and undo works
//! the same way. A run is external work and is only started here.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::api::{ApiState, ProjectSession};
use crate::domain::commands::make_node;
use crate::domain::validate::validate_edge_candidate;
use crate::domain::{
    now_iso, DocumentCommand, EdgeEndpoint, GenerationSpec, MokaFile, NodeData, NodeKind,
    NodePatch, PointValue, Rect, WorkflowEdge, WorkflowNode,
};
use crate::workflow::batch::{BatchMode, BatchScope};

use super::super::error::ToolError;
use super::{Args, TaskRef, ToolOutcome};

const GROUP_MARGIN: f64 = 24.0;

pub async fn command(
    state: &ApiState,
    _root: &std::path::Path,
    moka: &MokaFile,
    name: &str,
    input: &Value,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new(name, input)?;
    match name {
        "canvas.list" => {
            let folders = moka.folders.clone().unwrap_or_default();
            let canvases: Vec<Value> = moka
                .canvas
                .iter()
                .map(|canvas| {
                    json!({
                        "id": canvas.id,
                        "name": canvas.name,
                        "folderId": canvas.folder_id,
                        "nodeCount": canvas.nodes.len(),
                        "edgeCount": canvas.edges.len(),
                    })
                })
                .collect();
            Ok(ToolOutcome::read(
                format!("{} canvases", canvases.len()),
                json!({"folders": folders, "canvases": canvases}),
            ))
        }
        "canvas.get" => {
            let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
            let limit = args.opt_i64("nodeLimit").unwrap_or(100).clamp(1, 200) as usize;
            let nodes: Vec<Value> = canvas.nodes.iter().take(limit).map(node_summary).collect();
            let edges: Vec<Value> = canvas
                .edges
                .iter()
                .map(|edge| {
                    json!({
                        "id": edge.id,
                        "source": edge.source,
                        "target": edge.target,
                    })
                })
                .collect();
            Ok(ToolOutcome::read(
                format!("canvas {} has {} nodes", canvas.name, canvas.nodes.len()),
                json!({
                    "canvas": {
                        "id": canvas.id,
                        "name": canvas.name,
                        "settings": canvas.settings,
                        "viewport": canvas.viewport,
                        "folderId": canvas.folder_id,
                    },
                    "nodes": nodes,
                    "edges": edges,
                    "groups": canvas.groups,
                    "nodeCount": canvas.nodes.len(),
                    "truncated": canvas.nodes.len() > limit,
                }),
            ))
        }
        "canvas.get_node" => {
            let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
            let node_id = args.req_str("nodeId")?;
            let node = canvas.node(node_id).ok_or_else(|| {
                ToolError::new("NODE_NOT_FOUND", format!("node {node_id} does not exist"))
            })?;
            let runs: Vec<Value> = vec![];
            let data = serde_json::to_value(&node.data).unwrap_or_default();
            let asset = node
                .data
                .asset_id
                .as_deref()
                .and_then(|id| moka.resources.find(id))
                .map(|entry| serde_json::to_value(entry).unwrap_or_default());
            Ok(ToolOutcome::read(
                format!("{} ({})", node.title, node.kind.as_str()),
                json!({
                    "id": node.id,
                    "kind": node.kind,
                    "title": node.title,
                    "bounds": node.bounds,
                    "zIndex": node.z_index,
                    "data": data,
                    "ports": node.ports,
                    "asset": asset,
                    "runs": runs,
                    "createdAt": node.created_at,
                    "updatedAt": node.updated_at,
                }),
            ))
        }
        "canvas.create" => {
            let canvas_name = args.req_str("name")?.to_string();
            let folder_id = args.opt_str("folderId").map(str::to_string);
            let index = args.opt_i64("index").map(|index| index.max(0) as usize);
            let canvas = crate::domain::CanvasDocument {
                folder_id,
                ..crate::domain::CanvasDocument::empty(crate::domain::new_id(), canvas_name.clone())
            };
            Ok(ToolOutcome::write(
                format!("Created canvas {canvas_name}"),
                json!({"canvasId": canvas.id}),
                vec![DocumentCommand::AddCanvas { canvas, index }],
            ))
        }
        "canvas.update" => {
            let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
            let mut commands = Vec::new();
            if let Some(new_name) = args.opt_str("name") {
                commands.push(DocumentCommand::RenameCanvas {
                    canvas_id: canvas.id.clone(),
                    name: new_name.to_string(),
                });
            }
            if let Some(settings) = args.opt_object("settings") {
                let patch: crate::domain::SettingsPatch =
                    serde_json::from_value(Value::Object(settings.clone())).map_err(|error| {
                        ToolError::validation(format!("settings is not valid: {error}"))
                    })?;
                commands.push(DocumentCommand::SetCanvasSettings {
                    canvas_id: canvas.id.clone(),
                    settings: patch,
                });
            }
            if let Some(folder) = args.raw("folderId") {
                let folder_id = folder.as_str().map(str::to_string);
                let index = args
                    .opt_i64("index")
                    .map(|index| index.max(0) as usize)
                    .unwrap_or_else(|| {
                        moka.canvas
                            .iter()
                            .filter(|other| other.folder_id == folder_id && other.id != canvas.id)
                            .count()
                    });
                commands.push(DocumentCommand::MoveCanvas {
                    canvas_id: canvas.id.clone(),
                    folder_id,
                    index,
                });
            }
            if commands.is_empty() {
                return Err(ToolError::validation(
                    "canvas.update needs a name, settings, or folderId",
                ));
            }
            Ok(ToolOutcome::write(
                format!("Updated canvas {}", canvas.name),
                json!({"canvasId": canvas.id}),
                commands,
            ))
        }
        "canvas.delete" => {
            args.confirmed()?;
            let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
            Ok(ToolOutcome::write(
                format!(
                    "Deleted canvas {} ({} nodes)",
                    canvas.name,
                    canvas.nodes.len()
                ),
                json!({"canvasId": canvas.id, "deletedNodes": canvas.nodes.len()}),
                vec![DocumentCommand::RemoveCanvas {
                    canvas_id: canvas.id.clone(),
                }],
            ))
        }
        "canvas.add_node" => add_node(moka, &args),
        "canvas.update_node" => update_node(moka, &args),
        "canvas.move_nodes" => move_nodes(moka, &args),
        "canvas.resize_nodes" => resize_nodes(moka, &args),
        "canvas.remove_nodes" => remove_nodes(moka, &args),
        "canvas.connect" => connect(moka, &args),
        "canvas.disconnect" => disconnect(moka, &args),
        "canvas.group_nodes" => group_nodes(moka, &args),
        "canvas.ungroup" => ungroup(moka, &args),
        "canvas.duplicate_nodes" => duplicate_nodes(moka, &args),
        "canvas.dismiss_node_stale" => dismiss_node_stale(moka, &args),
        "canvas.run_plan" => run_plan(state, moka, &args).await,
        "canvas.story_diff" => crate::story::tool::diff(state, moka, &args).await,
        "canvas.project_story" => crate::story::tool::project(state, moka, &args).await,
        "canvas.adopt_story" => {
            let canvas_id = args.req_str("canvasId")?;
            let node_ids = args.req_strings("nodeIds")?;
            let result_slot_id = args.opt_str("resultSlotId");
            if result_slot_id.is_some() && node_ids.len() != 1 {
                return Err(ToolError::validation(
                    "canvas.adopt_story takes resultSlotId only for exactly one card",
                ));
            }
            // One card is the guarded entry: it re-reads the live document and
            // refuses a draft, a late result or a half-finished take set. A
            // selection stays the ordinary batch, which is the reader choosing
            // these cards with their own eyes.
            let planned = if node_ids.len() == 1 {
                let node_id = node_ids[0].as_str();
                let group = crate::story::adopt::linked_group(moka, canvas_id, node_id).map_err(
                    |error| ToolError::new(error.code, error.message).details(error.details),
                )?;
                let mut current_digests = BTreeMap::new();
                for id in &group {
                    // A card whose inputs cannot be resolved is passed on as
                    // unknown, so the guard says so rather than the tool
                    // inventing a digest nobody computed.
                    if let Ok(answer) = state.runs.input_digest(moka, canvas_id, id).await {
                        current_digests.insert(id.clone(), answer.digest);
                    }
                }
                crate::story::adopt::guarded_adopt_with_digests(
                    moka,
                    canvas_id,
                    node_id,
                    result_slot_id,
                    &current_digests,
                )
            } else {
                crate::story::adopt::plan(moka, canvas_id, &node_ids)
            }
            .map_err(|error| ToolError::new(error.code, error.message).details(error.details))?;
            let changed = planned.commands.len();
            Ok(ToolOutcome {
                summary: if changed == 0 {
                    "The selected results are already current in the story".into()
                } else {
                    format!("Adopted canvas results into {changed} story slot(s)")
                },
                data: planned.data,
                commands: planned.commands,
                warnings: planned.warnings,
                ..ToolOutcome::default()
            })
        }
        other => Err(ToolError::new(
            "TOOL_NOT_FOUND",
            format!("tool {other} is not a canvas command"),
        )),
    }
}

fn node_summary(node: &WorkflowNode) -> Value {
    let generation = node.data.generation.as_ref().map(|generation| {
        json!({
            "capability": generation.capability,
            "mode": generation.mode,
            "model": generation.model,
            "prompt": shorten(&generation.prompt, 200),
        })
    });
    json!({
        "id": node.id,
        "kind": node.kind,
        "title": node.title,
        "bounds": node.bounds,
        "zIndex": node.z_index,
        "assetId": node.data.asset_id,
        "text": node.data.content.as_deref().map(|text| shorten(text, 200)),
        "textLength": node.data.content.as_deref().map(|text| text.chars().count()),
        "generation": generation,
    })
}

fn shorten(text: &str, limit: usize) -> String {
    let mut value: String = text.chars().take(limit).collect();
    if text.chars().count() > limit {
        value.push('…');
    }
    value
}

fn node_of<'a>(
    canvas: &'a crate::domain::CanvasDocument,
    id: &str,
) -> Result<&'a WorkflowNode, ToolError> {
    canvas.node(id).ok_or_else(|| {
        ToolError::new("NODE_NOT_FOUND", format!("node {id} does not exist"))
            .details(json!({"nodeId": id}))
    })
}

fn parse_kind(value: &str) -> Result<NodeKind, ToolError> {
    match value {
        "text" => Ok(NodeKind::Text),
        "image" => Ok(NodeKind::Image),
        "audio" => Ok(NodeKind::Audio),
        "video" => Ok(NodeKind::Video),
        "operation" => Ok(NodeKind::Operation),
        "group" => Ok(NodeKind::Group),
        "export" => Ok(NodeKind::Export),
        other => Err(ToolError::validation(format!(
            "kind '{other}' is not a card this tool can add"
        ))),
    }
}

/// Hides the stale warning one card is showing, for exactly the input identity
/// the reader is looking at.
///
/// It writes one field and nothing else: a dismissal is not a run, so it never
/// stamps a result and never makes a fresh input look answered. Naming the
/// digest is what keeps it honest — an input that changes again has another
/// digest, and the old dismissal says nothing about it.
fn dismiss_node_stale(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let node_id = args.req_str("nodeId")?;
    let node = node_of(canvas, node_id)?;
    let current_digest = args.req_str("currentDigest")?.to_string();
    Ok(ToolOutcome::write(
        format!("Dismissed the stale warning on {}", node.title),
        json!({"canvasId": canvas.id, "nodeId": node.id, "currentDigest": current_digest}),
        vec![DocumentCommand::DismissNodeStale {
            canvas_id: canvas.id.clone(),
            node_id: node.id.clone(),
            current_digest: Some(current_digest),
        }],
    ))
}

/// What a batch over one canvas would do, read by the same planner the
/// interface's own batch dialog asks.
///
/// A reading and nothing else: nothing is reserved, nothing is started and no
/// provider is asked anything. The plan comes back whole — including the id,
/// digest and document revision — because those three are what
/// `canvas.run_batch` checks before it spends anything.
async fn run_plan(
    state: &ApiState,
    moka: &MokaFile,
    args: &Args<'_>,
) -> Result<ToolOutcome, ToolError> {
    let canvas_id = args.req_str("canvasId")?;
    let scope: BatchScope = serde_json::from_value(
        args.raw("scope")
            .cloned()
            .ok_or_else(|| ToolError::validation("canvas.run_plan requires 'scope'"))?,
    )
    .map_err(|error| ToolError::validation(format!("scope is not valid: {error}")))?;
    let mode: BatchMode = serde_json::from_value(
        args.raw("mode")
            .cloned()
            .ok_or_else(|| ToolError::validation("canvas.run_plan requires 'mode'"))?,
    )
    .map_err(|error| ToolError::validation(format!("mode is not valid: {error}")))?;
    let mut plan = state
        .runs
        .canvas_batch_plan(moka, canvas_id, scope, mode)
        .await
        .map_err(start_run_error)?;
    // A plan whose nodes never reach a model still answers with the model
    // configuration's revision, so a caller can tell an answer computed before
    // a settings change from one computed after it — the same answer the route
    // gives.
    if plan.models_revision.is_none() {
        plan.models_revision = Some(
            state
                .models
                .snapshot()
                .await
                .map_err(ToolError::from)?
                .revision,
        );
    }
    let summary = format!(
        "{} node(s) to run, {} skipped, {} blocked",
        plan.items.len(),
        plan.skipped.len(),
        plan.blocked.len()
    );
    let data = serde_json::to_value(&plan)
        .map_err(|error| ToolError::internal(format!("the plan could not be written: {error}")))?;
    Ok(ToolOutcome::read(summary, data))
}

fn add_node(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let kind = parse_kind(args.req_str("kind")?)?;
    let title = args
        .opt_str("title")
        .map(str::to_string)
        .unwrap_or_else(|| title_for(kind));
    let (x, y) = match args.opt_object("position") {
        Some(position) => (
            position.get("x").and_then(Value::as_f64).unwrap_or(0.0),
            position.get("y").and_then(Value::as_f64).unwrap_or(0.0),
        ),
        None => {
            let bottom = canvas
                .nodes
                .iter()
                .map(|node| node.bounds.y + node.bounds.height)
                .fold(0.0_f64, f64::max);
            (canvas.viewport.x, bottom + 40.0)
        }
    };
    let mut node = make_node(kind, title, x, y);
    if let Some(asset_id) = args.opt_str("assetId") {
        let entry = moka.resources.find(asset_id).ok_or_else(|| {
            ToolError::new(
                "ASSET_NOT_FOUND",
                format!("asset {asset_id} is not in this project"),
            )
        })?;
        if !kind_accepts_asset(kind, &entry.path) {
            return Err(ToolError::validation(format!(
                "{} cannot hold a {kind} card",
                entry.name,
                kind = kind.as_str()
            )));
        }
        node.data.asset_id = Some(asset_id.to_string());
    }
    if let Some(text) = args.opt_str("text") {
        if kind != NodeKind::Text {
            return Err(ToolError::validation("only a text card holds text"));
        }
        node.data.content = Some(text.to_string());
    }
    if let Some(generation) = args.opt_object("generation") {
        let mut spec = generation.clone();
        spec.entry("updatedAt").or_insert_with(|| json!(now_iso()));
        spec.entry("capability")
            .or_insert_with(|| json!(default_capability(kind)));
        spec.entry("mode").or_insert_with(|| json!("generate"));
        spec.entry("inputMode").or_insert_with(|| json!("upstream"));
        spec.entry("model").or_insert_with(|| json!(""));
        spec.entry("prompt").or_insert_with(|| json!(""));
        let spec: GenerationSpec = serde_json::from_value(Value::Object(spec))
            .map_err(|error| ToolError::validation(format!("generation is not valid: {error}")))?;
        node.data.generation = Some(spec);
    }
    let node_id = node.id.clone();
    Ok(ToolOutcome::write(
        format!("Added {} card \"{}\"", kind.as_str(), node.title),
        json!({"nodeId": node_id, "kind": kind, "title": node.title, "bounds": node.bounds}),
        vec![DocumentCommand::AddNode {
            canvas_id: canvas.id.clone(),
            node,
        }],
    ))
}

fn title_for(kind: NodeKind) -> String {
    match kind {
        NodeKind::Text => "Text",
        NodeKind::Image => "Image",
        NodeKind::Audio => "Audio",
        NodeKind::Video => "Video",
        NodeKind::Script => "Script",
        NodeKind::Operation => "Operation",
        NodeKind::Group => "Group",
        NodeKind::Export => "Export",
        _ => "Card",
    }
    .to_string()
}

fn default_capability(kind: NodeKind) -> &'static str {
    match kind {
        NodeKind::Image => "image",
        NodeKind::Audio => "speech",
        NodeKind::Video => "video",
        _ => "text",
    }
}

fn kind_accepts_asset(kind: NodeKind, path: &str) -> bool {
    let category = path.split('/').nth(1).unwrap_or_default();
    match kind {
        NodeKind::Image => category == "images",
        NodeKind::Audio => matches!(category, "music" | "voice"),
        NodeKind::Video => category == "videos",
        NodeKind::Text => category == "texts",
        _ => false,
    }
}

fn update_node(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let node = node_of(canvas, args.req_str("nodeId")?)?;
    let mut patch = NodePatch {
        title: None,
        z_index: None,
        data: None,
        ports: None,
    };
    if let Some(title) = args.opt_str("title") {
        patch.title = Some(title.to_string());
    }
    if let Some(z_index) = args.opt_i64("zIndex") {
        patch.z_index = Some(z_index as i32);
    }
    if let Some(partial) = args.opt_object("data") {
        let mut data = serde_json::to_value(&node.data).unwrap_or_else(|_| json!({}));
        let map = data.as_object_mut().expect("a node data is an object");
        for (key, value) in partial {
            map.insert(key.clone(), value.clone());
        }
        let merged: NodeData = serde_json::from_value(data)
            .map_err(|error| ToolError::validation(format!("data is not valid: {error}")))?;
        patch.data = Some(merged);
    }
    if patch.title.is_none() && patch.z_index.is_none() && patch.data.is_none() {
        return Err(ToolError::validation(
            "canvas.update_node needs title, data, or zIndex",
        ));
    }
    Ok(ToolOutcome::write(
        format!("Updated node {}", node.title),
        json!({"nodeId": node.id}),
        vec![DocumentCommand::UpdateNode {
            canvas_id: canvas.id.clone(),
            node_id: node.id.clone(),
            patch,
        }],
    ))
}

fn move_nodes(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let mut positions: BTreeMap<String, PointValue> = BTreeMap::new();
    if let Some(moves) = args.opt_array("moves") {
        for movement in moves {
            let node_id = movement
                .get("nodeId")
                .and_then(Value::as_str)
                .ok_or_else(|| ToolError::validation("every move needs nodeId"))?;
            node_of(canvas, node_id)?;
            let x = movement.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = movement.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            positions.insert(node_id.to_string(), PointValue { x, y });
        }
    } else if let Some(layout) = args.opt_str("layout") {
        let ids = args.opt_strings("nodeIds");
        let nodes: Vec<&WorkflowNode> = if ids.is_empty() {
            canvas.nodes.iter().collect()
        } else {
            ids.iter()
                .map(|id| node_of(canvas, id))
                .collect::<Result<Vec<_>, _>>()?
        };
        let gap = args.opt_f64("gap").unwrap_or(40.0);
        let (mut x, mut y) = args
            .opt_object("origin")
            .map(|origin| {
                (
                    origin.get("x").and_then(Value::as_f64).unwrap_or(0.0),
                    origin.get("y").and_then(Value::as_f64).unwrap_or(0.0),
                )
            })
            .unwrap_or((0.0, 0.0));
        let columns = args.opt_i64("columns").unwrap_or(3).clamp(1, 20) as usize;
        let mut row_height = 0.0_f64;
        for (index, node) in nodes.iter().enumerate() {
            positions.insert(node.id.clone(), PointValue { x, y });
            match layout {
                "row" => {
                    x += node.bounds.width + gap;
                }
                "column" => {
                    y += node.bounds.height + gap;
                }
                "grid" => {
                    if (index + 1) % columns == 0 {
                        x = args
                            .opt_object("origin")
                            .and_then(|origin| origin.get("x").and_then(Value::as_f64))
                            .unwrap_or(0.0);
                        y += row_height + gap;
                        row_height = 0.0;
                    } else {
                        x += node.bounds.width + gap;
                        row_height = row_height.max(node.bounds.height);
                    }
                }
                other => {
                    return Err(ToolError::validation(format!(
                        "layout '{other}' is not row, column, or grid"
                    )));
                }
            }
        }
    } else {
        return Err(ToolError::validation(
            "canvas.move_nodes needs moves or a layout",
        ));
    }
    Ok(ToolOutcome::write(
        format!("Moved {} nodes", positions.len()),
        json!({"moved": positions.len()}),
        vec![DocumentCommand::MoveNodes {
            canvas_id: canvas.id.clone(),
            positions,
        }],
    ))
}

fn resize_nodes(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let mut commands = Vec::new();
    for resize in args.req_array("resizes")? {
        let node_id = resize
            .get("nodeId")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::validation("every resize needs nodeId"))?;
        let node = node_of(canvas, node_id)?;
        let width = resize
            .get("width")
            .and_then(Value::as_f64)
            .ok_or_else(|| ToolError::validation("every resize needs width"))?;
        let height = resize
            .get("height")
            .and_then(Value::as_f64)
            .ok_or_else(|| ToolError::validation("every resize needs height"))?;
        if width < 80.0 || height < 60.0 {
            return Err(ToolError::validation(
                "a card cannot be smaller than 80 by 60",
            ));
        }
        commands.push(DocumentCommand::ResizeNode {
            canvas_id: canvas.id.clone(),
            node_id: node.id.clone(),
            bounds: Rect {
                x: node.bounds.x,
                y: node.bounds.y,
                width,
                height,
            },
        });
    }
    Ok(ToolOutcome::write(
        format!("Resized {} nodes", commands.len()),
        json!({"resized": commands.len()}),
        commands,
    ))
}

fn remove_nodes(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    args.confirmed()?;
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let node_ids = args.req_strings("nodeIds")?;
    for id in &node_ids {
        node_of(canvas, id)?;
    }
    let titles: Vec<String> = node_ids
        .iter()
        .filter_map(|id| canvas.node(id).map(|node| node.title.clone()))
        .collect();
    Ok(ToolOutcome::write(
        format!("Deleted {} nodes: {}", node_ids.len(), titles.join(", ")),
        json!({"nodeIds": node_ids}),
        vec![DocumentCommand::RemoveNodes {
            canvas_id: canvas.id.clone(),
            node_ids,
        }],
    ))
}

fn connect(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let source: EdgeEndpoint = serde_json::from_value(
        args.raw("source")
            .cloned()
            .ok_or_else(|| ToolError::validation("connect needs source"))?,
    )
    .map_err(|error| ToolError::validation(format!("source is not valid: {error}")))?;
    let target: EdgeEndpoint = serde_json::from_value(
        args.raw("target")
            .cloned()
            .ok_or_else(|| ToolError::validation("connect needs target"))?,
    )
    .map_err(|error| ToolError::validation(format!("target is not valid: {error}")))?;
    validate_edge_candidate(canvas, &source, &target)
        .map_err(|rejection| ToolError::new(rejection.code, rejection.message))?;
    let edge = WorkflowEdge {
        id: crate::domain::new_id(),
        source,
        target,
        created_at: now_iso(),
    };
    Ok(ToolOutcome::write(
        "Connected two ports",
        json!({"edgeId": edge.id}),
        vec![DocumentCommand::AddEdge {
            canvas_id: canvas.id.clone(),
            edge,
        }],
    ))
}

fn disconnect(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let edge_ids = args.req_strings("edgeIds")?;
    for id in &edge_ids {
        if !canvas.edges.iter().any(|edge| &edge.id == id) {
            return Err(ToolError::new(
                "EDGE_NOT_FOUND",
                format!("edge {id} does not exist"),
            ));
        }
    }
    Ok(ToolOutcome::write(
        format!("Removed {} edges", edge_ids.len()),
        json!({"edgeIds": edge_ids}),
        vec![DocumentCommand::RemoveEdges {
            canvas_id: canvas.id.clone(),
            edge_ids,
        }],
    ))
}

fn group_nodes(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let node_ids = args.req_strings("nodeIds")?;
    let mut min_x = f64::MAX;
    let mut min_y = f64::MAX;
    let mut max_x = f64::MIN;
    let mut max_y = f64::MIN;
    for id in &node_ids {
        let node = node_of(canvas, id)?;
        min_x = min_x.min(node.bounds.x);
        min_y = min_y.min(node.bounds.y);
        max_x = max_x.max(node.bounds.x + node.bounds.width);
        max_y = max_y.max(node.bounds.y + node.bounds.height);
    }
    let title = args.opt_str("title").unwrap_or("Group").to_string();
    let mut group = make_node(
        NodeKind::Group,
        title.clone(),
        min_x - GROUP_MARGIN,
        min_y - GROUP_MARGIN,
    );
    group.bounds = Rect {
        x: min_x - GROUP_MARGIN,
        y: min_y - GROUP_MARGIN,
        width: (max_x - min_x) + GROUP_MARGIN * 2.0,
        height: (max_y - min_y) + GROUP_MARGIN * 2.0,
    };
    group.data.child_node_ids = Some(node_ids.clone());
    if let Some(color) = args.opt_str("color") {
        group.data.color = Some(color.to_string());
    }
    let group_id = group.id.clone();
    Ok(ToolOutcome::write(
        format!("Grouped {} nodes", node_ids.len()),
        json!({"groupId": group_id}),
        vec![
            DocumentCommand::AddNode {
                canvas_id: canvas.id.clone(),
                node: group,
            },
            DocumentCommand::SetGroupMembership {
                canvas_id: canvas.id.clone(),
                group_id: group_id.clone(),
                child_node_ids: node_ids,
            },
        ],
    ))
}

fn ungroup(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let group_id = args.req_str("groupId")?.to_string();
    let group = node_of(canvas, &group_id)?;
    if group.kind != NodeKind::Group {
        return Err(ToolError::validation(format!("{group_id} is not a group")));
    }
    let mut commands = vec![DocumentCommand::SetGroupMembership {
        canvas_id: canvas.id.clone(),
        group_id: group_id.clone(),
        child_node_ids: Vec::new(),
    }];
    if !args.opt_bool("keepGroupNode", false) {
        commands.push(DocumentCommand::RemoveNodes {
            canvas_id: canvas.id.clone(),
            node_ids: vec![group_id.clone()],
        });
    }
    Ok(ToolOutcome::write(
        format!("Released group {}", group.title),
        json!({"groupId": group_id, "childNodeIds": group.data.child_node_ids}),
        commands,
    ))
}

fn duplicate_nodes(moka: &MokaFile, args: &Args<'_>) -> Result<ToolOutcome, ToolError> {
    let canvas = super::canvas_of(moka, args.req_str("canvasId")?)?;
    let node_ids = args.req_strings("nodeIds")?;
    let offset_x = args
        .opt_object("offset")
        .and_then(|offset| offset.get("x").and_then(Value::as_f64))
        .unwrap_or(40.0);
    let offset_y = args
        .opt_object("offset")
        .and_then(|offset| offset.get("y").and_then(Value::as_f64))
        .unwrap_or(40.0);

    // Finish every refusal before allocating ids or planning a command. A script
    // is the controller of its production canvas, not an ordinary media card:
    // copying it would create a second controller for the same story.
    let originals = node_ids
        .iter()
        .map(|id| {
            let node = node_of(canvas, id)?;
            if node.kind == NodeKind::Script {
                return Err(ToolError::validation(format!(
                    "script node {id} cannot be duplicated"
                ))
                .details(json!({"nodeId": id})));
            }
            Ok(node)
        })
        .collect::<Result<Vec<_>, _>>()?;

    let mut commands = Vec::new();
    let mut id_map = BTreeMap::new();
    let now = now_iso();
    for original in originals {
        let mut copy = original.clone();
        copy.id = crate::domain::new_id();
        copy.title = format!("{} (copy)", original.title);
        copy.bounds.x += offset_x;
        copy.bounds.y += offset_y;
        copy.created_at = now.clone();
        copy.updated_at = now.clone();
        copy.story = None;
        copy.run = None;
        copy.run_dismissed = None;
        copy.data.result_slots = None;
        copy.data.result_node_ids = None;
        if let Some(extension) = copy.data.extension.as_mut() {
            extension.outputs = None;
            extension.run_id = None;
            extension.outputs_updated_at = None;
        }
        id_map.insert(original.id.clone(), copy.id.clone());
        commands.push(DocumentCommand::AddNode {
            canvas_id: canvas.id.clone(),
            node: copy,
        });
    }
    let mut edge_ids = Vec::new();
    for edge in &canvas.edges {
        if let (Some(source), Some(target)) = (
            id_map.get(&edge.source.node_id),
            id_map.get(&edge.target.node_id),
        ) {
            let id = crate::domain::new_id();
            edge_ids.push(id.clone());
            commands.push(DocumentCommand::AddEdge {
                canvas_id: canvas.id.clone(),
                edge: WorkflowEdge {
                    id,
                    source: EdgeEndpoint {
                        node_id: source.clone(),
                        port_id: edge.source.port_id.clone(),
                    },
                    target: EdgeEndpoint {
                        node_id: target.clone(),
                        port_id: edge.target.port_id.clone(),
                    },
                    created_at: now.clone(),
                },
            });
        }
    }
    let new_ids: Vec<String> = id_map.into_values().collect();
    Ok(ToolOutcome::write(
        format!("Copied {} nodes", new_ids.len()),
        json!({"nodeIds": new_ids, "edgeIds": edge_ids}),
        commands,
    ))
}

/// The canvas effects: starting work outside the document.
pub async fn effect(
    state: &ApiState,
    session: &ProjectSession,
    name: &str,
    input: &Value,
    moka: &MokaFile,
    session_id: Option<&str>,
) -> Result<ToolOutcome, ToolError> {
    match name {
        "canvas.run" => run_nodes(state, session, input, session_id).await,
        "canvas.run_batch" => run_batch(state, session, moka, input, session_id).await,
        "canvas.cancel_batch" => cancel_batch(state, session, input).await,
        other => Err(ToolError::new(
            "TOOL_NOT_FOUND",
            format!("tool {other} is not a canvas effect"),
        )),
    }
}

/// Starts a run. External work, so an effect: no commands, one audit, and a
/// handle the caller waits on itself.
async fn run_nodes(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
    session_id: Option<&str>,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new("canvas.run", input)?;
    let canvas_id = args.req_str("canvasId")?.to_string();
    let node_ids = args.req_strings("nodeIds")?;
    let asked_by = args
        .opt_str("sessionId")
        .map(str::to_string)
        .or_else(|| session_id.map(str::to_string));
    let run = state
        .runs
        .start(&session.0, &canvas_id, node_ids.clone(), None, asked_by)
        .await
        .map_err(start_run_error)?;
    Ok(ToolOutcome {
        summary: format!("Started a run for {} nodes", node_ids.len()),
        data: json!({"runId": run.id, "canvasId": canvas_id, "nodeIds": node_ids}),
        task: Some(TaskRef {
            kind: "run".into(),
            id: run.id,
        }),
        ..ToolOutcome::default()
    })
}

/// Runs a plan the caller confirmed.
///
/// The plan is named by what `canvas.run_plan` answered with, and it is
/// computed again here: a plan id this server never handed out, a digest that
/// no longer describes the document, or a revision the document has left all
/// mean the list that was confirmed is not the list that would run, and the
/// money would be spent on the list. Nothing is started in any of those cases.
///
/// What it starts is ordinary runs, one per node, through the same
/// [`RunManager::start`] a window calls — a batch is a scheduler and never a
/// second executor. The answer is immediate: the nodes that can start now are
/// started before it, the ones waiting on a node they read are started as that
/// answer lands, and every run is read with `task.get` afterwards.
async fn run_batch(
    state: &ApiState,
    session: &ProjectSession,
    moka: &MokaFile,
    input: &Value,
    session_id: Option<&str>,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new("canvas.run_batch", input)?;
    let canvas_id = args.req_str("canvasId")?.to_string();
    let plan_id = args.req_str("planId")?.to_string();
    let plan_digest = args.req_str("planDigest")?.to_string();
    let document_revision = args.req_i64("documentRevision")?;
    let current_revision = i64::from(moka.metadata.revision);

    let issued = state
        .runs
        .issued_plan(&plan_id)
        .ok_or_else(|| stale_plan(&plan_id, &canvas_id, "this server has no plan by that id"))?;
    let stale = |why: &str| stale_plan(&plan_id, &canvas_id, why);
    if issued.canvas_id != canvas_id {
        return Err(stale("the plan was computed for another canvas"));
    }
    if issued.plan_digest != plan_digest {
        return Err(stale(
            "the digest named is not the one the plan was answered with",
        ));
    }
    if document_revision != current_revision
        || i64::from(issued.document_revision) != current_revision
    {
        return Err(stale(&format!(
            "the document has moved: planned={} stored={current_revision}",
            issued.document_revision
        )));
    }

    let plan = state
        .runs
        .canvas_batch_plan(moka, &canvas_id, issued.scope.clone(), issued.mode)
        .await
        .map_err(start_run_error)?;
    if plan.plan_digest != plan_digest {
        return Err(stale(
            "the plan computed from the current document is a different plan",
        ));
    }
    if plan.items.is_empty() {
        return Err(
            ToolError::new("CANVAS_BATCH_EMPTY", "There is nothing to run in this plan").details(
                json!({
                    "planId": plan.plan_id,
                    "canvasId": canvas_id,
                    "mode": plan.mode,
                    "blocked": plan.blocked,
                    "skipped": plan.skipped,
                }),
            ),
        );
    }

    let asked_by = args
        .opt_str("sessionId")
        .map(str::to_string)
        .or_else(|| session_id.map(str::to_string));
    let record = state.runs.begin_batch(&plan);
    // What can start now is started before the answer, so the caller is handed
    // the runs rather than a promise of runs; the rest waits only on nodes it
    // reads, and this call never waits for a run to end.
    crate::workflow::batch_run::submit_ready(
        &state.runs,
        &session.0,
        &record,
        &plan,
        asked_by.as_ref(),
    )
    .await;
    tokio::spawn(crate::workflow::batch_run::drive(
        Arc::clone(&state.runs),
        Arc::clone(&session.0),
        Arc::clone(&record),
        plan.clone(),
        asked_by.clone(),
    ));

    let snapshot = record
        .lock()
        .expect("a batch record is not held across a call")
        .clone();
    let queued = snapshot.queued();
    let started = snapshot.runs();
    Ok(ToolOutcome {
        summary: format!(
            "Started {} run(s) from the confirmed plan; {} node(s) wait on what they read",
            started.len(),
            queued.len()
        ),
        data: json!({
            "batchId": snapshot.batch_id,
            "canvasId": plan.canvas_id,
            "plan": plan,
            "runs": started,
            "queued": queued,
            "items": snapshot.items,
        }),
        ..ToolOutcome::default()
    })
}

/// Cancels the runs of a batch this server started.
async fn cancel_batch(
    state: &ApiState,
    session: &ProjectSession,
    input: &Value,
) -> Result<ToolOutcome, ToolError> {
    let args = Args::new("canvas.cancel_batch", input)?;
    let batch_id = args.req_str("batchId")?;
    let record = state.runs.batch(batch_id).ok_or_else(|| {
        ToolError::new(
            "CANVAS_BATCH_NOT_FOUND",
            format!("batch {batch_id} is not one this server started"),
        )
        .details(json!({"batchId": batch_id}))
    })?;
    let runs = crate::workflow::batch_run::cancel(&state.runs, &session.0, &record).await;
    let snapshot = record
        .lock()
        .expect("a batch record is not held across a call")
        .clone();
    let cancelled = snapshot
        .items
        .iter()
        .filter(|item| item.status == crate::workflow::batch_run::BatchItemStatus::Cancelled)
        .count();
    Ok(ToolOutcome::effect(
        format!(
            "Cancelled {cancelled} node(s) of batch {batch_id}; {} run(s) were asked to stop",
            runs.len()
        ),
        json!({
            "batchId": snapshot.batch_id,
            "canvasId": snapshot.canvas_id,
            "runs": runs,
            "items": snapshot.items,
        }),
    ))
}

/// A plan that no longer describes what would run. One code, so a caller
/// re-plans rather than deciding which of three refusals it got.
fn stale_plan(plan_id: &str, canvas_id: &str, why: &str) -> ToolError {
    ToolError::new(
        "CANVAS_BATCH_PLAN_STALE",
        format!("The confirmed plan no longer describes what would run: {why}"),
    )
    .details(json!({"planId": plan_id, "canvasId": canvas_id}))
    .retryable(true)
}

/// What a refused start says to a caller that is not the interface's own
/// request path. The codes are the ones the HTTP route answers with, so a
/// model and a window are told the same thing about the same refusal.
fn start_run_error(error: crate::workflow::runner::StartRunError) -> ToolError {
    use crate::workflow::runner::StartRunError;
    match error {
        StartRunError::Validation(issues) => {
            let first = issues
                .first()
                .map(|issue| issue.message.clone())
                .unwrap_or_else(|| "the run was refused".into());
            ToolError::validation(first).details(json!({"issues": issues}))
        }
        StartRunError::Store(error) => error.into(),
        StartRunError::Execution(error) => {
            let refusal = ToolError::new(error.code, error.message.clone());
            match error.details {
                Some(details) => refusal.details(details),
                None => refusal,
            }
        }
        StartRunError::NodeInProgress {
            run_id,
            canvas_id,
            node_id,
            current_digest,
            requested_digest,
        } => ToolError::new(
            "NODE_RUN_IN_PROGRESS",
            format!("node {node_id} is already being run by run {run_id}"),
        )
        .details(json!({
            "currentRunId": run_id,
            "canvasId": canvas_id,
            "nodeId": node_id,
            "currentDigest": current_digest,
            "requestedDigest": requested_digest,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::commands::apply_commands;
    use crate::domain::story::StorySlotTarget;
    use crate::domain::{
        CanvasDocument, ExtensionOutputValue, ExtensionState, ProjectMetadata, ResourceRegistry,
        ResultSlot, ResultSlotStatus, RunStamp, StoryLinkMode, StoryNodeLink, StoryTakeSet,
        MOKA_FILE_VERSION,
    };

    fn project(node: Option<WorkflowNode>) -> MokaFile {
        let mut canvas = CanvasDocument::empty("canvas-1".into(), "Canvas".into());
        canvas.story_id = Some("story-1".into());
        canvas.nodes.extend(node);
        let now = now_iso();
        MokaFile {
            version: MOKA_FILE_VERSION.into(),
            metadata: ProjectMetadata {
                id: "project-1".into(),
                name: "Project".into(),
                description: None,
                cover_path: None,
                revision: 1,
                created_at: now.clone(),
                updated_at: now,
            },
            resources: ResourceRegistry::default(),
            folders: None,
            timelines: None,
            stories: None,
            director_scenes: None,
            canvas: vec![canvas],
        }
    }

    #[test]
    fn generic_add_cannot_make_a_script_or_forge_reserved_fields() {
        let moka = project(None);
        let input = json!({"canvasId": "canvas-1", "kind": "script", "storyId": "story-1"});
        let args = Args::new("canvas.add_node", &input).unwrap();
        assert!(add_node(&moka, &args).is_err());

        let input = json!({
            "canvasId": "canvas-1",
            "kind": "image",
            "story": {"storyId": "story-1"},
            "run": {"digest": "forged", "at": "now"},
            "runDismissed": "forged"
        });
        let args = Args::new("canvas.add_node", &input).unwrap();
        let outcome = add_node(&moka, &args).unwrap();
        let DocumentCommand::AddNode { node, .. } = &outcome.commands[0] else {
            panic!("add_node returned another command");
        };
        assert!(node.story.is_none());
        assert!(node.run.is_none());
        assert!(node.run_dismissed.is_none());
    }

    #[test]
    fn generic_update_cannot_clear_reserved_fields_or_orphan_a_script() {
        let mut node = make_node(NodeKind::Image, "Image".into(), 0.0, 0.0);
        node.id = "node-1".into();
        node.run = Some(RunStamp {
            digest: "actual".into(),
            at: "2026-01-01T00:00:00Z".into(),
        });
        node.run_dismissed = Some("actual".into());
        let moka = project(Some(node));
        let input = json!({
            "canvasId": "canvas-1",
            "nodeId": "node-1",
            "title": "Renamed",
            "run": null,
            "runDismissed": null
        });
        let args = Args::new("canvas.update_node", &input).unwrap();
        let outcome = update_node(&moka, &args).unwrap();
        let (updated, _) = apply_commands(&moka, &outcome.commands).unwrap();
        let updated = updated.canvas[0].node("node-1").unwrap();
        assert_eq!(updated.title, "Renamed");
        assert_eq!(updated.run, moka.canvas[0].nodes[0].run);
        assert_eq!(updated.run_dismissed, moka.canvas[0].nodes[0].run_dismissed);

        let mut script = make_node(NodeKind::Script, "Script".into(), 0.0, 0.0);
        script.id = "script-1".into();
        script.data.story_id = Some("story-1".into());
        let moka = project(Some(script));
        let input = json!({
            "canvasId": "canvas-1",
            "nodeId": "script-1",
            "data": {"storyId": null}
        });
        let args = Args::new("canvas.update_node", &input).unwrap();
        let outcome = update_node(&moka, &args).unwrap();
        assert!(apply_commands(&moka, &outcome.commands).is_err());
    }

    fn linked_story() -> StoryNodeLink {
        StoryNodeLink {
            story_id: "story-1".into(),
            target: StorySlotTarget::ActVideo {
                chapter_id: "chapter-1".into(),
                act_id: "act-1".into(),
            },
            mode: StoryLinkMode::Production,
            take_set: Some(StoryTakeSet {
                id: "take-set-1".into(),
                expected_parts: 1,
                part: 0,
            }),
            projected_digest: Some("projected".into()),
        }
    }

    fn successful_slot(asset_id: &str) -> ResultSlot {
        ResultSlot {
            id: "result".into(),
            status: ResultSlotStatus::Succeeded,
            asset_id: Some(asset_id.into()),
            text: None,
            error: None,
            is_primary: true,
            run_id: Some("run-1".into()),
            digest: Some("digest".into()),
            source: None,
        }
    }

    #[test]
    fn duplicate_preflights_the_whole_selection_and_rejects_a_script() {
        let image = make_node(NodeKind::Image, "Image".into(), 0.0, 0.0);
        let image_id = image.id.clone();
        let mut moka = project(Some(image));
        let mut script = make_node(NodeKind::Script, "Script".into(), 100.0, 0.0);
        script.id = "script-1".into();
        script.data.story_id = Some("story-1".into());
        moka.canvas[0].nodes.push(script);
        let before = moka.clone();
        let input = json!({
            "canvasId": "canvas-1",
            "nodeIds": [image_id, "script-1"]
        });
        let args = Args::new("canvas.duplicate_nodes", &input).unwrap();
        let error = duplicate_nodes(&moka, &args).unwrap_err();
        assert_eq!(error.code, "VALIDATION_FAILED");
        assert_eq!(error.details.unwrap()["nodeId"], "script-1");
        assert_eq!(moka, before, "a refused batch writes no commands or nodes");

        let input = json!({
            "canvasId": "canvas-1",
            "nodeIds": [image_id, "missing"]
        });
        let args = Args::new("canvas.duplicate_nodes", &input).unwrap();
        assert_eq!(
            duplicate_nodes(&moka, &args).unwrap_err().code,
            "NODE_NOT_FOUND"
        );
        assert_eq!(moka, before);
    }

    #[test]
    fn duplicate_makes_plain_cards_and_remaps_only_internal_edges() {
        let mut first = make_node(NodeKind::Image, "First".into(), 0.0, 0.0);
        first.id = "first".into();
        first.data.asset_id = Some("asset-1".into());
        first.data.result_slots = Some(vec![successful_slot("asset-1")]);
        first.data.result_node_ids = Some(vec!["old-result-card".into()]);
        first.story = Some(linked_story());
        first.run = Some(RunStamp {
            digest: "digest".into(),
            at: "2026-01-01T00:00:00Z".into(),
        });
        first.run_dismissed = Some("dismissed".into());
        let mut second = make_node(NodeKind::Image, "Second".into(), 300.0, 0.0);
        second.id = "second".into();
        second.data.asset_id = Some("asset-2".into());
        let mut outside = make_node(NodeKind::Image, "Outside".into(), 600.0, 0.0);
        outside.id = "outside".into();
        let mut moka = project(Some(first));
        moka.canvas[0].nodes.extend([second, outside]);
        moka.canvas[0].edges = vec![
            WorkflowEdge {
                id: "internal-edge".into(),
                source: EdgeEndpoint {
                    node_id: "first".into(),
                    port_id: "out".into(),
                },
                target: EdgeEndpoint {
                    node_id: "second".into(),
                    port_id: "images".into(),
                },
                created_at: "2026-01-01T00:00:00Z".into(),
            },
            WorkflowEdge {
                id: "external-edge".into(),
                source: EdgeEndpoint {
                    node_id: "first".into(),
                    port_id: "out".into(),
                },
                target: EdgeEndpoint {
                    node_id: "outside".into(),
                    port_id: "images".into(),
                },
                created_at: "2026-01-01T00:00:00Z".into(),
            },
        ];
        let input = json!({
            "canvasId": "canvas-1",
            "nodeIds": ["first", "second"],
            "offset": {"x": 25, "y": 35}
        });
        let args = Args::new("canvas.duplicate_nodes", &input).unwrap();
        let outcome = duplicate_nodes(&moka, &args).unwrap();
        assert_eq!(
            outcome.commands.len(),
            3,
            "two cards and their internal edge"
        );

        let copies: Vec<&WorkflowNode> = outcome
            .commands
            .iter()
            .filter_map(|command| match command {
                DocumentCommand::AddNode { node, .. } => Some(node),
                _ => None,
            })
            .collect();
        assert_eq!(copies.len(), 2);
        for copy in copies {
            assert!(copy.story.is_none());
            assert!(copy.run.is_none());
            assert!(copy.run_dismissed.is_none());
            assert!(copy.data.result_slots.is_none());
            assert!(copy.data.result_node_ids.is_none());
            assert_eq!(
                copy.data.asset_id,
                moka.canvas[0]
                    .node(if copy.title == "First (copy)" {
                        "first"
                    } else {
                        "second"
                    })
                    .unwrap()
                    .data
                    .asset_id
            );
        }
        let DocumentCommand::AddEdge { edge, .. } = &outcome.commands[2] else {
            panic!("the internal edge was not copied");
        };
        assert_ne!(edge.id, "internal-edge");
        assert!(outcome.data["edgeIds"]
            .as_array()
            .unwrap()
            .contains(&json!(edge.id)));
        let new_ids: Vec<&str> = outcome.commands[..2]
            .iter()
            .map(|command| {
                let DocumentCommand::AddNode { node, .. } = command else {
                    unreachable!()
                };
                node.id.as_str()
            })
            .collect();
        assert!(new_ids.contains(&edge.source.node_id.as_str()));
        assert!(new_ids.contains(&edge.target.node_id.as_str()));
        assert!(!new_ids.contains(&"outside"));

        let (next, inverse) = apply_commands(&moka, &outcome.commands).unwrap();
        assert_eq!(next.canvas[0].nodes.len(), 5);
        assert_eq!(next.canvas[0].edges.len(), 3);
        let (undone, _) = apply_commands(&next, &inverse).unwrap();
        assert_eq!(undone, moka);
    }

    #[test]
    fn duplicate_clears_extension_outputs_without_dropping_its_asset() {
        let mut node = make_node(NodeKind::Extension, "Extension".into(), 0.0, 0.0);
        node.id = "extension".into();
        node.data.asset_id = Some("asset-current".into());
        node.data.result_slots = Some(vec![successful_slot("asset-old")]);
        node.data.result_node_ids = Some(vec!["result-card".into()]);
        node.data.extension = Some(ExtensionState {
            extension_id: "example".into(),
            definition_version: 1,
            api_version: 1,
            contract_hash: "hash".into(),
            bindings: BTreeMap::new(),
            outputs: Some(BTreeMap::from([(
                "out".into(),
                vec![ExtensionOutputValue {
                    data_type: crate::domain::DataType::Image,
                    text: None,
                    asset_id: Some("asset-output".into()),
                }],
            )])),
            run_id: Some("run-1".into()),
            outputs_updated_at: Some("2026-01-01T00:00:00Z".into()),
        });
        let moka = project(Some(node));
        let input = json!({"canvasId": "canvas-1", "nodeIds": ["extension"]});
        let args = Args::new("canvas.duplicate_nodes", &input).unwrap();
        let outcome = duplicate_nodes(&moka, &args).unwrap();
        let DocumentCommand::AddNode { node: copy, .. } = &outcome.commands[0] else {
            panic!("duplication returned another command");
        };
        assert_eq!(copy.data.asset_id.as_deref(), Some("asset-current"));
        assert!(copy.data.result_slots.is_none());
        assert!(copy.data.result_node_ids.is_none());
        let extension = copy.data.extension.as_ref().unwrap();
        assert!(extension.outputs.is_none());
        assert!(extension.run_id.is_none());
        assert!(extension.outputs_updated_at.is_none());
        assert_eq!(extension.extension_id, "example");
    }
}
