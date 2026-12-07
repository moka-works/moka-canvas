//! The run manager: owns the run lifecycle (queue, drive, cancel, retry) and
//! persists every transition through the project store. A bounded number of runs
//! drive at once, and each driver is the only writer of the record it drives, so
//! cancel requests arrive through an in-memory flag the driver observes between
//! and during steps.

use super::digest::execution_digest;
use super::events::{streamed_words, RunEvent, RunEvents};
use super::validate::{snapshot_for_node, validate_run, RunSnapshot};
use super::{
    data_type_for, executor_key_for, operation_type_for, ExecutionError, ExecutionOutput,
    ExecutionRequest, PlacedJob, ProgressReporter, ValueProvenance, WorkflowExecutor,
    WorkflowValue,
};
use crate::domain::commands::make_node;
use crate::domain::validate::{MAX_RESULT_SLOTS, MAX_TITLE_LENGTH};
use crate::domain::{
    new_id, now_iso, AssetId, CanvasDocument, Capability, DataType, DocumentCommand,
    ExtensionCallRecord, ExtensionLogRecord, ExtensionOutputValue, MokaFile, NodeData, NodeId,
    NodeKind, NodePatch, PortDirection, ResultSlot, ResultSlotStatus, RunId, RunRecord, RunStamp,
    RunStatus, RunStepRecord, SessionId, StepPortRecord, ValidationIssue, WorkflowNode,
};
use crate::generate::{ingest_generated, GenerateResult};
use crate::project::store::FsProjectStore;
use crate::project::{ProjectError, ProjectStore};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct NodeRunKey {
    project_id: String,
    canvas_id: String,
    node_id: NodeId,
}

#[derive(Debug, Clone)]
struct ActiveNodeRun {
    run_id: RunId,
    requested_node_ids: Vec<NodeId>,
    digests: BTreeMap<NodeId, String>,
}

/// The in-process reentrancy registry. The mutex is held only for a map check or
/// update, never for validation, a provider call, or another node.
#[derive(Default)]
struct ActiveNodeRuns {
    runs: Mutex<HashMap<NodeRunKey, ActiveNodeRun>>,
}

enum NodeReservation {
    Attached(RunId),
    Held(NodeRunGuard),
}

struct NodeRunGuard {
    active: Arc<ActiveNodeRuns>,
    run_id: RunId,
}

impl Drop for NodeRunGuard {
    fn drop(&mut self) {
        self.active.release(&self.run_id);
    }
}

impl ActiveNodeRuns {
    fn release(&self, run_id: &str) {
        self.runs
            .lock()
            .expect("node run registry poisoned")
            .retain(|_, active| active.run_id != run_id);
    }

