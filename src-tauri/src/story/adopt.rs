//! Manual adoption of linked canvas results into their live story slots.
//!
//! The planner reads the document handed to the command runner, never a snapshot
//! held by an open menu. It expands multi-file takes, validates every selected
//! card before returning any commands, and merges repeated targets through a
//! working slot so one card cannot overwrite another card's take in the same
//! batch.
//!
//! Two entries sit on top of that planner and share its checks:
//!
//! * [`guarded_adopt`] turns one chosen card candidate into the story's current
//!   take, re-validating freshness, production status and take-set completeness
//!   against the live document;
//! * [`plan_archive`] is what a run calls once its result is already committed
//!   to the card, to file a fresh production result without asking anybody.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::domain::story::{
    current_take, same_take_assets, slot_with_current, target_key, with_take, StoryDocument,
    StoryPending, StorySlot, StorySlotTarget, StoryTake, StoryVoiceRead, MAX_IMAGES_PER_ASK,
    MAX_TAKES_PER_SLOT,
};
use crate::domain::{
    now_iso, DocumentCommand, MokaFile, NodeId, NodeKind, ResultSlot, ResultSlotStatus,
    StoryLinkMode, WorkflowNode,
};

pub const CANVAS_ADOPT_NOT_LINKED: &str = "CANVAS_ADOPT_NOT_LINKED";
pub const CANVAS_ADOPT_TARGET_INVALID: &str = "CANVAS_ADOPT_TARGET_INVALID";
pub const CANVAS_ADOPT_ASSET_MISSING: &str = "CANVAS_ADOPT_ASSET_MISSING";
pub const CANVAS_ADOPT_MEDIA_MISMATCH: &str = "CANVAS_ADOPT_MEDIA_MISMATCH";
pub const CANVAS_ADOPT_INCOMPLETE: &str = "CANVAS_ADOPT_INCOMPLETE";
/// The card is a draft, or its link no longer names a live production target.
pub const CANVAS_ADOPT_NOT_PRODUCTION: &str = "CANVAS_ADOPT_NOT_PRODUCTION";
/// The chosen candidate is not there, or is not one that succeeded.
pub const CANVAS_ADOPT_SLOT_INVALID: &str = "CANVAS_ADOPT_SLOT_INVALID";
/// The chosen candidate was made from inputs the card no longer has.
pub const CANVAS_ADOPT_STALE: &str = "CANVAS_ADOPT_STALE";
/// The chosen candidate was made on this machine from a picture the card no
/// longer holds.
pub const CANVAS_ADOPT_SOURCE_GONE: &str = "CANVAS_ADOPT_SOURCE_GONE";
/// The card's current inputs cannot be resolved, so a stamped candidate cannot
/// be shown to be fresh.
pub const CANVAS_ADOPT_DIGEST_UNKNOWN: &str = "CANVAS_ADOPT_DIGEST_UNKNOWN";
/// Another run stamped the card after this one started, so the answer this run
/// produced is not what the card shows.
pub const CANVAS_ARCHIVE_NOT_CLAIMED: &str = "CANVAS_ARCHIVE_NOT_CLAIMED";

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

// ---------------------------------------------------------------------------
// Guarded adoption
// ---------------------------------------------------------------------------

/// What a guarded call reads out of the live document before it decides.
struct Live<'a> {
    canvas: &'a crate::domain::CanvasDocument,
    node: &'a WorkflowNode,
    link: &'a crate::domain::StoryNodeLink,
    story: &'a StoryDocument,
}

/// The card, its link and the story it names, all read from the document as it
/// stands right now rather than from anything a caller was holding.
fn live_target<'a>(
    moka: &'a MokaFile,
    canvas_id: &str,
    node_id: &str,
) -> Result<Live<'a>, AdoptError> {
    let canvas = moka.canvas(canvas_id).ok_or_else(|| {
        AdoptError::new(
            "CANVAS_NOT_FOUND",
            format!("canvas {canvas_id} does not exist"),
            json!({"canvasId": canvas_id}),
        )
    })?;
    let node = canvas.node(node_id).ok_or_else(|| {
        AdoptError::new(
            "NODE_NOT_FOUND",
            format!("node {node_id} does not exist on canvas {}", canvas.id),
            json!({"canvasId": canvas.id, "nodeId": node_id}),
        )
    })?;
    let link = node.story.as_ref().ok_or_else(|| {
        AdoptError::new(
            CANVAS_ADOPT_NOT_LINKED,
            format!("node {} is not linked to a story slot", node.id),
            json!({"canvasId": canvas.id, "nodeId": node.id}),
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
                json!({"canvasId": canvas_id, "nodeId": node_id}),
            )
        })?;
    if link.story_id != story_id {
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
    let story = moka
        .stories
        .iter()
        .flatten()
        .find(|story| story.id == story_id)
        .ok_or_else(|| {
            AdoptError::new(
                "STORY_NOT_FOUND",
                format!("story {story_id} does not exist"),
                json!({"canvasId": canvas_id, "storyId": story_id, "nodeId": node_id}),
            )
        })?;
    Ok(Live {
        canvas,
        node,
        link,
        story,
    })
}

/// Only a production link whose target still names a live place may be filed.
fn checked_production(live: &Live<'_>, canvas_id: &str) -> Result<(), AdoptError> {
    if live.link.mode != StoryLinkMode::Production {
        return Err(AdoptError::new(
            CANVAS_ADOPT_NOT_PRODUCTION,
            format!(
                "node {} is linked as a draft, so it cannot become the story's current take",
                live.node.id
            ),
            json!({
                "canvasId": canvas_id,
                "nodeId": live.node.id,
                "storyId": live.link.story_id,
                "mode": live.link.mode,
            }),
        ));
    }
    live.story.strict_target(&live.link.target).map_err(|_| {
        AdoptError::new(
            CANVAS_ADOPT_TARGET_INVALID,
            format!(
                "story target {} no longer exists for node {}",
                target_key(&live.link.target),
                live.node.id
            ),
            json!({
                "canvasId": canvas_id,
                "storyId": live.link.story_id,
                "nodeId": live.node.id,
                "target": live.link.target,
            }),
        )
    })
}

