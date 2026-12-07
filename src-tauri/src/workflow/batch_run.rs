//! What a confirmed batch does once it has been started.
//!
//! [`super::batch`] says what a batch *would* do; this says what it does. A
//! batch is still not an executor: every node in it is driven by an ordinary
//! [`RunManager::start`] run, and this module only decides when each one is
//! asked for and keeps the record of what happened. Nothing here talks to a
//! provider, writes a document, resolves an input or places a job.
//!
//! Two small books live here. The plans this server handed out are remembered
//! by id, so a caller that confirmed one can have it executed without repeating
//! what it asked for — and so a plan id means something rather than being a
//! string the caller made up. The batches started from those plans are
//! remembered by id for the same reason, and so that a cancel can find the runs
//! it started.
//!
//! Neither book is durable, and that is the honest answer rather than a gap: a
//! process that restarts remembers no plan, so a plan nobody holds any more
//! cannot be executed, and a batch whose record is gone is still driving its
//! runs, which the runner resumes on its own.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::batch::{BatchMode, BatchScope, CanvasBatchPlan};
use super::runner::{RunManager, StartRunError};
use crate::domain::{
    new_id, now_iso, NodeId, RunId, RunRecord, RunStatus, RunStepRecord, SessionId,
};
use crate::project::store::FsProjectStore;
use crate::project::ProjectStore;

/// How many plans this process remembers by id.
const PLANS_KEPT: usize = 256;
/// How many batches this process remembers by id.
const BATCHES_KEPT: usize = 64;
/// How long the driver waits before looking at the runs it submitted again.
const POLL: Duration = Duration::from_millis(200);
/// How many times one node waits for a run that holds it before it gives up.
///
/// A node somebody else is generating is asked again once that run ends; a
/// server that kept answering with the same refusal would otherwise hold a
/// batch open for ever, so the wait is counted and the last answer is kept.
const HOLDER_ATTEMPTS: u32 = 20;

/// A plan this server handed out, kept so the id the caller holds means
/// something.
#[derive(Debug, Clone)]
pub struct IssuedPlan {
    pub plan_id: String,
    pub canvas_id: String,
    pub scope: BatchScope,
    pub mode: BatchMode,
    pub plan_digest: String,
    pub document_revision: i32,
}

/// The plans this process has handed out, oldest first.
#[derive(Default)]
pub struct BatchPlans {
    issued: Mutex<VecDeque<IssuedPlan>>,
}

impl BatchPlans {
    /// Remembers a plan by the id it was answered with.
    pub fn remember(&self, plan: &CanvasBatchPlan) {
        let mut issued = self.issued.lock().expect("the plan book is not poisoned");
        issued.retain(|held| held.plan_id != plan.plan_id);
        issued.push_back(IssuedPlan {
            plan_id: plan.plan_id.clone(),
            canvas_id: plan.canvas_id.clone(),
            scope: plan.scope.clone(),
            mode: plan.mode,
            plan_digest: plan.plan_digest.clone(),
            document_revision: plan.document_revision,
        });
        while issued.len() > PLANS_KEPT {
            issued.pop_front();
        }
    }

    pub fn find(&self, plan_id: &str) -> Option<IssuedPlan> {
        self.issued
            .lock()
            .expect("the plan book is not poisoned")
            .iter()
            .find(|held| held.plan_id == plan_id)
            .cloned()
    }
}

/// Where one node of a batch stands.
///
/// Nothing here says anything about a provider: `running` means an ordinary
/// run was submitted for the node and has not ended, and every other status is
/// this module's own record of what it decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BatchItemStatus {
    /// Not submitted yet: waiting on a node it reads, or on the run ceiling.
    Queued,
    Running,
    Done,
    Failed,
    /// Never submitted, because a node it reads did not produce an answer.
    Blocked,
    Cancelled,
}

impl BatchItemStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Blocked => "blocked",
            Self::Cancelled => "cancelled",
        }
    }
}