    fn update_digest(&self, run_id: &str, node_id: &str, digest: &str) {
        for active in self
            .runs
            .lock()
            .expect("node run registry poisoned")
            .values_mut()
        {
            if active.run_id == run_id && active.digests.contains_key(node_id) {
                active
                    .digests
                    .insert(node_id.to_string(), digest.to_string());
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn reserve(
        self: &Arc<Self>,
        project_id: &str,
        canvas_id: &str,
        requested_node_ids: &[NodeId],
        digests: &BTreeMap<NodeId, String>,
        run_id: RunId,
    ) -> Result<NodeReservation, StartRunError> {
        let mut runs = self.runs.lock().expect("node run registry poisoned");
        let collisions: Vec<(NodeRunKey, ActiveNodeRun)> = digests
            .keys()
            .filter_map(|node_id| {
                let key = NodeRunKey {
                    project_id: project_id.to_string(),
                    canvas_id: canvas_id.to_string(),
                    node_id: node_id.clone(),
                };
                runs.get(&key).map(|active| (key, active.clone()))
            })
            .collect();
        if let Some((key, active)) = collisions.first() {
            let attach = requested_node_ids.len() == 1
                && active.requested_node_ids.len() == 1
                && requested_node_ids[0] == key.node_id
                && active.requested_node_ids[0] == key.node_id
                && active.digests.get(&key.node_id) == digests.get(&key.node_id);
            if attach {
                return Ok(NodeReservation::Attached(active.run_id.clone()));
            }
            return Err(StartRunError::NodeInProgress {
                run_id: active.run_id.clone(),
                canvas_id: canvas_id.to_string(),
                node_id: key.node_id.clone(),
                current_digest: active.digests.get(&key.node_id).cloned(),
                requested_digest: digests.get(&key.node_id).cloned(),
            });
        }
        let active = ActiveNodeRun {
            run_id,
            requested_node_ids: requested_node_ids.to_vec(),
            digests: digests.clone(),
        };
        for node_id in digests.keys() {
            runs.insert(
                NodeRunKey {
                    project_id: project_id.to_string(),
                    canvas_id: canvas_id.to_string(),
                    node_id: node_id.clone(),
                },
                active.clone(),
            );
        }
        Ok(NodeReservation::Held(NodeRunGuard {
            active: Arc::clone(self),
            run_id: active.run_id,
        }))
    }
}

pub struct RunManager {
    executors: Vec<Arc<dyn WorkflowExecutor>>,
    enabled_executors: Vec<String>,
    /// How many runs drive at once, as permits rather than as a lock.
    ///
    /// A run past the ceiling waits here with its record still saying queued,
    /// which is what a client reads and what the run list shows; nothing has to
    /// be told it is waiting. The driver is still the only writer of the record
    /// it is driving, so two runs driving are two runs, not two writers of one.
    gate: tokio::sync::Semaphore,
    /// The size the gate was built with, kept so a plan can say how many runs
    /// this server drives at once without asking the gate for a number it
    /// cannot give back.
    concurrent_runs: usize,
    /// Serializes status transitions between the driver and cancel requests.
    transitions: tokio::sync::Mutex<()>,
    cancel_requests: Mutex<HashSet<RunId>>,
    active_nodes: Arc<ActiveNodeRuns>,
    /// What the runs being driven are saying, to anybody listening.
    events: RunEvents,
    /// What takes the first and last pictures out of a generated film, where
    /// the deployment has a renderer. Best effort: a preview the machine
    /// cannot make is a preview drawn another way.
    frames: Option<Arc<crate::assets::frames::Frames>>,
    /// The plans this server has handed out, so a confirmed plan can be
    /// executed by the id its caller was given.
    plans: super::batch_run::BatchPlans,
    /// The batches started from those plans, so a cancel can find its runs.
    batches: super::batch_run::CanvasBatches,
}

#[derive(Debug)]
pub enum StartRunError {
    Validation(Vec<ValidationIssue>),
    Store(ProjectError),
    Execution(ExecutionError),
    NodeInProgress {
        run_id: RunId,
        canvas_id: String,
        node_id: NodeId,
        current_digest: Option<String>,
        requested_digest: Option<String>,
    },
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeInputDigest {
    pub canvas_id: String,
    pub node_id: NodeId,
    pub digest: String,
    /// The document revision this digest was computed from, as the document
    /// itself numbers it.
    pub document_revision: i32,
    pub models_revision: Option<u64>,
    /// The model this node would be routed to right now, when it asks one.
    pub model: Option<String>,
    /// The capability that routing was made for, in the gateway's own word.
    pub capability: Option<String>,
    /// The installed definition an extension node runs, when it has one.
    pub extension_id: Option<String>,
    pub run: Option<RunStamp>,
    pub run_dismissed: Option<String>,
}

/// Every executable node's current input identity on one canvas.
///
/// A node that cannot be prepared right now — a missing model, an input nothing
/// feeds — is left out rather than failing the whole canvas: a reader still
/// needs the other cards' freshness while one of them is misconfigured.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasInputDigests {
    pub canvas_id: String,
    pub document_revision: i32,
    /// The newest model configuration the digests were resolved against, or
    /// `None` where no node on the canvas reached a model at all.
    pub models_revision: Option<u64>,
    pub digests: BTreeMap<NodeId, String>,
}

impl From<ProjectError> for StartRunError {
    fn from(error: ProjectError) -> Self {
        Self::Store(error)
    }
}

/// What one step leaves behind: what to write on the run record, and what the
/// node downstream reads.
struct StepArtifacts {
    text: Option<String>,
    assets: Option<Vec<AssetId>>,
    /// The upstream job the step went through, for the ones that are a job
    /// rather than an answer waited out.
    task: Option<PlacedJob>,
    /// The values an extension handed each output port, and what it left on
    /// the node. `None` for every executor that answers with one value.
    ports: Option<BTreeMap<String, Vec<WorkflowValue>>>,
    extension: Option<super::ExtensionStep>,
    logs: Vec<ExtensionLogRecord>,
    calls: Vec<ExtensionCallRecord>,
}

impl StepArtifacts {
    fn empty() -> Self {
        Self {
            text: None,
            assets: None,
            task: None,
            ports: None,
            extension: None,
            logs: Vec::new(),
            calls: Vec::new(),
        }
    }
}

/// node id → port id → values, in edge order. A static node has one value on
/// `"out"`; an extension has as many as its ports say.
type StepValues = BTreeMap<NodeId, BTreeMap<String, Vec<WorkflowValue>>>;

fn snapshot_outputs(snapshot: &RunSnapshot) -> StepValues {
    let mut outputs = StepValues::new();
    for (node_id, node) in &snapshot.nodes {
        let mut ports = BTreeMap::new();
        for port in node
            .ports
            .iter()
            .filter(|port| port.direction == PortDirection::Output)
        {
            let values = snapshot.source_values(node_id, &port.id);
            if !values.is_empty() {
                ports.insert(port.id.clone(), values);
            }
        }
        outputs.insert(node_id.clone(), ports);
    }
    outputs
}

/// What one scheduled node turned out to be.
///
/// Decided before anything is run, because the two answers need different
/// things done to them: one is written down and waited out in two halves, and
/// the other has nothing to wait for.
#[allow(clippy::large_enum_variant)]
enum StepPlan {
    /// Nothing an executor could do, so the node passes on what it already had.
    Passthrough(BTreeMap<String, Vec<WorkflowValue>>, StepArtifacts),
    /// An executor takes it.
    Scheduled {
        executor: Arc<dyn WorkflowExecutor>,
        request: ExecutionRequest,
        input_digest: String,
    },
}

/// How far to the right of a node the results past its first are placed, and how
/// far apart from each other: enough that the cards do not overlap, close enough
/// that the set still reads as one answer.
const RESULT_GAP: f64 = 40.0;

/// What a cancelled run says when a provider was still working for it.
///
/// The stop is this app's alone. There is no way back to a job once it has been
/// placed, so it ends when the far end ends it and is charged for as usual, and
/// somebody reading a cancelled run has to be told that rather than left to find
/// it on a bill.
const JOB_OUTLIVES_CANCEL: &str =
    "Cancelled here, but the job the provider is running was not: it may still finish and still be billed.";

/// Why a run stopped walking its steps, as the step that stopped it saw it.
///
/// The message and, when a step failed rather than the reader asking it to
/// stop, the code and values behind it: a client says the trouble again in
/// another language from those, and a reader of any language is owed them.
struct Halt {
    status: RunStatus,
    message: Option<String>,
    code: Option<String>,
    details: Option<serde_json::Value>,
}

impl Halt {
    /// A run stopped with something to say that no step classified.
    fn stopped(status: RunStatus, message: Option<String>) -> Self {
        Self {
            status,
            message,
            code: None,
            details: None,
        }
    }

    fn succeeded() -> Self {
        Self::stopped(RunStatus::Succeeded, None)
    }
}

/// What a step a previous process already finished still has to hand downstream.
///
/// Read off the record rather than asked of anybody again. A node nothing ran
/// passes on what it carries, exactly as it would have the first time through;
/// the answer of a node an executor ran is what the record says it produced.
fn remembered(
    snapshot: &RunSnapshot,
    node_id: &str,
    step: &RunStepRecord,
) -> Option<BTreeMap<String, Vec<WorkflowValue>>> {
    let node = snapshot.nodes.get(node_id)?;
    if node.kind == NodeKind::Extension {
        // An extension recorded its whole answer on the node, by port. The
        // record's own summary is only the primary port, which is not enough
        // for a step downstream that reads another one.
        let mut ports = BTreeMap::new();
        for port in node
            .ports
            .iter()
            .filter(|port| port.direction == PortDirection::Output)
        {
            let values = snapshot.source_values(node_id, &port.id);
            if !values.is_empty() {
                ports.insert(port.id.clone(), values);
            }
        }
        return Some(ports);
    }
    if executor_key_for(node).is_none() {
        return snapshot
            .source_value(node_id, "out")
            .map(|value| BTreeMap::from([("out".to_string(), vec![value])]));
    }
    let source = ValueProvenance {
        node_id: node.id.clone(),
        port_id: "out".to_string(),
    };
    let value = match step.output_asset_ids.clone().unwrap_or_default().first() {
        // A picture, a voice or a shot travelled as the asset it became; words
        // travelled as words.
        Some(asset_id) if data_type_for(node.kind) != DataType::Text => {
            Some(WorkflowValue::Media {
                media_type: data_type_for(node.kind),
                asset_id: asset_id.clone(),
                source,
            })
        }
        _ => step
            .output_text
            .clone()
            .map(|text| WorkflowValue::Text { text, source }),
    };
    value.map(|value| BTreeMap::from([("out".to_string(), vec![value])]))
}

/// What one step leaves on the node that made it.
///
/// Kept apart from the run record on purpose. The record says what happened;
/// this says what the canvas looks like afterwards, and a node that only passed
/// a value through has nothing to say about either.
struct ResultCommit {
    run_id: RunId,
    /// The normalized inputs the step actually sent, taken after any automatic
    /// upstream work landed. It is what the node's stamp and every fresh
    /// candidate name, so a reader can tell which inputs made this result.
    digest: String,
    at: crate::domain::IsoTimestamp,
}

impl ResultCommit {
    /// Marks a slot as the answer of this run. Slots already on the node keep
    /// what they were made with; only what this run produced is named here.
    fn stamp(&self, slot: ResultSlot) -> ResultSlot {
        ResultSlot {
            run_id: Some(self.run_id.clone()),
            digest: Some(self.digest.clone()),
            ..slot
        }
    }

    /// Whether this answer may take the node over.
    ///
    /// A node another run has stamped since this one started keeps what it
    /// shows: a late answer joins the results to choose from and leaves the
    /// stamp, the primary slot and the node's own file alone.
    fn claims(&self, live: &WorkflowNode) -> bool {
        live.run
            .as_ref()
            .map(|stamp| stamp.at.as_str() <= self.at.as_str())
            .unwrap_or(true)
    }
}

enum Promotion {
    /// The answers a step made, in the order the provider gave them.
    Answered { answers: Vec<Answer> },
    /// What an extension handed back, by port, and the slots a reader chooses
    /// from. An extension makes no cards of its own.
    Extension {
        outputs: BTreeMap<String, Vec<ExtensionOutputValue>>,
        slots: Vec<ResultSlot>,
    },
}

/// One answer, as the node that holds it records it.
enum Answer {
    /// Words, and the asset they were filed as when they were filed.
    Words {
        text: String,
        asset_id: Option<AssetId>,
    },
    /// Media, as the asset it became.
    Media(AssetId),
}

impl Answer {
    /// What a node of this kind holds of it.
    ///
    /// Only a text node carries words as its own content and only a media node
    /// points at an asset as the thing it shows; an operation node holds
    /// neither, and its answer stays on the slot, which is where a reader looks
    /// for it.
    fn write_onto(&self, data: &mut NodeData, kind: NodeKind) {
        match (self, kind) {
            (Answer::Words { text, .. }, NodeKind::Text) => data.content = Some(text.clone()),
            (Answer::Media(asset_id), _) => {
                data.asset_id = Some(asset_id.clone());
                // A poster was made for the file this one replaces; keeping it
                // would show a still of another answer over this one.
                data.poster_asset_id = None;
            }
            (Answer::Words { .. }, _) => {}
        }
    }

    fn asset_id(&self) -> Option<&AssetId> {
        match self {
            Answer::Words { asset_id, .. } => asset_id.as_ref(),
            Answer::Media(asset_id) => Some(asset_id),
        }
    }

    fn text(&self) -> Option<&str> {
        match self {
            Answer::Words { text, .. } => Some(text),
            Answer::Media(_) => None,
        }
    }

    /// One result as the node holding it records it. `primary` says whether this
    /// is the answer the node shows as its own, which an answer placed beside it
    /// is not.
    fn slot(&self, index: usize, primary: bool) -> ResultSlot {
        ResultSlot {
            id: slot_id(index),
            status: ResultSlotStatus::Succeeded,
            asset_id: self.asset_id().cloned(),
            text: self.text().map(str::to_string),
            error: None,
            is_primary: primary,
            run_id: None,
            digest: None,
            source: None,
        }
    }
}

/// Whether the node a run saw had anything on it.
///
/// A text node is made holding an empty string rather than nothing, so what it
/// says has to be read rather than merely looked for.
fn was_empty(node: &WorkflowNode) -> bool {
    if node.kind == NodeKind::Extension {
        return node
            .data
            .extension
            .as_ref()
            .and_then(|extension| extension.outputs.as_ref())
            .map(|outputs| outputs.values().all(|values| values.is_empty()))
            .unwrap_or(true);
    }
    node.data.asset_id.is_none()
        && node
            .data
            .content
            .as_deref()
            .unwrap_or_default()
            .trim()
            .is_empty()
}

/// Whether a node is asked to make something, as opposed to read for what it
/// already holds.
///
/// A node the run was told to run is asked whatever is on it: asking again is
/// how a canvas gets a second answer to choose from. A node pulled in because
/// something below it reads it is asked only while it has nothing to hand
/// down. An upstream generation that already holds an answer is read instead,
/// because asking again would pay a provider for a copy of words or a picture
/// that are already on the node — placed beside it as though somebody had
/// asked for two.
fn is_asked(node: &WorkflowNode, requested: bool) -> bool {
    requested || was_empty(node)
}

/// What one succeeded step writes back, or `None` for a step that made nothing
/// to keep.
fn promotion_for(
    node: &WorkflowNode,
    artifacts: &StepArtifacts,
    requested: bool,
) -> Option<Promotion> {
    // Only a node an executor ran made anything. What a written text node or a
    // bound image already carries is its own, and a run did not add to it; and
    // a node the run read rather than ran has nothing new on it either — the
    // same question that decided its step decides this.
    executor_key_for(node)?;
    if !is_asked(node, requested) {
        return None;
    }
    if node.kind == NodeKind::Extension {
        let step = artifacts.extension.as_ref()?;
        return Some(Promotion::Extension {
            outputs: step.outputs.clone(),
            slots: step.slots.clone(),
        });
    }
    let assets = artifacts.assets.clone().unwrap_or_default();
    let answers = match node.kind {
        NodeKind::Image | NodeKind::Audio | NodeKind::Video => {
            assets.into_iter().map(Answer::Media).collect()
        }
        _ => {
            // A step that came back with neither words nor a file made nothing:
            // a node that answered nothing is not written over what it shows.
            let text = artifacts.text.clone().unwrap_or_default();
            let asset_id = assets.into_iter().next();
            if text.trim().is_empty() && asset_id.is_none() {
                return None;
            }
            vec![Answer::Words { text, asset_id }]
        }
    };
    // Read off the node as the run saw it rather than as it stands when the
    // answer lands: what somebody put there while it ran is theirs to keep, and
    // a generation waited out is a long time to have changed one's mind. A node
    // with nothing new to say about itself — one the run read rather than asked
    // — has no promotion at all.
    //
    // Every answer is written onto the node that asked: asking a node again is
    // how its working copy is brought forward. What it held stays reachable as
    // a result of its own (see `slots_after`), and answers past the first still
    // get a card each, so a batch is not lost.
    (!answers.is_empty()).then_some(Promotion::Answered { answers })
}

/// A slot's id. The first is simply the result; the ones past it are numbered,
/// because an inspector that lists them has something to call each by.
///
/// Shared with the local tools, which number a card's candidates the same way:
/// two writers of one list that numbered it differently would rename results
/// under a reader who was holding one by its id.
pub(crate) fn slot_id(index: usize) -> String {
    if index == 0 {
        "result".to_string()
    } else {
        format!("result-{}", index + 1)
    }
}

/// The cards for the answers that do not go onto the node that asked, and the
/// ids to record on it. The node holds the first answer, so the cards are
/// numbered from the second.
///
/// An answer that already has a card from an earlier run keeps it, updated rather
/// than replaced, so a card the user moved stays where they put it and a re-run
/// does not litter the canvas with a second set. Nothing is ever removed: a node
/// on the canvas is the user's to delete, and a run that asked for fewer answers
/// this time does not get to take one away.
fn result_nodes(
    canvas: &CanvasDocument,
    live: &WorkflowNode,
    extra: &[Answer],
    commit: &ResultCommit,
) -> (Vec<DocumentCommand>, Vec<NodeId>) {
    let mut commands = Vec::new();
    let mut ids = Vec::new();
    let previous = live.data.result_node_ids.clone().unwrap_or_default();
    for (index, answer) in extra.iter().enumerate() {
        let slots = Some(vec![commit.stamp(answer.slot(0, true))]);
        let id = match previous.get(index).and_then(|id| canvas.node(id)) {
            Some(child) => {
                let mut data = child.data.clone();
                answer.write_onto(&mut data, child.kind);
                data.result_slots = slots;
                commands.push(DocumentCommand::UpdateNode {
                    canvas_id: canvas.id.clone(),
                    node_id: child.id.clone(),
                    patch: NodePatch {
                        title: None,
                        z_index: None,
                        data: Some(data),
                        ports: None,
                    },
                });
                child.id.clone()
            }
            None => {
                let mut child = make_node(
                    live.kind,
                    card_title(&live.title, index + 2),
                    live.bounds.x + (live.bounds.width + RESULT_GAP) * (index as f64 + 1.0),
                    live.bounds.y,
                );
                answer.write_onto(&mut child.data, child.kind);
                child.data.result_slots = slots;
                // A card is made with the defaults for its kind, which call
                // every audio music; the node that asked for it knows better.
                child.data.audio_category = live.data.audio_category.clone();
                commands.push(DocumentCommand::AddNode {
                    canvas_id: canvas.id.clone(),
                    node: child.clone(),
                });
                child.id
            }
        };
        ids.push(id);
    }
    // Cards this run did not reach stay listed. They are still on the canvas,
    // and the next run that asks for more results reuses them rather than
    // adding a second set beside them.
    ids.extend(
        previous
            .iter()
            .skip(extra.len())
            .filter(|id| canvas.node(id).is_some())
            .cloned(),
    );
    (commands, ids)
}

/// A generated card's title: the node it came from, numbered. Shortened from the
/// parent's title when that alone would take the whole limit, since a title past
/// it is refused and would cost the whole write.
fn card_title(parent: &str, number: usize) -> String {
    let suffix = format!(" {number}");
    let room = MAX_TITLE_LENGTH.saturating_sub(suffix.chars().count());
    let mut title: String = parent.chars().take(room).collect();
    title.push_str(&suffix);
    title
}

impl RunManager {
    pub fn new(
        executors: Vec<Arc<dyn WorkflowExecutor>>,
        enabled_executors: Vec<String>,
        concurrent_runs: usize,
        frames: Option<Arc<crate::assets::frames::Frames>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            executors,
            enabled_executors,
            gate: tokio::sync::Semaphore::new(concurrent_runs),
            concurrent_runs,
            transitions: tokio::sync::Mutex::new(()),
            cancel_requests: Mutex::new(HashSet::new()),
            active_nodes: Arc::new(ActiveNodeRuns::default()),
            events: RunEvents::default(),
            frames,
            plans: super::batch_run::BatchPlans::default(),
            batches: super::batch_run::CanvasBatches::default(),
        })
    }

    /// How many runs this manager drives at once.
    ///
    /// A batch submits no more than this: the gate is what the plan is
    /// promising about, and reading the number back off a semaphore would
    /// answer with what is free now rather than what was configured.
    pub fn max_concurrent_runs(&self) -> usize {
        self.concurrent_runs
    }

    /// What the runs being driven are saying.
    ///
    /// Handed out rather than served from inside, because the listener is a
    /// route and a route reads the run record as well: the two have to be the
    /// same bus for the record to arrive where the words were going.
    pub fn events(&self) -> RunEvents {
        self.events.clone()
    }

    /// Resolves the current input identity without starting work. The caller
    /// supplies the document it just read so the returned document revision is
    /// the revision this digest belongs to.
    pub async fn input_digest(
        &self,
        moka: &MokaFile,
        canvas_id: &str,
        node_id: &str,
    ) -> Result<NodeInputDigest, StartRunError> {
        let snapshot = snapshot_for_node(moka, canvas_id, node_id).ok_or_else(|| {
            StartRunError::Store(ProjectError::domain(
                "NODE_NOT_FOUND",
                "The requested canvas node does not exist",
            ))
        })?;
        let node = snapshot.nodes.get(node_id).ok_or_else(|| {
            StartRunError::Store(ProjectError::domain(
                "NODE_NOT_FOUND",
                "The requested canvas node does not exist",
            ))
        })?;
        if executor_key_for(node).is_none() {
            return Err(StartRunError::Execution(ExecutionError {
                code: "NOT_EXECUTABLE",
                message: "This node has no execution input digest".into(),
                details: None,
                retryable: false,
                cancelled: false,
            }));
        }
        let outputs = snapshot_outputs(&snapshot);
        let StepPlan::Scheduled {
            request,
            input_digest,
            ..
        } = self
            .prepare_scheduled("", &snapshot, node, &outputs, false)
            .await
            .map_err(StartRunError::Execution)?
        else {
            return Err(StartRunError::Execution(ExecutionError::failed(
                "This node has no scheduled input digest",
            )));
        };
        Ok(NodeInputDigest {
            canvas_id: canvas_id.to_string(),
            node_id: node_id.to_string(),
            digest: input_digest,
            document_revision: moka.metadata.revision,
            models_revision: request
                .prepared_generation
                .as_ref()
                .map(|prepared| prepared.models_revision),
            model: request
                .prepared_generation
                .as_ref()
                .map(|prepared| prepared.model.model.clone()),
            capability: request
                .prepared_generation
                .as_ref()
                .map(|prepared| prepared.request.capability.as_str().to_string()),
            extension_id: node
                .data
                .extension
                .as_ref()
                .map(|extension| extension.extension_id.clone()),
            run: node.run.clone(),
            run_dismissed: node.run_dismissed.clone(),
        })
    }

    /// The current input identity of every executable node on one canvas.
    ///
    /// Read-only in the same sense as [`Self::input_digest`]: nothing is
    /// reserved, nothing is started, and a node that cannot be prepared right
    /// now is left out so the rest of the canvas can still say what changed.
    pub async fn canvas_input_digests(
        &self,
        moka: &MokaFile,
        canvas_id: &str,
    ) -> Result<CanvasInputDigests, StartRunError> {
        let canvas = moka.canvas(canvas_id).ok_or_else(|| {
            StartRunError::Store(ProjectError::domain(
                "CANVAS_NOT_FOUND",
                "The requested canvas does not exist",
            ))
        })?;
        let mut digests = BTreeMap::new();
        let mut models_revision: Option<u64> = None;
        for node in &canvas.nodes {
            if executor_key_for(node).is_none() {
                continue;
            }
            match self.input_digest(moka, canvas_id, &node.id).await {
                Ok(answer) => {
                    models_revision = match (models_revision, answer.models_revision) {
                        (Some(held), Some(next)) => Some(held.max(next)),
                        (held, next) => held.or(next),
                    };
                    digests.insert(node.id.clone(), answer.digest);
                }
                // One card that cannot be resolved must not take the others
                // down with it; the reader learns nothing about this one until
                // whatever is wrong with it is fixed.
                Err(error) => {
                    tracing::debug!("node {} has no current input digest: {error:?}", node.id);
                }
            }
        }
        Ok(CanvasInputDigests {
            canvas_id: canvas_id.to_string(),
            document_revision: moka.metadata.revision,
            models_revision,
            digests,
        })
    }

    /// What a batch over one canvas would do, computed from the stored document
    /// and the current model configuration.
    ///
    /// A reading rather than a reservation: nothing is held, nothing is
    /// started, and no provider is asked anything. Every node the plan names is
    /// prepared through the same pass a run uses, so a digest in a plan
    /// describes the request a run would actually send.
    pub async fn canvas_batch_plan(
        &self,
        moka: &MokaFile,
        canvas_id: &str,
        scope: super::batch::BatchScope,
        mode: super::batch::BatchMode,
    ) -> Result<super::batch::CanvasBatchPlan, StartRunError> {
        let plan = super::batch::plan(self, moka, canvas_id, scope, mode).await?;
        // Remembered under the id it is answered with, so a caller that
        // confirmed this reading can have it executed without repeating what
        // it asked for.
        self.plans.remember(&plan);
        Ok(plan)
    }

    /// The plan this server handed out under an id, while it still remembers it.
    pub fn issued_plan(&self, plan_id: &str) -> Option<super::batch_run::IssuedPlan> {
        self.plans.find(plan_id)
    }

    /// Opens the record of a batch driven from a confirmed plan.
    pub fn begin_batch(
        &self,
        plan: &super::batch::CanvasBatchPlan,
    ) -> Arc<Mutex<super::batch_run::CanvasBatchRecord>> {
        self.batches.begin(plan)
    }

    /// The record of a batch this server started, while it still holds it.
    pub fn batch(&self, batch_id: &str) -> Option<Arc<Mutex<super::batch_run::CanvasBatchRecord>>> {
        self.batches.find(batch_id)
    }

    /// What one step says about how far along it is.
    ///
    /// Published to whoever is listening and kept for the record, because a run
    /// that ends before the next write still says how far it got — which is the
    /// difference between "it stopped" and "it stopped three quarters in".
    fn reporter(
        &self,
        run_id: &RunId,
        node_id: &NodeId,
        reached: Arc<Mutex<Option<f64>>>,
    ) -> ProgressReporter {
        let events = self.events.clone();
        let run_id = run_id.clone();
        let node_id = node_id.clone();
        ProgressReporter::new(Arc::new(move |fraction| {
            *reached
                .lock()
                .expect("a step's progress is not held across a call") = Some(fraction);
            events.publish(RunEvent::progress(
                run_id.clone(),
                node_id.clone(),
                fraction,
            ));
        }))
    }

    /// Says a run has ended and stops its channel.
    ///
    /// Both, because a listener that is told nothing waits for a record that is
    /// already written, and a channel left open is a stream left hanging.
    async fn ended(&self, run: &RunRecord) {
        // The last read of an answer is still buffered when the step that
        // produced it returns, and a listener stops reading at an ending.
        self.events.settle(&run.id).await;
        self.events.publish(RunEvent::done(
            run.id.clone(),
            run.status,
            run.error.clone(),
        ));
        self.events.close(&run.id);
    }

    /// Validates the request against the current document, persists the
    /// queued record, and hands the run to the driver task.
    ///
    /// `store` is the project the run belongs to, resolved for the request that
    /// asked for it: the document is validated against that project and the
    /// record is kept in it, whatever anybody opens while the run drives.
    pub async fn start(
        self: &Arc<Self>,
        store: &Arc<FsProjectStore>,
        canvas_id: &str,
        node_ids: Vec<NodeId>,
        retry_of_run_id: Option<RunId>,
        assistant_session_id: Option<SessionId>,
    ) -> Result<RunRecord, StartRunError> {
        let opened = store
            .current()
            .await?
            .ok_or_else(|| ProjectError::domain("PROJECT_NOT_OPEN", "No project is open"))?;
        let snapshot = validate_run(
            &opened.root,
            &opened.moka,
            canvas_id,
            &node_ids,
            &self.executors,
            &self.enabled_executors,
        )
        .await
        .map_err(StartRunError::Validation)?;

        // Reserve every node that will actually execute, including automatic
        // upstream work. A requested downstream digest is provisional until
        // those upstream answers land; the driver replaces it with the actual
        // digest before placing the step.
        //
        // A node that cannot be prepared right now is left out of the
        // reservation rather than failing the whole start: the driver walks it
        // like any other step and records the reason on the run, where the
        // card can keep showing it long after a toast would have gone.
        let preflight_outputs = snapshot_outputs(&snapshot);
        let mut input_digests = BTreeMap::new();
        for node_id in &snapshot.order {
            let node = &snapshot.nodes[node_id];
            let requested = node_ids.iter().any(|id| id == node_id);
            if executor_key_for(node).is_none() || !is_asked(node, requested) {
                continue;
            }
            let planned = match self
                .prepare_scheduled("", &snapshot, node, &preflight_outputs, false)
                .await
            {
                Ok(planned) => planned,
                Err(error) => {
                    tracing::debug!(
                        "node {node_id} has no digest before start, so the run will record its refusal: {error:?}"
                    );
                    continue;
                }
            };
            let StepPlan::Scheduled { input_digest, .. } = planned else {
                continue;
            };
            input_digests.insert(node_id.clone(), input_digest);
        }
        let run_id = new_id();
        let reservation = self.active_nodes.reserve(
            &opened.moka.metadata.id,
            canvas_id,
            &node_ids,
            &input_digests,
            run_id.clone(),
        )?;
        let reservation = match reservation {
            NodeReservation::Attached(existing) => return Ok(store.get_run(&existing).await?),
            NodeReservation::Held(guard) => guard,
        };

        let executor_key = node_ids
            .first()
            .and_then(|id| snapshot.nodes.get(id))
            .and_then(executor_key_for)
            .unwrap_or_default()
            .to_string();
        let mut parameters = serde_json::Map::new();
        for node_id in &node_ids {
            if let Some(node) = snapshot.nodes.get(node_id) {
                parameters.insert(
                    node.id.clone(),
                    node.data
                        .parameters
                        .clone()
                        .unwrap_or(serde_json::Value::Null),
                );
            }
        }

        let now = now_iso();
        let run = RunRecord {
            id: run_id.clone(),
            project_id: opened.moka.metadata.id.clone(),
            canvas_id: canvas_id.to_string(),
            requested_node_ids: node_ids,
            status: RunStatus::Queued,
            executor_key,
            graph_hash: snapshot.graph_hash.clone(),
            parameters: serde_json::Value::Object(parameters),
            retry_of_run_id,
            assistant_session_id,
            steps: snapshot
                .order
                .iter()
                .map(|node_id| RunStepRecord {
                    node_id: node_id.clone(),
                    status: RunStatus::Queued,
                    started_at: None,
                    finished_at: None,
                    error: None,
                    error_code: None,
                    error_details: None,
                    input_digest: input_digests.get(node_id).cloned(),
                    output_asset_ids: None,
                    output_text: None,
                    outputs: None,
                    extension_logs: None,
                    extension_calls: None,
                    task_id: None,
                    task_created_at: None,
                    progress: None,
                    archived: false,
                    archive_error: None,
                })
                .collect(),
            error: None,
            error_code: None,
            error_details: None,
            cancel_requested: false,
            created_at: now.clone(),
            updated_at: now,
        };
        let run = store.create_run(run).await?;

        let driver = Arc::clone(self);
        let session = Arc::clone(store);
        let run_id = run.id.clone();
        tokio::spawn(async move {
            driver.drive(session, run_id, snapshot, reservation).await;
        });
        Ok(run)
    }

    /// A retry is a brand-new run linked to its predecessor; it revalidates
    /// against the current document rather than trusting the old snapshot.
    pub async fn retry(
        self: &Arc<Self>,
        store: &Arc<FsProjectStore>,
        run_id: &str,
    ) -> Result<RunRecord, StartRunError> {
        let run = store.get_run(run_id).await?;
        if !matches!(run.status, RunStatus::Failed | RunStatus::Cancelled) {
            return Err(ProjectError::domain(
                "RUN_NOT_RETRYABLE",
                "Only failed or cancelled runs can be retried",
            )
            .into());
        }
        self.start(
            store,
            &run.canvas_id.clone(),
            run.requested_node_ids.clone(),
            Some(run.id.clone()),
            // Asking again for what a conversation asked for is still that
            // conversation asking, and an answer filed without it would be
            // traceable to nothing.
            run.assistant_session_id.clone(),
        )
        .await
    }

    /// Picks up the runs a previous process was in the middle of.
    ///
    /// Called when a project opens, because that is the first moment there is
    /// somewhere to put an answer. The sweep on open has already failed
    /// everything that cannot be picked up again, so what is left here is
    /// waiting on a job a provider is still running.
    pub async fn resume_interrupted(self: &Arc<Self>, store: &Arc<FsProjectStore>) {
        let interrupted = match store.interrupted_runs().await {
            Ok(interrupted) => interrupted,
            Err(error) => {
                tracing::warn!("the runs left in progress could not be listed: {error}");
                return;
            }
        };
        for run_id in interrupted {
            let driver = Arc::clone(self);
            let session = Arc::clone(store);
            tokio::spawn(async move {
                driver.resume(session, run_id).await;
            });
        }
    }

    /// Drives a run that was already under way.
    ///
    /// Revalidated against the document rather than trusted: it may have been
    /// edited while the process was down, and a step whose node is gone has
    /// nothing left to wait out.
    async fn resume(self: Arc<Self>, store: Arc<FsProjectStore>, run_id: RunId) {
        let run = match store.get_run(&run_id).await {
            Ok(run) => run,
            Err(error) => {
                tracing::warn!("run {run_id}: could not be read back: {error}");
                return;
            }
        };
        let Some(opened) = store.current().await.ok().flatten() else {
            return;
        };
        let snapshot = match validate_run(
            &opened.root,
            &opened.moka,
            &run.canvas_id,
            &run.requested_node_ids,
            &self.executors,
            &self.enabled_executors,
        )
        .await
        {
            Ok(snapshot) => snapshot,
            Err(issues) => {
                let reason = issues
                    .first()
                    .map(|issue| issue.message.clone())
                    .unwrap_or_else(|| "The document no longer supports this run".to_string());
                tracing::warn!("run {run_id}: {reason}");
                self.end_unresumable(&store, run, &reason).await;
                return;
            }
        };
        // Steps are walked by position, so an order that came out differently is
        // a record this driver cannot read: it would write one node's answer
        // onto another's step.
        let same_walk = snapshot.order.len() == run.steps.len()
            && snapshot
                .order
                .iter()
                .zip(run.steps.iter())
                .all(|(node_id, step)| node_id == &step.node_id);
        if !same_walk {
            let reason = "The graph was edited while this run was in progress";
            tracing::warn!("run {run_id}: {reason}");
            self.end_unresumable(&store, run, reason).await;
            return;
        }
        let mut digests: BTreeMap<NodeId, String> = run
            .steps
            .iter()
            .filter_map(|step| {
                step.input_digest
                    .clone()
                    .map(|digest| (step.node_id.clone(), digest))
            })
            .collect();
        // A step whose identity was never written down — an older record, or one
        // interrupted before it got that far — is resolved from the document as
        // it stands, the same way a start reads it.
        let recorded = snapshot_outputs(&snapshot);
        for node_id in &snapshot.order {
            if digests.contains_key(node_id) {
                continue;
            }
            let node = &snapshot.nodes[node_id];
            if executor_key_for(node).is_none() {
                continue;
            }
            match self
                .prepare_scheduled("", &snapshot, node, &recorded, false)
                .await
            {
                Ok(StepPlan::Scheduled { input_digest, .. }) => {
                    digests.insert(node_id.clone(), input_digest);
                }
                Ok(StepPlan::Passthrough(..)) => {}
                Err(error) => {
                    self.end_unresumable(&store, run, &error.message).await;
                    return;
                }
            }
        }
        let reservation = match self.active_nodes.reserve(
            &run.project_id,
            &run.canvas_id,
            &run.requested_node_ids,
            &digests,
            run_id.clone(),
        ) {
            Ok(NodeReservation::Held(guard)) => guard,
            // Another run in this process already holds one of these nodes, so
            // this record can never be walked: left running it would be tried
            // again at every open, and its jobs would stay on disk for nobody.
            Ok(NodeReservation::Attached(existing)) => {
                let reason =
                    format!("Its nodes are already being run by run {existing} in this session");
                tracing::warn!("run {run_id}: {reason}");
                self.end_unresumable(&store, run, &reason).await;
                return;
            }
            Err(StartRunError::NodeInProgress {
                run_id: active,
                node_id,
                ..
            }) => {
                let reason = format!("Node {node_id} is already being run by run {active}");
                tracing::warn!("run {run_id}: {reason}");
                self.end_unresumable(&store, run, &reason).await;
                return;
            }
            Err(error) => {
                let reason = format!("Its nodes could not be reserved: {error:?}");
                tracing::warn!("run {run_id}: {reason}");
                self.end_unresumable(&store, run, &reason).await;
                return;
            }
        };
        self.drive(store, run_id, snapshot, reservation).await;
    }

    /// Ends a run that cannot be picked up again.
    ///
    /// Left in progress it would be attempted at every open after this one, and
    /// the notes of the jobs it was waiting on would stay on disk for nobody.
    async fn end_unresumable(&self, store: &Arc<FsProjectStore>, run: RunRecord, reason: &str) {
        let _guard = self.transitions.lock().await;
        let run_id = run.id.clone();
        let mut run = run;
        for step in &run.steps {
            if let Some(task_id) = &step.task_id {
                if let Err(error) = store.drop_job(task_id).await {
                    tracing::warn!("run {run_id}: job {task_id} could not be forgotten: {error}");
                }
            }
        }
        run.status = RunStatus::Failed;
        run.error = Some(reason.to_string());
        for step in &mut run.steps {
            if matches!(step.status, RunStatus::Queued | RunStatus::Running) {
                step.status = RunStatus::Failed;
                step.error = Some("Interrupted before completion".to_string());
            }
        }
        run.updated_at = now_iso();
        match store.update_run(run).await {
            Ok(run) => self.ended(&run).await,
            Err(error) => tracing::warn!("run {run_id}: could not be ended: {error}"),
        }
    }

    pub async fn cancel(
        &self,
        store: &Arc<FsProjectStore>,
        run_id: &str,
    ) -> Result<RunRecord, ProjectError> {
        let _guard = self.transitions.lock().await;
        let run = store.get_run(run_id).await?;
        match run.status {
            RunStatus::Queued => {
                let mut run = run;
                run.status = RunStatus::Cancelled;
                run.cancel_requested = true;
                for step in &mut run.steps {
                    if step.status == RunStatus::Queued {
                        step.status = RunStatus::Cancelled;
                    }
                }
                run.updated_at = now_iso();
                // Ended here rather than by a driver, and so said here: a run
                // cancelled before it started has nobody else to speak for it.
                let run = store.update_run(run).await?;
                self.active_nodes.release(run_id);
                self.ended(&run).await;
                Ok(run)
            }
            RunStatus::Running => {
                let owned = run_id.to_string();
                self.cancel_requests
                    .lock()
                    .expect("cancel registry poisoned")
                    .insert(owned.clone());
                for executor in &self.executors {
                    let _ = executor.cancel(&owned).await;
                }
                let mut run = run;
                run.cancel_requested = true;
                Ok(run)
            }
            _ => Err(ProjectError::domain(
                "RUN_NOT_CANCELLABLE",
                "The run has already finished",
            )),
        }
    }

    fn cancellation_requested(&self, run_id: &str) -> bool {
        self.cancel_requests
            .lock()
            .expect("cancel registry poisoned")
            .contains(run_id)
    }

    async fn drive(
        self: Arc<Self>,
        store: Arc<FsProjectStore>,
        run_id: RunId,
        snapshot: RunSnapshot,
        _reservation: NodeRunGuard,
    ) {
        // Held for the whole walk rather than taken per step: what the ceiling
        // bounds is how many runs are driving, and a step that let its permit go
        // would hand the run's place to another one mid-flight.
        let _permit = self
            .gate
            .acquire()
            .await
            .expect("the ceiling on runs is never closed");
        let mut run = {
            let _guard = self.transitions.lock().await;
            match store.get_run(&run_id).await {
                Ok(run) if run.status == RunStatus::Queued => {
                    let mut run = run;
                    run.status = RunStatus::Running;
                    run.updated_at = now_iso();
                    match store.update_run(run).await {
                        Ok(run) => run,
                        Err(error) => {
                            tracing::warn!("run {run_id}: could not mark running: {error}");
                            return;
                        }
                    }
                }
                // A run a previous process was in the middle of. It is already
                // recorded as running, so picking it up is walking the steps it
                // had not reached rather than starting over.
                Ok(run) if run.status == RunStatus::Running => run,
                // Ended while waiting for the gate, or unreadable. Either way
                // there is nothing to drive, and a listener is told so rather
                // than left waiting on a driver that is not coming.
                Ok(run) => {
                    self.ended(&run).await;
                    return;
                }
                Err(error) => {
                    tracing::warn!("run {run_id}: could not be read back: {error}");
                    return;
                }
            }
        };

        // The snapshot is written to as the run goes, so the order it is walked
        // in is taken out first: a step's answer has to reach the step after it,
        // and the order is the one thing about the walk that must not change.
        let mut snapshot = snapshot;
        let order = snapshot.order.clone();
        let mut outputs: StepValues = BTreeMap::new();
        let mut halt: Option<Halt> = None;

        for (position, node_id) in order.iter().enumerate() {
            if self.cancellation_requested(&run_id) {
                halt = Some(Halt::stopped(RunStatus::Cancelled, None));
                break;
            }
            // A step a previous process already finished is remembered rather
            // than run again: what the steps after it need is the answer, and
            // asking a provider for it a second time would pay twice for one.
            if run.steps[position].status == RunStatus::Succeeded {
                if let Some(ports) = remembered(&snapshot, node_id, &run.steps[position]) {
                    for (port, values) in &ports {
                        for value in values {
                            snapshot.record_output(node_id, port, value);
                        }
                    }
                    outputs.insert(node_id.clone(), ports);
                }
                continue;
            }
            // A handle already on the record is a job that was placed before the
            // process stopped, which is waited out rather than placed again.
            let placed = run.steps[position]
                .task_id
                .clone()
                .map(|task_id| PlacedJob {
                    run_id: run.id.clone(),
                    task_id,
                    created_at: run.steps[position]
                        .task_created_at
                        .clone()
                        .unwrap_or_else(now_iso),
                    input_digest: run.steps[position].input_digest.clone(),
                });
            // Read before the record is marked running: a step already running
            // is one a previous process started, and an extension does not
            // replay a script that may already have paid for calls.
            let resumed = run.steps[position].status == RunStatus::Running;
            if !resumed {
                run.steps[position].status = RunStatus::Running;
                run.steps[position].started_at = Some(now_iso());
                run.updated_at = now_iso();
                if let Err(error) = store.update_run(run.clone()).await {
                    tracing::warn!("run {run_id}: could not persist step start: {error}");
                }
            }

            let outcome = self
                .run_step(
                    &store, &mut run, &snapshot, position, &outputs, placed, resumed,
                )
                .await;
            run.steps[position].finished_at = Some(now_iso());
            match outcome {
                Ok((ports, artifacts)) => {
                    // Decided before the artifacts are moved into the record.
                    let requested = run.requested_node_ids.iter().any(|id| id == node_id);
                    let promotion = promotion_for(&snapshot.nodes[node_id], &artifacts, requested);
                    let step = &mut run.steps[position];
                    step.status = RunStatus::Succeeded;
                    step.output_text = artifacts.text;
                    step.output_asset_ids = artifacts.assets;
                    step.outputs = artifacts.ports.as_ref().map(port_records);
                    step.extension_logs = if artifacts.logs.is_empty() {
                        None
                    } else {
                        Some(artifacts.logs)
                    };
                    step.extension_calls = if artifacts.calls.is_empty() {
                        None
                    } else {
                        Some(artifacts.calls)
                    };
                    step.task_id = artifacts.task.as_ref().map(|job| job.task_id.clone());
                    step.task_created_at = artifacts.task.map(|job| job.created_at);
                    if let Some(promotion) = promotion {
                        // A step an executor ran carries the identity of what it
                        // sent; one that does not is a record this build cannot
                        // stamp, and a result nobody can place is not worth
                        // writing over what the node shows.
                        match run.steps[position].input_digest.clone() {
                            Some(digest) => {
                                let commit = ResultCommit {
                                    run_id: run.id.clone(),
                                    digest,
                                    at: now_iso(),
                                };
                                self.promote_result(&store, &snapshot, node_id, &commit, promotion)
                                    .await;
                                // Only once the card result is committed, and
                                // never instead of it: the story is filed from
                                // the live document afterwards, and a failure
                                // here leaves the picture and the card alone.
                                let outcome = self
                                    .archive_production_result(
                                        &store,
                                        &snapshot.canvas_id,
                                        node_id,
                                        &commit.run_id,
                                        &commit.digest,
                                    )
                                    .await;
                                run.steps[position].archived = outcome.archived;
                                run.steps[position].archive_error = outcome.reason;
                            }
                            None => tracing::warn!(
                                "run {run_id}: node {node_id} answered without an input digest"
                            ),
                        }
                    }
                    for (port, values) in &ports {
                        for value in values {
                            snapshot.record_output(node_id, port, value);
                        }
                    }
                    outputs.insert(node_id.clone(), ports);
                }
                Err(error) => {
                    if error.cancelled {
                        run.steps[position].status = RunStatus::Cancelled;
                        // Stopping here stops the waiting, not the work: a job a
                        // provider is running has no way back and keeps costing
                        // until it ends on its own.
                        let billing = run.steps[position]
                            .task_id
                            .is_some()
                            .then(|| JOB_OUTLIVES_CANCEL.to_string());
                        halt = Some(Halt::stopped(RunStatus::Cancelled, billing));
                    } else {
                        run.steps[position].status = RunStatus::Failed;
                        run.steps[position].error = Some(error.message.clone());
                        run.steps[position].error_code = Some(error.code.to_string());
                        run.steps[position].error_details = error.details.clone();
                        let title = &snapshot.nodes[node_id].title;
                        halt = Some(Halt {
                            status: RunStatus::Failed,
                            message: Some(format!("\"{title}\": {}", error.message)),
                            code: Some(error.code.to_string()),
                            details: error.details.clone(),
                        });
                        // A failure says why on the card that asked and on the
                        // run record. The last successful slots, the primary
                        // asset and the run stamp are deliberately not touched;
                        // a cancelled step never reaches this branch.
                        self.record_failure(
                            &store,
                            &snapshot,
                            node_id,
                            &run.id,
                            run.steps[position].input_digest.as_deref(),
                            &error.message,
                        )
                        .await;
                    }
                    run.updated_at = now_iso();
                    let _ = store.update_run(run.clone()).await;
                    break;
                }
            }
            run.updated_at = now_iso();
            if let Err(error) = store.update_run(run.clone()).await {
                tracing::warn!("run {run_id}: could not persist step result: {error}");
            }
        }

        let ended = halt.unwrap_or_else(Halt::succeeded);
        // Given up before the run is written as ended, because the note of a job
        // is the only thing that makes a run resumable: a process that stops in
        // between leaves a run that fails the next time somebody asks after the
        // job, rather than a handle on disk that nobody is ever coming back for.
        for step in &run.steps {
            if let Some(task_id) = &step.task_id {
                if let Err(error) = store.drop_job(task_id).await {
                    tracing::warn!("run {run_id}: job {task_id} could not be forgotten: {error}");
                }
            }
        }
        {
            let _guard = self.transitions.lock().await;
            for step in &mut run.steps {
                if matches!(step.status, RunStatus::Queued | RunStatus::Running) {
                    step.status = RunStatus::Cancelled;
                }
            }
            run.status = ended.status;
            run.error = ended.message;
            run.error_code = ended.code;
            run.error_details = ended.details;
            if run.status == RunStatus::Cancelled {
                run.cancel_requested = true;
            }
            run.updated_at = now_iso();
            match store.update_run(run).await {
                // Said after the write rather than before: a listener that
                // hears the ending is about to ask for the record, and it has
                // to be there.
                Ok(run) => self.ended(&run).await,
                Err(error) => {
                    tracing::warn!("run {run_id}: could not persist final state: {error}")
                }
            }
        }
        self.cancel_requests
            .lock()
            .expect("cancel registry poisoned")
            .remove(&run_id);
    }

    /// Resolves one scheduled node into what is going to happen to it.
    ///
    /// A node with nothing an executor could do passes the value it already had
    /// downstream, which is how written words or a bound image reach the step
    /// after them. An upstream generation the run was not asked for passes its
    /// own answer down the same way once it has one. Everything else is handed
    /// to the executor it names.
    async fn plan_step(
        &self,
        run: &RunRecord,
        snapshot: &RunSnapshot,
        node_id: &str,
        outputs: &StepValues,
        resumed: bool,
    ) -> Result<StepPlan, ExecutionError> {
        let node = &snapshot.nodes[node_id];
        let requested = run.requested_node_ids.iter().any(|id| id == node_id);
        // Read rather than asked: a node the run was not told to run that
        // already holds an answer hands it down instead of paying a provider
        // for a copy of it. The same question decides what is written back,
        // so the two cannot come apart.
        if executor_key_for(node)
            .filter(|_| is_asked(node, requested))
            .is_none()
        {
            let mut ports = BTreeMap::new();
            for port in node
                .ports
                .iter()
                .filter(|port| port.direction == PortDirection::Output)
            {
                let values = snapshot.source_values(&node.id, &port.id);
                if !values.is_empty() {
                    ports.insert(port.id.clone(), values);
                }
            }
            let primary = ports.values().flatten().next();
            let artifacts = StepArtifacts {
                text: match primary {
                    Some(WorkflowValue::Text { text, .. }) => Some(text.clone()),
                    _ => None,
                },
                assets: match primary {
                    Some(WorkflowValue::Media { asset_id, .. })
                    | Some(WorkflowValue::Artifact { asset_id, .. }) => {
                        Some(vec![asset_id.clone()])
                    }
                    _ => None,
                },
                ports: Some(ports.clone()),
                ..StepArtifacts::empty()
            };
            return Ok(StepPlan::Passthrough(ports, artifacts));
        }

        self.prepare_scheduled(&run.id, snapshot, node, outputs, resumed)
            .await
    }

    /// Builds and prepares exactly one executor request. The same function is
    /// used by preflight, the read-only digest API, and the executing driver.
    async fn prepare_scheduled(
        &self,
        run_id: &str,
        snapshot: &RunSnapshot,
        node: &WorkflowNode,
        outputs: &StepValues,
        resumed: bool,
    ) -> Result<StepPlan, ExecutionError> {
        let operation_type = operation_type_for(node);
        let executor_key = executor_key_for(node).unwrap_or_default();
        let executor = self
            .executors
            .iter()
            // Both halves matter: an executor that would take the operation but
            // is not the one the node named would run a step the document never
            // asked for.
            .find(|executor| executor.key() == executor_key && executor.supports(&operation_type))
            .ok_or_else(|| ExecutionError {
                code: "OPERATION_UNSUPPORTED",
                message: format!("No executor supports \"{operation_type}\""),
                details: None,
                retryable: false,
                cancelled: false,
            })?;

        let mut inputs: BTreeMap<String, Vec<WorkflowValue>> = BTreeMap::new();
        for edge in snapshot.edges_for_target(&node.id) {
            if let Some(values) = outputs
                .get(&edge.source.node_id)
                .and_then(|ports| ports.get(&edge.source.port_id))
            {
                inputs
                    .entry(edge.target.port_id.clone())
                    .or_default()
                    .extend(values.iter().cloned());
            }
        }
        for port in &node.ports {
            if port.direction != PortDirection::Input {
                continue;
            }
            let arrived = inputs.entry(port.id.clone()).or_default();
            if port.required && arrived.is_empty() {
                return Err(ExecutionError {
                    code: if node.kind == NodeKind::Extension {
                        "EXTENSION_INPUT_MISSING"
                    } else {
                        "INPUT_MISSING"
                    },
                    message: format!(
                        "\"{}\": the input \"{}\" is required and nothing is connected",
                        node.title, port.label
                    ),
                    details: Some(serde_json::json!({ "port": port.id })),
                    retryable: false,
                    cancelled: false,
                });
            }
            if port.cardinality == crate::domain::Cardinality::One && arrived.len() > 1 {
                return Err(ExecutionError {
                    code: if node.kind == NodeKind::Extension {
                        "EXTENSION_INPUT_CARDINALITY"
                    } else {
                        "CARDINALITY_VIOLATION"
                    },
                    message: format!(
                        "\"{}\": the input \"{}\" takes one value and {} are connected",
                        node.title,
                        port.label,
                        arrived.len()
                    ),
                    details: Some(serde_json::json!({ "port": port.id })),
                    retryable: false,
                    cancelled: false,
                });
            }
        }

        let events = self.events.clone();
        let log_run = run_id.to_string();
        let log_node = node.id.clone();
        let logs = super::LogSink::new(Arc::new(move |level: &str, message: &str| {
            events.publish(RunEvent::log(
                log_run.clone(),
                log_node.clone(),
                level,
                message.to_string(),
            ));
        }));
        let request =
            ExecutionRequest {
                run_id: run_id.to_string(),
                canvas_id: snapshot.canvas_id.clone(),
                node_id: node.id.clone(),
                operation_type,
                parameters: node
                    .data
                    .parameters
                    .clone()
                    .unwrap_or(serde_json::Value::Null),
                inputs,
                generation: node
                    .data
                    .generation
                    .as_ref()
                    // Resolved once here rather than in the executor: the same
                    // reading of the graph builds the request and stamps the answer
                    // that comes back, so the two cannot disagree about what fed it.
                    .map(|spec| snapshot.generation_inputs(&node.id).request_for(spec)),
                prepared_generation: None,
                extension: node.data.extension.as_ref().map(|extension| {
                    super::ExtensionInvocation {
                        extension_id: extension.extension_id.clone(),
                        definition_version: extension.definition_version,
                        api_version: extension.api_version,
                        contract_hash: extension.contract_hash.clone(),
                        bindings: extension.bindings.clone(),
                        node_title: node.title.clone(),
                        ports: node.ports.clone(),
                    }
                }),
                resumed,
                // Words are the only answer that arrives a piece at a time, so the
                // only one worth a stream of its own. Where they will land is known
                // now, and saying so lets a listener show them there rather than
                // somewhere it has to move them from later.
                deltas: node
                    .data
                    .generation
                    .as_ref()
                    .filter(|spec| spec.capability == Capability::Text && !run_id.is_empty())
                    .map(|_| {
                        streamed_words(
                            self.events.clone(),
                            run_id.to_string(),
                            node.id.clone(),
                            slot_id(0),
                        )
                    })
                    .unwrap_or_default(),
                logs,
            };
        let request = executor.prepare(request).await?;
        let input_digest = execution_digest(node, &request);
        Ok(StepPlan::Scheduled {
            executor: Arc::clone(executor),
            request,
            input_digest,
        })
    }

    /// Runs one scheduled node.
    ///
    /// A step whose answer arrives later is the reason this is not one call:
    /// the handle is written onto the record the moment a job exists, because a
    /// shot takes minutes and a process that stops in the middle of one has to
    /// leave enough behind to ask again rather than pay for a second shot.
    #[allow(clippy::too_many_arguments)]
    async fn run_step(
        &self,
        store: &Arc<FsProjectStore>,
        run: &mut RunRecord,
        snapshot: &RunSnapshot,
        position: usize,
        outputs: &StepValues,
        placed: Option<PlacedJob>,
        resumed: bool,
    ) -> Result<(BTreeMap<String, Vec<WorkflowValue>>, StepArtifacts), ExecutionError> {
        let node_id = run.steps[position].node_id.clone();
        let plan = self
            .plan_step(run, snapshot, &node_id, outputs, resumed)
            .await?;
        match plan {
            StepPlan::Passthrough(value, artifacts) => Ok((value, artifacts)),
            StepPlan::Scheduled {
                executor,
                request,
                input_digest,
            } => {
                // This is deliberately after automatic upstream outputs have
                // landed. Persist it before placing a job so recovery can wait
                // on the same paid request rather than guess a new identity.
                run.steps[position].input_digest = Some(input_digest.clone());
                self.active_nodes
                    .update_digest(&run.id, &node_id, &input_digest);
                run.updated_at = now_iso();
                if let Err(error) = store.update_run(run.clone()).await {
                    tracing::warn!("run {}: could not persist input digest: {error}", run.id);
                }
                // Kept beside the reporter rather than asked of it: a reporter
                // is a callback with no way to answer a question, and the
                // record has to say how far the step got even when the next
                // thing it did was fail.
                let reached = Arc::new(Mutex::new(None));
                let progress = self.reporter(&run.id, &node_id, Arc::clone(&reached));
                let how_far = || {
                    *reached
                        .lock()
                        .expect("a step's progress is not held across a call")
                };
                let job = match placed {
                    // A job a previous process placed is waited out rather than
                    // placed again: it survived, and so did the answer it is
                    // going to give.
                    Some(job) => job,
                    None => {
                        let Some(mut job) = executor.place_job(store, request.clone()).await?
                        else {
                            // Nothing to wait for, so nothing to write down.
                            let outcome = executor.execute(store, request, progress).await;
                            run.steps[position].progress = how_far();
                            return self
                                .finish_step(store, run, snapshot, &node_id, outcome?)
                                .await;
                        };
                        job.input_digest = Some(input_digest.clone());
                        run.steps[position].task_id = Some(job.task_id.clone());
                        run.steps[position].task_created_at = Some(job.created_at.clone());
                        run.updated_at = now_iso();
                        if let Err(error) = store.update_run(run.clone()).await {
                            tracing::warn!(
                                "run {}: could not persist the job handle: {error}",
                                run.id
                            );
                        }
                        job
                    }
                };
                let outcome = executor.wait_job(store, job.clone(), progress).await;
                run.steps[position].progress = how_far();
                let (value, mut artifacts) = self
                    .finish_step(store, run, snapshot, &node_id, outcome?)
                    .await?;
                // Reported with the artifacts as well, so a step waited out in
                // one call and one waited out in two leave the same record.
                artifacts.task = Some(job);
                Ok((value, artifacts))
            }
        }
    }

    /// Files a step's answer in the project and turns it into what travels on.
    ///
    /// A generation's answer is filed before any of it travels downstream: what
    /// flows between nodes is an asset reference, never the bytes.
    async fn finish_step(
        &self,
        store: &Arc<FsProjectStore>,
        run: &RunRecord,
        snapshot: &RunSnapshot,
        node_id: &str,
        output: ExecutionOutput,
    ) -> Result<(BTreeMap<String, Vec<WorkflowValue>>, StepArtifacts), ExecutionError> {
        let node = &snapshot.nodes[node_id];
        let source = ValueProvenance {
            node_id: node.id.clone(),
            port_id: "out".to_string(),
        };
        let ExecutionOutput {
            text,
            items,
            task,
            ports,
            extension,
            created_assets,
            logs,
            calls,
        } = output;
        let referenced: HashSet<AssetId> = ports
            .iter()
            .flatten()
            .flat_map(|(_, values)| values.iter())
            .filter_map(|value| match value {
                WorkflowValue::Media { asset_id, .. }
                | WorkflowValue::Artifact { asset_id, .. } => Some(asset_id.clone()),
                WorkflowValue::Text { .. } => None,
            })
            .collect();
        for asset_id in created_assets {
            if !referenced.contains(&asset_id) {
                if let Err(error) = store.remove_asset(&asset_id).await {
                    tracing::warn!(
                        "run step on {node_id} left an intermediate asset {asset_id}: {error}"
                    );
                }
            }
        }
        if let Some(ports) = ports {
            let assets: Vec<AssetId> = ports
                .values()
                .flatten()
                .filter_map(|value| match value {
                    WorkflowValue::Media { asset_id, .. }
                    | WorkflowValue::Artifact { asset_id, .. } => Some(asset_id.clone()),
                    WorkflowValue::Text { .. } => None,
                })
                .collect();
            return Ok((
                ports.clone(),
                StepArtifacts {
                    text,
                    assets: if assets.is_empty() {
                        None
                    } else {
                        Some(assets)
                    },
                    task,
                    ports: Some(ports),
                    extension,
                    logs,
                    calls,
                },
            ));
        }
        if node.data.generation.is_none() {
            let value = text
                .clone()
                .map(|text| WorkflowValue::Text { text, source });
            let ports = value
                .map(|value| BTreeMap::from([("out".to_string(), vec![value])]))
                .unwrap_or_default();
            return Ok((
                ports,
                StepArtifacts {
                    text,
                    assets: None,
                    task,
                    ..StepArtifacts::empty()
                },
            ));
        }

        let result = GenerateResult {
            text: text.clone(),
            items,
            usage: None,
            ..GenerateResult::default()
        };
        let resolved = snapshot.generation_inputs(&node.id);
        let entries = ingest_generated(store.as_ref(), run, node, &resolved, &result)
            .await
            .map_err(|error| ExecutionError {
                code: error.code(),
                message: error.to_string(),
                details: None,
                // The provider already answered; what failed is filing the
                // answer. Retrying the step would pay for a second generation
                // to fix a problem on this disk.
                retryable: false,
                cancelled: false,
            })?;
        // A film's first and last pictures are taken now, off this step's
        // clock, so every preview of it has a still waiting.
        if let Some(frames) = &self.frames {
            if let Ok(root) = store.project_root().await {
                frames.keep_in_background(root, entries.clone());
            }
        }
        let assets: Vec<AssetId> = entries.into_iter().map(|entry| entry.id).collect();
        let value = match assets.first() {
            // A picture, a voice or a shot travels as the asset it became.
            // Words travel as words, whether or not filing them made a text
            // asset of its own.
            Some(asset_id) if data_type_for(node.kind) != DataType::Text => {
                Some(WorkflowValue::Media {
                    media_type: data_type_for(node.kind),
                    asset_id: asset_id.clone(),
                    source,
                })
            }
            _ => text
                .clone()
                .map(|text| WorkflowValue::Text { text, source }),
        };
        let ports = value
            .map(|value| BTreeMap::from([("out".to_string(), vec![value])]))
            .unwrap_or_default();
        Ok((
            ports,
            StepArtifacts {
                text,
                assets: if assets.is_empty() {
                    None
                } else {
                    Some(assets)
                },
                task,
                ..StepArtifacts::empty()
            },
        ))
    }

    /// Writes a step's result onto the node that made it, through the command
    /// pipeline so the document stays the single source of truth.
    ///
    /// Best-effort: the run record keeps the output even when the node vanished
    /// or the write could not land, and a result the canvas cannot show is not
    /// worth failing a run over.
    async fn promote_result(
        &self,
        store: &Arc<FsProjectStore>,
        snapshot: &RunSnapshot,
        node_id: &str,
        commit: &ResultCommit,
        promotion: Promotion,
    ) {
        let canvas_id = snapshot.canvas_id.clone();
        let node_id = node_id.to_string();
        self.write_live(
            store,
            &format!("run: result promotion for node {node_id}"),
            |moka| promotion_commands(moka, &canvas_id, &node_id, commit, &promotion),
        )
        .await;
    }

    /// Files a committed production result into the story slot its card is
    /// linked to, and says what became of it.
    ///
    /// Called only after the card result itself has been committed, and it only
    /// ever writes the story: an archive that cannot land leaves the picture,
    /// the film and the card exactly as they are. Every refusal is returned as
    /// the reason a reader is shown rather than swallowed, because "generated,
    /// not archived" has to come with the truth about why.
    pub async fn archive_production_result(
        &self,
        store: &Arc<FsProjectStore>,
        canvas_id: &str,
        node_id: &str,
        run_id: &str,
        committed_digest: &str,
    ) -> ArchiveOutcome {
        for _ in 0..5 {
            let current = match store.current().await {
                Ok(Some(opened)) => opened,
                Ok(None) => {
                    return unarchived(
                        "the project is no longer open, so the result could not be filed into the story".to_string(),
                    )
                }
                Err(error) => {
                    return unarchived(format!(
                        "the document could not be read back, so the result could not be filed into the story: {error}"
                    ))
                }
            };
            let revision = current.moka.metadata.revision;
            let Some(canvas) = current.moka.canvas(canvas_id) else {
                // The canvas is gone: there is no card left to file from, and
                // nothing a reader could be told to do about it.
                return ArchiveOutcome::default();
            };
            let Some(node) = canvas.node(node_id) else {
                return unarchived(format!(
                    "card {node_id} is no longer on canvas {canvas_id}, so its result could not be filed into the story"
                ));
            };
            // A card that names no story was never a candidate for one: nothing
            // is filed and nothing is said.
            if node.story.is_none() || canvas.story_id.is_none() {
                return ArchiveOutcome::default();
            }
            let group = match crate::story::adopt::linked_group(&current.moka, canvas_id, node_id) {
                Ok(group) => group,
                Err(error) => return unarchived(refusal(&error)),
            };
            let mut digests = BTreeMap::new();
            for id in &group {
                match self.input_digest(&current.moka, canvas_id, id).await {
                    Ok(answer) => {
                        digests.insert(id.clone(), answer.digest);
                    }
                    Err(StartRunError::Execution(error)) => {
                        return unarchived(format!(
                            "the current inputs of card {id} could not be resolved, so its result cannot be shown to be fresh: {}",
                            error.message
                        ))
                    }
                    Err(error) => {
                        return unarchived(format!(
                            "the current inputs of card {id} could not be resolved, so its result cannot be shown to be fresh: {error:?}"
                        ))
                    }
                }
            }
            let planned = crate::story::adopt::plan_archive(
                &current.moka,
                canvas_id,
                node_id,
                run_id,
                committed_digest,
                &digests,
            );
            let planned = match planned {
                Ok(planned) => planned,
                Err(error) => return unarchived(refusal(&error)),
            };
            if planned.commands.is_empty() {
                // The story already holds exactly this result: nothing to write,
                // and nothing to tell a reader is missing.
                return ArchiveOutcome {
                    archived: true,
                    reason: None,
                };
            }
            match store.apply_commands(revision, planned.commands).await {
                Ok(_) => {
                    tracing::debug!(
                        "run {run_id}: node {node_id} archived into the story ({})",
                        planned.data["status"]
                    );
                    return ArchiveOutcome {
                        archived: true,
                        reason: None,
                    };
                }
                Err(error) if error.code() == "REVISION_CONFLICT" => continue,
                Err(error) => return unarchived(format!("{error}")),
            }
        }
        unarchived(
            "the document kept moving, so the result could not be filed into the story".to_string(),
        )
    }

    /// Says on the card why a step failed, without touching what the card
    /// shows. Best-effort in the same sense as [`Self::promote_result`]: the
    /// run record already carries the reason.
    async fn record_failure(
        &self,
        store: &Arc<FsProjectStore>,
        snapshot: &RunSnapshot,
        node_id: &str,
        run_id: &str,
        digest: Option<&str>,
        message: &str,
    ) {
        let canvas_id = snapshot.canvas_id.clone();
        let node_id = node_id.to_string();
        let run_id = run_id.to_string();
        let message = message.to_string();
        self.write_live(
            store,
            &format!("run: failure note for node {node_id}"),
            |moka| failure_commands(moka, &canvas_id, &node_id, &run_id, digest, &message),
        )
        .await;
    }

    /// Applies a write built from the document as it is right now, rebuilding it
    /// from a fresh read whenever the document moved in between.
    async fn write_live(
        &self,
        store: &Arc<FsProjectStore>,
        label: &str,
        build: impl Fn(&MokaFile) -> Option<Vec<DocumentCommand>>,
    ) {
        for _ in 0..5 {
            let current = match store.current().await {
                Ok(Some(opened)) => opened,
                _ => return,
            };
            let revision = current.moka.metadata.revision;
            let Some(commands) = build(&current.moka) else {
                return;
            };
            match store.apply_commands(revision, commands).await {
                Ok(_) => return,
                Err(error) if error.code() == "REVISION_CONFLICT" => continue,
                Err(error) => {
                    tracing::warn!("{label}: {error}");
                    return;
                }
            }
        }
        tracing::warn!("{label}: the document kept moving");
    }
}

/// What became of filing one step's committed result into the story.
///
/// Kept beside the run rather than inside the document: the story is written by
/// the archive itself, and what the archive could not do belongs to the run
/// that produced the result, not to the story that did not receive it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ArchiveOutcome {
    /// Whether the story now holds the result the step committed.
    pub archived: bool,
    /// Why it does not, in the words a reader is shown. `None` where nothing
    /// was ever asked to be archived, and where the archive landed.
    pub reason: Option<String>,
}

