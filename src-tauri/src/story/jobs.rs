//! The story job manager: the record a batch leaves, and the driver that fills
//! it in.
//!
//! One job is one request to a provider answered many times over — a dozen
//! shots, a chapter's worth of keyframes — and the record it keeps is what makes
//! that batch a thing a reader can watch, stop, and ask for again: which pieces
//! were asked for, which came back, which did not, and what the answers became.
//! Only the driver writes a record, so pieces finishing at once do not race for
//! it: they report to the driver, and it decides what the record says next.
//!
//! A cancel is a flag the driver and its pieces observe, exactly as a run's is.
//! It ends the job rather than the pieces of it: what never ran stays queued, so
//! asking for the rest again is asking for the rest and not for the whole.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, Notify};

use super::guard::{StoryTargetGuard, StoryTargetHolder, StoryVoiceInput, TargetClaim};
use super::ingest::ingest_story_result;
use super::voice;
use crate::config::StoryConfig;
use crate::domain::{new_id, now_iso, Capability};
use crate::generate::{Cancel, DeltaSink, GenerateInput, GenerateRequest};
use crate::project::store::FsProjectStore;
use crate::project::{ProjectError, ProjectStore};
use crate::workflow::provider::ProviderExecutor;
use crate::workflow::{ExecutionError, ProgressReporter};

/// How often a piece's progress may reach the record. A shot is looked at every
/// few seconds, and a record rewritten for each look is a file written for
/// nobody.
const PROGRESS_INTERVAL: Duration = Duration::from_secs(1);

fn default_parallel() -> usize {
    super::DEFAULT_PARALLEL_ITEMS
}

/// How many generations one model may be serving at once.
///
/// The count is the room's, not the batch's: every batch asking the same model
/// waits in the same queue, so two bulk presses against one painter cannot
/// open twice the calls. A different model is a different queue and keeps its
/// own slots, which is what lets a busy painter and a busy writer run beside
/// each other.
///
/// The limit may be changed while pieces are out — a reader raising it should
/// not have to wait for the batch to end. A change applies to the pieces that
/// ask next; what is already under way is not interrupted.
struct ModelGate {
    state: Mutex<GateState>,
    wake: Notify,
}

struct GateState {
    limit: usize,
    in_flight: usize,
}

impl ModelGate {
    fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(GateState {
                limit: limit.max(1),
                in_flight: 0,
            }),
            wake: Notify::new(),
        })
    }

    /// Waits for a slot, and holds it until the permit is dropped.
    ///
    /// The interest is registered before the count is read, so a piece that
    /// finishes between the read and the wait still wakes this one. A waiter
    /// that is dropped — a cancelled batch — leaves the slot free rather than
    /// taking it with it.
    ///
    /// A cancel ends the wait as well as the work: a piece still in line has
    /// asked nothing of the provider, so a batch a reader has stopped must not
    /// go on saying it is on its way until the batch in front of it finishes.
    async fn acquire(self: &Arc<Self>, cancel: &Cancel) -> Option<GatePermit> {
        loop {
            if cancel.is_cancelled() {
                return None;
            }
            let notified = self.wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut state = self.state.lock().expect("the model gate is not poisoned");
                if state.in_flight < state.limit {
                    state.in_flight += 1;
                    return Some(GatePermit(Arc::clone(self)));
                }
            }
            tokio::select! {
                _ = notified => {}
                _ = cancel.cancelled() => return None,
            }
        }
    }

    fn release(&self) {
        let mut state = self.state.lock().expect("the model gate is not poisoned");
        state.in_flight = state.in_flight.saturating_sub(1);
        drop(state);
        self.wake.notify_waiters();
    }

    fn set_limit(&self, limit: usize) {
        let mut state = self.state.lock().expect("the model gate is not poisoned");
        state.limit = limit.max(1);
        drop(state);
        self.wake.notify_waiters();
    }
}

/// A slot in one model's queue, given back when the piece is over.
struct GatePermit(Arc<ModelGate>);

impl Drop for GatePermit {
    fn drop(&mut self) {
        self.0.release();
    }
}

/// One batch of generations, and how far each piece of it got.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryJobRecord {
    pub id: String,
    pub project_id: String,
    pub story_id: String,
    pub kind: StoryJobKind,
    pub status: StoryJobStatus,
    /// The model configuration the batch was resolved to, so a reader can see
    /// what answered without opening the settings.
    pub model: String,
    /// How many pieces of this batch may be in flight against that model at
    /// once. Kept on the record so a batch picked up by a later process waits
    /// its turn the way the room asked it to.
    #[serde(default = "default_parallel")]
    pub parallel: usize,
    pub items: Vec<StoryJobItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub cancel_requested: bool,
    /// When the room read this batch's answer into its story, if it has.
    ///
    /// The one field of a record the room writes rather than the driver, and
    /// written only once the batch has settled — the moment both sides know
    /// there is nothing left to write. Every room opened afterwards reads it
    /// and leaves the answer alone: written in a second time it would stand
    /// over whatever the reader has said to the story since, and an answer
    /// from a batch closed days ago is not a new telling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// What a batch is for: one step of a story's telling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StoryJobKind {
    /// Breaking a premise into the episodes it is told in. Words, one call.
    Outline,
    /// Finding the characters, places and things the story needs. Words.
    Elements,
    /// One episode's board: its acts and its shots. Words, one call an episode.
    Storyboard,
    /// One episode's acts planned before their shots are written. Words.
    ActPlan,
    /// One episode's board checked for staging that runs on across shots.
    /// Words, one call: the answer is a patch to the shots already on file,
    /// never a board again.
    Continuity,
    /// One episode's board revised from a newer outline. Words, one call: the
    /// answer is a patch to the shots already on file, not a board again.
    OutlineRevision,
    /// An element drawn: one view of a character, a place or a thing.
    ElementArt,
    /// One shot drawn.
    KeyframeArt,
    /// One act filmed.
    ActVideo,
    /// One shot filmed.
    KeyframeVideo,
    /// One act's lines read aloud, all in one voice.
    Voice,
    /// One act's music and sound, asked for as one piece.
    Music,
}