/// One node of a batch, and the ordinary run that is driving it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasBatchItem {
    pub node_id: NodeId,
    pub status: BatchItemStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    /// What went wrong, in full: the server's own words and the values behind
    /// them, never a bare summary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// How many passes this node has waited without an answer: for a run that
    /// holds it, or for a record that could not be read.
    #[serde(skip)]
    retries: u32,
}

/// What one batch is doing, item by item.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasBatchRecord {
    pub batch_id: String,
    pub canvas_id: String,
    pub plan_id: String,
    pub plan_digest: String,
    pub document_revision: i32,
    pub created_at: String,
    pub items: Vec<CanvasBatchItem>,
}

impl CanvasBatchRecord {
    fn of(batch_id: String, plan: &CanvasBatchPlan) -> Self {
        Self {
            batch_id,
            canvas_id: plan.canvas_id.clone(),
            plan_id: plan.plan_id.clone(),
            plan_digest: plan.plan_digest.clone(),
            document_revision: plan.document_revision,
            created_at: now_iso(),
            items: plan
                .items
                .iter()
                .map(|item| CanvasBatchItem {
                    node_id: item.node_id.clone(),
                    status: BatchItemStatus::Queued,
                    run_id: None,
                    error: None,
                    retries: 0,
                })
                .collect(),
        }
    }

    /// The nodes that have not been submitted, in plan order.
    pub fn queued(&self) -> Vec<NodeId> {
        self.items
            .iter()
            .filter(|item| item.status == BatchItemStatus::Queued)
            .map(|item| item.node_id.clone())
            .collect()
    }

    /// The runs this batch has submitted, in plan order.
    pub fn runs(&self) -> Vec<Value> {
        self.items
            .iter()
            .filter_map(|item| {
                item.run_id
                    .as_ref()
                    .map(|run_id| json!({"nodeId": item.node_id, "runId": run_id}))
            })
            .collect()
    }
}

#[derive(Default)]
struct BatchBook {
    order: VecDeque<String>,
    records: HashMap<String, Arc<Mutex<CanvasBatchRecord>>>,
}

/// The batches this process has started, oldest first.
#[derive(Default)]
pub struct CanvasBatches {
    book: Mutex<BatchBook>,
}

impl CanvasBatches {
    /// Opens the record of a batch driven from a confirmed plan.
    pub fn begin(&self, plan: &CanvasBatchPlan) -> Arc<Mutex<CanvasBatchRecord>> {
        let batch_id = new_id();
        let record = Arc::new(Mutex::new(CanvasBatchRecord::of(batch_id.clone(), plan)));
        let mut book = self.book.lock().expect("the batch book is not poisoned");
        book.order.push_back(batch_id.clone());
        book.records.insert(batch_id, Arc::clone(&record));
        while book.order.len() > BATCHES_KEPT {
            if let Some(oldest) = book.order.pop_front() {
                book.records.remove(&oldest);
            }
        }
        record
    }

    pub fn find(&self, batch_id: &str) -> Option<Arc<Mutex<CanvasBatchRecord>>> {
        self.book
            .lock()
            .expect("the batch book is not poisoned")
            .records
            .get(batch_id)
            .cloned()
    }
}

/// What one pass over a batch did.
#[derive(Debug, Default, Clone, Copy)]
pub struct Pass {
    /// Whether any item changed what it stands at.
    pub changed: bool,
    /// Whether a node is waiting for a run that is not one of this batch's.
    pub waiting_on_holder: bool,
}

/// What one node reads, among the nodes this plan runs.
fn dependencies<'a>(plan: &'a CanvasBatchPlan, node_id: &str) -> &'a [NodeId] {
    plan.items
        .iter()
        .find(|item| item.node_id == node_id)
        .map(|item| item.dependencies.as_slice())
        .unwrap_or_default()
}