/// Says a result was generated and not filed, and why, in full.
fn unarchived(reason: String) -> ArchiveOutcome {
    tracing::warn!("a production result was not archived: {reason}");
    ArchiveOutcome {
        archived: false,
        reason: Some(reason),
    }
}

/// A refusal in the words and values the planner refused with: the message, the
/// code that classifies it, and everything behind it.
fn refusal(error: &crate::story::adopt::AdoptError) -> String {
    format!("{} [{}] {}", error.message, error.code, error.details)
}

/// The commands one promotion is written with, built from the document as it
/// stands, or `None` when the node it belongs to is no longer there.
///
/// The cards come before the node that points at them: written apart, a crash
/// on the way would leave a slot naming a card that was never added. The whole
/// set is a single batch for the same reason.
///
/// The node itself is written through the result committer rather than a
/// general patch, because the stamp that says which inputs made this result is
/// part of the same answer: a result written without it would look fresh to a
/// reader who has no way to check.
fn promotion_commands(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
    commit: &ResultCommit,
    promotion: &Promotion,
) -> Option<Vec<DocumentCommand>> {
    let canvas = moka.canvas(canvas_id)?;
    let live = canvas.node(node_id)?;
    let mut data = live.data.clone();
    // A node another run has stamped since this one started keeps what it
    // shows; this answer joins the results to choose from instead.
    let claims = commit.claims(live);
    let answers = match promotion {
        Promotion::Answered { answers } => answers.as_slice(),
        Promotion::Extension { outputs, slots } => {
            let extension = data.extension.as_mut()?;
            extension.outputs = Some(outputs.clone());
            extension.run_id = Some(commit.run_id.clone());
            extension.outputs_updated_at = Some(commit.at.clone());
            data.result_slots = Some(
                slots
                    .iter()
                    .cloned()
                    .map(|slot| commit.stamp(slot))
                    .collect(),
            );
            // An extension keeps its results on itself; v1 makes no cards for
            // them, so the list of cards is emptied rather than left pointing
            // at cards some earlier answer made.
            data.result_node_ids = Some(Vec::new());
            return Some(vec![commit_result(
                canvas_id, node_id, data, live, commit, claims,
            )]);
        }
    };
    let own = answers.first();
    let cards = answers.get(1..).unwrap_or(&[]);
    if claims {
        if let Some(answer) = own {
            answer.write_onto(&mut data, live.kind);
        }
    }
    let mut commands = Vec::new();
    let ids = if claims {
        let (made, ids) = result_nodes(canvas, live, cards, commit);
        commands.extend(made);
        ids
    } else {
        // A late answer makes no cards: the node is showing something else,
        // and a second set beside it would read as a second batch.
        live.data.result_node_ids.clone().unwrap_or_default()
    };
    data.result_node_ids = Some(ids);
    data.result_slots = Some(slots_after(live, answers, commit, claims));
    commands.push(commit_result(
        canvas_id, node_id, data, live, commit, claims,
    ));
    Some(commands)
}