impl StoryJobKind {
    /// What this batch asks of a provider.
    pub fn capability(self) -> Capability {
        match self {
            StoryJobKind::Outline
            | StoryJobKind::Elements
            | StoryJobKind::Storyboard
            | StoryJobKind::ActPlan
            | StoryJobKind::Continuity
            | StoryJobKind::OutlineRevision => Capability::Text,
            StoryJobKind::ElementArt | StoryJobKind::KeyframeArt => Capability::Image,
            StoryJobKind::ActVideo | StoryJobKind::KeyframeVideo => Capability::Video,
            StoryJobKind::Voice => Capability::Speech,
            StoryJobKind::Music => Capability::Music,
        }
    }

    /// Whether the answer is words, which are kept rather than filed.
    pub fn is_words(self) -> bool {
        matches!(
            self,
            StoryJobKind::Outline
                | StoryJobKind::Elements
                | StoryJobKind::Storyboard
                | StoryJobKind::ActPlan
                | StoryJobKind::Continuity
                | StoryJobKind::OutlineRevision
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StoryJobStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl StoryJobStatus {
    /// Whether nothing more will happen to a job that says this.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            StoryJobStatus::Succeeded | StoryJobStatus::Failed | StoryJobStatus::Cancelled
        )
    }
}

/// One generation of a batch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryJobItem {
    /// Chosen by the client, which is what it applies the answer by: the id
    /// names a place in the story, and the server never reads the story.
    pub id: String,
    pub target: StoryTarget,
    pub capability: Capability,
    pub prompt: String,
    /// The standing instruction the answer is written under, when the ask
    /// carries one — the room's own words about the shape every written answer
    /// of this kind has. Sent as the request's system half rather than folded
    /// into the prompt, which is where a provider expects to find it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    /// What the shelf calls the answer, where the client has a name of its own
    /// for it — a character's four views are filed under the character's name
    /// and a fixed suffix rather than a generic label. Absent falls back to the
    /// label of the target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// How many pictures this piece's place asked for at once. One piece of a
    /// set is one provider call; the number is what lets the room tell the
    /// set apart from an ordinary redraw when the answers come home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copies: Option<usize>,
    /// One press's set, shared by its copies even when several model batches
    /// carry them home separately.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<GenerateInput>,
    #[serde(default)]
    pub params: serde_json::Value,
    pub status: StoryJobStatus,
    /// What a text answer said, whole. Reading it into a document is the
    /// client's business.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// What a media answer became in the project's files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub asset_ids: Vec<String>,
    /// The handle of a shot placed at the provider, which is what a process
    /// that stops in the middle of one comes back by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// What kind of trouble it was, and the values behind it — which model,
    /// which capability. Written down beside the message so a client can say
    /// the same trouble in the reader's own language, and can tell a setting
    /// that has to be repaired from a wait that has to be sat out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_details: Option<serde_json::Value>,
    /// Whether the same request is worth asking again as it stands: a queue or
    /// a network is, a refusal is not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    /// The identity of what this piece asks, for the sound pieces that hold
    /// their place while they are out. Two asks for one place that agree on
    /// this attach; two that disagree queue behind each other.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_digest: Option<String>,
    /// What the ask was made of, read from the story when the piece started.
    /// Kept beside the digest so a submit-time check can say which part of it
    /// moved rather than only that something did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_input: Option<StoryVoiceInput>,
    /// The piece whose answer this one rides: the same place asked for the
    /// same thing while this batch was starting, so no second call is made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached_to: Option<StoryTargetHolder>,
    /// Why this piece is waiting rather than asking, as a code a client can
    /// say in the reader's own language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    /// Who holds the place this piece is waiting for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<StoryTargetHolder>,
    /// Whether the line moved under the answer, which keeps the recording out
    /// of the story's takes: it stays on this record and on the shelf, and the
    /// story keeps what it had.
    #[serde(default, skip_serializing_if = "is_false")]
    pub stale: bool,
    /// Which of the compared fields moved, in a fixed order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stale_fields: Vec<String>,
    /// Whether the answer has been filed as the story's current take.
    #[serde(default, skip_serializing_if = "is_false")]
    pub applied: bool,
    /// Why an answer could not be filed, when it could not. The recording is
    /// kept either way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl StoryJobItem {
    /// A piece of work that has not been asked for yet.
    ///
    /// The capability is taken rather than read off the target: it is what the
    /// client says the piece is, and the check that it agrees with the target
    /// belongs to validation, where a disagreement is a request refused rather
    /// than one silently corrected.
    #[allow(clippy::too_many_arguments)]
    pub fn queued(
        id: String,
        target: StoryTarget,
        capability: Capability,
        prompt: String,
        system: Option<String>,
        inputs: Vec<GenerateInput>,
        params: serde_json::Value,
    ) -> Self {
        Self {
            id,
            target,
            capability,
            prompt,
            system,
            name: None,
            copies: None,
            set_id: None,
            inputs,
            params,
            status: StoryJobStatus::Queued,
            text: None,
            asset_ids: Vec::new(),
            task_id: None,
            progress: None,
            error: None,
            error_code: None,
            error_details: None,
            retryable: None,
            input_digest: None,
            voice_input: None,
            attached_to: None,
            blocked_reason: None,
            blocked_by: None,
            stale: false,
            stale_fields: Vec::new(),
            applied: false,
            apply_error: None,
            started_at: None,
            finished_at: None,
        }
    }

