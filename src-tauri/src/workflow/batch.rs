//! What a batch over one canvas would do, read from the stored document and
//! the current model configuration.
//!
//! A plan is a reading. Nothing is reserved, nothing is started, and no
//! provider is asked anything: what comes back is the set of nodes an ordinary
//! sequence of [`RunManager::start`] calls would cover, in the order those
//! calls have to be made, with the input identity each one would send today.
//!
//! Three rules make the reading honest:
//!
//! * the dependency graph is [`context_node_ids`], not the runner's edge-only
//!   closure — a reference picked by hand and a node named in a prompt are read
//!   by a request but never auto-executed by a run, so the plan has to name
//!   them itself;
//! * a node whose request cannot be prepared right now is reported as blocked,
//!   with what the server actually said, and never carries an invented digest;
//! * a node whose required upstream cannot be produced is blocked too, because
//!   running it alone would pay for an answer built on inputs the reader has
//!   not got.

use super::digest::{canonical_json, fnv1a64};
use super::executor_key_for;
use super::runner::{RunManager, StartRunError};
use super::validate::kind_label;
use crate::domain::story::{effective_link_mode, StorySlotTarget};
use crate::domain::{
    new_id, CanvasDocument, MokaFile, NodeId, NodeKind, ResultSlotStatus, StoryLinkMode,
    WorkflowNode,
};
use crate::generate::context_node_ids;
use crate::project::ProjectError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

/// Which cards a batch is about. The server expands every one of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum BatchScope {
    Nodes {
        node_ids: Vec<NodeId>,
    },
    Group {
        group_id: NodeId,
    },
    Act {
        story_id: String,
        chapter_id: String,
        act_id: String,
    },
    Chapter {
        story_id: String,
        chapter_id: String,
    },
}

/// What the batch is for. `missing` and `stale` never pay for an answer that is
/// already current; `all` asks everything in scope again; `downstream` runs what
/// depends on the scope rather than the scope itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BatchMode {
    Missing,
    Stale,
    All,
    Downstream,
}

/// Why one node is in the execution set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BatchItemReason {
    Missing,
    Stale,
    Requested,
    Upstream,
    Downstream,
}

