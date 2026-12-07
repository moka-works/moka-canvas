//! Local rework filed on the card that asked for it.
//!
//! Cutting, dividing, resampling and tilting are arithmetic — [`super::operate`]
//! does all four and files what it makes beside the picture it was given. What
//! this adds is the other half of a rework: the answer does not sit in the
//! library as an orphan, it joins the candidates of the card whose picture was
//! worked on, carrying where it came from.
//!
//! Nothing here asks a model anything, so there is no run to stamp the card
//! with and no request whose inputs could have moved while it was answered.
//! The card keeps what it shows, keeps its stamp, and keeps its link to a
//! story; a local result is one more thing to choose between, and choosing is
//! [`crate::story::adopt`]'s business. What a candidate made here does carry is
//! the picture it was made from and the parameters it was made with, which is
//! what that choice checks it against.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{operate, Operator, OperatorRequest};
use crate::domain::validate::MAX_RESULT_SLOTS;
use crate::domain::{
    new_id, AssetId, DocumentCommand, MokaFile, NodeKind, NodePatch, ResourceEntry, ResultSlot,
    ResultSlotSource, ResultSlotStatus, WorkflowNode,
};
use crate::project::{ProjectError, ProjectStore};
use crate::workflow::digest::{canonical_json, fnv1a64};
use crate::workflow::runner::slot_id;

/// What a candidate's source says when this machine made it rather than a model.
pub const LOCAL_SOURCE_KIND: &str = "local";

/// The version a local candidate's digest is taken under.
///
/// Its own name rather than the run digest's: the two are identities of
/// different things — one of the request a model was sent, one of the ask this
/// machine answered — and a future change to either must not silently read as
/// the other.
pub const LOCAL_DIGEST_VERSION: &str = "canvas-local-op:v1";

/// The card is not linked to a picture, or holds none.
pub const CANVAS_LOCAL_NO_ASSET: &str = "CANVAS_LOCAL_NO_ASSET";

/// One ask: which card, which tool, and what to tell the tool.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalResultRequest {
    pub canvas_id: String,
    pub node_id: String,
    /// A tool nobody has is refused here rather than guessed at, so the answer
    /// names the word that was not a tool.
    pub tool: Operator,
    #[serde(default)]
    pub params: Value,
}

/// What the card holds once the work is done.
///
/// The slots are the whole list the card now carries, numbered as they stand,
/// so a client that applies this is applying what the document says rather
/// than appending a second time.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalResultReport {
    pub slots: Vec<ResultSlot>,
    /// The new assets, in the order the tool made them: a division reads
    /// left-to-right then top-to-bottom.
    pub entries: Vec<ResourceEntry>,
    pub revision: i32,
    pub updated_at: String,
}

/// Runs one picture tool on a card's own current result and files what it made
/// as candidates on that card.
///
/// All of it or none of it: a candidate that cannot be listed would leave a
/// file in the library nothing points at, so the pieces are taken back when the
/// card has no room for them.
pub async fn file_local_result(
    store: &dyn ProjectStore,
    request: LocalResultRequest,
) -> Result<LocalResultReport, ProjectError> {
    let LocalResultRequest {
        canvas_id,
        node_id,
        tool,
        params,
    } = request;
    let opened = current(store).await?;
    let subject = current_picture(&opened.moka, &canvas_id, &node_id)?;

    let made = operate(
        store,
        OperatorRequest {
            tool,
            asset_id: subject.clone(),
            params: params.clone(),
        },
    )
    .await?;

    // The tool filed its pieces, so the document has moved on: the card is read
    // again rather than carried over, and the write is made against the
    // revision the document stands at now.
    let opened = current(store).await?;
    let node = node_of(&opened.moka, &canvas_id, &node_id)?;
    // One local run for one local ask, so every piece of a division names the
    // same thing. It is made here rather than borrowed from anything: nothing
    // ran, so there is no run to point at.
    let run_id = new_id();
    let digest = local_digest(tool, &params, &subject);
    let candidates: Vec<ResultSlot> = made
        .entries
        .iter()
        .map(|entry| candidate(entry, tool, &params, &subject, &run_id, &digest))
        .collect();

    let slots = match file_candidates(node.data.result_slots.as_deref().unwrap_or(&[]), candidates)
    {
        Ok(slots) => slots,
        Err(error) => {
            // The pieces are already in the library and nothing points at them,
            // so a candidate that cannot be listed would leave a file nobody can
            // reach from the card. They are taken back, which is the same rule
            // the tool keeps for a division that cannot be filed whole.
            for entry in made.entries.iter().rev() {
                let _ = store.remove_asset(&entry.id).await;
            }
            return Err(error);
        }
    };

    let mut data = node.data.clone();
    data.result_slots = Some(slots.clone());
    // A plain patch, which is what keeps the card's run stamp and its dismissal
    // out of this write: a local result joins the candidates and takes nothing
    // over. The story is not named here at all.
    let saved = store
        .apply_commands(
            opened.moka.metadata.revision,
            vec![DocumentCommand::UpdateNode {
                canvas_id: canvas_id.clone(),
                node_id: node_id.clone(),
                patch: NodePatch {
                    data: Some(data),
                    ..NodePatch::default()
                },
            }],
        )
        .await?;

    Ok(LocalResultReport {
        slots,
        entries: made.entries,
        revision: saved.revision,
        updated_at: saved.updated_at,
    })
}