/// The cards one guarded call has to judge: the card itself, or every card of
/// the take set it belongs to, in part order and with no part missing.
fn group_of<'a>(
    canvas: &'a crate::domain::CanvasDocument,
    link: &crate::domain::StoryNodeLink,
    node: &'a WorkflowNode,
) -> Result<Vec<&'a WorkflowNode>, AdoptError> {
    let Some(take_set) = link.take_set.as_ref() else {
        return Ok(vec![node]);
    };
    if !matches!(link.target, StorySlotTarget::ActVideo { .. }) {
        return Err(incomplete(
            &canvas.id,
            node,
            "a take set is valid only for an actVideo target",
            json!({"takeSetId": take_set.id}),
        ));
    }
    let expected = take_set.expected_parts;
    let mut by_part: BTreeMap<u32, &'a WorkflowNode> = BTreeMap::new();
    for other in &canvas.nodes {
        let Some(other_link) = other.story.as_ref() else {
            continue;
        };
        if other_link.story_id != link.story_id || other_link.target != link.target {
            continue;
        }
        let Some(other_set) = other_link.take_set.as_ref() else {
            continue;
        };
        if other_set.id != take_set.id {
            continue;
        }
        if other_set.expected_parts != expected || expected == 0 || other_set.part >= expected {
            return Err(incomplete(
                &canvas.id,
                other,
                format!(
                    "take set {} has missing, duplicate, or inconsistent parts",
                    take_set.id
                ),
                json!({
                    "takeSetId": take_set.id,
                    "expectedParts": expected,
                    "part": other_set.part,
                    "nodeExpectedParts": other_set.expected_parts,
                }),
            ));
        }
        if by_part.insert(other_set.part, other).is_some() {
            return Err(incomplete(
                &canvas.id,
                other,
                format!(
                    "take set {} names part {} twice",
                    take_set.id, other_set.part
                ),
                json!({
                    "takeSetId": take_set.id,
                    "expectedParts": expected,
                    "part": other_set.part,
                }),
            ));
        }
    }
    let missing: Vec<u32> = (0..expected)
        .filter(|part| !by_part.contains_key(part))
        .collect();
    if !missing.is_empty() {
        let named: Vec<String> = missing.iter().map(|part| (part + 1).to_string()).collect();
        return Err(incomplete(
            &canvas.id,
            node,
            format!(
                "take set {} is incomplete: part(s) {} of {expected} are missing",
                take_set.id,
                named.join(", ")
            ),
            json!({
                "takeSetId": take_set.id,
                "expectedParts": expected,
                "missingParts": missing,
                "foundParts": by_part.keys().copied().collect::<Vec<_>>(),
            }),
        ));
    }
    Ok(by_part.into_values().collect())
}

/// The cards a guarded call has to judge, by id, for a caller that resolves
/// their current inputs before it asks.
pub fn linked_group(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
) -> Result<Vec<NodeId>, AdoptError> {
    let live = live_target(moka, canvas_id, node_id)?;
    Ok(group_of(live.canvas, live.link, live.node)?
        .into_iter()
        .map(|node| node.id.clone())
        .collect())
}

/// The candidate a guarded call adopts: the named slot, or the one the card
/// shows. `None` for a card that keeps no result list at all, which is a card
/// holding a file somebody put there rather than a run made.
fn chosen_result<'a>(
    node: &'a WorkflowNode,
    canvas_id: &str,
    slot_id: Option<&str>,
) -> Result<Option<&'a ResultSlot>, AdoptError> {
    let slots = node.data.result_slots.as_deref().unwrap_or(&[]);
    match slot_id {
        Some(id) => {
            let slot = slots.iter().find(|slot| slot.id == id).ok_or_else(|| {
                AdoptError::new(
                    CANVAS_ADOPT_SLOT_INVALID,
                    format!("node {} has no result slot {id}", node.id),
                    json!({"canvasId": canvas_id, "nodeId": node.id, "slotId": id}),
                )
            })?;
            if slot.status != ResultSlotStatus::Succeeded {
                return Err(AdoptError::new(
                    CANVAS_ADOPT_SLOT_INVALID,
                    format!(
                        "result slot {id} of node {} is {:?}, not succeeded",
                        node.id, slot.status
                    ),
                    json!({
                        "canvasId": canvas_id,
                        "nodeId": node.id,
                        "slotId": id,
                        "status": slot.status,
                    }),
                ));
            }
            Ok(Some(slot))
        }
        None => match slots.iter().find(|slot| slot.is_primary) {
            Some(slot) if slot.status != ResultSlotStatus::Succeeded => Err(AdoptError::new(
                CANVAS_ADOPT_SLOT_INVALID,
                format!(
                    "the result node {} shows is {:?}, not succeeded",
                    node.id, slot.status
                ),
                json!({
                    "canvasId": canvas_id,
                    "nodeId": node.id,
                    "slotId": slot.id,
                    "status": slot.status,
                }),
            )),
            Some(slot) => Ok(Some(slot)),
            None => Ok(None),
        },
    }
}

/// Whether the chosen candidate was made from the inputs the card has now.
///
/// A result that records no inputs at all — a picture placed on a card by hand,
/// a document written before runs were stamped — has no claim to freshness to
/// check, and refusing it would leave the plain card unadoptable. A result that
/// does record them is refused whenever the card's current inputs cannot be
/// resolved, because then nobody can tell a fresh result from a late one.
fn checked_fresh(
    node: &WorkflowNode,
    slot: Option<&ResultSlot>,
    current: Option<&str>,
    canvas_id: &str,
) -> Result<(), AdoptError> {
    let recorded = slot.and_then(|slot| slot.digest.as_deref());
    match (current, recorded) {
        (Some(current), Some(recorded)) if current == recorded => Ok(()),
        (Some(current), recorded) => Err(AdoptError::new(
            CANVAS_ADOPT_STALE,
            format!(
                "result {} of node {} was made from inputs {}, but the card's current inputs are {current}",
                slot.map(|slot| slot.id.as_str()).unwrap_or("shown"),
                node.id,
                recorded.unwrap_or("none recorded")
            ),
            json!({
                "canvasId": canvas_id,
                "nodeId": node.id,
                "slotId": slot.map(|slot| slot.id.clone()),
                "expectedDigest": current,
                "slotDigest": recorded,
            }),
        )),
        (None, Some(recorded)) => Err(AdoptError::new(
            CANVAS_ADOPT_DIGEST_UNKNOWN,
            format!(
                "result {} of node {} was made from inputs {recorded}, but the card's current inputs cannot be resolved, so it cannot be shown to be fresh",
                slot.map(|slot| slot.id.as_str()).unwrap_or("shown"),
                node.id
            ),
            json!({
                "canvasId": canvas_id,
                "nodeId": node.id,
                "slotId": slot.map(|slot| slot.id.clone()),
                "slotDigest": recorded,
            }),
        )),
        (None, None) => Ok(()),
    }
}

/// Where a candidate came from when this machine made it rather than a model.
///
/// Read off the candidate itself rather than off a caller: a source that says
/// anything other than `local` is left to the ordinary rules, because a card
/// that claimed a local result without one would be claiming an exemption from
/// a check it has not passed.
fn local_source(slot: Option<&ResultSlot>) -> Option<&crate::domain::ResultSlotSource> {
    slot.and_then(|slot| slot.source.as_ref())
        .filter(|source| source.kind == crate::imaging::local::LOCAL_SOURCE_KIND)
}