/// One pass: block what can never start, then submit what is ready.
///
/// A node is submitted only once every node it reads in this plan has an
/// answer, because asking a provider to build on an input nobody has would pay
/// for an answer the reader cannot use. No more than the plan's ceiling is
/// submitted at once; the runner's own gate bounds what drives.
pub async fn submit_ready(
    manager: &Arc<RunManager>,
    store: &Arc<FsProjectStore>,
    record: &Arc<Mutex<CanvasBatchRecord>>,
    plan: &CanvasBatchPlan,
    session_id: Option<&SessionId>,
) -> Pass {
    let mut pass = Pass::default();
    let ready: Vec<NodeId> = {
        let mut held = record
            .lock()
            .expect("a batch record is not held across a call");
        // Blocking spreads until it stops: a branch that failed takes its own
        // readers with it, while everything beside it goes on.
        loop {
            let statuses: HashMap<String, BatchItemStatus> = held
                .items
                .iter()
                .map(|item| (item.node_id.clone(), item.status))
                .collect();
            let newly: Vec<(usize, String)> =
                held.items
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| item.status == BatchItemStatus::Queued)
                    .filter_map(|(index, item)| {
                        let (dependency, status) = dependencies(plan, &item.node_id)
                            .iter()
                            .find_map(|dependency| {
                                let status = statuses.get(dependency)?;
                                matches!(
                                    status,
                                    BatchItemStatus::Failed
                                        | BatchItemStatus::Blocked
                                        | BatchItemStatus::Cancelled
                                )
                                .then(|| (dependency.clone(), *status))
                            })?;
                        Some((
                            index,
                            format!("Upstream node {dependency} ended as {}", status.as_str()),
                        ))
                    })
                    .collect();
            if newly.is_empty() {
                break;
            }
            for (index, error) in newly {
                held.items[index].status = BatchItemStatus::Blocked;
                held.items[index].error = Some(error);
                pass.changed = true;
            }
        }

        let statuses: HashMap<String, BatchItemStatus> = held
            .items
            .iter()
            .map(|item| (item.node_id.clone(), item.status))
            .collect();
        let ceiling = plan.max_concurrent_runs.max(1);
        let running = held
            .items
            .iter()
            .filter(|item| item.status == BatchItemStatus::Running)
            .count();
        let mut budget = ceiling.saturating_sub(running);
        let mut ready = Vec::new();
        for item in &held.items {
            if budget == 0 {
                break;
            }
            if item.status != BatchItemStatus::Queued {
                continue;
            }
            let met = dependencies(plan, &item.node_id)
                .iter()
                .all(|dependency| statuses.get(dependency) == Some(&BatchItemStatus::Done));
            if met {
                ready.push(item.node_id.clone());
                budget -= 1;
            }
        }
        ready
    };

    for node_id in ready {
        let started = manager
            .start(
                store,
                &plan.canvas_id,
                vec![node_id.clone()],
                None,
                session_id.cloned(),
            )
            .await;
        match started {
            Ok(run) => {
                let cancelled_meanwhile = {
                    let mut held = record
                        .lock()
                        .expect("a batch record is not held across a call");
                    match held.items.iter_mut().find(|item| item.node_id == node_id) {
                        Some(item) if item.status == BatchItemStatus::Cancelled => {
                            item.run_id = Some(run.id.clone());
                            true
                        }
                        Some(item) => {
                            item.status = BatchItemStatus::Running;
                            item.run_id = Some(run.id.clone());
                            item.error = None;
                            false
                        }
                        None => false,
                    }
                };
                // Cancelled while the ask was on its way: stop the run it
                // started rather than leaving it to spend what was refused.
                if cancelled_meanwhile {
                    let _ = manager.cancel(store, &run.id).await;
                }
                pass.changed = true;
            }
            Err(StartRunError::NodeInProgress {
                run_id,
                node_id: held,
                ..
            }) => {
                let mut held_record = record
                    .lock()
                    .expect("a batch record is not held across a call");
                if let Some(item) = held_record
                    .items
                    .iter_mut()
                    .find(|item| item.node_id == node_id)
                {
                    item.retries += 1;
                    if item.retries > HOLDER_ATTEMPTS {
                        item.status = BatchItemStatus::Failed;
                        item.error = Some(format!(
                            "Node {held} is still being run by run {run_id}; the batch stopped waiting for it"
                        ));
                        pass.changed = true;
                    } else {
                        pass.waiting_on_holder = true;
                    }
                }
            }
            Err(error) => {
                let text = refusal_text(&error);
                let mut held = record
                    .lock()
                    .expect("a batch record is not held across a call");
                if let Some(item) = held.items.iter_mut().find(|item| item.node_id == node_id) {
                    item.status = BatchItemStatus::Failed;
                    item.error = Some(text);
                }
                pass.changed = true;
            }
        }
    }
    pass
}

