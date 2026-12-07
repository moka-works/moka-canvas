//! What a voice ask is made of, and what its answer may be filed as.
//!
//! A line read aloud is asked for twice over in one batch's life: once when
//! the piece is started, which is what the target guard compares asks by, and
//! once more when the answer is about to be filed into the story, which is what
//! tells a recording made from the words the story still holds from one made
//! from words it has since lost. Both readings come from the one planner the
//! room asks through, so the identity a piece is guarded by and the ask it was
//! really sent with can never be two different readings of the same line.
//!
//! Filing is the room's own `setStorySlot`: the take is appended to the line's
//! slot, which makes it the story's current take, and it carries the live
//! `read` — the words the board holds and the voice they were read in — so a
//! line edited later can be told from a recording that still says the old words.
//! A piece whose line has moved since it was planned is never filed: the
//! recording stays on the record and on the shelf as a candidate, and the story
//! keeps what it had.

use std::sync::Arc;

use serde_json::Value;

use crate::agent::tools::story_plan::line_voice_ask;
use crate::domain::story::{
    target_key, with_take, StoryDocument, StorySlotTarget, StoryTake, StoryVoiceRead,
};
use crate::domain::{now_iso, DocumentCommand};
use crate::project::store::FsProjectStore;
use crate::project::ProjectStore;

use super::guard::StoryVoiceInput;
use super::jobs::{StoryJobItem, StoryTarget};

/// How much of a line a take's note carries, which is a shelf label rather
/// than the words themselves.
const NOTE_CHARS: usize = 120;

/// The place in a story a voice piece is aimed at, in the words a slot is
/// written by.
///
/// Only the two sound kinds are guarded: they are the ones a batch of the same
/// act can ask for twice, and they are the ones whose answer is a take of a
/// place a reader listens to. Everything else keeps running exactly as it did.
pub(crate) fn slot_target(target: &StoryTarget) -> Option<StorySlotTarget> {
    match target {
        StoryTarget::LineVoice {
            chapter_id,
            act_id,
            keyframe_id,
            line_id,
        } => Some(StorySlotTarget::LineVoice {
            chapter_id: chapter_id.clone(),
            act_id: act_id.clone(),
            keyframe_id: keyframe_id.clone(),
            line_id: line_id.clone(),
        }),
        StoryTarget::Voice { chapter_id, act_id } => Some(StorySlotTarget::ActVoice {
            chapter_id: chapter_id.clone(),
            act_id: act_id.clone(),
        }),
        _ => None,
    }
}

/// The key one target is held by: the story it belongs to, and the one
/// spelling of the place's identity both languages share.
pub(crate) fn guard_key(story_id: &str, target: &StorySlotTarget) -> String {
    format!("{story_id}\u{1f}{}", target_key(target))
}

/// The story a record belongs to, as the document holds it.
fn story_of<'a>(moka: &'a crate::domain::MokaFile, story_id: &str) -> Option<&'a StoryDocument> {
    moka.stories
        .iter()
        .flatten()
        .find(|story| story.id == story_id)
}

/// What the piece is really asking, read against the story as it stands when
/// the batch starts.
///
/// The words and the recordings are the piece's own — they are what will be
/// sent — while the tone and the voice come from the document, because the
/// piece does not carry them apart from the parameters they were folded into.
pub(crate) fn planned_input(
    story: &StoryDocument,
    target: &StoryTarget,
    item: &StoryJobItem,
    model: &str,
    revision: i32,
) -> Option<StoryVoiceInput> {
    let (tone, voice) = match target {
        StoryTarget::LineVoice {
            chapter_id,
            act_id,
            keyframe_id,
            line_id,
        } => {
            let act = story
                .chapters
                .iter()
                .find(|chapter| chapter.id == *chapter_id)?
                .acts
                .iter()
                .find(|act| act.id == *act_id)?;
            let line = act
                .keyframes
                .iter()
                .find(|keyframe| keyframe.id == *keyframe_id)?
                .dialogue
                .iter()
                .find(|line| line.id.as_deref() == Some(line_id.as_str()))?;
            let ask = line_voice_ask(story, act, line);
            (ask.tone, ask.voice)
        }
        StoryTarget::Voice { .. } => (None, story.narrator.clone().unwrap_or_default()),
        _ => return None,
    };
    Some(StoryVoiceInput {
        text: item.prompt.trim().to_string(),
        tone,
        voice: serde_json::to_value(&voice).unwrap_or(Value::Null),
        reference_audio: item
            .inputs
            .iter()
            .map(|input| input.asset_id.clone())
            .collect(),
        model: model.to_string(),
        revision,
    })
}