/// Every picture the card holds right now: the file it shows, and the file of
/// every result that succeeded.
fn held_assets(node: &WorkflowNode) -> BTreeSet<String> {
    let mut held = BTreeSet::new();
    if let Some(asset_id) = node.data.asset_id.as_deref() {
        held.insert(asset_id.to_string());
    }
    for slot in node.data.result_slots.iter().flatten() {
        if slot.status != ResultSlotStatus::Succeeded {
            continue;
        }
        if let Some(asset_id) = slot.asset_id.as_deref() {
            held.insert(asset_id.to_string());
        }
    }
    held
}

/// Whether a local candidate was made from a picture the card still holds.
///
/// A local result has no request behind it: nothing was sent and no model
/// answered, so there is no input digest to compare with the card's and
/// [`checked_fresh`] has nothing to say about it — that rule stays what it is
/// for the results a model made. What such a candidate does claim is the
/// picture it was made from, and that claim is checked here against what the
/// card holds now. A cut of a picture the card has since dropped is refused
/// with both named, so a reader can see what it was made from and what is there
/// instead.
fn checked_source(
    node: &WorkflowNode,
    slot: Option<&ResultSlot>,
    canvas_id: &str,
) -> Result<(), AdoptError> {
    let Some(source) = local_source(slot) else {
        return Ok(());
    };
    let held = held_assets(node);
    if held.contains(&source.from_asset_id) {
        return Ok(());
    }
    let slot_id = slot.map(|slot| slot.id.clone());
    let held_now = if held.is_empty() {
        "nothing".to_string()
    } else {
        held.iter().cloned().collect::<Vec<_>>().join(", ")
    };
    Err(AdoptError::new(
        CANVAS_ADOPT_SOURCE_GONE,
        format!(
            "result {} of card {} was made from asset {}, which the card no longer holds; it holds {held_now} now",
            slot_id.as_deref().unwrap_or("shown"),
            node.id,
            source.from_asset_id,
        ),
        json!({
            "canvasId": canvas_id,
            "nodeId": node.id,
            "slotId": slot_id,
            "fromAssetId": source.from_asset_id,
            "heldAssetIds": held,
        }),
    ))
}

/// Turns one chosen card candidate into the story's current take.
///
/// The one entry that moves a card's candidate into a story, and it re-reads
/// the live document on every call: the link's production status, the target,
/// the media, the chosen candidate and — for a take set — every part's
/// completeness and freshness. The planning itself is [`plan`]'s, run against a
/// document whose cards have been pointed at the chosen candidates, so a
/// guarded call can never accept something the ordinary adoption would refuse.
pub fn guarded_adopt(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
    result_slot_id: Option<&str>,
    current_digest: Option<&str>,
) -> Result<AdoptPlan, AdoptError> {
    let mut current_digests = BTreeMap::new();
    if let Some(digest) = current_digest {
        current_digests.insert(node_id.to_string(), digest.to_string());
    }
    guarded_adopt_with_digests(moka, canvas_id, node_id, result_slot_id, &current_digests)
}

/// [`guarded_adopt`] for a caller that resolved the current inputs of every
/// card of a take set, not only of the one it names.
pub fn guarded_adopt_with_digests(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
    result_slot_id: Option<&str>,
    current_digests: &BTreeMap<NodeId, String>,
) -> Result<AdoptPlan, AdoptError> {
    let live = live_target(moka, canvas_id, node_id)?;
    checked_production(&live, canvas_id)?;
    let group = group_of(live.canvas, live.link, live.node)?;

    let mut chosen: Vec<(NodeId, String)> = Vec::with_capacity(group.len());
    for part in &group {
        let slot_id = (part.id == node_id).then_some(result_slot_id).flatten();
        let slot = chosen_result(part, canvas_id, slot_id)?;
        // A candidate this machine made is judged by the picture it was made
        // from, not by the inputs of a request that never happened; a result a
        // model made is judged by the inputs the card has now. Both are checked
        // against the live document, and neither can skip the other checks
        // below: the link, the target, the medium and the take set are read the
        // same way for either.
        if local_source(slot).is_none() {
            checked_fresh(
                part,
                slot,
                current_digests.get(&part.id).map(String::as_str),
                canvas_id,
            )?;
        }
        checked_source(part, slot, canvas_id)?;
        let asset_id = match slot.and_then(|slot| slot.asset_id.clone()) {
            Some(asset_id) => asset_id,
            None => part.data.asset_id.clone().ok_or_else(|| {
                AdoptError::new(
                    CANVAS_ADOPT_ASSET_MISSING,
                    format!("node {} has no current result asset", part.id),
                    json!({"canvasId": canvas_id, "nodeId": part.id}),
                )
            })?,
        };
        checked_asset_id(moka, canvas_id, part, &live.link.target, &asset_id)?;
        chosen.push((part.id.clone(), asset_id));
    }

    // The planner reads what a card shows, so the cards are pointed at the
    // chosen candidates in a copy of the document it is handed. Nothing else
    // changes, and the copy is thrown away.
    let mut pointed = moka.clone();
    {
        let canvas = pointed
            .canvas_mut(canvas_id)
            .expect("the canvas was just read");
        for (id, asset_id) in &chosen {
            if let Some(node) = canvas.nodes.iter_mut().find(|node| node.id == *id) {
                node.data.asset_id = Some(asset_id.clone());
            }
        }
    }
    let mut planned = plan(&pointed, canvas_id, &[node_id.to_string()])?;
    // Adopting through this entry is a choice, so a set that was waiting for
    // one is settled here: every waiting drawing joins the place and the one in
    // use stays last. The menu's own batch path leaves a waiting set standing,
    // because it adopts cards rather than answering a set.
    for command in planned.commands.iter_mut() {
        if let DocumentCommand::SetStorySlot { slot, .. } = command {
            if slot.pending.is_some() {
                let (settled, mut settled_warnings) = settle_pending(slot.clone());
                *slot = settled;
                planned.warnings.append(&mut settled_warnings);
            }
        }
    }
    if let Some(map) = planned.data.as_object_mut() {
        map.insert("guarded".into(), json!(true));
        map.insert("resultSlotId".into(), json!(result_slot_id));
        map.insert(
            "chosen".into(),
            json!(chosen
                .iter()
                .map(|(node_id, asset_id)| json!({"nodeId": node_id, "assetId": asset_id}))
                .collect::<Vec<_>>()),
        );
    }
    Ok(planned)
}