/// The identity of one local ask: the tool, the parameters as they were given,
/// and the picture they were given for.
///
/// The same ask on the same picture is the same ask, which is the whole of what
/// a digest is for here — a reader can tell a candidate made twice from one
/// made from something else, and nothing in the result depends on when it ran.
pub fn local_digest(tool: Operator, params: &Value, from: &AssetId) -> String {
    fnv1a64(&canonical_json(&serde_json::json!({
        "version": LOCAL_DIGEST_VERSION,
        "tool": tool.label(),
        "params": params,
        "fromAssetId": from,
    })))
}

async fn current(store: &dyn ProjectStore) -> Result<crate::project::OpenProject, ProjectError> {
    store
        .current()
        .await?
        .ok_or_else(|| ProjectError::domain("PROJECT_NOT_OPEN", "No project is open"))
}

/// The card a local result is filed on, and the one a segment repaint is
/// filed on: the same lookup, so the two cannot disagree about what a canvas
/// or a card is.
pub(crate) fn node_of<'a>(
    moka: &'a MokaFile,
    canvas_id: &str,
    node_id: &str,
) -> Result<&'a WorkflowNode, ProjectError> {
    let canvas = moka.canvas(canvas_id).ok_or_else(|| {
        ProjectError::domain(
            "CANVAS_NOT_FOUND",
            format!("canvas {canvas_id} does not exist"),
        )
    })?;
    canvas.node(node_id).ok_or_else(|| {
        ProjectError::domain(
            "NODE_NOT_FOUND",
            format!("node {node_id} does not exist on canvas {}", canvas.id),
        )
    })
}

/// The picture the card shows, which is the one a tool is asked to work on.
///
/// The primary result when a run made one, and otherwise the file the card
/// holds — which is the same picture either way, since a run that claims a card
/// writes its answer there. A card of another kind, or one holding nothing at
/// all, is refused here rather than handed to a tool that would say it more
/// obscurely.
fn current_picture(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
) -> Result<AssetId, ProjectError> {
    let node = node_of(moka, canvas_id, node_id)?;
    if node.kind != NodeKind::Image {
        return Err(ProjectError::domain(
            "UNSUPPORTED_MEDIA_TYPE",
            format!(
                "card {} is a {} card, and these tools work on a picture",
                node.id,
                node.kind.as_str()
            ),
        ));
    }
    node.data
        .result_slots
        .iter()
        .flatten()
        .find(|slot| slot.is_primary && slot.status == ResultSlotStatus::Succeeded)
        .and_then(|slot| slot.asset_id.clone())
        .or_else(|| node.data.asset_id.clone())
        .ok_or_else(|| {
            ProjectError::domain(
                CANVAS_LOCAL_NO_ASSET,
                format!(
                    "card {} holds no picture to work on: it shows no result and has no file of its own",
                    node.id
                ),
            )
        })
}

/// One candidate per piece, in the order the tool made them.
fn candidate(
    entry: &ResourceEntry,
    tool: Operator,
    params: &Value,
    subject: &AssetId,
    run_id: &str,
    digest: &str,
) -> ResultSlot {
    ResultSlot {
        // Numbered where the list it joins is numbered.
        id: String::new(),
        status: ResultSlotStatus::Succeeded,
        asset_id: Some(entry.id.clone()),
        text: None,
        error: None,
        // Beside the result the card shows, never in place of it: a cut of a
        // picture is a thing to choose between, not the card's new answer.
        is_primary: false,
        run_id: Some(run_id.to_string()),
        digest: Some(digest.to_string()),
        source: Some(ResultSlotSource {
            kind: LOCAL_SOURCE_KIND.to_string(),
            tool: tool.label().to_string(),
            params: params.clone(),
            from_asset_id: subject.clone(),
        }),
    }
}

/// The list the card carries once the new candidates join it.
///
/// What falls off when the list is full is the oldest result that is not the
/// one the card shows — the same rule a run's answers are kept by, so a card
/// under this ceiling is one no run can be started for. A candidate that was
/// just made is never what falls off, and neither is the primary: where the
/// room cannot be made without taking one of those, the whole ask is refused
/// rather than half-done.
///
/// Shared with a segment repaint, which files its new film the same way.
pub(crate) fn file_candidates(
    existing: &[ResultSlot],
    candidates: Vec<ResultSlot>,
) -> Result<Vec<ResultSlot>, ProjectError> {
    let mut kept = existing.to_vec();
    let overflow = (kept.len() + candidates.len()).saturating_sub(MAX_RESULT_SLOTS);
    if overflow > 0 {
        let droppable: Vec<usize> = kept
            .iter()
            .enumerate()
            .filter(|(_, slot)| !slot.is_primary)
            .map(|(index, _)| index)
            .collect();
        if droppable.len() < overflow {
            return Err(ProjectError::domain(
                "RESULT_SLOT_LIMIT",
                format!(
                    "{} candidates were made and the card already holds {} results, {} of which could make way; a card lists at most {MAX_RESULT_SLOTS} results",
                    candidates.len(),
                    kept.len(),
                    droppable.len()
                ),
            ));
        }
        for index in droppable.into_iter().take(overflow).rev() {
            kept.remove(index);
        }
    }
    kept.extend(candidates);
    for (index, slot) in kept.iter_mut().enumerate() {
        slot.id = slot_id(index);
    }
    Ok(kept)
}