    /// Whether this piece already has what it was asked for.
    ///
    /// Read when a batch is driven again: a job picked up after a restart, or
    /// one sent again with the pieces that had already answered still in it,
    /// does not pay twice for the same answer.
    fn is_answered(&self) -> bool {
        if self.status != StoryJobStatus::Succeeded {
            return false;
        }
        if self.capability == Capability::Text {
            self.text.is_some()
        } else {
            !self.asset_ids.is_empty()
        }
    }
}

/// Where in a story one generation belongs.
///
/// The server keeps it to say what an answer was for; it never checks it
/// against a document. The shape is the client's, and the client is what reads
/// it back into a slot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StoryTarget {
    Outline,
    Elements,
    #[serde(rename_all = "camelCase")]
    Storyboard {
        chapter_id: String,
    },
    /// One chapter's acts planned, or one act of it planned again.
    #[serde(rename_all = "camelCase")]
    ActPlan {
        chapter_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        act_id: Option<String>,
    },
    /// A board's staging checked at one chapter, answered as a patch.
    #[serde(rename_all = "camelCase")]
    Continuity {
        chapter_id: String,
    },
    /// A board revised from a newer outline, at one chapter.
    #[serde(rename_all = "camelCase")]
    OutlineRevision {
        chapter_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ElementArt {
        element_id: String,
        view: StoryArtView,
        /// The form the drawing is for; absent means the default form.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        variant_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    KeyframeArt {
        chapter_id: String,
        act_id: String,
        keyframe_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ActVideo {
        chapter_id: String,
        act_id: String,
    },
    #[serde(rename_all = "camelCase")]
    KeyframeVideo {
        chapter_id: String,
        act_id: String,
        keyframe_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Voice {
        chapter_id: String,
        act_id: String,
    },
    #[serde(rename_all = "camelCase")]
    LineVoice {
        chapter_id: String,
        act_id: String,
        keyframe_id: String,
        line_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Music {
        chapter_id: String,
        act_id: String,
    },
}

impl StoryTarget {
    /// Which batch a target belongs to. One job carries pieces of one kind, so
    /// a piece filed under another is one nothing could apply.
    pub fn kind(&self) -> StoryJobKind {
        match self {
            StoryTarget::Outline => StoryJobKind::Outline,
            StoryTarget::Elements => StoryJobKind::Elements,
            StoryTarget::Storyboard { .. } => StoryJobKind::Storyboard,
            StoryTarget::ActPlan { .. } => StoryJobKind::ActPlan,
            StoryTarget::Continuity { .. } => StoryJobKind::Continuity,
            StoryTarget::OutlineRevision { .. } => StoryJobKind::OutlineRevision,
            StoryTarget::ElementArt { .. } => StoryJobKind::ElementArt,
            StoryTarget::KeyframeArt { .. } => StoryJobKind::KeyframeArt,
            StoryTarget::ActVideo { .. } => StoryJobKind::ActVideo,
            StoryTarget::KeyframeVideo { .. } => StoryJobKind::KeyframeVideo,
            StoryTarget::Voice { .. } => StoryJobKind::Voice,
            StoryTarget::LineVoice { .. } => StoryJobKind::Voice,
            StoryTarget::Music { .. } => StoryJobKind::Music,
        }
    }
}

/// Which of an element's two drawings a piece is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StoryArtView {
    Main,
    Turnaround,
}

/// What a piece of a batch needs to know about the batch it belongs to.
struct JobContext {
    job_id: String,
    story_id: String,
    kind: StoryJobKind,
    model: String,
}

/// What one generation of a batch turned into.
///
/// `started` is whether the piece ever reached a provider. A piece that was
/// still waiting its turn when a cancel arrived never did, and there is nothing
/// to say about it: it stays queued, because asking for it again is asking for
/// work that never happened.
struct ItemOutcome {
    started: bool,
    text: Option<String>,
    asset_ids: Vec<String>,
    error: Option<String>,
    code: Option<String>,
    details: Option<serde_json::Value>,
    retryable: Option<bool>,
    cancelled: bool,
}

impl ItemOutcome {
    fn answered(text: Option<String>, asset_ids: Vec<String>) -> Self {
        Self {
            started: true,
            text,
            asset_ids,
            error: None,
            code: None,
            details: None,
            retryable: None,
            cancelled: false,
        }
    }

    fn failed(error: String, retryable: bool) -> Self {
        Self {
            started: true,
            text: None,
            asset_ids: Vec::new(),
            error: Some(error),
            code: None,
            details: None,
            retryable: Some(retryable),
            cancelled: false,
        }
    }

    /// A piece that stopped, as its failure was classified: the message the
    /// reader is shown, and the code and values behind it.
    fn stopped(error: &ExecutionError) -> Self {
        Self {
            code: Some(error.code.to_string()),
            details: error.details.clone(),
            cancelled: error.cancelled,
            ..Self::failed(error.message.clone(), error.retryable)
        }
    }

    /// A piece that never reached a provider, because the batch was stopped
    /// while it was still waiting for its turn.
    fn never_ran() -> Self {
        Self {
            started: false,
            cancelled: true,
            ..Self::failed(String::new(), false)
        }
    }
}

/// What a piece says to the driver while it is being worked on.
enum ItemMessage {
    Started {
        index: usize,
    },
    /// What the target guard said when the piece asked for its place, so the
    /// record says who holds it rather than only that it is waiting.
    Target {
        index: usize,
        state: TargetState,
    },
    /// A shot the provider is now filming. Written down the moment it is
    /// placed, because that handle is the whole of what a restart comes back
    /// by.
    Placed {
        index: usize,
        task_id: String,
    },
    Progress {
        index: usize,
        fraction: f64,
    },
    Done {
        index: usize,
        outcome: Box<ItemOutcome>,
    },
}

/// How a piece stands with the place it is aimed at.
enum TargetState {
    /// The place is its own for as long as it takes.
    Held,
    /// Another piece is asking for exactly the same thing; this one rides it.
    Attached(StoryTargetHolder),
    /// Another piece is asking for something else; this one waits behind it.
    Blocked(StoryTargetHolder),
}

/// The story jobs this process is driving, and how to stop them.
pub struct StoryJobManager {
    provider: Arc<ProviderExecutor>,
    /// The jobs being driven, by id, each with the flag it answers to.
    active: Mutex<HashMap<String, Cancel>>,
    /// One queue per model, shared by every batch asking it. A batch of twenty
    /// pieces waits its turn here rather than opening twenty connections, and
    /// two batches against one model wait in the same queue rather than two.
    gates: Mutex<HashMap<String, Arc<ModelGate>>>,
    /// The story places this process is holding for the pieces out against
    /// them. Per place, never global: a busy line holds nothing but itself.
    guard: Arc<StoryTargetGuard>,
    limits: StoryConfig,
    /// What takes the first and last pictures out of a filmed act, where the
    /// deployment has a renderer. Best effort, as every preview is.
    frames: Option<Arc<crate::assets::frames::Frames>>,
}

impl StoryJobManager {
    pub fn new(
        provider: Arc<ProviderExecutor>,
        limits: StoryConfig,
        frames: Option<Arc<crate::assets::frames::Frames>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            provider,
            active: Mutex::new(HashMap::new()),
            gates: Mutex::new(HashMap::new()),
            guard: StoryTargetGuard::new(),
            limits,
            frames,
        })
    }

    /// The queue for one model, created at `limit` the first time it is asked
    /// for and left as it stands after that.
    ///
    /// A batch picked up again by a later process asks for its queue this way:
    /// what it was started with is the only count it knows, and it must not
    /// pull a queue a newer batch has already widened or narrowed.
    fn gate_for(&self, model: &str, limit: usize) -> Arc<ModelGate> {
        self.gates
            .lock()
            .expect("the model gates are not held across a call")
            .entry(model.to_string())
            .or_insert_with(|| ModelGate::new(limit))
            .clone()
    }

    /// The queue for one model, set to the count a batch is asking with.
    fn gate_at(&self, model: &str, limit: usize) -> Arc<ModelGate> {
        let gate = self.gate_for(model, limit);
        gate.set_limit(limit);
        gate
    }

    /// The limits a batch is started under, which the routes check against.
    pub fn limits(&self) -> &StoryConfig {
        &self.limits
    }

    /// Writes the queued record and hands it to a driver.
    ///
    /// The caller has already validated the request against the document; what
    /// is left here is the record and a driver that outlives the call. `store`
    /// is the project the batch belongs to, resolved for the request that asked
    /// for it.
    pub async fn start(
        self: &Arc<Self>,
        store: &Arc<FsProjectStore>,
        story_id: String,
        kind: StoryJobKind,
        model: String,
        parallel: usize,
        mut items: Vec<StoryJobItem>,
    ) -> Result<StoryJobRecord, ProjectError> {
        // The routes refuse a count outside the deployment's ceiling; a
        // caller that reached here some other way is held to it rather than
        // opening a queue the deployment never allowed.
        let parallel = parallel.clamp(1, self.limits.max_parallel_items.max(1));
        let opened = store
            .current()
            .await?
            .ok_or_else(|| ProjectError::domain("PROJECT_NOT_OPEN", "No project is open"))?;
        let project_id = opened.moka.metadata.id.clone();
        // The queue is set before the record is written: a batch asked for
        // with a wider or narrower count is one the room expects to run that
        // way from its first piece.
        self.gate_at(&model, parallel);
        let now = now_iso();
        let id = new_id();
        // The sound pieces take their places before the record exists, so a
        // batch that asks for a line another batch is already reading says so
        // on the record it answers with rather than after it.
        self.claim_targets(&opened.moka, &story_id, &id, &model, &mut items);
        let record = StoryJobRecord {
            id: id.clone(),
            project_id,
            story_id,
            kind,
            status: StoryJobStatus::Queued,
            model,
            parallel,
            items,
            error: None,
            cancel_requested: false,
            read_at: None,
            created_at: now.clone(),
            updated_at: now,
        };
        let record = match store.create_story_job(record).await {
            Ok(record) => record,
            Err(error) => {
                // Nothing was written, so nothing is driving these pieces and
                // the places they took would be held by nobody.
                self.guard.release_job(&id);
                return Err(error);
            }
        };
        let driver = Arc::clone(self);
        let session = Arc::clone(store);
        let job_id = record.id.clone();
        tokio::spawn(async move {
            driver.drive(session, job_id).await;
        });
        Ok(record)
    }

    /// Takes the places this batch's sound pieces are aimed at, and says on
    /// each piece how it stands.
    ///
    /// A piece asking for a place nobody holds takes it. One asking for the
    /// same thing as the piece that holds it attaches to that piece and makes
    /// no second call. One asking for something else is left queued and told
    /// who holds the place, so the two never write one slot at once.
    fn claim_targets(
        &self,
        moka: &crate::domain::MokaFile,
        story_id: &str,
        job_id: &str,
        model: &str,
        items: &mut [StoryJobItem],
    ) {
        let revision = moka.metadata.revision;
        let story = moka
            .stories
            .iter()
            .flatten()
            .find(|story| story.id == story_id);
        for item in items.iter_mut() {
            let Some(target) = voice::slot_target(&item.target) else {
                continue;
            };
            let Some(story) = story else { continue };
            let Some(input) = voice::planned_input(story, &item.target, item, model, revision)
            else {
                continue;
            };
            let digest = input.digest();
            match self.guard.claim(
                &voice::guard_key(story_id, &target),
                job_id,
                &item.id,
                &digest,
            ) {
                TargetClaim::Held => {}
                TargetClaim::Attached(holder) => item.attached_to = Some(holder),
                TargetClaim::Blocked(holder) => {
                    item.blocked_reason = Some(super::STORY_TARGET_BUSY.to_string());
                    item.blocked_by = Some(holder);
                }
            }
            item.input_digest = Some(digest);
            item.voice_input = Some(input);
        }
    }

    /// Picks up the jobs a previous process was in the middle of.
    ///
    /// Called when a project opens, which is the first moment there is anywhere
    /// to put an answer. The sweep has already failed everything that cannot be
    /// picked up again, so what is left is waiting on a shot a provider is
    /// still filming.
    pub async fn resume_interrupted(self: &Arc<Self>, store: &Arc<FsProjectStore>) {
        let interrupted = match store.interrupted_story_jobs().await {
            Ok(interrupted) => interrupted,
            Err(error) => {
                tracing::warn!("the story jobs left in progress could not be listed: {error}");
                return;
            }
        };
        for job_id in interrupted {
            let driver = Arc::clone(self);
            let session = Arc::clone(store);
            tokio::spawn(async move {
                driver.drive(session, job_id).await;
            });
        }
    }

    /// Asks a batch to stop, and answers with what the record says now.
    ///
    /// A job somebody is driving is asked to stop rather than stopped: the
    /// driver is the only writer of the record, so the flag goes up and the
    /// record is read as it stands. One nobody is driving has nothing to
    /// interrupt and is ended here.
    pub async fn cancel(
        &self,
        store: &Arc<FsProjectStore>,
        job_id: &str,
    ) -> Result<StoryJobRecord, ProjectError> {
        let mut record = store.get_story_job(job_id).await?;
        if record.status.is_terminal() {
            return Err(ProjectError::domain(
                super::STORY_JOB_NOT_CANCELLABLE,
                "The job has already finished",
            ));
        }
        if let Some(cancel) = self.held(job_id) {
            cancel.cancel();
            // Answered as it stands, with the request itself marked: the driver
            // owns the record and has not written an ending yet, and a client
            // reading this has to see that its ask was heard.
            record.cancel_requested = true;
            return Ok(record);
        }
        record.status = StoryJobStatus::Cancelled;
        record.cancel_requested = true;
        record.updated_at = now_iso();
        // Nobody is driving it, so whatever it took is held by nobody: the
        // places it was asking for are free for the next ask.
        self.guard.release_job(job_id);
        store.update_story_job(record).await
    }

    /// Whether this process is driving the job right now.
    pub fn is_active(&self, job_id: &str) -> bool {
        self.held(job_id).is_some()
    }

    fn held(&self, job_id: &str) -> Option<Cancel> {
        self.active
            .lock()
            .expect("the story job registry is not held across a call")
            .get(job_id)
            .cloned()
    }

    fn release(&self, job_id: &str) {
        self.active
            .lock()
            .expect("the story job registry is not held across a call")
            .remove(job_id);
    }

    /// Drives one job from where its record says it stands.
    ///
    /// A fresh start and a project opening again walk the same path: pieces
    /// that already answered are left alone, pieces a previous process placed
    /// as jobs are waited out by the handle on the record, and the rest are
    /// asked for now.
    async fn drive(self: Arc<Self>, store: Arc<FsProjectStore>, job_id: String) {
        let Some(record) = self.claim(&store, &job_id).await else {
            return;
        };
        // The flag is armed before the first piece starts and not before: a
        // cancel that arrives while the record is being written has the seat to
        // set it on, which is what the claim left there.
        let cancel = self.held(&job_id).unwrap_or_default();

        let mut record = record;
        let context = Arc::new(JobContext {
            job_id: job_id.clone(),
            story_id: record.story_id.clone(),
            kind: record.kind,
            model: record.model.clone(),
        });
        // The queue this batch waits in is the one its model shares with every
        // other batch. A fresh start has already set the count; one picked up
        // again keeps whatever the record says it was asked with.
        let gate = self.gate_for(&record.model, record.parallel);
        let pending: Vec<usize> = record
            .items
            .iter()
            .enumerate()
            .filter(|(_, item)| !item.is_answered())
            .map(|(index, _)| index)
            .collect();
        let (sender, mut messages) = mpsc::channel::<ItemMessage>(pending.len().max(1) * 3);

        for index in &pending {
            if cancel.is_cancelled() {
                break;
            }
            let manager = Arc::clone(&self);
            let session = Arc::clone(&store);
            let sender = sender.clone();
            let cancel = cancel.clone();
            let context = Arc::clone(&context);
            let gate = Arc::clone(&gate);
            let position = *index;
            let item = record.items[position].clone();
            let placed = item.task_id.clone();
            tokio::spawn(async move {
                work(
                    manager, session, context, gate, position, item, placed, cancel, sender,
                )
                .await;
            });
        }
        // The driver's own sender is dropped, so the last piece finishing is
        // what ends the wait rather than a count that could be wrong.
        drop(sender);

        let mut written = Instant::now();
        while let Some(message) = messages.recv().await {
            match message {
                ItemMessage::Started { index } => {
                    let item = &mut record.items[index];
                    item.status = StoryJobStatus::Running;
                    item.started_at = Some(now_iso());
                    written = self.write(&store, &record).await;
                }
                ItemMessage::Target { index, state } => {
                    let item = &mut record.items[index];
                    match state {
                        TargetState::Held => {
                            item.attached_to = None;
                            item.blocked_reason = None;
                            item.blocked_by = None;
                        }
                        TargetState::Attached(holder) => {
                            item.attached_to = Some(holder);
                            item.blocked_reason = None;
                            item.blocked_by = None;
                        }
                        TargetState::Blocked(holder) => {
                            item.blocked_reason = Some(super::STORY_TARGET_BUSY.to_string());
                            item.blocked_by = Some(holder);
                        }
                    }
                    written = self.write(&store, &record).await;
                }
                ItemMessage::Placed { index, task_id } => {
                    record.items[index].task_id = Some(task_id);
                    written = self.write(&store, &record).await;
                }
                ItemMessage::Progress { index, fraction } => {
                    record.items[index].progress = Some(fraction);
                    // Written on a beat rather than on every look: a shot is
                    // looked at every few seconds, and the record is a file.
                    if written.elapsed() >= PROGRESS_INTERVAL {
                        written = self.write(&store, &record).await;
                    }
                }
                ItemMessage::Done { index, outcome } => {
                    let outcome = *outcome;
                    let item = &mut record.items[index];
                    item.finished_at = Some(now_iso());
                    if outcome.cancelled {
                        // A cancel ends the batch, not the piece: this one
                        // never finished, and asking for it again asks for the
                        // work that was interrupted and not for the whole.
                        item.status = StoryJobStatus::Cancelled;
                        cancel.cancel();
                    } else if let Some(error) = outcome.error {
                        item.status = StoryJobStatus::Failed;
                        item.error = Some(error);
                        item.error_code = outcome.code;
                        item.error_details = outcome.details;
                        item.retryable = outcome.retryable;
                    } else {
                        item.status = StoryJobStatus::Succeeded;
                        item.progress = Some(1.0);
                        item.text = outcome.text;
                        item.asset_ids = outcome.asset_ids;
                    }
                    // A line read aloud is filed here rather than by the room
                    // that asked for it, and only once the story has been read
                    // again: what it says now is what decides whether the
                    // recording may become the story's current take.
                    self.submit(&store, &context, &mut record.items[index])
                        .await;
                    written = self.write(&store, &record).await;
                    // The place is given back only once the record says what
                    // became of the piece, so a piece waiting on it reads a
                    // finished answer rather than one still on its way.
                    if let Some(target) = voice::slot_target(&record.items[index].target) {
                        self.guard.release(
                            &voice::guard_key(&context.story_id, &target),
                            &context.job_id,
                            &record.items[index].id,
                        );
                    }
                }
            }
        }

        self.settle(&store, &mut record, &cancel).await;
        self.release(&job_id);
        // Whatever this batch still held — a piece that never ran because the
        // batch was stopped while it waited — belongs to nobody now.
        self.guard.release_job(&job_id);
    }

    /// Files an answered line into the story, when the story still says what
    /// the piece was asked with.
    ///
    /// The other pieces of a batch are untouched by this: one line that moved
    /// under its answer is one line whose recording stays a candidate, and the
    /// rest of the batch lands as it always did.
    async fn submit(
        &self,
        store: &Arc<FsProjectStore>,
        context: &JobContext,
        item: &mut StoryJobItem,
    ) {
        if item.status != StoryJobStatus::Succeeded || item.asset_ids.is_empty() {
            return;
        }
        if !matches!(item.target, StoryTarget::LineVoice { .. }) {
            return;
        }
        let Some(planned) = item.voice_input.clone() else {
            return;
        };
        let submission = voice::submit_line_voice(
            store,
            &context.story_id,
            &context.job_id,
            &context.model,
            item,
            &planned,
        )
        .await;
        item.stale = submission.stale;
        item.stale_fields = submission.stale_fields;
        item.applied = submission.applied;
        item.apply_error = submission.apply_error;
    }

    /// Takes a job for driving, or says somebody already has it.
    ///
    /// The seat is taken before the record is read, so two drivers racing for
    /// one job cannot both be let through: the map is the lock, and the record
    /// is what a client reads.
    async fn claim(&self, store: &Arc<FsProjectStore>, job_id: &str) -> Option<StoryJobRecord> {
        {
            let mut active = self
                .active
                .lock()
                .expect("the story job registry is not held across a call");
            if active.contains_key(job_id) {
                return None;
            }
            active.insert(job_id.to_string(), Cancel::default());
        }

        // Only a batch that has not settled is worth driving: one that was
        // cancelled before a driver reached it is already over.
        match store.get_story_job(job_id).await {
            Ok(mut record) if !record.status.is_terminal() => {
                record.status = StoryJobStatus::Running;
                record.updated_at = now_iso();
                match store.update_story_job(record).await {
                    Ok(record) => Some(record),
                    Err(error) => {
                        tracing::warn!("story job {job_id}: could not be marked running: {error}");
                        self.release(job_id);
                        None
                    }
                }
            }
            Ok(_) => {
                self.release(job_id);
                None
            }
            Err(error) => {
                tracing::warn!("story job {job_id}: could not be read back: {error}");
                self.release(job_id);
                None
            }
        }
    }

    /// Writes the record, and says when it was written.
    async fn write(&self, store: &Arc<FsProjectStore>, record: &StoryJobRecord) -> Instant {
        if let Err(error) = store.update_story_job(record.clone()).await {
            tracing::warn!("story job {}: could not be written: {error}", record.id);
        }
        Instant::now()
    }

    /// What the batch says when no more pieces are coming.
    ///
    /// A cancel outranks the tally: a batch half asked for was not asked for,
    /// and calling it failed would send a reader to fix a provider that did
    /// nothing wrong. Otherwise every piece that answered makes it succeeded,
    /// and anything less is failed — with what did answer kept, so the room can
    /// offer to ask only for the rest.
    async fn settle(
        &self,
        store: &Arc<FsProjectStore>,
        record: &mut StoryJobRecord,
        cancel: &Cancel,
    ) {
        let stopped = cancel.is_cancelled();
        let failed = record
            .items
            .iter()
            .filter(|item| item.status == StoryJobStatus::Failed)
            .count();
        let total = record.items.len();
        for item in &mut record.items {
            // A piece whose task never reported — a driver that lost its
            // process, a task that panicked — is not left saying it is running,
            // which nothing would ever come back to change.
            if item.status != StoryJobStatus::Running {
                continue;
            }
            item.status = if stopped {
                StoryJobStatus::Cancelled
            } else {
                StoryJobStatus::Failed
            };
            if !stopped {
                item.error = Some("The piece stopped without an answer".to_string());
                item.retryable = Some(true);
            }
            item.finished_at = Some(now_iso());
        }
        record.status = if stopped {
            record.cancel_requested = true;
            StoryJobStatus::Cancelled
        } else if failed == 0 {
            StoryJobStatus::Succeeded
        } else {
            record.error = Some(format!("{failed} of {total} items failed"));
            StoryJobStatus::Failed
        };
        record.updated_at = now_iso();
        self.write(store, record).await;
    }
}