/// The place a waiting set becomes once a choice is made.
///
/// Every waiting drawing joins the place's takes, the one already in use stays
/// last so it remains the take in use, and the set itself is let go. A drawing
/// the place already keeps is not kept twice.
fn settle_pending(slot: StorySlot) -> (StorySlot, Vec<String>) {
    let mut warnings = Vec::new();
    let Some(pending) = slot.pending.clone() else {
        return (slot, warnings);
    };
    let in_use = current_take(&slot).cloned();
    let mut ordered: Vec<StoryTake> = slot
        .takes
        .iter()
        .filter(|take| {
            in_use
                .as_ref()
                .is_none_or(|held| !same_take_assets(held, &take.asset_ids))
        })
        .cloned()
        .collect();
    for take in &pending.takes {
        if in_use
            .as_ref()
            .is_some_and(|held| same_take_assets(held, &take.asset_ids))
        {
            continue;
        }
        if !ordered
            .iter()
            .any(|held| same_take_assets(held, &take.asset_ids))
        {
            ordered.push(take.clone());
        }
    }
    if let Some(take) = in_use {
        ordered.push(take);
    }
    if ordered.len() > MAX_TAKES_PER_SLOT {
        let overflow = ordered.len() - MAX_TAKES_PER_SLOT;
        warnings.push(format!(
            "Settling the waiting drawings lets go of {overflow} oldest take(s) to keep at most {MAX_TAKES_PER_SLOT} takes"
        ));
        ordered.drain(0..overflow);
    }
    (
        StorySlot {
            takes: ordered,
            pending: None,
        },
        warnings,
    )
}

// ---------------------------------------------------------------------------
// Automatic archive
// ---------------------------------------------------------------------------

/// What filing a run's committed result into the story would write.
#[derive(Debug, Default)]
pub struct ArchivePlan {
    pub commands: Vec<DocumentCommand>,
    pub data: Value,
    pub warnings: Vec<String>,
}