/// What a failed step leaves on the card that asked: the reason, and nothing
/// else.
///
/// Every successful result, what the node shows and the stamp that says what
/// made them stay exactly as they were, because a failure answers nothing and
/// has nothing to replace them with. Earlier failures make way for this one:
/// a list of reasons is not a list of results to choose between. The write goes
/// through a plain patch rather than the result committer, which is what keeps
/// the run stamp out of it.
fn failure_commands(
    moka: &MokaFile,
    canvas_id: &str,
    node_id: &str,
    run_id: &str,
    digest: Option<&str>,
    message: &str,
) -> Option<Vec<DocumentCommand>> {
    let canvas = moka.canvas(canvas_id)?;
    let live = canvas.node(node_id)?;
    // An extension's outputs are its last successful answer, and a node with
    // no executor was never asked for anything: both say it on the run.
    if live.kind == NodeKind::Extension || executor_key_for(live).is_none() {
        return None;
    }
    let mut data = live.data.clone();
    let mut slots: Vec<ResultSlot> = data
        .result_slots
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|slot| slot.status != ResultSlotStatus::Failed)
        .collect();
    let shows_something = slots
        .iter()
        .any(|slot| slot.status == ResultSlotStatus::Succeeded);
    slots.push(ResultSlot {
        id: String::new(),
        status: ResultSlotStatus::Failed,
        asset_id: None,
        text: None,
        error: Some(message.to_string()),
        // A failure is what the card says when it holds no answer at all; where
        // an answer is still shown, the failure sits beside it rather than in
        // its place.
        is_primary: !shows_something,
        run_id: Some(run_id.to_string()),
        digest: digest.map(str::to_string),
        source: None,
    });
    // What falls off when the list is full is the oldest result that is not the
    // one the node shows.
    while slots.len() > MAX_RESULT_SLOTS {
        let index = slots
            .iter()
            .position(|slot| !slot.is_primary)
            .unwrap_or_default();
        slots.remove(index);
    }
    for (index, slot) in slots.iter_mut().enumerate() {
        slot.id = slot_id(index);
    }
    data.result_slots = Some(slots);
    Some(vec![DocumentCommand::UpdateNode {
        canvas_id: canvas_id.to_string(),
        node_id: node_id.to_string(),
        patch: NodePatch {
            data: Some(data),
            ..NodePatch::default()
        },
    }])
}

