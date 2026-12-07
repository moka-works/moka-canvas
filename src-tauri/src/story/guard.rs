//! One place of a story, held while a generation for it is out.
//!
//! Two rooms may ask for the same line at the same moment — a reader pressing a
//! single line while a batch of the act is still running, a canvas card and the
//! story room both meaning the same shot — and a slot that is written by two
//! answers is a slot whose history nobody can explain. This is the small
//! machine that keeps one target to one ask at a time, and it is deliberately
//! per target: a busy line holds nothing but itself, and every other line of
//! the same batch keeps running at the model's own concurrency.
//!
//! What two asks are compared by is the identity of what they would send — the
//! words, the tone, the voice the chain resolves to, the recordings that travel
//! with it and the model that answers — normalised through the same hashing the
//! canvas runs use. Two asks that agree attach: the second rides the first's
//! answer and pays for nothing. Two that disagree queue behind the holder and
//! are told who holds the target, because the answer they would bring home
//! belongs to words the story no longer has.
//!
//! The guard lives in this process only. A process that comes up again starts
//! with nothing held, and the batches it picks up claim their targets afresh,
//! which is what makes a restart a release rather than a lock nobody can find
//! the key to.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::generate::Cancel;
use crate::workflow::digest::{canonical_json, fnv1a64};

/// What a piece says when it is queued behind another ask for the same target.
///
/// The code is the reason; the holder beside it is who to look at.
pub const STORY_TARGET_BUSY: &str = "STORY_TARGET_BUSY";

/// The version of the voice input identity. Written into every digest, so a
/// later shape of it can never be mistaken for this one.
pub const VOICE_INPUT_VERSION: &str = "story-voice-input:v1";

/// What one voice ask is made of, as read from a story at one moment.
///
/// The same reading is taken twice: once when the piece is started, which is
/// what the guard compares asks by, and once more when its answer is about to
/// be filed, which is what tells a recording made from the words the story
/// still holds from one made from words it has since lost.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryVoiceInput {
    /// The words the ask carries.
    pub text: String,
    /// The tone the line is read in, when it has one.
    pub tone: Option<String>,
    /// The voice the chain resolves to — character, then narrator, then the
    /// deployment — as it stands at this reading.
    pub voice: Value,
    /// The recordings the ask travels with, by asset id and in the order they
    /// are sent.
    pub reference_audio: Vec<String>,
    /// The model that answers.
    pub model: String,
    /// The document revision this reading was taken at.
    ///
    /// Not part of the identity: a document that moved somewhere else is still
    /// the same story for this line, and a batch filing a sibling line's take
    /// moves it. It is kept so a reader can see how far apart the two readings
    /// were.
    pub revision: i32,
}

impl StoryVoiceInput {
    /// The identity of this ask, as the guard compares two asks by.
    ///
    /// Over the same canonical JSON and the same FNV-1a the canvas run digest
    /// uses, so one identity means the same thing on both sides of the app.
    pub fn digest(&self) -> String {
        fnv1a64(&canonical_json(&json!({
            "version": VOICE_INPUT_VERSION,
            "text": self.text,
            "tone": self.tone,
            "voice": self.voice,
            "referenceAudio": self.reference_audio,
            "model": self.model,
        })))
    }

    /// Which of the fields moved between the reading a piece was planned at
    /// and this one, in a fixed order.
    pub fn moved_from(&self, planned: &StoryVoiceInput) -> Vec<String> {
        let mut moved = Vec::new();
        if self.text != planned.text {
            moved.push("text".to_string());
        }
        if self.tone != planned.tone {
            moved.push("tone".to_string());
        }
        if self.voice != planned.voice {
            moved.push("voice".to_string());
        }
        if self.reference_audio != planned.reference_audio {
            moved.push("referenceAudio".to_string());
        }
        if self.model != planned.model {
            moved.push("model".to_string());
        }
        if self.revision != planned.revision {
            moved.push("revision".to_string());
        }
        moved
    }