/// Reads the runs this batch submitted and settles the items they drove.
pub async fn settle(store: &Arc<FsProjectStore>, record: &Arc<Mutex<CanvasBatchRecord>>) -> bool {
    let in_flight: Vec<(NodeId, RunId)> = {
        let held = record
            .lock()
            .expect("a batch record is not held across a call");
        held.items
            .iter()
            .filter(|item| item.status == BatchItemStatus::Running)
            .filter_map(|item| {
                item.run_id
                    .clone()
                    .map(|run_id| (item.node_id.clone(), run_id))
            })
            .collect()
    };
    let mut changed = false;
    for (node_id, run_id) in in_flight {
        let read = store.get_run(&run_id).await;
        let (status, error) = match read {
            // A record that cannot be read is left for a later pass — the run
            // is still the runner's to write — but not for ever: a project
            // that went away would otherwise hold this task open for good.
            Err(_) => {
                let mut held = record
                    .lock()
                    .expect("a batch record is not held across a call");
                if let Some(item) = held.items.iter_mut().find(|item| item.node_id == node_id) {
                    item.retries += 1;
                    if item.retries > HOLDER_ATTEMPTS {
                        item.status = BatchItemStatus::Failed;
                        item.error = Some(format!(
                            "Run {run_id} could not be read; the batch stopped waiting for it"
                        ));
                        changed = true;
                    }
                }
                continue;
            }
            Ok(run) => {
                let Some(settled) = settled_status(&run, &node_id) else {
                    continue;
                };
                settled
            }
        };
        let mut held = record
            .lock()
            .expect("a batch record is not held across a call");
        if let Some(item) = held.items.iter_mut().find(|item| item.node_id == node_id) {
            if item.status == BatchItemStatus::Running {
                item.status = status;
                item.error = error;
                changed = true;
            }
        }
    }
    changed
}

/// Drives a batch until every item has settled.
///
/// Ends when nothing is running, nothing was submitted and nothing changed —
/// which is the moment a batch has nothing left to decide.
pub async fn drive(
    manager: Arc<RunManager>,
    store: Arc<FsProjectStore>,
    record: Arc<Mutex<CanvasBatchRecord>>,
    plan: CanvasBatchPlan,
    session_id: Option<SessionId>,
) {
    loop {
        let pass = submit_ready(&manager, &store, &record, &plan, session_id.as_ref()).await;
        let settled = settle(&store, &record).await;
        let running = record
            .lock()
            .expect("a batch record is not held across a call")
            .items
            .iter()
            .filter(|item| item.status == BatchItemStatus::Running)
            .count();
        if running > 0 || pass.waiting_on_holder {
            tokio::time::sleep(POLL).await;
            continue;
        }
        if !pass.changed && !settled {
            // Nothing is running, nothing was submitted and nothing changed, so
            // whatever is still queued waits on something that will never
            // arrive. Saying so leaves a record a reader can act on rather than
            // one that silently stops short.
            let mut held = record
                .lock()
                .expect("a batch record is not held across a call");
            for item in held
                .items
                .iter_mut()
                .filter(|item| item.status == BatchItemStatus::Queued)
            {
                item.status = BatchItemStatus::Blocked;
                item.error = Some(
                    "It waits on a node of this batch that never produced an answer".to_string(),
                );
            }
            return;
        }
    }
}