/// The node that asked, written last: a crash on the way leaves cards nothing
/// points at rather than slots pointing at cards that were never made.
///
/// A late answer carries the stamp the node already has, so undoing it restores
/// exactly what was there and a reader is never shown a result stamped with an
/// input that did not make it.
fn commit_result(
    canvas_id: &str,
    node_id: &str,
    data: NodeData,
    live: &WorkflowNode,
    commit: &ResultCommit,
    claims: bool,
) -> DocumentCommand {
    DocumentCommand::CommitNodeResult {
        canvas_id: canvas_id.to_string(),
        node_id: node_id.to_string(),
        data,
        run: if claims {
            Some(RunStamp {
                digest: commit.digest.clone(),
                at: commit.at.clone(),
            })
        } else {
            live.run.clone()
        },
    }
}

/// The slot list a promotion leaves on the node that asked.
///
/// An answer written onto the node replaces what it held, so the results
/// earlier runs left stay listed — demoted, in the order they were made — and
/// what no slot ever held is kept as one more result: the node was its only
/// copy, and the node is what the answer is written over. Where the list would
/// grow past what a node may hold, the oldest kept results are what fall off,
/// since a node over the ceiling is one no run can be started for.
fn slots_after(
    node: &WorkflowNode,
    answers: &[Answer],
    commit: &ResultCommit,
    claims: bool,
) -> Vec<ResultSlot> {
    if !claims {
        // Nothing already on the node moves: the result it shows is still the
        // one a reader chose, and a late answer only joins the list.
        let mut slots = node.data.result_slots.clone().unwrap_or_default();
        let room = MAX_RESULT_SLOTS.saturating_sub(slots.len());
        for answer in answers.iter().take(room) {
            slots.push(commit.stamp(answer.slot(slots.len(), false)));
        }
        for (index, slot) in slots.iter_mut().enumerate() {
            slot.id = slot_id(index);
        }
        return slots;
    }
    let mut kept: Vec<ResultSlot> = node
        .data
        .result_slots
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|slot| slot.status == ResultSlotStatus::Succeeded)
        .map(|slot| ResultSlot {
            is_primary: false,
            ..slot
        })
        .collect();
    let preserved = preserved(node, &kept)
        .filter(|slot| !answers.iter().any(|answer| same_answer(slot, answer)));
    // A re-run that answers the same way is one result asked twice rather than
    // two results to choose between: the kept copy makes way for the fresh one,
    // which takes its place as the primary.
    kept.retain(|slot| !answers.iter().any(|answer| same_answer(slot, answer)));
    let room = MAX_RESULT_SLOTS.saturating_sub(answers.len() + preserved.is_some() as usize);
    if kept.len() > room {
        kept.drain(0..kept.len() - room);
    }
    kept.extend(preserved);
    let mut slots = kept;
    for (index, answer) in answers.iter().enumerate() {
        // The first answer of the batch is what the node shows now.
        slots.push(commit.stamp(answer.slot(index, index == 0)));
    }
    // Numbered from scratch: an inspector lists results by these ids, and what
    // a result is called follows where it now stands rather than when it was
    // first made.
    for (index, slot) in slots.iter_mut().enumerate() {
        slot.id = slot_id(index);
    }
    slots
}