/// One piece of a batch, from the permit to the answer.
///
/// A free function rather than a method because it is what a task is made of:
/// everything it may touch arrives as an argument, and nothing of the manager
/// is borrowed across an await.
#[allow(clippy::too_many_arguments)]
async fn work(
    manager: Arc<StoryJobManager>,
    store: Arc<FsProjectStore>,
    context: Arc<JobContext>,
    gate: Arc<ModelGate>,
    index: usize,
    item: StoryJobItem,
    placed: Option<String>,
    cancel: Cancel,
    sender: mpsc::Sender<ItemMessage>,
) {
    let outcome = match manager
        .answer(
            &store, &context, &gate, &item, placed, &cancel, &sender, index,
        )
        .await
    {
        Ok(outcome) => outcome,
        Err(error) => ItemOutcome::stopped(&error),
    };
    // A piece that never started says nothing: it is still queued, and an
    // ending written for it would be an ending for work that did not happen.
    if !outcome.started {
        return;
    }
    let _ = sender
        .send(ItemMessage::Done {
            index,
            outcome: Box::new(outcome),
        })
        .await;
}

/// What a piece may do with the place it is aimed at.
enum TargetHold {
    /// The place is its own; it asks the provider.
    Take,
    /// Somebody else already asked for exactly this, and their answer is what
    /// this piece brings home.
    Answered(ItemOutcome),
    /// It will not ask at all: the batch was stopped while it waited, or the
    /// answer it was riding never came.
    Never,
}