/// Files the result a run has already committed to a card into the story slot
/// the card is linked to.
///
/// Called only after the card result itself is written, and only ever reads the
/// live document: a result whose inputs moved while it ran stays a candidate on
/// the card, and a card another run has stamped since is not this run's to file.
pub fn plan_archive(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
    run_id: &str,
    committed_digest: &str,
    current_digests: &BTreeMap<NodeId, String>,
) -> Result<ArchivePlan, AdoptError> {
    let live = live_target(moka, canvas_id, node_id)?;
    checked_production(&live, canvas_id)?;

    // A card another run stamped after this one started is showing that run's
    // answer; this one's answer is a candidate beside it.
    let stamped = live.node.run.as_ref().map(|stamp| stamp.digest.as_str());
    if stamped != Some(committed_digest) {
        return Err(AdoptError::new(
            CANVAS_ARCHIVE_NOT_CLAIMED,
            format!(
                "card {} now carries the inputs of another run ({}), so the result this run made is not what the card shows",
                live.node.id,
                stamped.unwrap_or("none")
            ),
            json!({
                "canvasId": canvas_id,
                "nodeId": live.node.id,
                "runId": run_id,
                "committedDigest": committed_digest,
                "cardDigest": stamped,
            }),
        ));
    }
    match current_digests.get(node_id) {
        Some(current) if current == committed_digest => {}
        Some(current) => {
            return Err(AdoptError::new(
                CANVAS_ADOPT_STALE,
                format!(
                    "card {} was run with inputs {committed_digest}, but its inputs are now {current}: the result is kept as a candidate",
                    live.node.id
                ),
                json!({
                    "canvasId": canvas_id,
                    "nodeId": live.node.id,
                    "runId": run_id,
                    "expectedDigest": committed_digest,
                    "currentDigest": current,
                }),
            ))
        }
        None => {
            return Err(AdoptError::new(
                CANVAS_ADOPT_DIGEST_UNKNOWN,
                format!(
                    "the current inputs of card {} cannot be resolved, so its fresh result cannot be shown to be current",
                    live.node.id
                ),
                json!({"canvasId": canvas_id, "nodeId": live.node.id, "runId": run_id}),
            ))
        }
    }

    let group = group_of(live.canvas, live.link, live.node)?;
    let mut asset_ids = Vec::with_capacity(group.len());
    for part in &group {
        let current = current_digests.get(&part.id).ok_or_else(|| {
            AdoptError::new(
                CANVAS_ADOPT_DIGEST_UNKNOWN,
                format!(
                    "the current inputs of card {} cannot be resolved, so its part of the take set cannot be filed",
                    part.id
                ),
                json!({
                    "canvasId": canvas_id,
                    "nodeId": part.id,
                    "takeSetId": live.link.take_set.as_ref().map(|set| set.id.clone()),
                }),
            )
        })?;
        let slot = chosen_result(part, canvas_id, None)?.ok_or_else(|| {
            AdoptError::new(
                CANVAS_ADOPT_SLOT_INVALID,
                format!("card {} holds no succeeded result to file", part.id),
                json!({"canvasId": canvas_id, "nodeId": part.id, "runId": run_id}),
            )
        })?;
        let recorded = slot.digest.as_deref();
        if recorded != Some(current.as_str()) {
            return Err(AdoptError::new(
                CANVAS_ADOPT_STALE,
                format!(
                    "result {} of card {} was made from inputs {}, but its inputs are now {current}: the take set is not filed",
                    slot.id,
                    part.id,
                    recorded.unwrap_or("none recorded")
                ),
                json!({
                    "canvasId": canvas_id,
                    "nodeId": part.id,
                    "slotId": slot.id,
                    "expectedDigest": current,
                    "slotDigest": recorded,
                }),
            ));
        }
        let asset_id = slot.asset_id.clone().ok_or_else(|| {
            AdoptError::new(
                CANVAS_ADOPT_ASSET_MISSING,
                format!("result {} of card {} holds no file", slot.id, part.id),
                json!({"canvasId": canvas_id, "nodeId": part.id, "slotId": slot.id}),
            )
        })?;
        checked_asset_id(moka, canvas_id, part, &live.link.target, &asset_id)?;
        asset_ids.push(asset_id);
    }

    let original = live.story.strict_slot(&live.link.target).map_err(|_| {
        AdoptError::new(
            CANVAS_ADOPT_TARGET_INVALID,
            format!(
                "story target {} no longer exists",
                target_key(&live.link.target)
            ),
            json!({
                "canvasId": canvas_id,
                "storyId": live.link.story_id,
                "target": live.link.target,
            }),
        )
    })?;
    let created_at = now_iso();
    let note = Some(format!("Archived from canvas {canvas_id}"));
    let mut warnings = Vec::new();

    // Several drawings from one ask are not a story's choice yet: they wait as
    // pending for the reader to pick the main picture, and the current take is
    // left exactly as it was.
    //
    // Only what this run made is looked at, and a candidate a local tool made is
    // never among it: those carry a run id this machine made for itself, which
    // is not the id any run was given. Nothing is filed for a local result
    // without somebody choosing it.
    let candidates: Vec<&ResultSlot> = live
        .node
        .data
        .result_slots
        .iter()
        .flatten()
        .filter(|slot| {
            slot.run_id.as_deref() == Some(run_id)
                && slot.status == ResultSlotStatus::Succeeded
                && slot.asset_id.is_some()
        })
        .collect();
    let takes_pictures = matches!(
        live.link.target,
        StorySlotTarget::Element { .. } | StorySlotTarget::Keyframe { .. }
    );
    let pending = (live.link.take_set.is_none() && takes_pictures && candidates.len() > 1)
        .then(|| {
            let mut takes = Vec::with_capacity(candidates.len());
            for slot in candidates.iter().take(MAX_IMAGES_PER_ASK) {
                let asset_id = slot
                    .asset_id
                    .clone()
                    .expect("a candidate was filtered on holding a file");
                checked_asset_id(moka, canvas_id, live.node, &live.link.target, &asset_id)?;
                takes.push(StoryTake {
                    asset_ids: vec![asset_id],
                    job_id: Some(run_id.to_string()),
                    item_id: Some(node_id.to_string()),
                    note: note.clone(),
                    in_ms: None,
                    out_ms: None,
                    created_at: created_at.clone(),
                });
            }
            if candidates.len() > takes.len() {
                warnings.push(format!(
                    "Card {} made {} drawings at once; the story waits on the first {} and the rest stay candidates on the canvas",
                    live.node.id,
                    candidates.len(),
                    takes.len()
                ));
            }
            Ok(StoryPending {
                job_id: run_id.to_string(),
                count: takes.len(),
                takes,
            })
        })
        .transpose()?;

    let (slot, status) = match pending {
        Some(pending) => (
            StorySlot {
                takes: original.takes.clone(),
                pending: Some(pending),
            },
            "pending",
        ),
        None => {
            let take = StoryTake {
                asset_ids: asset_ids.clone(),
                job_id: Some(run_id.to_string()),
                item_id: Some(node_id.to_string()),
                note: note.clone(),
                in_ms: None,
                out_ms: None,
                created_at,
            };
            let already =
                current_take(&original).is_some_and(|held| same_take_assets(held, &asset_ids));
            let known = original
                .takes
                .iter()
                .any(|held| same_take_assets(held, &asset_ids));
            if already {
                (original.clone(), "current")
            } else if known {
                (slot_with_current(original.clone(), &asset_ids), "selected")
            } else {
                if original.takes.len() >= MAX_TAKES_PER_SLOT {
                    warnings.push(format!(
                        "Archiving into {} lets go of the oldest take to keep at most {MAX_TAKES_PER_SLOT} takes",
                        target_key(&live.link.target)
                    ));
                }
                (with_take(original.clone(), take), "appended")
            }
        }
    };

    let changed = slot != original;
    let commands = if changed {
        vec![DocumentCommand::SetStorySlot {
            story_id: live.link.story_id.clone(),
            target: live.link.target.clone(),
            slot,
            read: voice_read(live.story, &live.link.target, live.node),
        }]
    } else {
        Vec::new()
    };
    Ok(ArchivePlan {
        commands,
        data: json!({
            "canvasId": canvas_id,
            "storyId": live.link.story_id,
            "nodeId": node_id,
            "runId": run_id,
            "target": live.link.target,
            "assetIds": asset_ids,
            "status": status,
            "changed": changed,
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
    checked_asset_id(moka, canvas_id, node, target, asset_id)?;
    Ok(asset_id.to_string())
}

/// The medium a target is filed in, and the kind of card that may fill it.
fn expected_medium(target: &StorySlotTarget) -> (NodeKind, &'static str) {
    match target {
        StorySlotTarget::Element { .. } | StorySlotTarget::Keyframe { .. } => {
            (NodeKind::Image, "image")
        }
        StorySlotTarget::ActVideo { .. } | StorySlotTarget::KeyframeVideo { .. } => {
            (NodeKind::Video, "video")
        }
        StorySlotTarget::ActVoice { .. }
        | StorySlotTarget::LineVoice { .. }
        | StorySlotTarget::ActMusic { .. } => (NodeKind::Audio, "audio"),
    }
}

/// Whether this card's kind and this asset's MIME may fill the target.
fn checked_asset_id(
    moka: &MokaFile,
    canvas_id: &str,
    node: &WorkflowNode,
    target: &StorySlotTarget,
    asset_id: &str,
) -> Result<(), AdoptError> {
    let asset = moka.resources.find(asset_id).ok_or_else(|| {
        AdoptError::new(
            CANVAS_ADOPT_ASSET_MISSING,
            format!("asset {asset_id} for node {} is not registered", node.id),
            json!({"canvasId": canvas_id, "nodeId": node.id, "assetId": asset_id}),
        )
    })?;
    let (kind, medium) = expected_medium(target);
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
    Ok(())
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
        CanvasDocument, GenerationSpec, NodeId, ProjectMetadata, ResourceEntry, ResourceRegistry,
        ResultSlot, ResultSlotStatus, RunStamp, StoryLinkMode, StoryNodeLink, StoryTakeSet,
        MOKA_FILE_VERSION,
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

    // -----------------------------------------------------------------------
    // Guarded adoption and automatic archive
    // -----------------------------------------------------------------------

    /// One candidate as a run leaves it on the card that made it.
    fn slot(id: &str, asset_id: &str, run_id: &str, digest: &str, primary: bool) -> ResultSlot {
        ResultSlot {
            id: id.into(),
            status: ResultSlotStatus::Succeeded,
            asset_id: Some(asset_id.into()),
            text: None,
            error: None,
            is_primary: primary,
            run_id: Some(run_id.into()),
            digest: Some(digest.into()),
            source: None,
        }
    }

    /// A card holding candidates a run made, stamped with the inputs that made
    /// them.
    fn produced(
        id: &str,
        kind: NodeKind,
        asset_id: &str,
        target: StorySlotTarget,
        slots: Vec<ResultSlot>,
        digest: &str,
    ) -> WorkflowNode {
        let mut node = linked(id, kind, asset_id, target);
        node.data.result_slots = Some(slots);
        node.run = Some(RunStamp {
            digest: digest.into(),
            at: NOW.into(),
        });
        node
    }

    fn digests(pairs: &[(&str, &str)]) -> BTreeMap<NodeId, String> {
        pairs
            .iter()
            .map(|(node_id, digest)| ((*node_id).to_string(), (*digest).to_string()))
            .collect()
    }

    fn slot_of(command: &DocumentCommand) -> &StorySlot {
        match command {
            DocumentCommand::SetStorySlot { slot, .. } => slot,
            other => panic!("an archive writes a story slot, not {other:?}"),
        }
    }

    #[test]
    fn a_guarded_adoption_takes_a_fresh_production_card_and_refuses_a_draft() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        );
        let moka = project(vec![node.clone()]);
        let current = digests(&[("image", "digest-1")]);
        let planned =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", None, &current).unwrap();
        assert_eq!(planned.commands.len(), 1);
        assert_eq!(planned.data["guarded"], json!(true));
        let (next, _) = apply_commands(&moka, &planned.commands).unwrap();
        assert_eq!(
            current_assets(&next.stories.as_ref().unwrap()[0], &element_target()),
            vec!["image-0"]
        );

        // The single-digest entry answers the same way for one card.
        assert_eq!(
            guarded_adopt(&moka, "canvas-1", "image", None, Some("digest-1"))
                .unwrap()
                .commands
                .len(),
            1
        );

        let mut draft = project(vec![node]);
        draft.canvas[0].nodes[0].story.as_mut().unwrap().mode = StoryLinkMode::Draft;
        let error =
            guarded_adopt_with_digests(&draft, "canvas-1", "image", None, &current).unwrap_err();
        assert_eq!(error.code, CANVAS_ADOPT_NOT_PRODUCTION);
        assert_eq!(error.details["nodeId"], json!("image"));
        assert_eq!(
            guarded_adopt(&draft, "canvas-1", "image", None, Some("digest-1"))
                .unwrap_err()
                .code,
            CANVAS_ADOPT_NOT_PRODUCTION
        );
    }

    #[test]
    fn adopting_settles_a_set_that_was_waiting_for_a_choice() {
        // One ask made two drawings: they wait, and the place keeps what it had.
        let node = produced(
            "image",
            NodeKind::Image,
            "image-1",
            element_target(),
            vec![
                slot("result", "image-0", "run-1", "digest-1", false),
                slot("result-2", "image-1", "run-1", "digest-1", true),
            ],
            "digest-1",
        );
        let mut moka = project(vec![node]);
        let kept = take(&["image-0"]);
        let element = &mut moka.stories.as_mut().unwrap()[0].elements[0].main;
        element.takes = vec![kept.clone()];
        element.pending = Some(StoryPending {
            job_id: "run-1".into(),
            count: 2,
            takes: vec![take(&["image-0"]), take(&["image-1"])],
        });

        let current = digests(&[("image", "digest-1")]);
        let planned =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", Some("result-2"), &current)
                .unwrap();
        let filed = slot_of(&planned.commands[0]);
        assert!(filed.pending.is_none(), "the choice is made");
        assert_eq!(
            current_take(filed).map(|take| take.asset_ids.clone()),
            Some(vec!["image-1".to_string()]),
            "the drawing that was adopted is the one in use"
        );
        assert!(
            filed
                .takes
                .iter()
                .any(|take| take.asset_ids == vec!["image-0".to_string()]),
            "the other waiting drawing is kept rather than dropped"
        );
    }

    #[test]
    fn a_result_made_from_other_inputs_is_refused_with_both_digests_named() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "old-inputs", true)],
            "old-inputs",
        );
        let moka = project(vec![node]);
        let error =
            guarded_adopt(&moka, "canvas-1", "image", None, Some("new-inputs")).unwrap_err();
        assert_eq!(error.code, CANVAS_ADOPT_STALE);
        assert_eq!(error.details["expectedDigest"], json!("new-inputs"));
        assert_eq!(error.details["slotDigest"], json!("old-inputs"));
        assert!(error.message.contains("new-inputs"), "{}", error.message);
        assert!(error.message.contains("old-inputs"), "{}", error.message);

        // A stamped result whose card has no resolvable inputs cannot be shown
        // to be fresh either.
        let unknown = guarded_adopt(&moka, "canvas-1", "image", None, None).unwrap_err();
        assert_eq!(unknown.code, CANVAS_ADOPT_DIGEST_UNKNOWN);
        assert_eq!(unknown.details["slotDigest"], json!("old-inputs"));

        // The ordinary batch is how a reader adopts a late result on purpose.
        assert_eq!(
            plan(&moka, "canvas-1", &ids(&["image"]))
                .unwrap()
                .commands
                .len(),
            1
        );
    }

    #[test]
    fn a_guarded_adoption_takes_the_candidate_it_is_told_to() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![
                slot("result", "image-0", "run-1", "digest-1", true),
                slot("result-2", "image-1", "run-2", "digest-1", false),
            ],
            "digest-1",
        );
        let moka = project(vec![node]);
        let current = digests(&[("image", "digest-1")]);
        let planned =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", Some("result-2"), &current)
                .unwrap();
        assert_eq!(planned.data["resultSlotId"], json!("result-2"));
        let (next, _) = apply_commands(&moka, &planned.commands).unwrap();
        assert_eq!(
            current_assets(&next.stories.as_ref().unwrap()[0], &element_target()),
            vec!["image-1"]
        );

        let missing =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", Some("result-9"), &current)
                .unwrap_err();
        assert_eq!(missing.code, CANVAS_ADOPT_SLOT_INVALID);

        let mut failed = moka.clone();
        let slots = failed.canvas[0].nodes[0]
            .data
            .result_slots
            .as_mut()
            .unwrap();
        slots[1].status = ResultSlotStatus::Failed;
        let refused =
            guarded_adopt_with_digests(&failed, "canvas-1", "image", Some("result-2"), &current)
                .unwrap_err();
        assert_eq!(refused.code, CANVAS_ADOPT_SLOT_INVALID);
        assert_eq!(refused.details["status"], json!("failed"));
    }

    #[test]
    fn a_result_that_is_already_the_current_take_is_an_answer_rather_than_a_refusal() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        );
        let mut moka = project(vec![node]);
        moka.stories.as_mut().unwrap()[0].elements[0].main.takes = vec![take(&["image-0"])];
        let current = digests(&[("image", "digest-1")]);
        let planned =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", None, &current).unwrap();
        assert!(planned.commands.is_empty());
        assert_eq!(planned.data["items"][0]["status"], json!("current"));
    }

    #[test]
    fn a_guarded_adoption_refuses_a_target_that_is_gone_or_a_card_of_another_medium() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        );
        let current = digests(&[("image", "digest-1")]);
        let mut deleted = project(vec![node.clone()]);
        deleted.stories.as_mut().unwrap()[0].elements.clear();
        assert_eq!(
            guarded_adopt_with_digests(&deleted, "canvas-1", "image", None, &current)
                .unwrap_err()
                .code,
            CANVAS_ADOPT_TARGET_INVALID
        );

        let mut wrong_mime = project(vec![node]);
        wrong_mime.resources.images[0].mime = Some("video/mp4".into());
        assert_eq!(
            guarded_adopt_with_digests(&wrong_mime, "canvas-1", "image", None, &current)
                .unwrap_err()
                .code,
            CANVAS_ADOPT_MEDIA_MISMATCH
        );
    }

    fn take_set_part(id: &str, part: u32, asset_id: &str, digest: &str) -> WorkflowNode {
        let mut node = produced(
            id,
            NodeKind::Video,
            asset_id,
            act_video_target(),
            vec![slot("result", asset_id, "run-1", digest, true)],
            digest,
        );
        node.story.as_mut().unwrap().take_set = Some(StoryTakeSet {
            id: "set-1".into(),
            expected_parts: 2,
            part,
        });
        node
    }

    #[test]
    fn a_take_set_missing_a_part_is_refused_by_name_by_both_entries() {
        let first = take_set_part("part-0", 0, "video-0", "digest-0");
        let moka = project(vec![first]);
        let current = digests(&[("part-0", "digest-0")]);
        let guarded =
            guarded_adopt_with_digests(&moka, "canvas-1", "part-0", None, &current).unwrap_err();
        assert_eq!(guarded.code, CANVAS_ADOPT_INCOMPLETE);
        assert_eq!(guarded.details["missingParts"], json!([1]));
        assert!(
            guarded.message.contains("part(s) 2 of 2 are missing"),
            "{}",
            guarded.message
        );

        let archive =
            plan_archive(&moka, "canvas-1", "part-0", "run-1", "digest-0", &current).unwrap_err();
        assert_eq!(archive.code, CANVAS_ADOPT_INCOMPLETE);
        assert_eq!(archive.details["missingParts"], json!([1]));

        // The whole set, when it is there, is filed in part order.
        let whole = project(vec![
            take_set_part("part-0", 0, "video-0", "digest-0"),
            take_set_part("part-1", 1, "video-1", "digest-1"),
        ]);
        let current = digests(&[("part-0", "digest-0"), ("part-1", "digest-1")]);
        let planned =
            plan_archive(&whole, "canvas-1", "part-0", "run-1", "digest-0", &current).unwrap();
        assert_eq!(
            slot_of(&planned.commands[0]).takes[0].asset_ids,
            vec!["video-0".to_string(), "video-1".to_string()]
        );
    }

    #[test]
    fn a_part_that_is_not_fresh_keeps_the_whole_take_set_out_of_the_story() {
        let whole = project(vec![
            take_set_part("part-0", 0, "video-0", "digest-0"),
            take_set_part("part-1", 1, "video-1", "old-inputs"),
        ]);
        let current = digests(&[("part-0", "digest-0"), ("part-1", "new-inputs")]);
        let error =
            plan_archive(&whole, "canvas-1", "part-0", "run-1", "digest-0", &current).unwrap_err();
        assert_eq!(error.code, CANVAS_ADOPT_STALE);
        assert_eq!(error.details["nodeId"], json!("part-1"));
        assert_eq!(error.details["expectedDigest"], json!("new-inputs"));
        assert_eq!(error.details["slotDigest"], json!("old-inputs"));
    }

    /// A candidate this machine made from a picture, as the local tools leave
    /// it on the card that asked.
    fn local_slot(id: &str, asset_id: &str, from_asset_id: &str) -> ResultSlot {
        ResultSlot {
            id: id.into(),
            status: ResultSlotStatus::Succeeded,
            asset_id: Some(asset_id.into()),
            text: None,
            error: None,
            is_primary: false,
            run_id: Some("local-run".into()),
            digest: Some("fnv1a64:0123456789abcdef".into()),
            source: Some(crate::domain::ResultSlotSource {
                kind: "local".into(),
                tool: "crop".into(),
                params: json!({"region": {"x": 0, "y": 0, "width": 8, "height": 8}}),
                from_asset_id: from_asset_id.into(),
            }),
        }
    }

    #[test]
    fn a_local_candidate_is_adopted_from_what_the_card_holds_and_not_from_a_request() {
        // The card shows a picture a run made, and beside it a cut of that same
        // picture.
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![
                slot("result", "image-0", "run-1", "digest-1", true),
                local_slot("result-2", "image-1", "image-0"),
            ],
            "digest-1",
        );
        let moka = project(vec![node]);

        // The card's model inputs have moved since the run that made its
        // picture. That says nothing about a cut of the picture itself, which
        // no request made: a local candidate is not compared against an input
        // digest, and the digest rule stays what it is for a model's result.
        let current = digests(&[("image", "other-inputs")]);
        let planned =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", Some("result-2"), &current)
                .unwrap();
        assert_eq!(planned.commands.len(), 1);
        let (next, _) = apply_commands(&moka, &planned.commands).unwrap();
        assert_eq!(
            current_assets(&next.stories.as_ref().unwrap()[0], &element_target()),
            vec!["image-1"]
        );

        // A model result on the same card is still held to its inputs.
        let stale =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", None, &current).unwrap_err();
        assert_eq!(stale.code, CANVAS_ADOPT_STALE);
    }

    #[test]
    fn a_local_candidate_made_from_any_picture_the_card_still_holds_is_adoptable() {
        // The card no longer shows the picture the cut was made from, but it
        // still keeps it as a result to choose between, which is holding it.
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![
                slot("result", "image-0", "run-2", "digest-2", true),
                slot("result-2", "image-1", "run-1", "digest-1", false),
                local_slot("result-3", "image-2", "image-1"),
            ],
            "digest-2",
        );
        let mut moka = project(vec![node]);
        moka.resources.images.push(resource("image-2", "image/png"));

        let current = digests(&[("image", "digest-2")]);
        let planned =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", Some("result-3"), &current)
                .unwrap();
        let (next, _) = apply_commands(&moka, &planned.commands).unwrap();
        assert_eq!(
            current_assets(&next.stories.as_ref().unwrap()[0], &element_target()),
            vec!["image-2"]
        );
    }

    #[test]
    fn a_local_candidate_made_from_a_picture_the_card_dropped_is_refused_with_both_named() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![
                slot("result", "image-0", "run-2", "digest-2", true),
                local_slot("result-2", "image-1", "image-9"),
            ],
            "digest-2",
        );
        let moka = project(vec![node]);
        let current = digests(&[("image", "digest-2")]);
        let error =
            guarded_adopt_with_digests(&moka, "canvas-1", "image", Some("result-2"), &current)
                .unwrap_err();
        assert_eq!(error.code, CANVAS_ADOPT_SOURCE_GONE);
        assert_eq!(error.details["fromAssetId"], json!("image-9"));
        assert_eq!(error.details["heldAssetIds"], json!(["image-0", "image-1"]));
        assert!(error.message.contains("image-9"), "{}", error.message);
        assert!(error.message.contains("image-0"), "{}", error.message);

        // A card that holds nothing at all says so rather than naming nothing.
        let mut emptied = moka.clone();
        let card = &mut emptied.canvas[0].nodes[0];
        card.data.asset_id = None;
        let mut orphan = local_slot("result", "image-1", "image-9");
        orphan.asset_id = None;
        card.data.result_slots = Some(vec![orphan]);
        let error =
            guarded_adopt_with_digests(&emptied, "canvas-1", "image", Some("result"), &current)
                .unwrap_err();
        assert_eq!(error.code, CANVAS_ADOPT_SOURCE_GONE);
        assert_eq!(error.details["heldAssetIds"], json!([]));
        assert!(error.message.contains("nothing"), "{}", error.message);
    }

    #[test]
    fn a_local_candidate_gets_no_exemption_from_the_other_guards() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![
                slot("result", "image-0", "run-1", "digest-1", true),
                local_slot("result-2", "image-1", "image-0"),
            ],
            "digest-1",
        );
        let current = digests(&[("image", "digest-1")]);

        let mut draft = project(vec![node.clone()]);
        draft.canvas[0].nodes[0].story.as_mut().unwrap().mode = StoryLinkMode::Draft;
        assert_eq!(
            guarded_adopt_with_digests(&draft, "canvas-1", "image", Some("result-2"), &current)
                .unwrap_err()
                .code,
            CANVAS_ADOPT_NOT_PRODUCTION
        );

        let mut deleted = project(vec![node.clone()]);
        deleted.stories.as_mut().unwrap()[0].elements.clear();
        assert_eq!(
            guarded_adopt_with_digests(&deleted, "canvas-1", "image", Some("result-2"), &current)
                .unwrap_err()
                .code,
            CANVAS_ADOPT_TARGET_INVALID
        );

        let mut wrong_mime = project(vec![node]);
        wrong_mime.resources.images[1].mime = Some("video/mp4".into());
        assert_eq!(
            guarded_adopt_with_digests(
                &wrong_mime,
                "canvas-1",
                "image",
                Some("result-2"),
                &current
            )
            .unwrap_err()
            .code,
            CANVAS_ADOPT_MEDIA_MISMATCH
        );
    }

    #[test]
    fn several_drawings_from_one_ask_wait_as_pending_and_leave_the_current_take_alone() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![
                slot("result", "image-0", "run-1", "digest-1", true),
                slot("result-2", "image-1", "run-1", "digest-1", false),
            ],
            "digest-1",
        );
        let mut moka = project(vec![node]);
        let kept = take(&["image-0"]);
        moka.stories.as_mut().unwrap()[0].elements[0].main.takes = vec![kept.clone()];
        let current = digests(&[("image", "digest-1")]);
        let planned =
            plan_archive(&moka, "canvas-1", "image", "run-1", "digest-1", &current).unwrap();
        assert_eq!(planned.data["status"], json!("pending"));
        let waiting = slot_of(&planned.commands[0]);
        assert_eq!(waiting.takes, vec![kept], "the current take is not touched");
        let pending = waiting.pending.as_ref().expect("the drawings wait");
        assert_eq!(pending.job_id, "run-1");
        assert_eq!(pending.count, 2);
        assert_eq!(pending.takes.len(), 2);
        assert_eq!(pending.takes[0].asset_ids, vec!["image-0"]);
        assert_eq!(pending.takes[1].asset_ids, vec!["image-1"]);

        // A single drawing is a choice already made, so it becomes the take.
        let single = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        );
        let moka = project(vec![single]);
        let planned =
            plan_archive(&moka, "canvas-1", "image", "run-1", "digest-1", &current).unwrap();
        assert_eq!(planned.data["status"], json!("appended"));
        let filed = slot_of(&planned.commands[0]);
        assert!(filed.pending.is_none());
        assert_eq!(filed.takes.len(), 1);
        assert_eq!(filed.takes[0].job_id.as_deref(), Some("run-1"));
        assert_eq!(filed.takes[0].item_id.as_deref(), Some("image"));
    }

    #[test]
    fn a_film_is_appended_as_the_current_take_and_the_rest_stay_on_the_card() {
        let node = produced(
            "shot",
            NodeKind::Video,
            "video-0",
            act_video_target(),
            vec![
                slot("result", "video-0", "run-1", "digest-1", true),
                slot("result-2", "video-1", "run-1", "digest-1", false),
            ],
            "digest-1",
        );
        let moka = project(vec![node]);
        let current = digests(&[("shot", "digest-1")]);
        let planned =
            plan_archive(&moka, "canvas-1", "shot", "run-1", "digest-1", &current).unwrap();
        assert_eq!(planned.data["status"], json!("appended"));
        let slot = slot_of(&planned.commands[0]);
        assert_eq!(slot.takes.len(), 1, "only the primary goes in");
        assert_eq!(slot.takes[0].asset_ids, vec!["video-0"]);
        assert!(slot.pending.is_none());
    }

    #[test]
    fn a_draft_a_late_result_and_a_superseded_card_are_never_archived() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        );
        let current = digests(&[("image", "digest-1")]);

        let mut draft = project(vec![node.clone()]);
        draft.canvas[0].nodes[0].story.as_mut().unwrap().mode = StoryLinkMode::Draft;
        assert_eq!(
            plan_archive(&draft, "canvas-1", "image", "run-1", "digest-1", &current)
                .unwrap_err()
                .code,
            CANVAS_ADOPT_NOT_PRODUCTION
        );

        // The card's inputs moved while the run was working.
        let moka = project(vec![node.clone()]);
        let moved = digests(&[("image", "digest-2")]);
        let stale =
            plan_archive(&moka, "canvas-1", "image", "run-1", "digest-1", &moved).unwrap_err();
        assert_eq!(stale.code, CANVAS_ADOPT_STALE);
        assert_eq!(stale.details["expectedDigest"], json!("digest-1"));
        assert_eq!(stale.details["currentDigest"], json!("digest-2"));

        // Another run stamped the card after this one started.
        let mut superseded = project(vec![node]);
        superseded.canvas[0].nodes[0].run = Some(RunStamp {
            digest: "digest-9".into(),
            at: NOW.into(),
        });
        let refused = plan_archive(
            &superseded,
            "canvas-1",
            "image",
            "run-1",
            "digest-1",
            &current,
        )
        .unwrap_err();
        assert_eq!(refused.code, CANVAS_ARCHIVE_NOT_CLAIMED);
        assert_eq!(refused.details["cardDigest"], json!("digest-9"));

        // And a card whose result is already the story's current take needs no
        // write at all.
        let mut settled = project(vec![produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        )]);
        settled.stories.as_mut().unwrap()[0].elements[0].main.takes = vec![take(&["image-0"])];
        let planned =
            plan_archive(&settled, "canvas-1", "image", "run-1", "digest-1", &current).unwrap();
        assert!(planned.commands.is_empty());
        assert_eq!(planned.data["status"], json!("current"));
    }

    #[test]
    fn an_archive_refuses_a_card_of_another_medium_and_a_story_that_is_gone() {
        let node = produced(
            "image",
            NodeKind::Image,
            "image-0",
            element_target(),
            vec![slot("result", "image-0", "run-1", "digest-1", true)],
            "digest-1",
        );
        let current = digests(&[("image", "digest-1")]);
        let mut wrong_mime = project(vec![node.clone()]);
        wrong_mime.resources.images[0].mime = Some("video/mp4".into());
        assert_eq!(
            plan_archive(
                &wrong_mime,
                "canvas-1",
                "image",
                "run-1",
                "digest-1",
                &current
            )
            .unwrap_err()
            .code,
            CANVAS_ADOPT_MEDIA_MISMATCH
        );

        let mut gone = project(vec![node]);
        gone.stories = None;
        assert_eq!(
            plan_archive(&gone, "canvas-1", "image", "run-1", "digest-1", &current)
                .unwrap_err()
                .code,
            "STORY_NOT_FOUND"
        );
    }
}