    /// Whether what the ask is made of moved, which is what makes an answer
    /// made from the earlier reading a stale one.
    ///
    /// The revision alone is not enough and deliberately so: a batch filing the
    /// take of one line moves the document under every other line of the same
    /// batch, and an edit to one line must leave the rest of the batch's
    /// recordings current. A moved revision is still reported beside whatever
    /// else moved, so the distance between the two readings is not hidden.
    pub fn is_stale_against(&self, planned: &StoryVoiceInput) -> bool {
        self.moved_from(planned)
            .iter()
            .any(|field| field != "revision")
    }
}

/// The piece that holds a target, as a blocked or attached piece names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryTargetHolder {
    pub job_id: String,
    pub item_id: String,
}

/// What a piece is told when it asks for a target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TargetClaim {
    /// The target is this piece's own; it holds it until it ends.
    Held,
    /// Somebody else is asking for exactly the same thing: ride their answer.
    Attached(StoryTargetHolder),
    /// Somebody else is asking for something else: wait behind them.
    Blocked(StoryTargetHolder),
}

/// One held target, and the piece holding it.
struct Held {
    job_id: String,
    item_id: String,
    digest: String,
}

/// Every story target this process is holding, and the way to wait on one.
pub struct StoryTargetGuard {
    held: Mutex<HashMap<String, Held>>,
    wake: Notify,
}