/// Cancels what a batch has not finished.
///
/// A node that was never submitted is cancelled here and never will be, so
/// nothing is spent on it. A node already generating is handed to the ordinary
/// run's own cancel; a job the provider has taken may still run, and a result
/// that already landed stays.
pub async fn cancel(
    manager: &RunManager,
    store: &Arc<FsProjectStore>,
    record: &Arc<Mutex<CanvasBatchRecord>>,
) -> Vec<Value> {
    let running: Vec<(NodeId, RunId)> = {
        let mut held = record
            .lock()
            .expect("a batch record is not held across a call");
        let mut running = Vec::new();
        for item in &mut held.items {
            match item.status {
                BatchItemStatus::Queued => item.status = BatchItemStatus::Cancelled,
                BatchItemStatus::Running => {
                    if let Some(run_id) = item.run_id.clone() {
                        running.push((item.node_id.clone(), run_id));
                    }
                }
                _ => {}
            }
        }
        running
    };
    let mut answers = Vec::new();
    for (node_id, run_id) in running {
        let outcome = match manager.cancel(store, &run_id).await {
            Ok(_) => "cancelRequested",
            // It finished between the read and the ask: what it made is kept,
            // and saying so is better than refusing the whole batch.
            Err(error) if error.code() == "RUN_NOT_CANCELLABLE" => "alreadyFinished",
            Err(_) => "cancelRefused",
        };
        answers.push(json!({"nodeId": node_id, "runId": run_id, "outcome": outcome}));
    }
    answers
}

/// What a refused start says, in full.
fn refusal_text(error: &StartRunError) -> String {
    match error {
        StartRunError::Validation(issues) => issues
            .iter()
            .map(|issue| format!("{}: {}", issue.code, issue.message))
            .collect::<Vec<_>>()
            .join("\n"),
        StartRunError::Store(error) => format!("{}: {error}", error.code()),
        StartRunError::Execution(error) => {
            let mut text = format!("{}: {}", error.code, error.message);
            if let Some(details) = &error.details {
                text.push('\n');
                text.push_str(&details.to_string());
            }
            text
        }
        StartRunError::NodeInProgress {
            run_id, node_id, ..
        } => format!("Node {node_id} is already being run by run {run_id}"),
    }
}

/// How one node's run ended, or `None` while it is still going.
fn settled_status(run: &RunRecord, node_id: &str) -> Option<(BatchItemStatus, Option<String>)> {
    let step = run.steps.iter().find(|step| step.node_id == node_id);
    let status = match step.map(|step| step.status) {
        Some(RunStatus::Succeeded) => BatchItemStatus::Done,
        Some(RunStatus::Cancelled) => BatchItemStatus::Cancelled,
        Some(RunStatus::Failed) => BatchItemStatus::Failed,
        // The step has not been reached, or is still going: the run decides.
        _ => match run.status {
            RunStatus::Succeeded => BatchItemStatus::Done,
            RunStatus::Failed => BatchItemStatus::Failed,
            RunStatus::Cancelled => BatchItemStatus::Cancelled,
            RunStatus::Queued | RunStatus::Running => return None,
        },
    };
    let error = match status {
        BatchItemStatus::Failed => Some(failure_text(run, step)),
        _ => None,
    };
    Some((status, error))
}