/// Whether a kept result and a fresh answer hold one thing.
///
/// Words are known by what they say: a run files the same sentence as a new
/// text asset every time it is asked, so comparing the assets would call one
/// answer two, and the list is of results to choose between rather than of
/// asks. A picture has no words to go by and is known by its asset instead.
fn same_answer(slot: &ResultSlot, answer: &Answer) -> bool {
    match (slot.text.as_deref(), answer.text()) {
        (Some(one), Some(other)) => one == other,
        _ => slot.asset_id.is_some() && slot.asset_id.as_ref() == answer.asset_id(),
    }
}

/// What a node holds that no kept result holds: its words or its file, kept as
/// one more result, because an answer written over them leaves the node as the
/// only copy there ever was — and the node is what an answer is written over.
fn preserved(node: &WorkflowNode, kept: &[ResultSlot]) -> Option<ResultSlot> {
    let (text, asset_id) = match node.kind {
        NodeKind::Text => {
            let text = node.data.content.as_deref()?;
            if text.trim().is_empty() {
                return None;
            }
            if kept.iter().any(|slot| slot.text.as_deref() == Some(text)) {
                return None;
            }
            (Some(text.to_string()), None)
        }
        NodeKind::Image | NodeKind::Audio | NodeKind::Video => {
            let asset_id = node.data.asset_id.as_deref()?;
            if kept
                .iter()
                .any(|slot| slot.asset_id.as_deref() == Some(asset_id))
            {
                return None;
            }
            (None, Some(asset_id.to_string()))
        }
        _ => return None,
    };
    Some(ResultSlot {
        // Named where the list it joins is numbered.
        id: String::new(),
        status: ResultSlotStatus::Succeeded,
        asset_id,
        text,
        error: None,
        is_primary: false,
        run_id: None,
        digest: None,
        source: None,
    })
}