impl StoryJobManager {
    /// Takes the place a sound piece is aimed at, waiting behind whoever holds
    /// it, and rides the answer of a piece asking for exactly the same thing.
    ///
    /// A piece is only ever here for the sound kinds: everything else takes no
    /// place and asks as it always did.
    async fn hold_target(
        &self,
        store: &Arc<FsProjectStore>,
        context: &JobContext,
        item: &StoryJobItem,
        cancel: &Cancel,
        sender: &mpsc::Sender<ItemMessage>,
        index: usize,
    ) -> TargetHold {
        let Some(digest) = item.input_digest.as_deref() else {
            return TargetHold::Take;
        };
        let Some(target) = voice::slot_target(&item.target) else {
            return TargetHold::Take;
        };
        let key = voice::guard_key(&context.story_id, &target);

        // A piece that attached when the batch started rides the piece it
        // attached to, whatever became of the place in between: asking again
        // would pay twice for one answer.
        if let Some(holder) = item.attached_to.clone() {
            if !self.guard.wait_released(&key, &holder, cancel).await {
                return TargetHold::Never;
            }
            return match self.mirror(store, &holder).await {
                Some(outcome) => TargetHold::Answered(outcome),
                None => TargetHold::Never,
            };
        }

        loop {
            match self.guard.claim(&key, &context.job_id, &item.id, digest) {
                TargetClaim::Held => {
                    if sender
                        .send(ItemMessage::Target {
                            index,
                            state: TargetState::Held,
                        })
                        .await
                        .is_err()
                    {
                        self.guard.release(&key, &context.job_id, &item.id);
                        return TargetHold::Never;
                    }
                    return TargetHold::Take;
                }
                TargetClaim::Attached(holder) => {
                    if sender
                        .send(ItemMessage::Target {
                            index,
                            state: TargetState::Attached(holder.clone()),
                        })
                        .await
                        .is_err()
                    {
                        return TargetHold::Never;
                    }
                    if !self.guard.wait_released(&key, &holder, cancel).await {
                        return TargetHold::Never;
                    }
                    return match self.mirror(store, &holder).await {
                        Some(outcome) => TargetHold::Answered(outcome),
                        None => TargetHold::Never,
                    };
                }
                TargetClaim::Blocked(holder) => {
                    if sender
                        .send(ItemMessage::Target {
                            index,
                            state: TargetState::Blocked(holder.clone()),
                        })
                        .await
                        .is_err()
                    {
                        return TargetHold::Never;
                    }
                    if !self.guard.wait_released(&key, &holder, cancel).await {
                        return TargetHold::Never;
                    }
                    // The place is free again — or held by the next ask, which
                    // this piece waits behind in turn.
                }
            }
        }
    }