/// What the same ask would be, read from the story as it stands now.
///
/// A line that has left its shot, or a story that has left the project, has no
/// reading at all — which is the whole of what an answer for it could be.
pub(crate) fn live_input(
    story: &StoryDocument,
    target: &StoryTarget,
    model: &str,
    revision: i32,
) -> Option<StoryVoiceInput> {
    let (text, tone, voice, reference_audio) = match target {
        StoryTarget::LineVoice {
            chapter_id,
            act_id,
            keyframe_id,
            line_id,
        } => {
            let act = story
                .chapters
                .iter()
                .find(|chapter| chapter.id == *chapter_id)?
                .acts
                .iter()
                .find(|act| act.id == *act_id)?;
            let line = act
                .keyframes
                .iter()
                .find(|keyframe| keyframe.id == *keyframe_id)?
                .dialogue
                .iter()
                .find(|line| line.id.as_deref() == Some(line_id.as_str()))?;
            let ask = line_voice_ask(story, act, line);
            let reference = ask
                .voice
                .reference_asset_id
                .clone()
                .map(|asset_id| vec![asset_id])
                .unwrap_or_default();
            (ask.text.trim().to_string(), ask.tone, ask.voice, reference)
        }
        StoryTarget::Voice { chapter_id, act_id } => {
            let act = story
                .chapters
                .iter()
                .find(|chapter| chapter.id == *chapter_id)?
                .acts
                .iter()
                .find(|act| act.id == *act_id)?;
            let words = act
                .keyframes
                .iter()
                .flat_map(|keyframe| keyframe.dialogue.iter())
                .map(|line| line.text.trim())
                .filter(|line| !line.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            let voice = story.narrator.clone().unwrap_or_default();
            let reference = voice
                .reference_asset_id
                .clone()
                .map(|asset_id| vec![asset_id])
                .unwrap_or_default();
            (words, None, voice, reference)
        }
        _ => return None,
    };
    Some(StoryVoiceInput {
        text,
        tone,
        voice: serde_json::to_value(&voice).unwrap_or(Value::Null),
        reference_audio,
        model: model.to_string(),
        revision,
    })
}

/// What a submit-time check decided about one answer.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Submission {
    /// Whether the line moved under the answer, which keeps it out of the
    /// story's takes.
    pub stale: bool,
    /// Which of the compared fields moved, in a fixed order.
    pub stale_fields: Vec<String>,
    /// Whether the recording is now the story's current take.
    pub applied: bool,
    /// Why it could not be filed, when it could not. A paid answer is never
    /// lost to a failed write: the recording stays on the record and on the
    /// shelf, and the reason is kept beside it.
    pub apply_error: Option<String>,
}

impl Submission {
    fn refused(reason: impl Into<String>) -> Self {
        Self {
            stale: false,
            stale_fields: Vec::new(),
            applied: false,
            apply_error: Some(reason.into()),
        }
    }
}

/// Checks one answered piece against the story as it stands, and files it when
/// the line still says what it was asked with.
///
/// One read of the document serves both: the answer is compared with the
/// reading taken when the piece started, and the write that follows carries
/// that same revision, so a document that moved between the two is refused
/// rather than written over.
pub(crate) async fn submit_line_voice(
    store: &Arc<FsProjectStore>,
    story_id: &str,
    job_id: &str,
    model: &str,
    item: &StoryJobItem,
    planned: &StoryVoiceInput,
) -> Submission {
    let opened = match store.current().await {
        Ok(Some(opened)) => opened,
        Ok(None) => return Submission::refused("No project is open"),
        Err(error) => return Submission::refused(error.to_string()),
    };
    let revision = opened.moka.metadata.revision;
    let Some(target) = slot_target(&item.target) else {
        return Submission::refused("The piece is not aimed at a voice slot");
    };
    let Some(story) = story_of(&opened.moka, story_id) else {
        return Submission::gone(revision, planned);
    };
    let Some(live) = live_input(story, &item.target, model, revision) else {
        return Submission::gone(revision, planned);
    };
    let moved = live.moved_from(planned);
    if live.is_stale_against(planned) {
        return Submission {
            stale: true,
            stale_fields: moved,
            applied: false,
            apply_error: None,
        };
    }

    let slot = match story.strict_slot(&target) {
        Ok(slot) => slot,
        Err(error) => return Submission::refused(error.to_string()),
    };
    let take = StoryTake {
        asset_ids: item.asset_ids.clone(),
        job_id: Some(job_id.to_string()),
        item_id: Some(item.id.clone()),
        note: take_note(&live.text),
        in_ms: None,
        out_ms: None,
        created_at: now_iso(),
    };
    let next = with_take(slot.clone(), take);
    if next == slot {
        // The place already keeps this recording — a piece that attached to
        // the answer of the one before it, or an answer read in twice.
        return Submission {
            stale: false,
            stale_fields: Vec::new(),
            applied: true,
            apply_error: None,
        };
    }
    let voice = item
        .params
        .get("voice")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let command = DocumentCommand::SetStorySlot {
        story_id: story_id.to_string(),
        target,
        slot: next,
        read: Some(StoryVoiceRead {
            text: live.text,
            voice,
        }),
    };
    match store.apply_commands(revision, vec![command]).await {
        Ok(_) => Submission {
            stale: false,
            stale_fields: Vec::new(),
            applied: true,
            apply_error: None,
        },
        Err(error) => Submission::refused(error.to_string()),
    }
}

impl Submission {
    /// A line that has left the board: nothing it was read from is there to
    /// compare with, and the recording is kept as a candidate.
    fn gone(revision: i32, planned: &StoryVoiceInput) -> Self {
        let mut stale_fields = vec![
            "text".to_string(),
            "tone".to_string(),
            "voice".to_string(),
            "referenceAudio".to_string(),
        ];
        if revision != planned.revision {
            stale_fields.push("revision".to_string());
        }
        Self {
            stale: true,
            stale_fields,
            applied: false,
            apply_error: None,
        }
    }
}

/// The words a take is filed under, as much of them as a shelf label holds.
fn take_note(text: &str) -> Option<String> {
    let line = text.lines().next().unwrap_or_default().trim();
    if line.is_empty() {
        return None;
    }
    Some(line.chars().take(NOTE_CHARS).collect())
}