impl StoryTargetGuard {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            held: Mutex::new(HashMap::new()),
            wake: Notify::new(),
        })
    }

    /// Asks for a target, by the identity of what would be sent for it.
    ///
    /// Asking again for a target this very piece already holds is holding it,
    /// so a piece driven twice — a batch picked up again by a process that came
    /// up after the one that started it — never blocks on itself.
    pub fn claim(&self, key: &str, job_id: &str, item_id: &str, digest: &str) -> TargetClaim {
        let mut held = self
            .held
            .lock()
            .expect("the story target guard is not held across a call");
        match held.get(key) {
            Some(entry) if entry.job_id == job_id && entry.item_id == item_id => TargetClaim::Held,
            Some(entry) if entry.digest == digest => TargetClaim::Attached(StoryTargetHolder {
                job_id: entry.job_id.clone(),
                item_id: entry.item_id.clone(),
            }),
            Some(entry) => TargetClaim::Blocked(StoryTargetHolder {
                job_id: entry.job_id.clone(),
                item_id: entry.item_id.clone(),
            }),
            None => {
                held.insert(
                    key.to_string(),
                    Held {
                        job_id: job_id.to_string(),
                        item_id: item_id.to_string(),
                        digest: digest.to_string(),
                    },
                );
                TargetClaim::Held
            }
        }
    }

    /// Gives a target back, when this piece is the one holding it.
    pub fn release(&self, key: &str, job_id: &str, item_id: &str) {
        let mut held = self
            .held
            .lock()
            .expect("the story target guard is not held across a call");
        if held
            .get(key)
            .is_some_and(|entry| entry.job_id == job_id && entry.item_id == item_id)
        {
            held.remove(key);
            drop(held);
            self.wake.notify_waiters();
        }
    }

    /// Gives back everything one batch holds, which is what a batch that ends
    /// without finishing its pieces — a cancel, a process that lost it — owes
    /// the targets it took.
    pub fn release_job(&self, job_id: &str) {
        let mut held = self
            .held
            .lock()
            .expect("the story target guard is not held across a call");
        let before = held.len();
        held.retain(|_, entry| entry.job_id != job_id);
        let released = before != held.len();
        drop(held);
        if released {
            self.wake.notify_waiters();
        }
    }

    /// Waits until the piece that holds a target is no longer holding it, and
    /// says whether that happened rather than the wait being cancelled.
    ///
    /// The interest is registered before the guard is read, so a piece that
    /// ends between the read and the wait still wakes this one — the same
    /// order the model gate keeps.
    pub async fn wait_released(
        &self,
        key: &str,
        holder: &StoryTargetHolder,
        cancel: &Cancel,
    ) -> bool {
        loop {
            if cancel.is_cancelled() {
                return false;
            }
            let notified = self.wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let held = self
                    .held
                    .lock()
                    .expect("the story target guard is not held across a call");
                let still_held = held.get(key).is_some_and(|entry| {
                    entry.job_id == holder.job_id && entry.item_id == holder.item_id
                });
                if !still_held {
                    return true;
                }
            }
            tokio::select! {
                _ = notified => {}
                _ = cancel.cancelled() => return false,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(text: &str) -> StoryVoiceInput {
        StoryVoiceInput {
            text: text.to_string(),
            tone: Some("平静".to_string()),
            voice: json!({"model": "", "voice": "alloy"}),
            reference_audio: vec!["asset-voice".to_string()],
            model: "speaker-1".to_string(),
            revision: 7,
        }
    }

    #[test]
    fn the_identity_is_stable_and_tells_two_asks_apart() {
        let planned = input("车已经停运了。");
        assert_eq!(planned.digest(), input("车已经停运了。").digest());
        assert_ne!(planned.digest(), input("车已经开了。").digest());

        let mut retuned = planned.clone();
        retuned.voice = json!({"model": "", "voice": "echo"});
        assert_ne!(planned.digest(), retuned.digest());

        let mut retimed = planned.clone();
        retimed.tone = None;
        assert_ne!(planned.digest(), retimed.digest());

        let mut rerecorded = planned.clone();
        rerecorded.reference_audio = Vec::new();
        assert_ne!(planned.digest(), rerecorded.digest());

        let mut remodelled = planned.clone();
        remodelled.model = "speaker-2".to_string();
        assert_ne!(planned.digest(), remodelled.digest());

        // A document that moved somewhere else is the same ask.
        let mut moved = planned.clone();
        moved.revision = 9;
        assert_eq!(planned.digest(), moved.digest());
    }

    #[test]
    fn a_moved_revision_alone_is_not_a_stale_line() {
        let planned = input("车已经停运了。");
        let mut later = planned.clone();
        later.revision = 11;
        assert_eq!(later.moved_from(&planned), vec!["revision".to_string()]);
        assert!(!later.is_stale_against(&planned));

        later.text = "车已经开了。".to_string();
        assert_eq!(
            later.moved_from(&planned),
            vec!["text".to_string(), "revision".to_string()]
        );
        assert!(later.is_stale_against(&planned));
    }

    #[test]
    fn the_same_ask_attaches_and_a_different_one_is_blocked() {
        let guard = StoryTargetGuard::new();
        let key = "story-1\u{1f}lineVoice:chapter:act:frame:line";
        assert_eq!(
            guard.claim(key, "job-1", "item-1", "digest-a"),
            TargetClaim::Held
        );
        assert_eq!(
            guard.claim(key, "job-2", "item-2", "digest-a"),
            TargetClaim::Attached(StoryTargetHolder {
                job_id: "job-1".to_string(),
                item_id: "item-1".to_string(),
            })
        );
        assert_eq!(
            guard.claim(key, "job-3", "item-3", "digest-b"),
            TargetClaim::Blocked(StoryTargetHolder {
                job_id: "job-1".to_string(),
                item_id: "item-1".to_string(),
            })
        );
        // The piece that holds it is never blocked by itself.
        assert_eq!(
            guard.claim(key, "job-1", "item-1", "digest-a"),
            TargetClaim::Held
        );
        // Another target is nobody's business.
        assert_eq!(
            guard.claim(
                "story-1\u{1f}lineVoice:chapter:act:frame:other",
                "job-3",
                "item-3",
                "digest-b"
            ),
            TargetClaim::Held
        );

        guard.release(key, "job-2", "item-2");
        assert_eq!(
            guard.claim(key, "job-3", "item-3", "digest-b"),
            TargetClaim::Blocked(StoryTargetHolder {
                job_id: "job-1".to_string(),
                item_id: "item-1".to_string(),
            }),
            "another piece's release must not hand the target over"
        );
        guard.release_job("job-1");
        assert_eq!(
            guard.claim(key, "job-3", "item-3", "digest-b"),
            TargetClaim::Held
        );
    }
}