    /// What the piece a piece attached to came home with.
    ///
    /// Read from the record rather than remembered, so an answer that was
    /// filed, failed or cancelled is the answer this piece reports. Nothing
    /// came back at all — a holder that was cancelled before it answered — and
    /// there is nothing to ride: the piece stays queued, which is what asking
    /// for it again asks for.
    async fn mirror(
        &self,
        store: &Arc<FsProjectStore>,
        holder: &StoryTargetHolder,
    ) -> Option<ItemOutcome> {
        let record = store.get_story_job(&holder.job_id).await.ok()?;
        let held = record.items.iter().find(|item| item.id == holder.item_id)?;
        match held.status {
            StoryJobStatus::Succeeded => Some(ItemOutcome::answered(
                held.text.clone(),
                held.asset_ids.clone(),
            )),
            StoryJobStatus::Failed => Some(ItemOutcome {
                started: true,
                text: None,
                asset_ids: Vec::new(),
                error: held
                    .error
                    .clone()
                    .or_else(|| Some("The piece it was waiting on failed".to_string())),
                code: held.error_code.clone(),
                details: held.error_details.clone(),
                retryable: held.retryable,
                cancelled: false,
            }),
            _ => None,
        }
    }

    /// Asks for one piece and files what comes back.
    ///
    /// The slot is taken here rather than by the driver so that a batch of
    /// twenty pieces waits its turn at the provider instead of opening twenty
    /// connections: what is bounded is how many generations are in flight
    /// against one model, not how many pieces a batch has.
    #[allow(clippy::too_many_arguments)]
    async fn answer(
        &self,
        store: &Arc<FsProjectStore>,
        context: &JobContext,
        gate: &Arc<ModelGate>,
        item: &StoryJobItem,
        placed: Option<String>,
        cancel: &Cancel,
        sender: &mpsc::Sender<ItemMessage>,
        index: usize,
    ) -> Result<ItemOutcome, ExecutionError> {
        if cancel.is_cancelled() {
            return Ok(ItemOutcome::never_ran());
        }
        // The place comes before the model's queue: a piece that is waiting for
        // a place another piece holds has asked nothing of the provider, and
        // must not sit in a queue holding a slot it cannot use.
        match self
            .hold_target(store, context, item, cancel, sender, index)
            .await
        {
            TargetHold::Take => {}
            TargetHold::Answered(outcome) => return Ok(outcome),
            TargetHold::Never => return Ok(ItemOutcome::never_ran()),
        }
        let Some(_permit) = gate.acquire(cancel).await else {
            return Ok(ItemOutcome::never_ran());
        };
        // Asked again once the slot is in hand: a cancel may have landed
        // between the gate answering and this line.
        if cancel.is_cancelled() {
            return Ok(ItemOutcome::never_ran());
        }
        // Said here rather than when the piece was handed to a task, because
        // this is the moment it is really under way: a piece waiting for its
        // turn at the provider is work nobody has asked for yet.
        if sender.send(ItemMessage::Started { index }).await.is_err() {
            return Ok(ItemOutcome::never_ran());
        }

        let request = GenerateRequest {
            capability: item.capability,
            model: context.model.clone(),
            prompt: item.prompt.clone(),
            system: item.system.clone(),
            params: item.params.as_object().cloned().unwrap_or_default(),
            inputs: item.inputs.clone(),
            ..GenerateRequest::default()
        };
        let progress = {
            let sender = sender.clone();
            ProgressReporter::new(Arc::new(move |fraction| {
                // A driver that has stopped listening is a cancel; progress
                // nobody reads is not worth an error of its own.
                let _ = sender.try_send(ItemMessage::Progress { index, fraction });
            }))
        };

        if item.capability == Capability::Video {
            // A shot is placed once and waited out. A handle already on the
            // record is one this batch placed before something stopped it, so
            // it is collected rather than paid for a second time.
            let task = match placed {
                Some(task_id) => task_id,
                None => {
                    let task = self.provider.shoot(store, request, cancel).await?;
                    if sender
                        .send(ItemMessage::Placed {
                            index,
                            task_id: task.id.clone(),
                        })
                        .await
                        .is_err()
                    {
                        return Err(ExecutionError::failed(
                            "The batch stopped while the shot was being placed",
                        ));
                    }
                    task.id
                }
            };
            let result = self
                .provider
                .collect(store, &task, cancel, &progress)
                .await?;
            return self.file(store, context, item, result).await;
        }

        // A written answer is asked for as a stream even though nothing here
        // reads the pieces as they arrive: words are the long answer of the
        // two, and one a provider writes out as it goes is not the answer a
        // gateway gives up on for being held whole.
        let deltas = if item.capability == Capability::Text {
            DeltaSink::unwatched()
        } else {
            DeltaSink::default()
        };
        let result = self
            .provider
            .answer_once(store, request, &deltas, cancel)
            .await?;
        if context.kind.is_words() {
            // Words are kept as they came: what they mean is read by the room,
            // which is where the document is.
            return Ok(ItemOutcome::answered(result.text, Vec::new()));
        }
        self.file(store, context, item, result).await
    }