/// Why one node is not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BatchSkipReason {
    Fresh,
    NotRequested,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItem {
    pub node_id: NodeId,
    pub title: String,
    pub kind: String,
    pub reason: BatchItemReason,
    /// Nodes in this plan whose answers this one reads.
    pub dependencies: Vec<NodeId>,
    /// The input identity this node would send now, when it can be prepared.
    pub digest: Option<String>,
    /// The routed model and capability, for a node that asks a model.
    pub model: Option<String>,
    pub capability: Option<String>,
    /// The installed definition an extension node runs, when it has one.
    pub extension_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSkip {
    pub node_id: NodeId,
    pub title: String,
    pub reason: BatchSkipReason,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchBlocked {
    pub node_id: NodeId,
    pub title: String,
    /// A machine-readable reason, e.g. `INPUT_UNRESOLVED` or `ASSET_MISSING`.
    pub reason: String,
    /// What the server actually said, in full.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchModelCalls {
    pub model: String,
    pub capability: String,
    /// One call per node: a count parameter is one request, not several.
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchExtensionNode {
    pub node_id: NodeId,
    pub title: String,
    pub extension_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasBatchPlan {
    pub plan_id: String,
    pub canvas_id: String,
    /// The revisions this plan was computed from; execution re-checks them.
    pub document_revision: i32,
    /// The model configuration the plan was routed against. `None` only where
    /// no node in the plan reached a model at all; the route fills it from the
    /// configuration's own revision rather than answering `null`.
    pub models_revision: Option<u64>,
    /// Identity of the plan's contents, so a changed plan cannot be executed.
    pub plan_digest: String,
    pub scope: BatchScope,
    pub mode: BatchMode,
    /// In dependency order: every dependency of an item comes before it.
    pub items: Vec<BatchItem>,
    pub skipped: Vec<BatchSkip>,
    pub blocked: Vec<BatchBlocked>,
    pub native_calls_by_model: Vec<BatchModelCalls>,
    pub extension_nodes: Vec<BatchExtensionNode>,
    /// How many items exist only because something downstream reads them.
    pub added_upstream: usize,
    /// How many runs the server drives at once; a batch submits no more.
    pub max_concurrent_runs: usize,
}

/// A material upstream that holds nothing cannot be produced by any run, so
/// the node reading it is blocked rather than planned.
const ASSET_MISSING: &str = "ASSET_MISSING";
/// A node whose required upstream is itself blocked would be asked to answer
/// from inputs the plan has just said cannot be produced.
const UPSTREAM_BLOCKED: &str = "UPSTREAM_BLOCKED";
/// A scope naming a card the canvas does not hold.
const NODE_NOT_FOUND: &str = "NODE_NOT_FOUND";

/// Whether a node already holds an answer.
fn has_result(node: &WorkflowNode) -> bool {
    node.run.is_some()
        || primary_slot(node).is_some_and(|slot| slot.status == ResultSlotStatus::Succeeded)
}

fn primary_slot(node: &WorkflowNode) -> Option<&crate::domain::ResultSlot> {
    node.data
        .result_slots
        .as_ref()?
        .iter()
        .find(|slot| slot.is_primary)
}

/// The input identity the node's current answer was made from.
fn recorded_digest(node: &WorkflowNode) -> Option<String> {
    node.run
        .as_ref()
        .map(|stamp| stamp.digest.clone())
        .or_else(|| primary_slot(node).and_then(|slot| slot.digest.clone()))
}

/// Whether a node with no executor holds anything a reader below it could use.
///
/// A run cannot make one of these: what it holds was put there by hand or by
/// something other than a run, so an empty one is a hole the plan has to
/// report rather than fill.
fn holds_material(node: &WorkflowNode) -> bool {
    let present = |value: Option<&str>| value.is_some_and(|value| !value.trim().is_empty());
    if node.kind == NodeKind::Director {
        return node.data.director.as_ref().is_some_and(|state| {
            present(state.frame_asset_id.as_deref())
                || present(state.blocking_asset_id.as_deref())
                || present(state.direction_text.as_deref())
        });
    }
    present(node.data.asset_id.as_deref()) || present(node.data.content.as_deref())
}

/// What the server says about a material node with nothing in it, in the same
/// words a run's validation refuses it with.
fn material_detail(node: &WorkflowNode) -> String {
    match node.kind {
        NodeKind::Text => format!("Text node \"{}\" has no content", node.title),
        NodeKind::Director => format!("Director \"{}\" has not delivered a frame yet", node.title),
        kind => format!(
            "{} node \"{}\" has no asset bound",
            kind_label(kind),
            node.title
        ),
    }
}

/// The nodes one node's request actually reads.
///
/// For a generation node this is exactly what the resolver will look up, which
/// is the only reading that includes a reference picked by hand and a node
/// named in a prompt. For every other executable node — an operation, an
/// extension — it is what is wired into it, opened through groups the same way.
fn reads_of(canvas: &CanvasDocument, node: &WorkflowNode) -> Vec<NodeId> {
    let mut named = if node.data.generation.is_some() {
        context_node_ids(canvas, node)
    } else {
        let mut wired = Vec::new();
        for edge in canvas
            .edges
            .iter()
            .filter(|edge| edge.target.node_id == node.id)
        {
            wired.push(edge.source.node_id.clone());
            wired.extend(members_of(canvas, &edge.source.node_id));
        }
        wired
    };
    let mut seen = HashSet::new();
    // A group stands for its members, which are named beside it; keeping the
    // group itself would read a card with no executor and no content of its own.
    named.retain(|id| {
        canvas
            .node(id)
            .is_some_and(|node| node.kind != NodeKind::Group)
            && seen.insert(id.clone())
    });
    named
}

/// The members of a node, opened through nested groups. A node that is not a
/// group stands for itself.
fn members_of(canvas: &CanvasDocument, node_id: &str) -> Vec<NodeId> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    collect_members(canvas, node_id, &mut seen, &mut found);
    found
}

fn collect_members(
    canvas: &CanvasDocument,
    node_id: &str,
    seen: &mut HashSet<NodeId>,
    found: &mut Vec<NodeId>,
) {
    if !seen.insert(node_id.to_string()) {
        return;
    }
    let Some(node) = canvas.node(node_id) else {
        return;
    };
    if node.kind != NodeKind::Group {
        found.push(node.id.clone());
        return;
    }
    let children = canvas
        .groups
        .iter()
        .find(|group| group.group_id == node.id)
        .map(|group| group.child_node_ids.clone())
        .unwrap_or_default();
    for child in children {
        collect_members(canvas, &child, seen, found);
    }
}

/// The machine reason a refusal is filed under.
///
/// The executor's own code is kept wherever it already says what a client
/// should do about it; the two families a plan reports in its own words are the
/// ones that name a whole class — an input nothing feeds, and a model nothing
/// can route to.
fn machine_reason(code: &str) -> String {
    match code {
        "NOT_EXECUTABLE" => "NOT_EXECUTABLE".to_string(),
        "INPUT_MISSING"
        | "EXTENSION_INPUT_MISSING"
        | "CARDINALITY_VIOLATION"
        | "EXTENSION_INPUT_CARDINALITY"
        | "GENERATION_PROMPT_EMPTY" => "INPUT_UNRESOLVED".to_string(),
        other if other.starts_with("MODEL_") || other.starts_with("PROVIDER_") => {
            "MODEL_UNRESOLVED".to_string()
        }
        other => other.to_string(),
    }
}

/// What the server said, in full, about a node it cannot prepare.
fn refusal(error: StartRunError) -> (String, Option<String>) {
    match error {
        StartRunError::Execution(error) => {
            let mut detail = error.message.clone();
            if let Some(details) = &error.details {
                detail.push('\n');
                detail.push_str(&details.to_string());
            }
            (machine_reason(error.code), Some(detail))
        }
        StartRunError::Store(error) => (error.code().to_string(), Some(error.to_string())),
        StartRunError::Validation(issues) => {
            let code = issues
                .first()
                .map(|issue| issue.code.clone())
                .unwrap_or_else(|| "RUN_VALIDATION_FAILED".to_string());
            let detail = issues
                .iter()
                .map(|issue| format!("{}: {}", issue.code, issue.message))
                .collect::<Vec<_>>()
                .join("\n");
            (code, Some(detail))
        }
        StartRunError::NodeInProgress {
            node_id, run_id, ..
        } => (
            "NODE_RUN_IN_PROGRESS".to_string(),
            Some(format!(
                "Node {node_id} is already being run by run {run_id}"
            )),
        ),
    }
}

/// How a node stands against the inputs it would send today.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Freshness {
    /// No answer at all.
    Missing,
    /// An answer made from different inputs.
    Stale,
    /// An answer made from exactly these inputs.
    Fresh,
}

/// What preparing one node told the planner.
#[derive(Debug, Clone, Default)]
struct Probe {
    digest: Option<String>,
    model: Option<String>,
    capability: Option<String>,
    extension_id: Option<String>,
    models_revision: Option<u64>,
    /// `(reason, detail)` when the request cannot be prepared right now.
    refused: Option<(String, Option<String>)>,
}

struct Planner<'a> {
    canvas: &'a CanvasDocument,
    /// Node id → its position on the canvas, which is what ties are broken by.
    order: HashMap<NodeId, usize>,
    mode: BatchMode,
    probes: HashMap<NodeId, Probe>,
    /// Every node the plan would run, and why.
    chosen: BTreeMap<NodeId, BatchItemReason>,
    /// What each chosen node reads, in reading order.
    reads: HashMap<NodeId, Vec<NodeId>>,
    skipped: HashMap<NodeId, BatchSkipReason>,
    blocked: HashMap<NodeId, (String, Option<String>)>,
}

impl<'a> Planner<'a> {
    fn new(canvas: &'a CanvasDocument, mode: BatchMode) -> Self {
        Self {
            canvas,
            order: canvas
                .nodes
                .iter()
                .enumerate()
                .map(|(index, node)| (node.id.clone(), index))
                .collect(),
            mode,
            probes: HashMap::new(),
            chosen: BTreeMap::new(),
            reads: HashMap::new(),
            skipped: HashMap::new(),
            blocked: HashMap::new(),
        }
    }

    fn executable(&self, node_id: &str) -> bool {
        self.canvas
            .node(node_id)
            .is_some_and(|node| executor_key_for(node).is_some())
    }

    fn block(&mut self, node_id: &str, reason: &str, detail: Option<String>) {
        self.blocked
            .entry(node_id.to_string())
            .or_insert_with(|| (reason.to_string(), detail));
    }

    /// Prepares one node once and remembers what came back.
    async fn probe(
        &mut self,
        manager: &RunManager,
        moka: &MokaFile,
        canvas_id: &str,
        node_id: &str,
    ) -> Probe {
        if let Some(held) = self.probes.get(node_id) {
            return held.clone();
        }
        let probe = match manager.input_digest(moka, canvas_id, node_id).await {
            Ok(answer) => Probe {
                digest: Some(answer.digest),
                model: answer.model,
                capability: answer.capability,
                extension_id: answer.extension_id,
                models_revision: answer.models_revision,
                refused: None,
            },
            Err(error) => Probe {
                refused: Some(refusal(error)),
                ..Probe::default()
            },
        };
        self.probes.insert(node_id.to_string(), probe.clone());
        probe
    }

    /// How a node stands against its current inputs, or `None` when it cannot
    /// be prepared at all — which is reported as blocked rather than guessed.
    async fn freshness(
        &mut self,
        manager: &RunManager,
        moka: &MokaFile,
        canvas_id: &str,
        node_id: &str,
    ) -> Option<Freshness> {
        let (answered, recorded) = {
            let node = self.canvas.node(node_id)?;
            (has_result(node), recorded_digest(node))
        };
        let probe = self.probe(manager, moka, canvas_id, node_id).await;
        if let Some((reason, detail)) = probe.refused.clone() {
            self.block(node_id, &reason, detail);
            return None;
        }
        if !answered {
            return Some(Freshness::Missing);
        }
        let digest = probe.digest.unwrap_or_default();
        // A result with no recorded identity cannot be shown to be current, so
        // it is not treated as one: re-asking is cheap next to answering from
        // inputs nobody can name.
        Some(match recorded {
            Some(recorded) if recorded == digest => Freshness::Fresh,
            _ => Freshness::Stale,
        })
    }

    /// Decides whether a node the scope asked for is in this mode.
    async fn consider_target(
        &mut self,
        manager: &RunManager,
        moka: &MokaFile,
        canvas_id: &str,
        node_id: &str,
    ) {
        let Some(state) = self.freshness(manager, moka, canvas_id, node_id).await else {
            return;
        };
        let wanted = match self.mode {
            BatchMode::Missing => state == Freshness::Missing,
            BatchMode::Stale => state == Freshness::Stale,
            BatchMode::All | BatchMode::Downstream => true,
        };
        if !wanted {
            self.skipped.insert(
                node_id.to_string(),
                match state {
                    Freshness::Fresh => BatchSkipReason::Fresh,
                    Freshness::Missing | Freshness::Stale => BatchSkipReason::NotRequested,
                },
            );
            return;
        }
        let reason = match self.mode {
            BatchMode::Missing => BatchItemReason::Missing,
            BatchMode::Stale => BatchItemReason::Stale,
            BatchMode::All => BatchItemReason::Requested,
            BatchMode::Downstream => BatchItemReason::Downstream,
        };
        self.chosen.insert(node_id.to_string(), reason);
    }

    /// Walks what every chosen node reads, adding the upstream work a reader
    /// cannot do without and stopping where an answer is already current.
    async fn walk(&mut self, manager: &RunManager, moka: &MokaFile, canvas_id: &str) {
        let mut queue: VecDeque<NodeId> = self.chosen.keys().cloned().collect();
        while let Some(node_id) = queue.pop_front() {
            let Some(node) = self.canvas.node(&node_id) else {
                continue;
            };
            let upstream = reads_of(self.canvas, node);
            self.reads.insert(node_id.clone(), upstream.clone());
            for read in upstream {
                let Some(source) = self.canvas.node(&read) else {
                    continue;
                };
                if executor_key_for(source).is_none() {
                    // Nothing a run could make. Either it holds material the
                    // reader can use, or the reader has nothing to read.
                    if !holds_material(source) {
                        let detail = material_detail(source);
                        self.block(&node_id, ASSET_MISSING, Some(detail));
                    }
                    continue;
                }
                if self.chosen.contains_key(&read) || self.blocked.contains_key(&read) {
                    continue;
                }
                let Some(state) = self.freshness(manager, moka, canvas_id, &read).await else {
                    continue;
                };
                match state {
                    Freshness::Fresh => {
                        self.skipped.insert(read, BatchSkipReason::Fresh);
                    }
                    Freshness::Missing | Freshness::Stale => {
                        self.chosen.insert(read.clone(), BatchItemReason::Upstream);
                        queue.push_back(read);
                    }
                }
            }
        }
    }

    /// Blocks every node whose required upstream is blocked.
    ///
    /// A node like that would otherwise sit in the execution set and be asked
    /// to answer from inputs the plan has just said cannot be produced — and
    /// pay for the answer.
    fn cascade(&mut self) {
        loop {
            let newly: Vec<(NodeId, String)> = self
                .chosen
                .keys()
                .filter(|node_id| !self.blocked.contains_key(*node_id))
                .filter_map(|node_id| {
                    let reads = self.reads.get(node_id)?;
                    let read = reads.iter().find(|read| self.blocked.contains_key(*read))?;
                    let reason = self.blocked.get(read).map(|(reason, _)| reason.clone())?;
                    let title = self
                        .canvas
                        .node(read)
                        .map(|node| node.title.clone())
                        .unwrap_or_else(|| read.clone());
                    Some((
                        node_id.clone(),
                        format!("Upstream node \"{title}\" cannot be produced: {reason}"),
                    ))
                })
                .collect();
            if newly.is_empty() {
                return;
            }
            for (node_id, detail) in newly {
                self.block(&node_id, UPSTREAM_BLOCKED, Some(detail));
            }
        }
    }

    /// The items in dependency order, with every dependency before its reader
    /// and ties broken by the order the canvas lists its nodes in.
    fn ordered(&self, items: &BTreeSet<NodeId>) -> Vec<NodeId> {
        let position = |node_id: &str| self.order.get(node_id).copied().unwrap_or(usize::MAX);
        let dependencies: HashMap<&str, Vec<&str>> = items
            .iter()
            .map(|node_id| {
                let reads = self
                    .reads
                    .get(node_id)
                    .map(|reads| {
                        reads
                            .iter()
                            .filter(|read| items.contains(*read))
                            .map(String::as_str)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                (node_id.as_str(), reads)
            })
            .collect();
        let mut waiting: HashMap<&str, usize> = dependencies
            .iter()
            .map(|(node_id, reads)| (*node_id, reads.len()))
            .collect();
        let mut ready: BTreeSet<(usize, &str)> = items
            .iter()
            .filter(|node_id| waiting.get(node_id.as_str()).copied().unwrap_or(0) == 0)
            .map(|node_id| (position(node_id), node_id.as_str()))
            .collect();
        let mut sorted: Vec<NodeId> = Vec::new();
        while let Some((_, node_id)) = ready.pop_first() {
            waiting.remove(node_id);
            sorted.push(node_id.to_string());
            for (other, reads) in &dependencies {
                if !reads.contains(&node_id) {
                    continue;
                }
                let Some(count) = waiting.get_mut(other) else {
                    continue;
                };
                *count -= 1;
                if *count == 0 {
                    ready.insert((position(other), other));
                }
            }
        }
        if !waiting.is_empty() {
            // A cycle the document should not hold still gets an order rather
            // than a node silently dropped from the plan.
            let mut rest: Vec<&str> = waiting.into_keys().collect();
            rest.sort_by_key(|node_id| position(node_id));
            sorted.extend(rest.into_iter().map(str::to_string));
        }
        sorted
    }
}

/// The nodes a scope is about, plus what it could not include.
struct ScopeSelection {
    node_ids: Vec<NodeId>,
    /// Nodes the scope names that the canvas does not hold.
    unknown: Vec<NodeId>,
    /// Cards that belong to the story but not to the act or chapter asked for.
    not_requested: Vec<NodeId>,
}

fn select_scope(
    moka: &MokaFile,
    canvas: &CanvasDocument,
    scope: &BatchScope,
) -> Result<ScopeSelection, StartRunError> {
    match scope {
        BatchScope::Nodes { node_ids } => {
            let mut selected = ScopeSelection {
                node_ids: Vec::new(),
                unknown: Vec::new(),
                not_requested: Vec::new(),
            };
            let mut seen = HashSet::new();
            for node_id in node_ids {
                if canvas.node(node_id).is_none() {
                    selected.unknown.push(node_id.clone());
                } else if seen.insert(node_id.clone()) {
                    selected.node_ids.push(node_id.clone());
                }
            }
            // Listed the way the canvas lists them, so a plan's order does not
            // depend on the order a client happened to send its ids in.
            selected
                .node_ids
                .sort_by_key(|node_id| index_of(canvas, node_id));
            Ok(selected)
        }
        BatchScope::Group { group_id } => {
            if canvas.node(group_id).is_none() {
                return Ok(ScopeSelection {
                    node_ids: Vec::new(),
                    unknown: vec![group_id.clone()],
                    not_requested: Vec::new(),
                });
            }
            Ok(ScopeSelection {
                node_ids: members_of(canvas, group_id),
                unknown: Vec::new(),
                not_requested: Vec::new(),
            })
        }
        BatchScope::Act {
            story_id,
            chapter_id,
            act_id,
        } => story_selection(moka, canvas, story_id, Some((chapter_id, Some(act_id)))),
        BatchScope::Chapter {
            story_id,
            chapter_id,
        } => story_selection(moka, canvas, story_id, Some((chapter_id, None))),
    }
}

/// The production cards of one story, narrowed to a chapter and optionally to
/// one act.
///
/// Production is the strict link: a card whose target was deleted from the
/// story is not production however its stored link reads, and a draft is not
/// promoted merely because its target exists.
fn story_selection(
    moka: &MokaFile,
    canvas: &CanvasDocument,
    story_id: &str,
    narrowing: Option<(&str, Option<&str>)>,
) -> Result<ScopeSelection, StartRunError> {
    let story = moka
        .stories
        .iter()
        .flatten()
        .find(|story| story.id == story_id)
        .ok_or_else(|| {
            StartRunError::Store(ProjectError::domain(
                "STORY_NOT_FOUND",
                format!("story {story_id} does not exist"),
            ))
        })?;
    let mut selected = ScopeSelection {
        node_ids: Vec::new(),
        unknown: Vec::new(),
        not_requested: Vec::new(),
    };
    for node in &canvas.nodes {
        let Some(link) = node.story.as_ref() else {
            continue;
        };
        if link.story_id != story_id {
            continue;
        }
        if effective_link_mode(Some(story), link) != StoryLinkMode::Production {
            continue;
        }
        let Some(target_chapter) = target_chapter(&link.target) else {
            // An element belongs to no chapter and no act.
            selected.not_requested.push(node.id.clone());
            continue;
        };
        let Some((chapter_id, act_id)) = narrowing else {
            selected.node_ids.push(node.id.clone());
            continue;
        };
        if target_chapter != chapter_id {
            continue;
        }
        if act_id.is_some_and(|act_id| target_act(&link.target) != Some(act_id)) {
            continue;
        }
        selected.node_ids.push(node.id.clone());
    }
    Ok(selected)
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

fn target_act(target: &StorySlotTarget) -> Option<&str> {
    match target {
        StorySlotTarget::Element { .. } => None,
        StorySlotTarget::Keyframe { act_id, .. }
        | StorySlotTarget::ActVideo { act_id, .. }
        | StorySlotTarget::KeyframeVideo { act_id, .. }
        | StorySlotTarget::ActVoice { act_id, .. }
        | StorySlotTarget::LineVoice { act_id, .. }
        | StorySlotTarget::ActMusic { act_id, .. } => Some(act_id),
    }
}

fn index_of(canvas: &CanvasDocument, node_id: &str) -> usize {
    canvas
        .nodes
        .iter()
        .position(|node| node.id == node_id)
        .unwrap_or(usize::MAX)
}

/// The executable nodes outside the scope that read something inside it.
///
/// Read backwards rather than forwards: what a batch is for here is the work
/// the scope's own answers feed, not the scope itself.
fn downstream_of(canvas: &CanvasDocument, scope: &[NodeId]) -> Vec<NodeId> {
    let scope: HashSet<&str> = scope.iter().map(String::as_str).collect();
    let mut readers: HashMap<NodeId, Vec<NodeId>> = HashMap::new();
    for node in &canvas.nodes {
        for read in reads_of(canvas, node) {
            readers.entry(read).or_default().push(node.id.clone());
        }
    }
    let mut found: HashSet<NodeId> = HashSet::new();
    let mut queue: VecDeque<NodeId> = scope.iter().map(|id| id.to_string()).collect();
    while let Some(node_id) = queue.pop_front() {
        for reader in readers.get(&node_id).into_iter().flatten() {
            if found.insert(reader.clone()) {
                queue.push_back(reader.clone());
            }
        }
    }
    canvas
        .nodes
        .iter()
        .filter(|node| found.contains(&node.id) && !scope.contains(node.id.as_str()))
        .filter(|node| executor_key_for(node).is_some())
        .map(|node| node.id.clone())
        .collect()
}

/// Computes the plan. Nothing here starts, reserves or asks anything.
pub async fn plan(
    manager: &RunManager,
    moka: &MokaFile,
    canvas_id: &str,
    scope: BatchScope,
    mode: BatchMode,
) -> Result<CanvasBatchPlan, StartRunError> {
    let canvas = moka.canvas(canvas_id).ok_or_else(|| {
        StartRunError::Store(ProjectError::domain(
            "CANVAS_NOT_FOUND",
            "The requested canvas does not exist",
        ))
    })?;
    let selection = select_scope(moka, canvas, &scope)?;
    let mut planner = Planner::new(canvas, mode);
    for node_id in &selection.unknown {
        planner.block(
            node_id,
            NODE_NOT_FOUND,
            Some("The requested canvas node does not exist".to_string()),
        );
    }
    for node_id in &selection.not_requested {
        planner
            .skipped
            .insert(node_id.clone(), BatchSkipReason::NotRequested);
    }

    let targets: Vec<NodeId> = match mode {
        BatchMode::Downstream => downstream_of(canvas, &selection.node_ids),
        _ => selection
            .node_ids
            .iter()
            .filter(|node_id| planner.executable(node_id))
            .cloned()
            .collect(),
    };
    for node_id in &targets {
        planner
            .consider_target(manager, moka, canvas_id, node_id)
            .await;
    }
    planner.walk(manager, moka, canvas_id).await;
    planner.cascade();

    let item_ids: BTreeSet<NodeId> = planner
        .chosen
        .keys()
        .filter(|node_id| !planner.blocked.contains_key(*node_id))
        .cloned()
        .collect();
    let ordered = planner.ordered(&item_ids);

    let mut models_revision: Option<u64> = None;
    let mut items: Vec<BatchItem> = Vec::with_capacity(ordered.len());
    for node_id in &ordered {
        let Some(node) = canvas.node(node_id) else {
            continue;
        };
        let probe = planner
            .probes
            .get(node_id)
            .cloned()
            .unwrap_or_else(Probe::default);
        models_revision = match (models_revision, probe.models_revision) {
            (Some(held), Some(next)) => Some(held.max(next)),
            (held, next) => held.or(next),
        };
        let dependencies = planner
            .reads
            .get(node_id)
            .map(|reads| {
                reads
                    .iter()
                    .filter(|read| item_ids.contains(*read))
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        items.push(BatchItem {
            node_id: node.id.clone(),
            title: node.title.clone(),
            kind: node.kind.as_str().to_string(),
            reason: planner
                .chosen
                .get(node_id)
                .copied()
                .unwrap_or(BatchItemReason::Requested),
            dependencies,
            digest: probe.digest,
            model: probe.model,
            capability: probe.capability,
            extension_id: probe.extension_id,
        });
    }

    let mut skipped: Vec<BatchSkip> = planner
        .skipped
        .iter()
        .filter(|(node_id, _)| {
            !item_ids.contains(*node_id) && !planner.blocked.contains_key(*node_id)
        })
        .filter_map(|(node_id, reason)| {
            canvas.node(node_id).map(|node| BatchSkip {
                node_id: node.id.clone(),
                title: node.title.clone(),
                reason: *reason,
            })
        })
        .collect();
    skipped.sort_by_key(|skip| index_of(canvas, &skip.node_id));

    let mut blocked: Vec<BatchBlocked> = planner
        .blocked
        .iter()
        .map(|(node_id, (reason, detail))| BatchBlocked {
            node_id: node_id.clone(),
            title: canvas
                .node(node_id)
                .map(|node| node.title.clone())
                .unwrap_or_default(),
            reason: reason.clone(),
            detail: detail.clone(),
        })
        .collect();
    blocked.sort_by_key(|entry| index_of(canvas, &entry.node_id));

    // One call per node: a count parameter is one request, and an extension's
    // own calls are the script's business rather than this plan's.
    let mut calls: BTreeMap<(String, String), u32> = BTreeMap::new();
    for item in &items {
        if let (Some(model), Some(capability)) = (&item.model, &item.capability) {
            *calls
                .entry((model.clone(), capability.clone()))
                .or_default() += 1;
        }
    }
    let native_calls_by_model = calls
        .into_iter()
        .map(|((model, capability), count)| BatchModelCalls {
            model,
            capability,
            count,
        })
        .collect();

    let extension_nodes = items
        .iter()
        .filter(|item| item.kind == NodeKind::Extension.as_str())
        .map(|item| BatchExtensionNode {
            node_id: item.node_id.clone(),
            title: item.title.clone(),
            extension_id: item.extension_id.clone(),
        })
        .collect();

    let added_upstream = items
        .iter()
        .filter(|item| item.reason == BatchItemReason::Upstream)
        .count();

    Ok(CanvasBatchPlan {
        plan_id: new_id(),
        canvas_id: canvas_id.to_string(),
        document_revision: moka.metadata.revision,
        models_revision,
        plan_digest: plan_digest(&scope, mode, &items),
        scope,
        mode,
        items,
        skipped,
        blocked,
        native_calls_by_model,
        extension_nodes,
        added_upstream,
        max_concurrent_runs: manager.max_concurrent_runs(),
    })
}

/// The identity of a plan's contents.
///
/// Only what the plan would send travels: which nodes, and the input identity
/// each would carry. Geometry, titles, timestamps and story targets are already
/// outside a node's digest, so moving a card or renaming it cannot make an
/// unchanged plan look like a different one.
fn plan_digest(scope: &BatchScope, mode: BatchMode, items: &[BatchItem]) -> String {
    let mut pairs: Vec<(&str, Option<&str>)> = items
        .iter()
        .map(|item| (item.node_id.as_str(), item.digest.as_deref()))
        .collect();
    pairs.sort_by(|left, right| left.0.cmp(right.0));
    let contents = serde_json::json!({
        "scope": scope,
        "mode": mode,
        "items": pairs
            .into_iter()
            .map(|(node_id, digest)| serde_json::json!({ "nodeId": node_id, "digest": digest }))
            .collect::<Vec<_>>(),
    });
    fnv1a64(&canonical_json(&contents))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::commands::make_node;
    use crate::domain::story::{
        StoryAct, StoryActSound, StoryAspect, StoryBrief, StoryCameraAngle, StoryCameraMove,
        StoryChapter, StoryDocument, StoryEdit, StoryElement, StoryElementKind, StoryElementView,
        StoryFilmRole, StoryKeyframe, StoryShotGranularity, StoryShotSize, StorySlot,
    };
    use crate::domain::{
        now_iso, Capability, EdgeEndpoint, ExtensionState, GenerationInputMode, GenerationSpec,
        GroupMembership, ProjectMetadata, ResourceRegistry, RunStamp, StoryNodeLink, WorkflowEdge,
        MOKA_FILE_VERSION,
    };
    use crate::generate::{PreparedGeneration, ResolvedModel};
    use crate::metadata::Protocol;
    use crate::project::store::FsProjectStore;
    use crate::workflow::{
        ExecutionError, ExecutionOutput, ExecutionRequest, ExecutionValidationError,
        ProgressReporter, WorkflowExecutor, EXTENSION_EXECUTOR_KEY, PROVIDER_EXECUTOR_KEY,
    };
    use std::sync::Arc;

    const NOW: &str = "2026-01-01T00:00:00.000Z";

    /// Stands in for the provider executor, which lives on the other side of
    /// the gateway. A plan only ever asks an executor to prepare a request, so
    /// that is what this one answers — with a routed model, or with the refusal
    /// a machine that cannot route one would give.
    struct StandInProvider {
        unresolvable: Vec<String>,
    }

    #[async_trait::async_trait]
    impl WorkflowExecutor for StandInProvider {
        fn key(&self) -> &str {
            PROVIDER_EXECUTOR_KEY
        }

        fn supports(&self, operation_type: &str) -> bool {
            operation_type.starts_with("generate.")
        }

        async fn validate(
            &self,
            _request: &ExecutionRequest,
        ) -> Result<(), ExecutionValidationError> {
            Ok(())
        }

        async fn prepare(
            &self,
            mut request: ExecutionRequest,
        ) -> Result<ExecutionRequest, ExecutionError> {
            if self.unresolvable.iter().any(|id| id == &request.node_id) {
                return Err(ExecutionError {
                    code: "MODEL_CAPABILITY_MISMATCH",
                    message: "Model \"ghost\" does not serve image".to_string(),
                    details: Some(serde_json::json!({ "model": "ghost", "capability": "image" })),
                    retryable: false,
                    cancelled: false,
                });
            }
            let generation = request.generation.clone().unwrap_or_default();
            request.prepared_generation = Some(PreparedGeneration {
                request: generation.clone(),
                model: ResolvedModel {
                    config_id: "config-1".to_string(),
                    model: "stand-in".to_string(),
                    display_name: "Stand in".to_string(),
                    category: generation.capability,
                    protocol: Protocol::from_wire_name("openaiChat"),
                    url: "https://example.invalid/v1".to_string(),
                    scene: None,
                },
                models_revision: 7,
            });
            Ok(request)
        }

        async fn execute(
            &self,
            _session: &Arc<FsProjectStore>,
            _request: ExecutionRequest,
            _progress: ProgressReporter,
        ) -> Result<ExecutionOutput, ExecutionError> {
            Ok(ExecutionOutput::default())
        }

        async fn cancel(&self, _run_id: &crate::domain::RunId) -> Result<(), ExecutionError> {
            Ok(())
        }
    }

    /// Stands in for the extension executor: an extension's own calls are the
    /// script's business, so preparing one resolves no model at all.
    struct StandInExtension;

    #[async_trait::async_trait]
    impl WorkflowExecutor for StandInExtension {
        fn key(&self) -> &str {
            EXTENSION_EXECUTOR_KEY
        }

        fn supports(&self, operation_type: &str) -> bool {
            operation_type == EXTENSION_EXECUTOR_KEY
        }

        async fn validate(
            &self,
            _request: &ExecutionRequest,
        ) -> Result<(), ExecutionValidationError> {
            Ok(())
        }

        async fn execute(
            &self,
            _session: &Arc<FsProjectStore>,
            _request: ExecutionRequest,
            _progress: ProgressReporter,
        ) -> Result<ExecutionOutput, ExecutionError> {
            Ok(ExecutionOutput::default())
        }

        async fn cancel(&self, _run_id: &crate::domain::RunId) -> Result<(), ExecutionError> {
            Ok(())
        }
    }

    fn manager(unresolvable: &[&str]) -> Arc<RunManager> {
        RunManager::new(
            vec![
                Arc::new(StandInProvider {
                    unresolvable: unresolvable.iter().map(|id| id.to_string()).collect(),
                }),
                Arc::new(StandInExtension),
            ],
            vec![
                PROVIDER_EXECUTOR_KEY.to_string(),
                EXTENSION_EXECUTOR_KEY.to_string(),
            ],
            3,
            None,
        )
    }

    fn node(kind: NodeKind, name: &str) -> WorkflowNode {
        let mut node = make_node(kind, name.to_string(), 0.0, 0.0);
        node.id = format!("node-{name}");
        node
    }

    fn kind_for(capability: Capability) -> NodeKind {
        match capability {
            Capability::Text => NodeKind::Text,
            Capability::Image => NodeKind::Image,
            Capability::Speech | Capability::Music => NodeKind::Audio,
            Capability::Video => NodeKind::Video,
            Capability::Asr => NodeKind::Text,
        }
    }

    /// A node that asks a provider for something, which is the only kind a
    /// plan has an answer to write back onto.
    fn asking(name: &str, capability: Capability, mode: GenerationInputMode) -> WorkflowNode {
        let mut node = node(kind_for(capability), name);
        node.data.generation = Some(GenerationSpec {
            capability,
            input_mode: mode,
            prompt: format!("a {name}"),
            updated_at: now_iso(),
            ..GenerationSpec::default()
        });
        node
    }

    fn edge(from: &str, to: &str, to_port: &str) -> WorkflowEdge {
        WorkflowEdge {
            id: format!("edge-{from}-{to}"),
            source: EdgeEndpoint {
                node_id: format!("node-{from}"),
                port_id: "out".to_string(),
            },
            target: EdgeEndpoint {
                node_id: format!("node-{to}"),
                port_id: to_port.to_string(),
            },
            created_at: NOW.to_string(),
        }
    }

    fn document(
        nodes: Vec<WorkflowNode>,
        edges: Vec<WorkflowEdge>,
        groups: Vec<GroupMembership>,
    ) -> MokaFile {
        let mut canvas = CanvasDocument::empty("canvas-1".to_string(), "Canvas".to_string());
        canvas.nodes = nodes;
        canvas.edges = edges;
        canvas.groups = groups;
        let now = now_iso();
        MokaFile {
            version: MOKA_FILE_VERSION.to_string(),
            metadata: ProjectMetadata {
                id: "project-1".to_string(),
                name: "Project".to_string(),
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

    fn nodes_scope(ids: &[&str]) -> BatchScope {
        BatchScope::Nodes {
            node_ids: ids.iter().map(|id| id.to_string()).collect(),
        }
    }

    fn stamp(node: &mut WorkflowNode, digest: &str) {
        node.run = Some(RunStamp {
            digest: digest.to_string(),
            at: NOW.to_string(),
        });
    }

    async fn current_digest(manager: &RunManager, moka: &MokaFile, node_id: &str) -> String {
        manager
            .input_digest(moka, "canvas-1", node_id)
            .await
            .expect("the node can be prepared")
            .digest
    }

    async fn plan_of(
        manager: &RunManager,
        moka: &MokaFile,
        scope: BatchScope,
        mode: BatchMode,
    ) -> CanvasBatchPlan {
        manager
            .canvas_batch_plan(moka, "canvas-1", scope, mode)
            .await
            .expect("the plan is computed")
    }

    fn item_ids(plan: &CanvasBatchPlan) -> Vec<&str> {
        plan.items
            .iter()
            .map(|item| item.node_id.as_str())
            .collect()
    }

    fn skip_reason(plan: &CanvasBatchPlan, node_id: &str) -> Option<BatchSkipReason> {
        plan.skipped
            .iter()
            .find(|skip| skip.node_id == node_id)
            .map(|skip| skip.reason)
    }

    fn blocked_entry<'a>(plan: &'a CanvasBatchPlan, node_id: &str) -> Option<&'a BatchBlocked> {
        plan.blocked.iter().find(|entry| entry.node_id == node_id)
    }

    #[tokio::test]
    async fn a_node_whose_answer_is_current_is_skipped_and_never_an_item() {
        let manager = manager(&[]);
        let mut moka = document(
            vec![asking(
                "poster",
                Capability::Image,
                GenerationInputMode::Upstream,
            )],
            Vec::new(),
            Vec::new(),
        );
        let digest = current_digest(&manager, &moka, "node-poster").await;
        stamp(&mut moka.canvas[0].nodes[0], &digest);

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-poster"]),
            BatchMode::Missing,
        )
        .await;

        assert!(plan.items.is_empty(), "nothing to ask for, nothing to pay");
        assert_eq!(
            skip_reason(&plan, "node-poster"),
            Some(BatchSkipReason::Fresh)
        );
        assert!(plan.blocked.is_empty());
    }

    #[tokio::test]
    async fn two_readers_sharing_one_stale_upstream_name_it_once() {
        let manager = manager(&[]);
        let mut moka = document(
            vec![
                asking("plate", Capability::Image, GenerationInputMode::Upstream),
                asking("left", Capability::Image, GenerationInputMode::Upstream),
                asking("right", Capability::Image, GenerationInputMode::Upstream),
            ],
            vec![
                edge("plate", "left", "images"),
                edge("plate", "right", "images"),
            ],
            Vec::new(),
        );
        // An answer made from other inputs than the ones it would send today.
        stamp(&mut moka.canvas[0].nodes[0], "fnv1a64:0000000000000000");

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-plate", "node-left", "node-right"]),
            BatchMode::Missing,
        )
        .await;

        assert_eq!(
            item_ids(&plan),
            vec!["node-plate", "node-left", "node-right"],
            "the shared upstream is asked for once, before both readers"
        );
        let upstream = plan
            .items
            .iter()
            .filter(|item| item.node_id == "node-plate")
            .collect::<Vec<_>>();
        assert_eq!(upstream.len(), 1);
        assert_eq!(upstream[0].reason, BatchItemReason::Upstream);
        assert_eq!(upstream[0].dependencies, Vec::<String>::new());
        assert_eq!(plan.added_upstream, 1);
        for reader in ["node-left", "node-right"] {
            let item = plan
                .items
                .iter()
                .find(|item| item.node_id == reader)
                .expect("the reader is in the plan");
            assert_eq!(item.dependencies, vec!["node-plate".to_string()]);
        }
        assert_eq!(
            skip_reason(&plan, "node-plate"),
            None,
            "a node the plan runs is not also reported as skipped"
        );
    }

    #[tokio::test]
    async fn a_reference_picked_by_hand_is_named_explicitly() {
        let manager = manager(&[]);
        let mut poster = asking("poster", Capability::Image, GenerationInputMode::Manual);
        poster
            .data
            .generation
            .as_mut()
            .expect("a spec")
            .reference_node_ids = Some(vec!["node-plate".to_string()]);
        let moka = document(
            vec![
                poster,
                asking("plate", Capability::Image, GenerationInputMode::Upstream),
            ],
            // Deliberately unwired: a run would read the plate without ever
            // running it, so the plan has to name it itself.
            Vec::new(),
            Vec::new(),
        );

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-poster"]),
            BatchMode::Missing,
        )
        .await;

        assert_eq!(item_ids(&plan), vec!["node-plate", "node-poster"]);
        let poster = plan
            .items
            .iter()
            .find(|item| item.node_id == "node-poster")
            .expect("the reader is in the plan");
        assert_eq!(poster.dependencies, vec!["node-plate".to_string()]);
        assert_eq!(plan.added_upstream, 1);
    }

    #[tokio::test]
    async fn a_material_upstream_holding_nothing_blocks_its_reader() {
        let manager = manager(&[]);
        // An image card with no generation and no asset: nothing a run could
        // make, and nothing for the reader below it to read.
        let mut plate = node(NodeKind::Image, "plate");
        plate.data.asset_id = None;
        let moka = document(
            vec![
                plate,
                asking("poster", Capability::Image, GenerationInputMode::Upstream),
            ],
            vec![edge("plate", "poster", "images")],
            Vec::new(),
        );

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-poster"]),
            BatchMode::Missing,
        )
        .await;

        assert!(plan.items.is_empty());
        let blocked = blocked_entry(&plan, "node-poster").expect("the reader is blocked");
        assert_eq!(blocked.reason, "ASSET_MISSING");
        assert!(
            blocked
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("plate")),
            "the detail names the card that has nothing in it"
        );
    }

    #[tokio::test]
    async fn a_model_that_cannot_be_routed_blocks_with_what_the_server_said() {
        let manager = manager(&["node-poster"]);
        let moka = document(
            vec![asking(
                "poster",
                Capability::Image,
                GenerationInputMode::Upstream,
            )],
            Vec::new(),
            Vec::new(),
        );

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-poster"]),
            BatchMode::Missing,
        )
        .await;

        assert!(plan.items.is_empty());
        let blocked = blocked_entry(&plan, "node-poster").expect("the node is blocked");
        assert_eq!(blocked.reason, "MODEL_UNRESOLVED");
        let detail = blocked.detail.as_deref().unwrap_or_default();
        assert!(detail.contains("Model \"ghost\" does not serve image"));
        assert!(detail.contains("\"capability\":\"image\""), "{detail}");
    }

    #[tokio::test]
    async fn a_reader_of_a_blocked_upstream_is_blocked_too() {
        let manager = manager(&["node-plate"]);
        let mut moka = document(
            vec![
                asking("plate", Capability::Image, GenerationInputMode::Upstream),
                asking("poster", Capability::Image, GenerationInputMode::Upstream),
            ],
            vec![edge("plate", "poster", "images")],
            Vec::new(),
        );
        stamp(&mut moka.canvas[0].nodes[0], "fnv1a64:0000000000000000");

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-plate", "node-poster"]),
            BatchMode::Missing,
        )
        .await;

        assert!(
            plan.items.is_empty(),
            "asking the reader alone would pay for an answer built on an input nobody has"
        );
        assert_eq!(
            blocked_entry(&plan, "node-plate").map(|entry| entry.reason.as_str()),
            Some("MODEL_UNRESOLVED")
        );
        assert_eq!(
            blocked_entry(&plan, "node-poster").map(|entry| entry.reason.as_str()),
            Some("UPSTREAM_BLOCKED")
        );
    }

    /// A board with one stale, one missing and one fresh card in scope, and a
    /// fourth card outside the scope that reads the stale one.
    async fn four_cards() -> (Arc<RunManager>, MokaFile) {
        let manager = manager(&[]);
        let mut moka = document(
            vec![
                asking("stale", Capability::Image, GenerationInputMode::Upstream),
                asking("missing", Capability::Image, GenerationInputMode::Upstream),
                asking("fresh", Capability::Image, GenerationInputMode::Upstream),
                asking("below", Capability::Image, GenerationInputMode::Upstream),
            ],
            vec![edge("stale", "below", "images")],
            Vec::new(),
        );
        let fresh = current_digest(&manager, &moka, "node-fresh").await;
        stamp(&mut moka.canvas[0].nodes[2], &fresh);
        stamp(&mut moka.canvas[0].nodes[0], "fnv1a64:0000000000000000");
        (manager, moka)
    }

    const IN_SCOPE: [&str; 3] = ["node-stale", "node-missing", "node-fresh"];

    #[tokio::test]
    async fn each_mode_asks_for_exactly_what_it_says() {
        let (manager, moka) = four_cards().await;

        let missing = plan_of(&manager, &moka, nodes_scope(&IN_SCOPE), BatchMode::Missing).await;
        assert_eq!(item_ids(&missing), vec!["node-missing"]);
        assert_eq!(
            skip_reason(&missing, "node-stale"),
            Some(BatchSkipReason::NotRequested)
        );
        assert_eq!(
            skip_reason(&missing, "node-fresh"),
            Some(BatchSkipReason::Fresh)
        );

        let stale = plan_of(&manager, &moka, nodes_scope(&IN_SCOPE), BatchMode::Stale).await;
        assert_eq!(item_ids(&stale), vec!["node-stale"]);
        assert_eq!(
            skip_reason(&stale, "node-missing"),
            Some(BatchSkipReason::NotRequested)
        );
        assert_eq!(
            skip_reason(&stale, "node-fresh"),
            Some(BatchSkipReason::Fresh)
        );

        let all = plan_of(&manager, &moka, nodes_scope(&IN_SCOPE), BatchMode::All).await;
        assert_eq!(
            item_ids(&all),
            vec!["node-stale", "node-missing", "node-fresh"]
        );
        assert!(all
            .items
            .iter()
            .all(|item| item.reason == BatchItemReason::Requested));

        let downstream = plan_of(
            &manager,
            &moka,
            nodes_scope(&IN_SCOPE),
            BatchMode::Downstream,
        )
        .await;
        assert_eq!(
            item_ids(&downstream),
            vec!["node-stale", "node-below"],
            "the scope's own answers are not asked for again; what reads them is"
        );
        assert_eq!(downstream.added_upstream, 1);
        assert!(
            downstream
                .items
                .iter()
                .any(|item| item.node_id == "node-below"
                    && item.reason == BatchItemReason::Downstream)
        );
    }

    #[tokio::test]
    async fn an_unknown_node_in_the_scope_is_reported_and_ignored() {
        let manager = manager(&[]);
        let moka = document(
            vec![asking(
                "poster",
                Capability::Image,
                GenerationInputMode::Upstream,
            )],
            Vec::new(),
            Vec::new(),
        );

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-poster", "node-gone"]),
            BatchMode::All,
        )
        .await;

        assert_eq!(item_ids(&plan), vec!["node-poster"]);
        let blocked = blocked_entry(&plan, "node-gone").expect("the unknown id is reported");
        assert_eq!(blocked.reason, "NODE_NOT_FOUND");
    }

    #[tokio::test]
    async fn a_group_scope_plans_its_members_and_never_the_group() {
        let manager = manager(&[]);
        let moka = document(
            vec![
                node(NodeKind::Group, "tray"),
                asking("plate", Capability::Image, GenerationInputMode::Upstream),
                asking("mask", Capability::Image, GenerationInputMode::Upstream),
            ],
            Vec::new(),
            vec![GroupMembership {
                group_id: "node-tray".to_string(),
                child_node_ids: vec!["node-plate".to_string(), "node-mask".to_string()],
            }],
        );

        let plan = plan_of(
            &manager,
            &moka,
            BatchScope::Group {
                group_id: "node-tray".to_string(),
            },
            BatchMode::All,
        )
        .await;

        assert_eq!(item_ids(&plan), vec!["node-plate", "node-mask"]);
        assert!(plan.blocked.is_empty());
    }

    #[tokio::test]
    async fn items_come_in_dependency_order_whatever_order_the_scope_named_them() {
        let manager = manager(&[]);
        let moka = document(
            vec![
                asking("third", Capability::Image, GenerationInputMode::Upstream),
                asking("second", Capability::Image, GenerationInputMode::Upstream),
                asking("first", Capability::Image, GenerationInputMode::Upstream),
            ],
            vec![
                edge("first", "second", "images"),
                edge("second", "third", "images"),
            ],
            Vec::new(),
        );

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-third", "node-second", "node-first"]),
            BatchMode::All,
        )
        .await;

        assert_eq!(
            item_ids(&plan),
            vec!["node-first", "node-second", "node-third"]
        );
        assert_eq!(plan.items[1].dependencies, vec!["node-first".to_string()]);
        assert_eq!(plan.items[2].dependencies, vec!["node-second".to_string()]);
    }

    #[tokio::test]
    async fn moving_or_renaming_a_card_does_not_change_the_plan_digest() {
        let manager = manager(&[]);
        let mut moka = document(
            vec![
                asking("plate", Capability::Image, GenerationInputMode::Upstream),
                asking("poster", Capability::Image, GenerationInputMode::Upstream),
            ],
            vec![edge("plate", "poster", "images")],
            Vec::new(),
        );
        let before = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-plate", "node-poster"]),
            BatchMode::All,
        )
        .await;

        for node in &mut moka.canvas[0].nodes {
            node.title = "Renamed".to_string();
            node.bounds.x = 999.0;
            node.bounds.y = -42.0;
            node.updated_at = now_iso();
        }
        let after = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-plate", "node-poster"]),
            BatchMode::All,
        )
        .await;

        assert_eq!(before.plan_digest, after.plan_digest);
        assert_ne!(
            before.plan_id, after.plan_id,
            "each reading is its own plan"
        );
    }

    #[tokio::test]
    async fn every_node_that_asks_a_model_is_one_call_and_an_extension_is_not_one() {
        let manager = manager(&[]);
        let mut extension = node(NodeKind::Extension, "tool");
        extension.data.extension = Some(ExtensionState {
            extension_id: "demo".to_string(),
            definition_version: 1,
            api_version: 1,
            contract_hash: "contract".to_string(),
            bindings: Default::default(),
            outputs: None,
            run_id: None,
            outputs_updated_at: None,
        });
        let moka = document(
            vec![
                asking("plate", Capability::Image, GenerationInputMode::Upstream),
                asking("poster", Capability::Image, GenerationInputMode::Upstream),
                extension,
            ],
            Vec::new(),
            Vec::new(),
        );

        let plan = plan_of(
            &manager,
            &moka,
            nodes_scope(&["node-plate", "node-poster", "node-tool"]),
            BatchMode::All,
        )
        .await;

        assert_eq!(
            plan.native_calls_by_model,
            vec![BatchModelCalls {
                model: "stand-in".to_string(),
                capability: "image".to_string(),
                count: 2,
            }]
        );
        assert_eq!(plan.extension_nodes.len(), 1);
        assert_eq!(plan.extension_nodes[0].node_id, "node-tool");
        assert_eq!(
            plan.extension_nodes[0].extension_id.as_deref(),
            Some("demo")
        );
        assert_eq!(plan.max_concurrent_runs, 3);
        assert_eq!(plan.models_revision, Some(7));
    }

    // --- story scopes -----------------------------------------------------

    fn keyframe(id: &str) -> StoryKeyframe {
        StoryKeyframe {
            id: id.into(),
            title: "Frame".into(),
            shot_size: StoryShotSize::Medium,
            camera_move: StoryCameraMove::Static,
            angle: StoryCameraAngle::EyeLevel,
            film_role: StoryFilmRole::Reference,
            content: "Content".into(),
            motion: None,
            dialogue: Vec::new(),
            duration_ms: 1_000,
            art: StorySlot::default(),
            art_not_needed: false,
            video: StorySlot::default(),
            voices: None,
            variant_choices: Default::default(),
            image_model: None,
            references: None,
        }
    }

    fn act(id: &str, frame_id: &str) -> StoryAct {
        StoryAct {
            id: id.into(),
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
            keyframes: vec![keyframe(frame_id)],
            video: StorySlot::default(),
            transition: None,
            shot_granularity: None,
            voice: None,
            music: None,
            video_model: None,
            voice_references: None,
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
                acts: vec![act("act-1", "frame-1"), act("act-2", "frame-2")],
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

    fn card(name: &str, target: StorySlotTarget) -> WorkflowNode {
        let mut node = asking(name, Capability::Image, GenerationInputMode::Upstream);
        node.story = Some(StoryNodeLink {
            story_id: "story-1".into(),
            target,
            mode: StoryLinkMode::Production,
            take_set: None,
            projected_digest: None,
        });
        node
    }

    fn story_document() -> MokaFile {
        let mut moka = document(
            vec![
                card(
                    "shot",
                    StorySlotTarget::ActVideo {
                        chapter_id: "chapter-1".into(),
                        act_id: "act-1".into(),
                    },
                ),
                card(
                    "frame1",
                    StorySlotTarget::Keyframe {
                        chapter_id: "chapter-1".into(),
                        act_id: "act-1".into(),
                        keyframe_id: "frame-1".into(),
                    },
                ),
                card(
                    "frame2",
                    StorySlotTarget::Keyframe {
                        chapter_id: "chapter-1".into(),
                        act_id: "act-2".into(),
                        keyframe_id: "frame-2".into(),
                    },
                ),
                card(
                    "hero",
                    StorySlotTarget::Element {
                        element_id: "element-1".into(),
                        view: StoryElementView::Main,
                        variant_id: None,
                    },
                ),
                // A card whose shot was deleted from the story: the stored link
                // still says production, and the strict lookup says otherwise.
                card(
                    "orphan",
                    StorySlotTarget::Keyframe {
                        chapter_id: "chapter-1".into(),
                        act_id: "act-1".into(),
                        keyframe_id: "frame-gone".into(),
                    },
                ),
            ],
            Vec::new(),
            Vec::new(),
        );
        moka.stories = Some(vec![story()]);
        moka
    }

    #[tokio::test]
    async fn an_act_scope_is_the_production_cards_of_that_act() {
        let manager = manager(&[]);
        let moka = story_document();

        let plan = plan_of(
            &manager,
            &moka,
            BatchScope::Act {
                story_id: "story-1".into(),
                chapter_id: "chapter-1".into(),
                act_id: "act-1".into(),
            },
            BatchMode::All,
        )
        .await;

        assert_eq!(item_ids(&plan), vec!["node-shot", "node-frame1"]);
        assert_eq!(
            skip_reason(&plan, "node-hero"),
            Some(BatchSkipReason::NotRequested),
            "an element belongs to no act"
        );
        assert!(
            plan.items.iter().all(|item| item.node_id != "node-orphan"),
            "a card whose target was deleted is not production"
        );
    }

    #[tokio::test]
    async fn a_chapter_scope_is_every_act_of_that_chapter() {
        let manager = manager(&[]);
        let moka = story_document();

        let plan = plan_of(
            &manager,
            &moka,
            BatchScope::Chapter {
                story_id: "story-1".into(),
                chapter_id: "chapter-1".into(),
            },
            BatchMode::All,
        )
        .await;

        assert_eq!(
            item_ids(&plan),
            vec!["node-shot", "node-frame1", "node-frame2"]
        );
        assert_eq!(
            skip_reason(&plan, "node-hero"),
            Some(BatchSkipReason::NotRequested)
        );
    }

    #[tokio::test]
    async fn a_scope_naming_a_story_that_is_not_here_is_refused() {
        let manager = manager(&[]);
        let moka = story_document();

        let error = manager
            .canvas_batch_plan(
                &moka,
                "canvas-1",
                BatchScope::Chapter {
                    story_id: "story-gone".into(),
                    chapter_id: "chapter-1".into(),
                },
                BatchMode::All,
            )
            .await
            .expect_err("there is no such story to plan");
        assert!(matches!(error, StartRunError::Store(_)));
    }
}