/// The node that asked, written last: a crash on the way leaves cards nothing
/// points at rather than slots pointing at cards that were never made.
/// The per-port summary a run record keeps, flattened from values that
/// otherwise only exist while the run is in memory.
fn port_records(ports: &BTreeMap<String, Vec<WorkflowValue>>) -> BTreeMap<String, StepPortRecord> {
    ports
        .iter()
        .map(|(port, values)| {
            (
                port.clone(),
                StepPortRecord {
                    text: values.iter().find_map(|value| match value {
                        WorkflowValue::Text { text, .. } => Some(text.clone()),
                        _ => None,
                    }),
                    asset_ids: values
                        .iter()
                        .filter_map(|value| match value {
                            WorkflowValue::Media { asset_id, .. }
                            | WorkflowValue::Artifact { asset_id, .. } => Some(asset_id.clone()),
                            WorkflowValue::Text { .. } => None,
                        })
                        .collect(),
                },
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::parse_test_config;
    use crate::domain::commands::apply_commands;
    use crate::domain::story::StorySlotTarget;
    use crate::domain::{
        derive_ports, generation_capability_for, now_iso, GenerationSpec, NodeData,
        ProjectMetadata, Rect, ResourceRegistry, RunStamp, StoryLinkMode, StoryNodeLink,
        MOKA_FILE_VERSION,
    };
    use crate::project::CreateProject;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    fn node(kind: NodeKind, name: &str, data: NodeData) -> WorkflowNode {
        let mut node = make_node(kind, name.to_string(), 0.0, 0.0);
        node.id = format!("node-{name}");
        node.data = data;
        node
    }

    /// A node that asks a provider for something, which is the only kind of node
    /// a run has an answer to write back onto.
    fn asking(kind: NodeKind, name: &str) -> WorkflowNode {
        node(
            kind,
            name,
            NodeData {
                generation: Some(GenerationSpec {
                    capability: generation_capability_for(kind).expect("a media kind asks"),
                    ..GenerationSpec::default()
                }),
                ..NodeData::default()
            },
        )
    }

    /// A card an earlier run made, holding the answer it was given.
    fn card(id: &str, asset_id: &str) -> WorkflowNode {
        let mut card = node(
            NodeKind::Image,
            "card",
            NodeData {
                asset_id: Some(asset_id.to_string()),
                ..NodeData::default()
            },
        );
        card.id = id.to_string();
        card
    }

    /// An answer in words, and the asset those words were filed as when they were.
    fn words(text: &str, asset_id: Option<&str>) -> Answer {
        Answer::Words {
            text: text.to_string(),
            asset_id: asset_id.map(str::to_string),
        }
    }

    /// Answers in media, in the order a provider gave them.
    fn media(ids: &[&str]) -> Vec<Answer> {
        ids.iter()
            .map(|id| Answer::Media((*id).to_string()))
            .collect()
    }

    /// A promotion of the answers a step made, in the order the provider gave
    /// them. The first is what the node will show; the rest get a card each.
    fn onto(answers: Vec<Answer>) -> Promotion {
        Promotion::Answered { answers }
    }

    fn document(nodes: Vec<WorkflowNode>) -> MokaFile {
        let mut canvas = CanvasDocument::empty("canvas-1".to_string(), "Canvas".to_string());
        canvas.nodes = nodes;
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

    /// The stamp a run leaves on the node it answered: which run, which inputs,
    /// and when it landed.
    fn commit() -> ResultCommit {
        ResultCommit {
            run_id: "run-1".to_string(),
            digest: "fnv1a64:0123456789abcdef".to_string(),
            at: "2026-01-02T00:00:00Z".to_string(),
        }
    }

    fn written(moka: &MokaFile, name: &str, promotion: &Promotion) -> Vec<DocumentCommand> {
        promotion_commands(
            moka,
            "canvas-1",
            &format!("node-{name}"),
            &commit(),
            promotion,
        )
        .expect("the node is on the canvas")
    }

    fn data_of(command: &DocumentCommand) -> &NodeData {
        match command {
            DocumentCommand::UpdateNode { patch, .. } => patch
                .data
                .as_ref()
                .expect("a promotion writes the node's data"),
            DocumentCommand::CommitNodeResult { data, .. } => data,
            DocumentCommand::AddNode { node, .. } => &node.data,
            _ => panic!("a promotion only writes nodes"),
        }
    }

    fn id_of(command: &DocumentCommand) -> &str {
        match command {
            DocumentCommand::UpdateNode { node_id, .. } => node_id,
            DocumentCommand::CommitNodeResult { node_id, .. } => node_id,
            DocumentCommand::AddNode { node, .. } => &node.id,
            _ => panic!("a promotion only writes nodes"),
        }
    }

    fn stamp_of(command: &DocumentCommand) -> &Option<RunStamp> {
        match command {
            DocumentCommand::CommitNodeResult { run, .. } => run,
            _ => panic!("only the node that asked carries a stamp"),
        }
    }

    fn patch_of(command: &DocumentCommand) -> &NodePatch {
        match command {
            DocumentCommand::UpdateNode { patch, .. } => patch,
            _ => panic!("an added node carries no patch"),
        }
    }

    fn slots_of(data: &NodeData) -> &Vec<ResultSlot> {
        data.result_slots.as_ref().expect("a result is recorded")
    }

    #[test]
    fn a_node_nothing_ran_has_nothing_to_write_back() {
        let nodes = [
            node(
                NodeKind::Text,
                "brief",
                NodeData {
                    content: Some("a lantern".to_string()),
                    ..NodeData::default()
                },
            ),
            node(
                NodeKind::Image,
                "still",
                NodeData {
                    asset_id: Some("asset-1".to_string()),
                    ..NodeData::default()
                },
            ),
        ];
        let artifacts = StepArtifacts {
            text: Some("words".to_string()),
            assets: Some(vec!["asset-2".to_string()]),
            task: None,
            ..StepArtifacts::empty()
        };
        for node in &nodes {
            assert!(
                promotion_for(node, &artifacts, true).is_none(),
                "{}",
                node.title
            );
        }
    }

    #[test]
    fn an_answer_with_no_media_in_it_leaves_a_media_node_holding_what_it_held() {
        let poster = asking(NodeKind::Image, "poster");
        let artifacts = StepArtifacts {
            text: Some("a caption".to_string()),
            assets: None,
            task: None,
            ..StepArtifacts::empty()
        };
        assert!(promotion_for(&poster, &artifacts, true).is_none());
    }

    #[test]
    fn a_node_holding_something_takes_the_new_answer_over_what_it_held() {
        let artifacts = StepArtifacts {
            text: Some("An answer.".to_string()),
            assets: Some(vec!["asset-1".to_string()]),
            task: None,
            ..StepArtifacts::empty()
        };
        // A node made and never written in holds an empty string rather than
        // nothing, and is still a node with nothing to lose.
        assert!(matches!(
            promotion_for(&asking(NodeKind::Text, "script"), &artifacts, true),
            Some(Promotion::Answered { .. })
        ));
        assert!(matches!(
            promotion_for(&asking(NodeKind::Image, "poster"), &artifacts, true),
            Some(Promotion::Answered { .. })
        ));

        // Every kind replaces what the node held: asking again is how a node's
        // working copy is brought forward. What it held stays reachable as a
        // result rather than as a near-copy of the node beside it.
        for kind in [
            NodeKind::Text,
            NodeKind::Image,
            NodeKind::Audio,
            NodeKind::Video,
        ] {
            let mut showing = asking(kind, "poster");
            if kind == NodeKind::Text {
                showing.data.content = Some("Written by hand.".to_string());
            } else {
                showing.data.asset_id = Some("asset-kept".to_string());
            }
            assert!(
                matches!(
                    promotion_for(&showing, &artifacts, true),
                    Some(Promotion::Answered { .. })
                ),
                "a {kind:?} node holding something takes the answer onto itself",
            );
        }

        let mut answered = asking(NodeKind::Text, "script");
        answered.data.content = Some("   ".to_string());
        assert!(
            matches!(
                promotion_for(&answered, &artifacts, true),
                Some(Promotion::Answered { .. })
            ),
            "a node saying nothing but spaces still says nothing"
        );
    }

    #[test]
    fn an_upstream_node_the_run_was_not_asked_for_keeps_the_answer_it_has() {
        let artifacts = StepArtifacts {
            text: Some("A fresh answer.".to_string()),
            assets: Some(vec!["asset-1".to_string()]),
            task: None,
            ..StepArtifacts::empty()
        };
        // Dragged in because something below reads it, and already holding an
        // answer: the run passes that answer down, and there is nothing to
        // write back — a second copy beside the node is the surprise this
        // rules out.
        let mut written_in = asking(NodeKind::Text, "script");
        written_in.data.content = Some("What is already there.".to_string());
        assert!(promotion_for(&written_in, &artifacts, false).is_none());

        // With nothing yet to hand down it is a step of the run like any other,
        // and its answer lands on it.
        assert!(matches!(
            promotion_for(&asking(NodeKind::Text, "script"), &artifacts, false),
            Some(Promotion::Answered { .. })
        ));
    }

    #[test]
    fn words_go_into_a_text_node_and_onto_its_slot() {
        let moka = document(vec![asking(NodeKind::Text, "script")]);
        let commands = written(
            &moka,
            "script",
            &onto(vec![words("A lantern drifts.", Some("asset-text"))]),
        );
        assert_eq!(commands.len(), 1, "one node, one write");
        let data = data_of(&commands[0]);
        assert_eq!(data.content.as_deref(), Some("A lantern drifts."));
        let slots = slots_of(data);
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].id, "result");
        assert_eq!(slots[0].status, ResultSlotStatus::Succeeded);
        assert_eq!(slots[0].text.as_deref(), Some("A lantern drifts."));
        assert_eq!(
            slots[0].asset_id.as_deref(),
            Some("asset-text"),
            "the text asset the words were filed as travels with them"
        );
        assert!(slots[0].is_primary);
    }

    #[test]
    fn words_reach_an_operation_node_through_its_slot_alone() {
        let join = node(
            NodeKind::Operation,
            "join",
            NodeData {
                operation_type: Some("deterministic.text".to_string()),
                executor_key: Some("deterministic".to_string()),
                ..NodeData::default()
            },
        );
        let moka = document(vec![join]);
        let commands = written(&moka, "join", &onto(vec![words("Joined.", None)]));
        let data = data_of(&commands[0]);
        // An operation node has no words of its own, and the document only ever
        // carries a content key on a text node.
        assert!(data.content.is_none());
        assert_eq!(slots_of(data)[0].text.as_deref(), Some("Joined."));
    }

    #[test]
    fn one_picture_backfills_the_node_that_asked_for_it() {
        let moka = document(vec![asking(NodeKind::Image, "poster")]);
        let commands = written(&moka, "poster", &onto(media(&["asset-1"])));
        assert_eq!(commands.len(), 1, "nothing beside the node itself");
        let data = data_of(&commands[0]);
        assert_eq!(data.asset_id.as_deref(), Some("asset-1"));
        assert!(data
            .result_node_ids
            .clone()
            .expect("the list is written")
            .is_empty());
        let slots = slots_of(data);
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].asset_id.as_deref(), Some("asset-1"));
        assert!(slots[0].text.is_none());
        assert!(slots[0].is_primary);
    }

    #[test]
    fn promotion_preserves_story_and_dismissal_and_stamps_the_run_it_made() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.story = Some(StoryNodeLink {
            story_id: "story-1".into(),
            target: StorySlotTarget::Element {
                element_id: "element-1".into(),
                view: crate::domain::story::StoryElementView::Main,
                variant_id: None,
            },
            mode: StoryLinkMode::Production,
            take_set: None,
            projected_digest: Some("projection".into()),
        });
        poster.run = Some(RunStamp {
            digest: "old-input".into(),
            at: "2026-01-01T00:00:00Z".into(),
        });
        poster.run_dismissed = Some("dismissed-input".into());
        let mut moka = document(vec![poster]);
        moka.canvas[0].story_id = Some("story-1".into());
        let expected = &moka.canvas[0].nodes[0];
        let story = expected.story.clone();
        let dismissed = expected.run_dismissed.clone();

        let commands = written(&moka, "poster", &onto(media(&["asset-new"])));
        let (promoted, inverse) = apply_commands(&moka, &commands).unwrap();
        let node = &promoted.canvas[0].nodes[0];
        assert_eq!(node.data.asset_id.as_deref(), Some("asset-new"));
        assert_eq!(node.story, story);
        assert_eq!(node.run_dismissed, dismissed);
        // The result is stamped with the inputs that made it, which is the
        // only thing that lets a reader tell a fresh answer from a stale one.
        assert_eq!(
            node.run,
            Some(RunStamp {
                digest: commit().digest,
                at: commit().at,
            })
        );
        let slots = slots_of(&node.data);
        assert_eq!(slots[0].run_id.as_deref(), Some("run-1"));
        assert_eq!(slots[0].digest.as_deref(), Some(commit().digest.as_str()));

        let (undone, _) = apply_commands(&promoted, &inverse).unwrap();
        assert_eq!(undone, moka);
    }

    #[test]
    fn a_late_answer_joins_the_results_and_leaves_the_node_showing_what_it_showed() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.data.asset_id = Some("asset-shown".to_string());
        poster.data.result_slots = Some(vec![Answer::Media("asset-shown".into()).slot(0, true)]);
        // Stamped by another run after this one started.
        poster.run = Some(RunStamp {
            digest: "newer-input".into(),
            at: "2026-01-03T00:00:00Z".into(),
        });
        let moka = document(vec![poster]);
        let commands = written(&moka, "poster", &onto(media(&["asset-late"])));
        assert_eq!(commands.len(), 1, "a late answer makes no cards");
        let data = data_of(&commands[0]);
        assert_eq!(
            data.asset_id.as_deref(),
            Some("asset-shown"),
            "the node keeps showing what it showed"
        );
        assert_eq!(
            stamp_of(&commands[0])
                .as_ref()
                .map(|stamp| stamp.digest.as_str()),
            Some("newer-input"),
            "and keeps the stamp of the run that put it there"
        );
        let slots = slots_of(data);
        assert_eq!(slots.len(), 2);
        assert!(slots[0].is_primary, "what the node shows stays the primary");
        assert_eq!(slots[0].asset_id.as_deref(), Some("asset-shown"));
        assert!(!slots[1].is_primary);
        assert_eq!(slots[1].asset_id.as_deref(), Some("asset-late"));
        assert_eq!(slots[1].run_id.as_deref(), Some("run-1"));
        assert_eq!(slots[1].digest.as_deref(), Some(commit().digest.as_str()));
    }

    #[test]
    fn an_answer_lets_go_of_the_still_that_belonged_to_the_old_file() {
        let mut shot = asking(NodeKind::Video, "shot");
        shot.data.asset_id = Some("asset-old".to_string());
        shot.data.poster_asset_id = Some("poster-old".to_string());
        let moka = document(vec![shot]);
        let commands = written(&moka, "shot", &onto(media(&["asset-new"])));
        let data = data_of(&commands[0]);
        assert_eq!(data.asset_id.as_deref(), Some("asset-new"));
        assert!(
            data.poster_asset_id.is_none(),
            "a still of the old answer over the new one would be a picture of something else"
        );
    }

    #[test]
    fn three_pictures_fill_the_node_and_get_a_card_each() {
        let moka = document(vec![asking(NodeKind::Image, "poster")]);
        let assets: Vec<AssetId> = (1..=3).map(|index| format!("asset-{index}")).collect();
        let promotion = onto(assets.iter().cloned().map(Answer::Media).collect());
        let commands = written(&moka, "poster", &promotion);
        assert_eq!(
            commands.len(),
            3,
            "two cards and the node that points at them"
        );
        // The cards come first: written the other way round, a crash in between
        // leaves a slot pointing at a node that was never added.
        assert!(matches!(commands[0], DocumentCommand::AddNode { .. }));
        assert!(matches!(commands[1], DocumentCommand::AddNode { .. }));
        assert!(matches!(
            commands[2],
            DocumentCommand::CommitNodeResult { .. }
        ));

        let parent = data_of(&commands[2]);
        assert_eq!(
            parent.asset_id.as_deref(),
            Some("asset-1"),
            "the first answer is the node's own"
        );
        let slots = slots_of(parent);
        assert_eq!(slots.len(), 3);
        for (index, slot) in slots.iter().enumerate() {
            assert_eq!(slot.status, ResultSlotStatus::Succeeded);
            assert_eq!(
                slot.asset_id.as_deref(),
                Some(assets[index].as_str()),
                "every answer is still named"
            );
            assert_eq!(slot.is_primary, index == 0);
        }
        let ids: Vec<&str> = slots.iter().map(|slot| slot.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["result", "result-2", "result-3"],
            "an inspector lists them by these, so they are not all the same"
        );

        let cards = parent
            .result_node_ids
            .clone()
            .expect("the cards are recorded");
        assert_eq!(cards.len(), 2);
        let mut left = 280.0;
        for (index, command) in commands.iter().take(2).enumerate() {
            let DocumentCommand::AddNode { node, .. } = command else {
                panic!("checked above");
            };
            assert_eq!(node.id, cards[index]);
            assert_eq!(
                node.kind,
                NodeKind::Image,
                "a card is the same kind of thing"
            );
            assert_eq!(node.title, format!("poster {}", index + 2));
            assert_eq!(node.ports, derive_ports(NodeKind::Image));
            assert!(
                node.data.generation.is_none(),
                "a card holds an answer, it does not ask for one"
            );
            assert_eq!(
                node.data.asset_id.as_deref(),
                Some(assets[index + 1].as_str())
            );
            let card_slots = slots_of(&node.data);
            assert_eq!(card_slots.len(), 1);
            assert_eq!(
                card_slots[0].asset_id.as_deref(),
                Some(assets[index + 1].as_str())
            );
            assert!(
                card_slots[0].is_primary,
                "a card's own answer is its primary"
            );
            // Beside the node that asked, then beside each other, on the same line.
            assert!(node.bounds.x > left, "{}", node.bounds.x);
            assert_eq!(node.bounds.y, 0.0);
            left = node.bounds.x + node.bounds.width;
        }
    }

    #[test]
    fn a_card_says_which_kind_of_audio_it_holds() {
        let mut voice = asking(NodeKind::Audio, "voice");
        voice.data.audio_category = Some("voice".to_string());
        let moka = document(vec![voice]);
        let commands = written(&moka, "voice", &onto(media(&["asset-1", "asset-2"])));
        let DocumentCommand::AddNode { node, .. } = &commands[0] else {
            panic!("the second answer gets a card");
        };
        assert_eq!(node.kind, NodeKind::Audio);
        assert_eq!(
            node.data.audio_category.as_deref(),
            Some("voice"),
            "a card is made for the node that asked, not for its kind in general"
        );
    }

    #[test]
    fn a_re_run_writes_into_the_cards_it_made_last_time() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.data.result_node_ids = Some(vec!["node-kept".to_string(), "node-gone".to_string()]);
        let mut kept = card("node-kept", "asset-old");
        kept.title = "The one I moved".to_string();
        kept.bounds = Rect {
            x: 900.0,
            y: 500.0,
            width: 280.0,
            height: 200.0,
        };
        let moka = document(vec![poster, kept]);
        let commands = written(
            &moka,
            "poster",
            &onto(media(&["asset-new", "asset-second", "asset-third"])),
        );
        assert_eq!(commands.len(), 3, "one card is written into, one is made");

        assert_eq!(id_of(&commands[0]), "node-kept");
        assert!(matches!(commands[0], DocumentCommand::UpdateNode { .. }));
        assert_eq!(
            data_of(&commands[0]).asset_id.as_deref(),
            Some("asset-second")
        );
        let patch = patch_of(&commands[0]);
        assert!(
            patch.title.is_none() && patch.z_index.is_none(),
            "a card the user renamed and moved keeps both"
        );

        let DocumentCommand::AddNode { node, .. } = &commands[1] else {
            panic!("the card that is gone is made again");
        };
        assert_eq!(node.data.asset_id.as_deref(), Some("asset-third"));

        let parent = data_of(&commands[2]);
        assert_eq!(slots_of(parent).len(), 3, "every answer is still named");
        let cards = parent
            .result_node_ids
            .clone()
            .expect("the cards are recorded");
        assert_eq!(cards, vec!["node-kept".to_string(), node.id.clone()]);
    }

    #[test]
    fn cards_a_shorter_re_run_did_not_reach_stay_listed() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.data.result_node_ids = Some(vec!["node-a".to_string(), "node-b".to_string()]);
        let moka = document(vec![
            poster,
            card("node-a", "asset-old-a"),
            card("node-b", "asset-old-b"),
        ]);
        let commands = written(&moka, "poster", &onto(media(&["asset-1"])));
        assert_eq!(
            commands.len(),
            1,
            "no card is written and none is taken away"
        );
        let data = data_of(&commands[0]);
        assert_eq!(slots_of(data).len(), 1, "the node holds the one answer");
        assert_eq!(
            data.result_node_ids
                .clone()
                .expect("the cards are recorded"),
            vec!["node-a".to_string(), "node-b".to_string()],
            "the next run that asks for more reuses them instead of adding a second set"
        );
    }

    #[test]
    fn words_written_over_what_a_node_said_keep_it_reachable_as_a_result() {
        let mut script = asking(NodeKind::Text, "script");
        script.data.content = Some("Written by hand.".to_string());
        let moka = document(vec![script]);
        let commands = written(
            &moka,
            "script",
            &onto(vec![words("A new answer.", Some("asset-text"))]),
        );
        assert_eq!(
            commands.len(),
            1,
            "the node itself: no card beside it and no edge to one"
        );
        let data = data_of(&commands[0]);
        assert_eq!(data.content.as_deref(), Some("A new answer."));
        let slots = slots_of(data);
        assert_eq!(slots.len(), 2);
        assert_eq!(slots[0].id, "result");
        assert_eq!(
            slots[0].text.as_deref(),
            Some("Written by hand."),
            "what the node said before is a result now"
        );
        assert!(
            slots[0].asset_id.is_none(),
            "words typed by hand were never filed as anything"
        );
        assert!(!slots[0].is_primary);
        assert_eq!(slots[1].id, "result-2");
        assert_eq!(slots[1].text.as_deref(), Some("A new answer."));
        assert_eq!(slots[1].asset_id.as_deref(), Some("asset-text"));
        assert!(slots[1].is_primary, "the new answer is what the node shows");
    }

    #[test]
    fn a_re_run_over_an_answer_keeps_the_earlier_one_listed_once() {
        let mut script = asking(NodeKind::Text, "script");
        script.data.content = Some("The first answer.".to_string());
        script.data.result_slots = Some(vec![
            words("The first answer.", Some("asset-one")).slot(0, true)
        ]);
        let moka = document(vec![script]);
        let commands = written(
            &moka,
            "script",
            &onto(vec![words("The second answer.", Some("asset-two"))]),
        );
        assert_eq!(commands.len(), 1);
        let data = data_of(&commands[0]);
        assert_eq!(data.content.as_deref(), Some("The second answer."));
        let slots = slots_of(data);
        assert_eq!(
            slots.len(),
            2,
            "the first answer is still listed, and not listed twice"
        );
        assert_eq!(slots[0].text.as_deref(), Some("The first answer."));
        assert_eq!(slots[0].asset_id.as_deref(), Some("asset-one"));
        assert!(!slots[0].is_primary, "what the node showed is a choice now");
        assert_eq!(slots[1].text.as_deref(), Some("The second answer."));
        assert!(slots[1].is_primary);
    }

    #[test]
    fn an_identical_re_run_replaces_the_result_it_repeats() {
        let mut script = asking(NodeKind::Text, "script");
        script.data.content = Some("The same answer.".to_string());
        script.data.result_slots = Some(vec![
            words("The same answer.", Some("asset-one")).slot(0, true)
        ]);
        let moka = document(vec![script]);
        let commands = written(
            &moka,
            "script",
            &onto(vec![words("The same answer.", Some("asset-one"))]),
        );
        let data = data_of(&commands[0]);
        let slots = slots_of(data);
        assert_eq!(
            slots.len(),
            1,
            "the same answer asked for twice is one result, not two"
        );
        assert_eq!(slots[0].asset_id.as_deref(), Some("asset-one"));
        assert!(slots[0].is_primary);
    }

    #[test]
    fn a_slot_list_past_the_ceiling_loses_its_oldest_results_and_only_those() {
        let mut script = asking(NodeKind::Text, "script");
        script.data.content = Some("The newest of them.".to_string());
        script.data.result_slots = Some(
            (0..MAX_RESULT_SLOTS)
                .map(|index| words(&format!("Answer {index}."), None).slot(index, index == 0))
                .collect(),
        );
        let moka = document(vec![script]);
        let commands = written(
            &moka,
            "script",
            &onto(vec![words("One more.", Some("asset-new"))]),
        );
        let data = data_of(&commands[0]);
        let slots = slots_of(data);
        assert_eq!(
            slots.len(),
            MAX_RESULT_SLOTS,
            "a node over the ceiling is one no run can be started for"
        );
        assert_eq!(
            slots.last().expect("a slot").text.as_deref(),
            Some("One more."),
            "the answer being written is never what falls off"
        );
        assert!(slots.last().expect("a slot").is_primary);
        assert_eq!(
            slots[0].text.as_deref(),
            Some("Answer 2."),
            "the oldest kept results are what fall off"
        );
        assert_eq!(
            slots[MAX_RESULT_SLOTS - 2].text.as_deref(),
            Some("The newest of them."),
            "what the node held is kept even when older answers fall off: it is the only copy of itself"
        );
        let ids: Vec<&str> = slots.iter().map(|slot| slot.id.as_str()).collect();
        let wanted: Vec<String> = (0..MAX_RESULT_SLOTS).map(slot_id).collect();
        assert_eq!(
            ids,
            wanted.iter().map(String::as_str).collect::<Vec<&str>>(),
            "the list is numbered from scratch and stays numbered in order"
        );
    }

    #[test]
    fn a_batch_on_a_node_holding_something_shows_the_first_and_cards_the_rest() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.data.asset_id = Some("asset-kept".to_string());
        let moka = document(vec![poster]);
        let commands = written(
            &moka,
            "poster",
            &onto(media(&["asset-new", "asset-second"])),
        );
        assert_eq!(
            commands.len(),
            2,
            "one card for the second answer, and the node itself"
        );
        let DocumentCommand::AddNode { node: card, .. } = &commands[0] else {
            panic!("checked above");
        };
        assert_eq!(card.title, "poster 2");
        assert_eq!(card.data.asset_id.as_deref(), Some("asset-second"));

        let parent = data_of(&commands[1]);
        assert_eq!(
            parent.asset_id.as_deref(),
            Some("asset-new"),
            "the node shows the first answer of the batch"
        );
        assert_eq!(
            parent
                .result_node_ids
                .clone()
                .expect("the card is recorded"),
            vec![card.id.clone()]
        );
        let slots = slots_of(parent);
        assert_eq!(
            slots.len(),
            3,
            "what the node held is a result too, beside the two answers"
        );
        assert_eq!(slots[0].asset_id.as_deref(), Some("asset-kept"));
        assert!(!slots[0].is_primary, "what it held is a choice now");
        assert_eq!(slots[1].asset_id.as_deref(), Some("asset-new"));
        assert!(slots[1].is_primary);
        assert_eq!(slots[2].asset_id.as_deref(), Some("asset-second"));
        assert!(!slots[2].is_primary);
    }

    #[test]
    fn a_second_voice_replaces_what_the_node_holds_and_the_first_stays_a_result() {
        let mut voice = asking(NodeKind::Audio, "voice");
        voice.data.asset_id = Some("asset-kept".to_string());
        let moka = document(vec![voice]);
        let commands = written(&moka, "voice", &onto(media(&["asset-new"])));
        assert_eq!(
            commands.len(),
            1,
            "the node itself: no card beside it and no edge to one"
        );
        let data = data_of(&commands[0]);
        assert_eq!(data.asset_id.as_deref(), Some("asset-new"));
        let slots = slots_of(data);
        assert_eq!(slots.len(), 2);
        assert_eq!(slots[0].asset_id.as_deref(), Some("asset-kept"));
        assert_eq!(slots[1].asset_id.as_deref(), Some("asset-new"));
        assert!(slots[1].is_primary);
    }

    #[test]
    fn a_card_an_earlier_run_made_is_left_as_it_is() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.data.asset_id = Some("asset-kept".to_string());
        poster.data.result_node_ids = Some(vec!["node-card".to_string()]);
        let moka = document(vec![poster, card("node-card", "asset-old")]);
        let commands = written(&moka, "poster", &onto(media(&["asset-new"])));
        assert_eq!(
            commands.len(),
            1,
            "the node is written; a card from an earlier run is the user's to keep or move"
        );
        assert_eq!(id_of(&commands[0]), "node-poster");
        assert_eq!(
            data_of(&commands[0]).result_node_ids.clone().unwrap(),
            vec!["node-card".to_string()],
            "and it stays listed, so the next batch that needs it writes into it"
        );
    }

    #[test]
    fn a_failed_step_writes_nothing_over_the_answer_that_worked() {
        // A failure lives on the run record alone: the last successful slots,
        // the file the node shows and the stamp that says what made them are
        // all left exactly as they were, so nothing is promoted for a step
        // that answered nothing.
        let mut script = asking(NodeKind::Text, "script");
        script.data.content = Some("An earlier answer.".to_string());
        script.data.result_slots = Some(vec![words("An earlier answer.", None).slot(0, true)]);
        script.run = Some(RunStamp {
            digest: "earlier-input".into(),
            at: "2026-01-01T00:00:00Z".into(),
        });
        let moka = document(vec![script]);
        let artifacts = StepArtifacts {
            text: None,
            assets: None,
            task: None,
            ..StepArtifacts::empty()
        };
        assert!(
            promotion_for(&moka.canvas[0].nodes[0], &artifacts, true).is_none(),
            "a step that made nothing has nothing to write back"
        );
        // And what a step does write never touches what it failed to replace.
        let (promoted, _) = apply_commands(&moka, &[]).unwrap();
        assert_eq!(promoted, moka);
    }

    #[test]
    fn a_node_that_is_no_longer_on_the_canvas_has_nothing_to_write() {
        let moka = document(vec![asking(NodeKind::Text, "script")]);
        let promotion = onto(vec![words("words", None)]);
        assert!(
            promotion_commands(&moka, "canvas-1", "node-gone", &commit(), &promotion).is_none()
        );
        assert!(
            promotion_commands(&moka, "canvas-gone", "node-script", &commit(), &promotion)
                .is_none()
        );
    }

    #[test]
    fn a_card_title_never_outgrows_the_limit_a_node_is_held_to() {
        let title = card_title(&"lantern".repeat(80), 2);
        assert_eq!(title.chars().count(), MAX_TITLE_LENGTH);
        assert!(title.ends_with(" 2"), "it still says which card it is");
        assert_eq!(card_title("Poster", 3), "Poster 3");
    }

    /// Opens a project on a temporary directory and a run manager with no
    /// executors: what is under test here is the write, not the running.
    async fn manager_over(tmp: &TempDir) -> (Arc<RunManager>, Arc<FsProjectStore>) {
        let config = Arc::new(parse_test_config(tmp.path()));
        let registry = crate::project::store::ProjectRegistry::new(config);
        let (store, _) = registry
            .create_project(
                &tmp.path().join("demo"),
                CreateProject {
                    name: "Demo".to_string(),
                    first_canvas_name: None,
                },
            )
            .await
            .expect("the project opens");
        let manager = RunManager::new(Vec::new(), Vec::new(), 1, None);
        (manager, store)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_write_rebuilds_itself_when_the_document_moves_under_it() {
        let tmp = TempDir::new().expect("a temporary directory");
        let (manager, store) = manager_over(&tmp).await;
        let canvas_id = {
            let opened = store.current().await.expect("read").expect("open");
            let canvas_id = opened.moka.canvas[0].id.clone();
            let mut script = make_node(NodeKind::Text, "Script".to_string(), 0.0, 0.0);
            script.id = "node-script".to_string();
            store
                .apply_commands(
                    opened.moka.metadata.revision,
                    vec![DocumentCommand::AddNode {
                        canvas_id: canvas_id.clone(),
                        node: script,
                    }],
                )
                .await
                .expect("the node is added");
            canvas_id
        };

        let handle = tokio::runtime::Handle::current();
        let competing = Arc::clone(&store);
        let attempts = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&attempts);
        let promotion = onto(vec![words("An answer.", None)]);
        manager
            .write_live(&store, "test", |moka| {
                // The first read is the one an edit lands behind: the rename goes
                // in after the document was read and before what was built from
                // it is applied, which is the race the retry is there for.
                if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                    let rename = DocumentCommand::UpdateNode {
                        canvas_id: moka.canvas[0].id.clone(),
                        node_id: "node-script".to_string(),
                        patch: NodePatch {
                            title: Some("Renamed while it ran".to_string()),
                            z_index: None,
                            data: None,
                            ports: None,
                        },
                    };
                    let store = Arc::clone(&competing);
                    let revision = moka.metadata.revision;
                    tokio::task::block_in_place(|| {
                        handle
                            .block_on(store.apply_commands(revision, vec![rename]))
                            .expect("the competing edit lands");
                    });
                }
                promotion_commands(moka, &canvas_id, "node-script", &commit(), &promotion)
            })
            .await;

        assert_eq!(
            attempts.load(Ordering::SeqCst),
            2,
            "the write was rebuilt once"
        );
        let opened = store.current().await.expect("read").expect("open");
        let script = opened
            .moka
            .canvas(&canvas_id)
            .expect("the canvas is there")
            .node("node-script")
            .expect("the node is there");
        assert_eq!(
            script.title, "Renamed while it ran",
            "the rebuild is built from what the other writer left"
        );
        assert_eq!(
            slots_of(&script.data)[0].text.as_deref(),
            Some("An answer."),
            "and the write still landed"
        );
    }

    #[test]
    fn a_failure_says_why_on_the_card_and_takes_nothing_away() {
        let mut poster = asking(NodeKind::Image, "poster");
        poster.data.asset_id = Some("asset-shown".to_string());
        poster.data.result_slots = Some(vec![media(&["asset-shown"])[0].slot(0, true)]);
        poster.run = Some(RunStamp {
            digest: "earlier-input".into(),
            at: "2026-01-01T00:00:00Z".into(),
        });
        let moka = document(vec![poster]);
        let commands = failure_commands(
            &moka,
            "canvas-1",
            "node-poster",
            "run-2",
            Some("digest-2"),
            "boom",
        )
        .expect("the card that asked is still on the canvas");
        assert!(
            matches!(commands[0], DocumentCommand::UpdateNode { .. }),
            "a failure is written without the result committer, so the stamp stays as it was"
        );
        let data = data_of(&commands[0]);
        assert_eq!(data.asset_id.as_deref(), Some("asset-shown"));
        let slots = slots_of(data);
        assert_eq!(slots.len(), 2);
        assert!(
            slots[0].is_primary,
            "the answer that worked stays the one shown"
        );
        assert_eq!(slots[1].status, ResultSlotStatus::Failed);
        assert_eq!(slots[1].error.as_deref(), Some("boom"));
        assert!(slots[1].text.is_none() && slots[1].asset_id.is_none());
        assert!(!slots[1].is_primary);
        assert_eq!(slots[1].run_id.as_deref(), Some("run-2"));
        assert_eq!(slots[1].digest.as_deref(), Some("digest-2"));
    }

    #[test]
    fn a_card_holding_no_answer_says_the_failure_is_what_it_shows() {
        let moka = document(vec![asking(NodeKind::Image, "poster")]);
        let commands = failure_commands(
            &moka,
            "canvas-1",
            "node-poster",
            "run-1",
            None,
            "nothing came back",
        )
        .expect("the card that asked is still on the canvas");
        let slots = slots_of(data_of(&commands[0]));
        assert_eq!(slots.len(), 1);
        assert!(slots[0].is_primary);
        assert_eq!(slots[0].run_id.as_deref(), Some("run-1"));
        assert!(
            slots[0].digest.is_none(),
            "a step that never sent anything names no input"
        );
    }

    #[test]
    fn a_second_failure_replaces_the_first_rather_than_piling_up() {
        let mut poster = asking(NodeKind::Image, "poster");
        let mut earlier = media(&["asset-shown"])[0].slot(0, true);
        earlier.digest = Some("digest-1".to_string());
        let mut failed = media(&["asset-shown"])[0].slot(1, false);
        failed.status = ResultSlotStatus::Failed;
        failed.error = Some("the first thing that went wrong".to_string());
        poster.data.result_slots = Some(vec![earlier, failed]);
        let moka = document(vec![poster]);
        let commands = failure_commands(
            &moka,
            "canvas-1",
            "node-poster",
            "run-2",
            Some("digest-2"),
            "the second thing that went wrong",
        )
        .expect("the card that asked is still on the canvas");
        let slots = slots_of(data_of(&commands[0]));
        assert_eq!(slots.len(), 2, "one answer and one reason");
        assert_eq!(slots[0].status, ResultSlotStatus::Succeeded);
        assert_eq!(slots[1].status, ResultSlotStatus::Failed);
        assert_eq!(
            slots[1].error.as_deref(),
            Some("the second thing that went wrong")
        );
        assert_eq!(slots[0].id, "result");
        assert_eq!(slots[1].id, "result-2");
    }

    #[test]
    fn a_node_no_executor_ran_carries_no_failure_on_the_card() {
        let moka = document(vec![node(NodeKind::Script, "script", NodeData::default())]);
        assert!(
            failure_commands(&moka, "canvas-1", "node-script", "run-1", None, "boom").is_none(),
            "a script is read, never asked"
        );
        assert!(
            failure_commands(&moka, "canvas-1", "node-gone", "run-1", None, "boom").is_none(),
            "and a card that is gone is told on the run"
        );
    }

    fn node_digests(pairs: &[(&str, &str)]) -> BTreeMap<NodeId, String> {
        pairs
            .iter()
            .map(|(node_id, digest)| ((*node_id).to_string(), (*digest).to_string()))
            .collect()
    }

    fn asked(node_ids: &[&str]) -> Vec<NodeId> {
        node_ids.iter().map(|id| (*id).to_string()).collect()
    }

    #[test]
    fn a_node_asked_twice_with_the_same_input_joins_the_run_that_has_it() {
        let active = Arc::new(ActiveNodeRuns::default());
        let _held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        match active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-2".to_string(),
            )
            .expect("the same ask is answered with the run that is doing it")
        {
            NodeReservation::Attached(run_id) => assert_eq!(run_id, "run-1"),
            NodeReservation::Held(_) => {
                panic!("a second run would pay twice for one answer")
            }
        }
    }

    #[test]
    fn a_node_asked_again_with_another_input_is_told_who_has_it() {
        let active = Arc::new(ActiveNodeRuns::default());
        let _held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        match active.reserve(
            "project-1",
            "canvas-1",
            &asked(&["node-a"]),
            &node_digests(&[("node-a", "digest-2")]),
            "run-2".to_string(),
        ) {
            Err(StartRunError::NodeInProgress {
                run_id,
                node_id,
                current_digest,
                requested_digest,
                ..
            }) => {
                assert_eq!(run_id, "run-1");
                assert_eq!(node_id, "node-a");
                assert_eq!(current_digest.as_deref(), Some("digest-1"));
                assert_eq!(requested_digest.as_deref(), Some("digest-2"));
            }
            _ => panic!("a different input is a different run, not a second writer"),
        }
    }

    #[test]
    fn a_batch_that_touches_a_node_in_progress_is_refused_rather_than_attached() {
        let active = Arc::new(ActiveNodeRuns::default());
        let _held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        // The same digest, but asked as part of something larger: attaching
        // would hand back a run that is not doing the rest of the work.
        assert!(matches!(
            active.reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a", "node-b"]),
                &node_digests(&[("node-a", "digest-1"), ("node-b", "digest-2")]),
                "run-2".to_string(),
            ),
            Err(StartRunError::NodeInProgress { .. })
        ));
    }

    #[test]
    fn another_node_and_another_canvas_run_beside_one_that_is_held() {
        let active = Arc::new(ActiveNodeRuns::default());
        let _held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        for (canvas_id, node_id, run_id) in [
            ("canvas-1", "node-b", "run-2"),
            ("canvas-2", "node-a", "run-3"),
        ] {
            assert!(
                matches!(
                    active.reserve(
                        "project-1",
                        canvas_id,
                        &asked(&[node_id]),
                        &node_digests(&[(node_id, "digest-1")]),
                        run_id.to_string(),
                    ),
                    Ok(NodeReservation::Held(_))
                ),
                "the guard is per node, not a lock on the canvas"
            );
        }
    }

    #[test]
    fn a_node_is_free_again_once_the_run_holding_it_ends() {
        let active = Arc::new(ActiveNodeRuns::default());
        let held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        drop(held);
        assert!(
            matches!(
                active.reserve(
                    "project-1",
                    "canvas-1",
                    &asked(&["node-a"]),
                    &node_digests(&[("node-a", "digest-1")]),
                    "run-2".to_string(),
                ),
                Ok(NodeReservation::Held(_))
            ),
            "a finished run holds nothing, whatever it was doing"
        );
    }

    #[test]
    fn a_queued_run_cancelled_before_it_drove_gives_its_nodes_back() {
        let active = Arc::new(ActiveNodeRuns::default());
        let _held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-1")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        // A guard is dropped only by the driver that holds it, so a run ended
        // from outside has to be released by name.
        active.release("run-1");
        assert!(matches!(
            active.reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-a"]),
                &node_digests(&[("node-a", "digest-2")]),
                "run-2".to_string(),
            ),
            Ok(NodeReservation::Held(_))
        ));
    }

    #[test]
    fn the_digest_a_step_actually_sends_is_the_one_later_asks_are_compared_with() {
        let active = Arc::new(ActiveNodeRuns::default());
        let _held = active
            .reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-downstream"]),
                &node_digests(&[("node-downstream", "provisional")]),
                "run-1".to_string(),
            )
            .expect("nothing holds the node yet");
        // What the driver sends is only known once upstream answers land.
        active.update_digest("run-1", "node-downstream", "actual");
        assert!(matches!(
            active.reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-downstream"]),
                &node_digests(&[("node-downstream", "actual")]),
                "run-2".to_string(),
            ),
            Ok(NodeReservation::Attached(_))
        ));
        assert!(matches!(
            active.reserve(
                "project-1",
                "canvas-1",
                &asked(&["node-downstream"]),
                &node_digests(&[("node-downstream", "provisional")]),
                "run-3".to_string(),
            ),
            Err(StartRunError::NodeInProgress { .. })
        ));
    }
}