    /// Files a media answer in the project and reports what it became.
    ///
    /// A piece with no file to point at — an answer that was refused, or one
    /// that carried nothing — is a failure rather than a success with nothing
    /// in it: the room would have no picture to confirm.
    async fn file(
        &self,
        store: &Arc<FsProjectStore>,
        context: &JobContext,
        item: &StoryJobItem,
        result: crate::generate::GenerateResult,
    ) -> Result<ItemOutcome, ExecutionError> {
        if result.is_empty() {
            return Err(ExecutionError {
                code: "PROVIDER_NO_OUTPUT",
                message: "The provider answered with nothing to keep".to_string(),
                details: None,
                retryable: true,
                cancelled: false,
            });
        }
        let entries = ingest_story_result(
            store.as_ref(),
            &context.job_id,
            &context.story_id,
            item,
            &result,
        )
        .await
        .map_err(|error| ExecutionError {
            code: error.code(),
            message: error.to_string(),
            details: None,
            retryable: false,
            cancelled: false,
        })?;
        // A filmed act's first and last pictures are taken now, off the batch's
        // clock, so its card has a still before anybody presses play.
        if let Some(frames) = &self.frames {
            if let Ok(root) = store.project_root().await {
                frames.keep_in_background(root, entries.clone());
            }
        }
        let ids = entries.into_iter().map(|entry| entry.id).collect();
        Ok(ItemOutcome::answered(result.text, ids))
    }
}