/// What a failed run said, in full: the code, the sentence and the values
/// behind it, from the step when the step is the one that failed.
fn failure_text(run: &RunRecord, step: Option<&RunStepRecord>) -> String {
    let (code, message, details) = match step {
        Some(step) if step.error.is_some() || step.error_code.is_some() => (
            step.error_code.clone(),
            step.error.clone(),
            step.error_details.clone(),
        ),
        _ => (
            run.error_code.clone(),
            run.error.clone(),
            run.error_details.clone(),
        ),
    };
    let mut text = String::new();
    if let Some(code) = code {
        text.push_str(&code);
        text.push_str(": ");
    }
    text.push_str(
        message
            .as_deref()
            .unwrap_or("the run ended without an answer"),
    );
    if let Some(details) = details {
        text.push('\n');
        text.push_str(&details.to_string());
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::batch::{BatchItem, BatchItemReason};

    fn plan_of(node_ids: &[&str], dependencies: &[(&str, &[&str])]) -> CanvasBatchPlan {
        CanvasBatchPlan {
            plan_id: "plan-1".into(),
            canvas_id: "canvas-1".into(),
            document_revision: 1,
            models_revision: None,
            plan_digest: "fnv1a64:0".into(),
            scope: BatchScope::Nodes {
                node_ids: node_ids.iter().map(|id| id.to_string()).collect(),
            },
            mode: BatchMode::All,
            items: node_ids
                .iter()
                .map(|node_id| BatchItem {
                    node_id: node_id.to_string(),
                    title: node_id.to_string(),
                    kind: "operation".into(),
                    reason: BatchItemReason::Requested,
                    dependencies: dependencies
                        .iter()
                        .find(|(id, _)| id == node_id)
                        .map(|(_, reads)| reads.iter().map(|read| read.to_string()).collect())
                        .unwrap_or_default(),
                    digest: None,
                    model: None,
                    capability: None,
                    extension_id: None,
                })
                .collect(),
            skipped: Vec::new(),
            blocked: Vec::new(),
            native_calls_by_model: Vec::new(),
            extension_nodes: Vec::new(),
            added_upstream: 0,
            max_concurrent_runs: 2,
        }
    }

    #[test]
    fn a_plan_is_remembered_by_the_id_it_was_answered_with() {
        let plans = BatchPlans::default();
        let plan = plan_of(&["node-a"], &[]);
        plans.remember(&plan);
        let issued = plans.find("plan-1").expect("the plan is remembered");
        assert_eq!(issued.canvas_id, "canvas-1");
        assert_eq!(issued.plan_digest, "fnv1a64:0");
        assert_eq!(issued.document_revision, 1);
        assert!(plans.find("plan-other").is_none());
    }

    #[test]
    fn a_batch_record_starts_with_every_item_queued() {
        let plan = plan_of(&["node-a", "node-b"], &[("node-b", &["node-a"])]);
        let record = CanvasBatchRecord::of("batch-1".into(), &plan);
        assert_eq!(record.items.len(), 2);
        assert!(record
            .items
            .iter()
            .all(|item| item.status == BatchItemStatus::Queued));
        assert_eq!(record.queued(), vec!["node-a".to_string(), "node-b".into()]);
        assert!(record.runs().is_empty());
    }

    #[test]
    fn the_books_keep_only_what_they_are_told_to() {
        let plans = BatchPlans::default();
        for index in 0..(PLANS_KEPT + 10) {
            let mut plan = plan_of(&["node-a"], &[]);
            plan.plan_id = format!("plan-{index}");
            plans.remember(&plan);
        }
        assert!(plans.find("plan-0").is_none(), "the oldest plan is let go");
        assert!(plans.find(&format!("plan-{}", PLANS_KEPT + 9)).is_some());

        let batches = CanvasBatches::default();
        for index in 0..(BATCHES_KEPT + 2) {
            let mut plan = plan_of(&["node-a"], &[]);
            plan.plan_id = format!("plan-{index}");
            let record = batches.begin(&plan);
            let held = record.lock().expect("the record is free");
            assert_eq!(held.items.len(), 1);
        }
        assert!(batches.find("nope").is_none());
    }
}
