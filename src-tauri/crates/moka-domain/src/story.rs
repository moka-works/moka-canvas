//! The story room: what a telling is made of, the guardrails it is kept
//! within, and the commands that settle one step of it.
//!
//! The rules live here rather than in `commands.rs` for the reason the cutting
//! room's do: the document validator reads the same functions the commands do,
//! so what a command writes and what a check accepts cannot drift apart.

use serde::{Deserialize, Deserializer, Serialize};
use std::collections::{BTreeMap, BTreeSet};

use super::commands::CommandError;
use super::{
    AssetId, ClipId, DocumentCommand, IsoTimestamp, MokaFile, StoryLinkMode, StoryNodeLink,
    TimelineId, ValidationIssue,
};

pub const STORY_SCHEMA_VERSION: i32 = 1;
pub const MAX_STORIES_PER_PROJECT: usize = 1_000;
pub const STORY_NAME_MAX: usize = 60;
pub const STORY_IDEA_MAX: usize = 20_000;
pub const MAX_CHAPTERS_PER_STORY: usize = 5_000;
pub const MAX_ELEMENTS_PER_STORY: usize = 500;
pub const MAX_TAKES_PER_SLOT: usize = 12;
/// How many pictures one place's ask may draw at once.
pub const MAX_IMAGES_PER_ASK: usize = 3;
pub const MAX_ACTS_PER_CHAPTER: usize = 300;
pub const MAX_KEYFRAMES_PER_ACT: usize = 12;
/// How many hand-written clip prompts one telling may keep, and how long the
/// name of the ask each belongs to may be.
pub const MAX_VIDEO_PROMPT_OVERRIDES: usize = 4_096;
pub const MAX_VIDEO_PROMPT_KEY_LENGTH: usize = 200;
/// How many of a frame's mentioned reference pictures its ask carries when the
/// story says nothing, and the most it may be set to carry.
pub const REFERENCE_IMAGES_DEFAULT: u32 = 3;
pub const REFERENCE_IMAGES_MAX: u32 = 9;
pub const MAX_DIALOGUE_LINES_PER_KEYFRAME: usize = 12;
pub const MAX_DIALOGUE_LINE_LENGTH: usize = 500;
pub const MAX_ACT_PLAN_CHARS: usize = 2_000;
/// What a voice named in a story may be called, and what it may say of itself.
pub const VOICE_MODEL_MAX: usize = 120;
/// The longest model reference an element may name for its own drawings.
pub const MODEL_REFERENCE_MAX: usize = 120;
pub const VOICE_NAME_MAX: usize = 120;
pub const VOICE_INSTRUCTIONS_MAX: usize = 500;
/// The pace and pitch a character may claim, the bounds the preferences hold to.
pub const VOICE_RATE_MIN: f64 = 0.5;
pub const VOICE_RATE_MAX: f64 = 2.0;
pub const VOICE_PITCH_MIN: f64 = 0.5;
pub const VOICE_PITCH_MAX: f64 = 2.0;
pub const MIN_KEYFRAME_MS: i64 = 400;
pub const MAX_KEYFRAME_MS: i64 = 60_000;
pub const MIN_TOTAL_DURATION_MS: i64 = 30_000;
pub const MAX_TOTAL_DURATION_MS: i64 = 8 * 60 * 60 * 1000;
pub const DEFAULT_CHAPTER_MS: i64 = 60_000;
pub const MIN_CHAPTER_MS: i64 = 30_000;
pub const MAX_CHAPTER_MS: i64 = 60 * 60 * 1000;

fn default_chapter_ms() -> i64 {
    DEFAULT_CHAPTER_MS
}

// -----------------------------------------------------------------------------
// The words a story's enums are written in
// -----------------------------------------------------------------------------

/// An enum a document may name in a word this build does not know.
///
/// A board is words a model wrote and a reader edited, and a word this build
/// has no meaning for is not a reason to refuse the whole project: the field
/// is read as the plainest thing it could be, which is what the TypeScript
/// codec does with the same document. The two languages have to agree about
/// what they will read, so the leniency is spelled on both sides.
pub trait WordEnum: Sized {
    fn from_word(word: &str) -> Option<Self>;
    /// What this is called when the word is one this build does not know.
    fn plainest() -> Self;
}

/// Reads a word from any `WordEnum`, falling back rather than refusing.
pub fn word<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: WordEnum + Deserialize<'de>,
{
    let word = String::deserialize(deserializer)?;
    Ok(T::from_word(&word).unwrap_or_else(T::plainest))
}

macro_rules! word_enum {
    ($name:ident, $plainest:ident, { $($word:literal => $variant:ident),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $word)] $variant,)+
        }

        impl $name {
            pub fn as_str(&self) -> &'static str {
                match self {
                    $(Self::$variant => $word,)+
                }
            }
        }

        impl WordEnum for $name {
            fn from_word(word: &str) -> Option<Self> {
                match word {
                    $($word => Some(Self::$variant),)+
                    _ => None,
                }
            }

            fn plainest() -> Self {
                Self::$plainest
            }
        }
    };
}

word_enum!(StoryAspect, Widescreen, {
    "16:9" => Widescreen,
    "9:16" => Vertical,
    "1:1" => Square,
    "4:3" => Classic,
    "21:9" => Cinema,
});

word_enum!(StoryElementKind, Prop, {
    "character" => Character,
    "scene" => Scene,
    "prop" => Prop,
});

word_enum!(StoryShotSize, Medium, {
    "extremeClose" => ExtremeClose,
    "close" => Close,
    "mediumClose" => MediumClose,
    "medium" => Medium,
    "mediumFull" => MediumFull,
    "full" => Full,
    "wide" => Wide,
    "extremeWide" => ExtremeWide,
});

word_enum!(StoryCameraMove, Static, {
    "static" => Static,
    "handheld" => Handheld,
    "pushIn" => PushIn,
    "pullOut" => PullOut,
    "panLeft" => PanLeft,
    "panRight" => PanRight,
    "tiltUp" => TiltUp,
    "tiltDown" => TiltDown,
    "trackLeft" => TrackLeft,
    "trackRight" => TrackRight,
    "arc" => Arc,
    "craneUp" => CraneUp,
    "zoomIn" => ZoomIn,
    "zoomOut" => ZoomOut,
});

word_enum!(StoryCameraAngle, EyeLevel, {
    "eyeLevel" => EyeLevel,
    "high" => High,
    "low" => Low,
    "overhead" => Overhead,
    "dutch" => Dutch,
    "overTheShoulder" => OverTheShoulder,
    "pointOfView" => PointOfView,
});

word_enum!(StoryShotGranularity, Act, {
    "act" => Act,
    "keyframe" => Keyframe,
});

word_enum!(StoryFilmRole, Reference, {
    "reference" => Reference,
    "firstFrame" => FirstFrame,
    "firstLastFrame" => FirstLastFrame,
});

/// A frame nothing has been said about is a reference, the way a frame with no
/// words is a medium shot: the plain word is what the absence meant anyway.
fn plain_film_role() -> StoryFilmRole {
    StoryFilmRole::Reference
}

fn is_plain_film_role(role: &StoryFilmRole) -> bool {
    *role == StoryFilmRole::Reference
}

fn is_false(value: &bool) -> bool {
    !*value
}

// -----------------------------------------------------------------------------
// What a telling is made of
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryBrief {
    pub idea: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_asset_id: Option<AssetId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_split: Option<bool>,
    pub total_duration_ms: i64,
    /// How long one episode is meant to run, which is how a total is cut into
    /// episodes before anyone counts them. Absent in documents written before
    /// the reader could say, which read as the minute it used to be.
    #[serde(default = "default_chapter_ms")]
    pub chapter_ms: i64,
    #[serde(deserialize_with = "word")]
    pub aspect: StoryAspect,
    pub genre: String,
    pub style: String,
}

/// The fields a caller may move on a brief, for `updateStoryBrief`.
///
/// The three fields that may be absent are double-layered the way an act's
/// scene is: left off leaves the field where it was, and a null takes it away,
/// since the undo of adding a manuscript has to be able to say so.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryBriefPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idea: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub source_asset_id: Option<Option<AssetId>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub source_name: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub source_split: Option<Option<bool>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect: Option<StoryAspect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
}

/// One filmed piece filed into a place. An act too long for one film is made
/// of several, so a take carries a list of files — written and read as
/// `assetIds`, the list the room, the wire and the file all speak. A document
/// from when a take was a single file carries a lone `assetId`, and is read as
/// the one-file list it means.
#[derive(Debug, Clone, PartialEq)]
pub struct StoryTake {
    pub asset_ids: Vec<AssetId>,
    pub job_id: Option<String>,
    pub item_id: Option<String>,
    pub note: Option<String>,
    /// The part of the take the room plays and the cut keeps, in milliseconds
    /// from the take's own start: the whole take when both are absent. An act
    /// filmed in pieces is one take, so the offsets run across the pieces in
    /// play order rather than each file's own clock.
    pub in_ms: Option<i64>,
    pub out_ms: Option<i64>,
    pub created_at: IsoTimestamp,
}

impl Serialize for StoryTake {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("assetIds", &self.asset_ids)?;
        if let Some(job_id) = &self.job_id {
            map.serialize_entry("jobId", job_id)?;
        }
        if let Some(item_id) = &self.item_id {
            map.serialize_entry("itemId", item_id)?;
        }
        if let Some(note) = &self.note {
            map.serialize_entry("note", note)?;
        }
        if let Some(in_ms) = self.in_ms {
            map.serialize_entry("inMs", &in_ms)?;
        }
        if let Some(out_ms) = self.out_ms {
            map.serialize_entry("outMs", &out_ms)?;
        }
        map.serialize_entry("createdAt", &self.created_at)?;
        map.end()
    }
}

impl<'de> Deserialize<'de> for StoryTake {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            #[serde(default)]
            asset_id: Option<AssetId>,
            #[serde(default)]
            asset_ids: Option<Vec<AssetId>>,
            #[serde(default)]
            job_id: Option<String>,
            #[serde(default)]
            item_id: Option<String>,
            #[serde(default)]
            note: Option<String>,
            #[serde(default)]
            in_ms: Option<i64>,
            #[serde(default)]
            out_ms: Option<i64>,
            created_at: IsoTimestamp,
        }
        let wire = Wire::deserialize(deserializer)?;
        let asset_ids = match (wire.asset_id, wire.asset_ids) {
            (_, Some(asset_ids)) if !asset_ids.is_empty() => asset_ids,
            (Some(asset_id), None) => vec![asset_id],
            (_, Some(_)) => {
                return Err(serde::de::Error::invalid_value(
                    serde::de::Unexpected::Seq,
                    &"a take with at least one file",
                ));
            }
            (None, None) => return Err(serde::de::Error::missing_field("assetIds")),
        };
        Ok(StoryTake {
            asset_ids,
            job_id: wire.job_id,
            item_id: wire.item_id,
            note: wire.note,
            in_ms: wire.in_ms,
            out_ms: wire.out_ms,
            created_at: wire.created_at,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorySlot {
    pub takes: Vec<StoryTake>,
    /// Drawings made together as one ask, waiting for the reader to say which
    /// of them the place keeps. A place holding them has not chosen yet: its
    /// takes are untouched until one of these is confirmed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<StoryPending>,
}

/// One ask's drawings, before the reader has chosen between them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryPending {
    /// The batch that drew them, so an answer read again is not shown twice.
    pub job_id: String,
    /// How many were asked for; the set is whole when this many are here.
    pub count: usize,
    pub takes: Vec<StoryTake>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryDialogueLine {
    /// The line's own name, which is what a take of it read aloud is filed
    /// under. Written before lines had names, so a document may leave it off:
    /// the client gives such a line one as it reads, and the field is written
    /// only once there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub character_id: Option<String>,
    pub speaker: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone: Option<String>,
}

/// One line of dialogue read aloud, and what it says.
///
/// Kept per line rather than per act because every character speaks in their
/// own voice: the words as they were read — which is how a line edited since
/// is told from one that has not been — and the tone it was read in, so the
/// card can say whose voice it is without reading the voice chain again.
/// What a line of dialogue was read as, for the card that shows it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryVoiceRead {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub voice: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryVoiceTake {
    #[serde(default)]
    pub line_id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub voice: String,
    pub slot: StorySlot,
}

/// The voice a character or a narrator speaks in: which model reads it, in
/// which tone, and how. Every field left empty falls through to the next layer
/// of the chain the client resolves — the story's narrator, the machine's own
/// speech pick, and then the deployment's default.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryVoiceProfile {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub voice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pitch: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    /// A recording this voice is copied from, when it is heard rather than
    /// named. A voice has two ways of being said — a name the provider knows
    /// and a piece of sound to imitate — and this is the second.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference_asset_id: Option<AssetId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryKeyframe {
    pub id: String,
    pub title: String,
    #[serde(deserialize_with = "word")]
    pub shot_size: StoryShotSize,
    #[serde(deserialize_with = "word")]
    pub camera_move: StoryCameraMove,
    #[serde(deserialize_with = "word")]
    pub angle: StoryCameraAngle,
    /// How the frame is used when the act is shot: the head of a video of its
    /// own, the pair of a first-and-last video together with the frame after
    /// it, or one of the references a video is drawn from. Left off when plain,
    /// which is what a board that has never heard of roles means.
    #[serde(
        default = "plain_film_role",
        skip_serializing_if = "is_plain_film_role",
        deserialize_with = "word"
    )]
    pub film_role: StoryFilmRole,
    pub content: String,
    /// What moves during the shot: the action, the change of expression, what
    /// enters or leaves the frame. The frame's picture is drawn from `content`
    /// alone; this is the clip's own material. Absent on a board written before
    /// the two were told apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<String>,
    pub dialogue: Vec<StoryDialogueLine>,
    pub duration_ms: i64,
    pub art: StorySlot,
    /// Whether the reader has said this shot needs no picture at all.
    ///
    /// A shot without a picture is otherwise work not done yet; this closes
    /// that gap without a file behind it. Left off when false, which is what
    /// a board written before the reader could say means.
    #[serde(default, skip_serializing_if = "is_false")]
    pub art_not_needed: bool,
    pub video: StorySlot,
    /// The lines of this shot read aloud, each in its own speaker's voice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voices: Option<Vec<StoryVoiceTake>>,
    /// Which form of each mentioned element this shot is drawn with, by
    /// element id. Absent for an element means its default form.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub variant_choices: BTreeMap<String, String>,
    /// The picture model this frame is drawn by, where the reader named one of
    /// its own rather than leaving the step's model to draw it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_model: Option<String>,
    /// The pictures this shot is drawn from, in the order they are kept.
    ///
    /// The field reads the older `extraReferences` too, where the pictures a
    /// reader added were kept apart from the cast the board recognized.
    ///
    /// Absent is a shot that has never kept a list of its own and is drawn
    /// with the act's cast; an empty list is a shot the reader emptied, which
    /// is drawn with no pictures at all, so the two are told apart.
    #[serde(
        default,
        alias = "extraReferences",
        skip_serializing_if = "Option::is_none"
    )]
    pub references: Option<Vec<StoryKeyframeReference>>,
}

/// One picture a shot may be drawn from, and the name its words use for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryKeyframeReference {
    /// The file that travels, where the reference is a file on the shelf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<String>,
    /// The element whose current drawing travels, where it is not a file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_id: Option<String>,
    /// The element's form; absent falls back to the shot's chosen form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    /// The name the shot's words use for it.
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryActSound {
    pub music: String,
    pub sfx: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ambience: Option<String>,
}

/// A bridge between two acts: the words of the move and how long it runs.
///
/// It holds no shots of its own — the pictures it is filmed between are the
/// last frame of the clip before it and the first frame of the clip after,
/// taken out of those clips when the move is made — so a transition is an act
/// of a special shape rather than a second kind of board.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryTransition {
    pub prompt: String,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryAct {
    pub id: String,
    pub title: String,
    pub summary: String,
    /// What this act is for before its shots are written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// Whether this act opens on the last frame of the act before it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub continue_from_previous: bool,
    pub character_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene_id: Option<String>,
    pub prop_ids: Vec<String>,
    pub sound: StoryActSound,
    pub keyframes: Vec<StoryKeyframe>,
    pub video: StorySlot,
    /// What makes this act a bridge between its neighbours rather than a
    /// stretch of the story: absent on an ordinary act.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<StoryTransition>,
    /// How this act's clip is made, where it parts from the telling's own
    /// habit; absent means the act is filmed the way the story says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shot_granularity: Option<StoryShotGranularity>,
    /// The lines read aloud, and the music under them. Absent rather than
    /// empty on a telling that was never voiced: the two say different things,
    /// and only one of them is a reader who has not asked yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<StorySlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub music: Option<StorySlot>,
    /// The video model this act is filmed by, where the reader named one of
    /// its own rather than leaving the step's model to film it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_model: Option<String>,
    /// Whether this act's clips travel with its speakers' recordings; absent
    /// means they do wherever the model reads one, and false turns them off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_references: Option<bool>,
}

/// The outline of a chapter as it stood when its board was written.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryOutlineSnapshot {
    pub title: String,
    pub synopsis: String,
}

fn first_outline_revision() -> u32 {
    1
}

fn is_first_outline_revision(revision: &u32) -> bool {
    *revision == 1
}

fn is_unlocked(locked: &bool) -> bool {
    !*locked
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryChapter {
    pub id: String,
    pub title: String,
    /// The chapter's words: the text cut for it from a manuscript, or the
    /// synopsis a chapter written from the premise was given.
    pub synopsis: String,
    pub target_duration_ms: i64,
    pub acts: Vec<StoryAct>,
    /// The outline revision the reader last confirmed. Absent on a telling
    /// written before versions existed, and reads as the first.
    #[serde(
        default = "first_outline_revision",
        skip_serializing_if = "is_first_outline_revision"
    )]
    pub revision: u32,
    /// The revision the current board was written from; absent means the
    /// board is in step with the outline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_revision: Option<u32>,
    /// The title and words the board was written from, kept only while the
    /// outline is ahead of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_outline: Option<StoryOutlineSnapshot>,
    /// Whether the outline is locked against typing.
    #[serde(default, skip_serializing_if = "is_unlocked")]
    pub outline_locked: bool,
}

/// A chapter with the words an answer writes, as the revision they make.
///
/// The same rule the client keeps: only new words make a revision, a chapter
/// with no board keeps its two revisions together, and a boarded chapter keeps
/// the outline its board was written from as the second version.
pub fn revise_chapter(held: &StoryChapter, incoming: &StoryChapter) -> StoryChapter {
    let mut chapter = StoryChapter {
        acts: held.acts.clone(),
        ..incoming.clone()
    };
    if held.title == incoming.title && held.synopsis == incoming.synopsis {
        return chapter;
    }
    let revision = held.revision.max(1) + 1;
    chapter.revision = revision;
    if held.acts.is_empty() {
        chapter.board_revision = Some(revision);
        chapter.board_outline = None;
    } else {
        chapter.board_revision = Some(held.board_revision.unwrap_or(held.revision).max(1));
        chapter.board_outline = held.board_outline.clone().or_else(|| {
            Some(StoryOutlineSnapshot {
                title: held.title.clone(),
                synopsis: held.synopsis.clone(),
            })
        });
    }
    chapter
}

/// A picture an element's main drawing is made from: another element's form,
/// or a file on the shelf.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StoryPictureReference {
    #[serde(rename_all = "camelCase")]
    Element {
        element_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        variant_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Asset { asset_id: AssetId },
}

/// A reference left as one picture by an older document, or kept as a list.
#[derive(Deserialize)]
#[serde(untagged)]
enum NamedReferences {
    One(StoryPictureReference),
    Many(Vec<StoryPictureReference>),
}

fn named_references(value: NamedReferences) -> Vec<StoryPictureReference> {
    match value {
        NamedReferences::One(one) => vec![one],
        NamedReferences::Many(many) => many,
    }
}

/// Reads the pictures an element or a form is drawn from.
///
/// Documents written before an element could name more than one kept a single
/// picture under `reference`; the alias on the field lets that one through, and
/// this reads it as a list of one.
fn deserialize_picture_references<'de, D>(
    deserializer: D,
) -> Result<Option<Vec<StoryPictureReference>>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<NamedReferences>::deserialize(deserializer)?;
    Ok(value.map(named_references))
}

/// The patch form of the same field, which must tell "left off" from "null".
fn deserialize_double_option_picture_references<'de, D>(
    deserializer: D,
) -> Result<Option<Option<Vec<StoryPictureReference>>>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<NamedReferences>::deserialize(deserializer)?;
    Ok(Some(value.map(named_references)))
}

/// One form an element takes: the same character at another age, the same
/// place at another hour.
///
/// A form is an element of its own in what a drawing is made from — its words,
/// its pictures, its model — but belongs to the card it was made under, and
/// shares that card's name, chapters and voice. The element's own fields are
/// its default form; a form here is one of the others.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryElementVariant {
    pub id: String,
    pub name: String,
    pub description: String,
    pub main: StorySlot,
    /// The four views, which only a character's form is drawn with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turnaround: Option<StorySlot>,
    /// The picture model this form is drawn by, where it names its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_model: Option<String>,
    /// The frame this form is drawn in, for a prop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ratio: Option<StoryAspect>,
    /// The pictures this form's main drawing is made from, in order.
    #[serde(
        default,
        alias = "reference",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_picture_references"
    )]
    pub references: Option<Vec<StoryPictureReference>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryElement {
    pub id: String,
    #[serde(deserialize_with = "word")]
    pub kind: StoryElementKind,
    pub name: String,
    pub description: String,
    pub chapter_ids: Vec<String>,
    pub main: StorySlot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turnaround: Option<StorySlot>,
    /// The other forms this element takes, in the order the card offers them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variants: Option<Vec<StoryElementVariant>>,
    /// The pictures the default form's main drawing is made from, in order.
    #[serde(
        default,
        alias = "reference",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_picture_references"
    )]
    pub references: Option<Vec<StoryPictureReference>>,
    /// The voice this character speaks in, when the reader has given it one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<StoryVoiceProfile>,
    /// The picture model this element is drawn by, where the reader has named
    /// one of its own rather than leaving the room's model to draw it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_model: Option<String>,
    /// The frame a prop is drawn in, where the reader has chosen one of its
    /// own. A character is upright and a place is as wide as the telling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ratio: Option<StoryAspect>,
}

/// One clip this story's assembly laid down.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryEditClip {
    pub act_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keyframe_id: Option<String>,
    pub clip_id: ClipId,
}

/// One episode's cut: the timeline it owns and what its assembly put there.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryChapterCut {
    pub chapter_id: String,
    pub timeline_id: TimelineId,
    pub clip_by_act: Vec<StoryEditClip>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assembled_digest: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryEdit {
    /// The whole telling's timeline, before cuts were kept by episode. Only
    /// read for a one-episode story that has no `chapter_cuts` yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline_id: Option<TimelineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clip_by_act: Option<Vec<StoryEditClip>>,
    /// What the old whole-telling timeline was laid down from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assembled_digest: Option<String>,
    /// One cut per episode, in the order the episodes were assembled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_cuts: Option<Vec<StoryChapterCut>>,
}

impl StoryDocument {
    /// The cut one episode owns, if it has been assembled.
    ///
    /// A one-episode telling written before cuts were kept by episode holds a
    /// whole-telling timeline instead, which is that episode's cut.
    pub fn chapter_cut(&self, chapter_id: &str) -> Option<StoryChapterCut> {
        if let Some(found) = self
            .edit
            .chapter_cuts
            .iter()
            .flatten()
            .find(|cut| cut.chapter_id == chapter_id)
        {
            return Some(found.clone());
        }
        let legacy = self
            .edit
            .chapter_cuts
            .as_ref()
            .is_none_or(|cuts| cuts.is_empty());
        if legacy && self.chapters.len() == 1 {
            let timeline_id = self.edit.timeline_id.clone()?;
            return Some(StoryChapterCut {
                chapter_id: chapter_id.to_string(),
                timeline_id,
                clip_by_act: self.edit.clip_by_act.clone().unwrap_or_default(),
                assembled_digest: self.edit.assembled_digest.clone(),
            });
        }
        None
    }

    /// Every episode of the telling that has a cut, in episode order.
    pub fn chapter_cuts(&self) -> Vec<StoryChapterCut> {
        self.chapters
            .iter()
            .filter_map(|chapter| self.chapter_cut(&chapter.id))
            .collect()
    }
}

/// One clip prompt a reader wrote by hand, and the automatic prompt it
/// replaced, read short so the room can tell when the board has moved on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryPromptOverride {
    pub prompt: String,
    /// The short reading of the automatic prompt when the words were written.
    pub auto: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryDocument {
    pub id: String,
    pub name: String,
    pub schema_version: i32,
    pub brief: StoryBrief,
    /// The overview standing before episode one: a synopsis of the whole, the
    /// main figures, anything worth knowing before the first episode. It is
    /// not an episode — nothing is cut from it and it has no board — and it is
    /// handed to the model as context when the cast is found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview: Option<String>,
    pub chapters: Vec<StoryChapter>,
    pub elements: Vec<StoryElement>,
    #[serde(deserialize_with = "word")]
    pub shot_granularity: StoryShotGranularity,
    /// How many of a frame's mentioned reference pictures its ask may carry;
    /// a document written before the limit existed carries the default.
    #[serde(default = "default_max_reference_images")]
    pub max_reference_images: u32,
    /// Which steps of the telling the reader has settled, in telling order.
    /// The one thing a step's own press writes; everything else about a step's
    /// completeness is read off the content itself.
    #[serde(default)]
    pub confirmed_steps: Vec<StoryStep>,
    #[serde(default)]
    pub edit: StoryEdit,
    /// The voice lines that belong to no character are read in, and the one
    /// every character without a voice of its own falls back to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub narrator: Option<StoryVoiceProfile>,
    /// Clip prompts the reader wrote by hand, keyed by the ask they replace.
    /// Absent means every clip is asked for in the board's own words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_prompt_overrides: Option<BTreeMap<String, StoryPromptOverride>>,
    /// Picture prompts the reader wrote by hand, keyed by the ask they replace.
    /// Absent means every picture is asked for in the board's own words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_prompt_overrides: Option<BTreeMap<String, StoryPromptOverride>>,
    pub created_at: IsoTimestamp,
    pub updated_at: IsoTimestamp,
}

/// The five steps of a telling, in the order they are told.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StoryStep {
    Idea,
    Outline,
    Elements,
    Storyboard,
    Edit,
}

fn default_max_reference_images() -> u32 {
    REFERENCE_IMAGES_DEFAULT
}

/// A place in a story that holds a slot, as a command and a job name it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StorySlotTarget {
    #[serde(rename_all = "camelCase")]
    Element {
        element_id: String,
        view: StoryElementView,
        /// The form a picture belongs to; absent means the default form.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        variant_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Keyframe {
        chapter_id: String,
        act_id: String,
        keyframe_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ActVideo { chapter_id: String, act_id: String },
    #[serde(rename_all = "camelCase")]
    KeyframeVideo {
        chapter_id: String,
        act_id: String,
        keyframe_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ActVoice { chapter_id: String, act_id: String },
    #[serde(rename_all = "camelCase")]
    LineVoice {
        chapter_id: String,
        act_id: String,
        keyframe_id: String,
        line_id: String,
    },
    #[serde(rename_all = "camelCase")]
    ActMusic { chapter_id: String, act_id: String },
}

/// The one spelling of a story slot's identity, shared with TypeScript's
/// `targetKey`. Links derive their identity from the structured target rather
/// than persisting a second row id that could disagree with it.
pub fn target_key(target: &StorySlotTarget) -> String {
    match target {
        StorySlotTarget::Element {
            element_id,
            view,
            variant_id,
        } => {
            let view = match view {
                StoryElementView::Main => "main",
                StoryElementView::Turnaround => "turnaround",
            };
            let variant = variant_id
                .as_deref()
                .map(|id| format!(":{id}"))
                .unwrap_or_default();
            format!("element:{view}:{element_id}{variant}")
        }
        StorySlotTarget::Keyframe {
            chapter_id,
            act_id,
            keyframe_id,
        } => format!("keyframe:{chapter_id}:{act_id}:{keyframe_id}"),
        StorySlotTarget::ActVideo { chapter_id, act_id } => {
            format!("actVideo:{chapter_id}:{act_id}")
        }
        StorySlotTarget::KeyframeVideo {
            chapter_id,
            act_id,
            keyframe_id,
        } => format!("keyframeVideo:{chapter_id}:{act_id}:{keyframe_id}"),
        StorySlotTarget::ActVoice { chapter_id, act_id } => {
            format!("actVoice:{chapter_id}:{act_id}")
        }
        StorySlotTarget::LineVoice {
            chapter_id,
            act_id,
            keyframe_id,
            line_id,
        } => format!("lineVoice:{chapter_id}:{act_id}:{keyframe_id}:{line_id}"),
        StorySlotTarget::ActMusic { chapter_id, act_id } => {
            format!("actMusic:{chapter_id}:{act_id}")
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StoryElementView {
    Main,
    Turnaround,
}

/// The fields a caller may move on an element, for `updateStoryElement`.
///
/// `voice` is double-layered the way an act's `scene_id` is: left off leaves
/// the voice where it was, and a null takes it away, since a character with no
/// voice named and a character whose voice was cleared are the same character.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryElementPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<StoryElementKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_ids: Option<Vec<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub voice: Option<Option<StoryVoiceProfile>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub image_model: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub ratio: Option<Option<StoryAspect>>,
    /// The element's forms, whole; an empty list takes every one of them away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variants: Option<Vec<StoryElementVariant>>,
    /// The default form's picture references; a null takes them all away.
    #[serde(
        default,
        alias = "reference",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option_picture_references"
    )]
    pub references: Option<Option<Vec<StoryPictureReference>>>,
}

/// The fields a caller may move on an act, for `updateStoryAct`.
///
/// `scene_id` is double-layered the way a clip's grade is: left off leaves the
/// scene where it was, and a null takes it away, since a story with no scene
/// named and a story whose scene was cleared are the same story.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryActPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub plan: Option<Option<String>>,
    /// Whether the act opens on the previous act's last frame; false clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_from_previous: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub character_ids: Option<Vec<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub scene_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prop_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<StoryActSound>,
    /// The video model drawn of this act; a null hands it back to the step's
    /// own.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub video_model: Option<Option<String>>,
    /// Whether this act's clips carry its speakers' recordings; false turns
    /// them off, and a null puts the act back to the default.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub voice_references: Option<Option<bool>>,
    /// How this act's clip is made, where it parts from the telling's habit; a
    /// null hands it back to the telling's own.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub shot_granularity: Option<Option<StoryShotGranularity>>,
    /// The bridge this act is, where it is one; a null makes it an ordinary act.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub transition: Option<Option<StoryTransition>>,
}

/// The fields a caller may move on a shot, for `updateStoryKeyframe`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryKeyframePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shot_size: Option<StoryShotSize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub camera_move: Option<StoryCameraMove>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub angle: Option<StoryCameraAngle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub film_role: Option<StoryFilmRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// What moves during the shot; an empty string leaves the frame still.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialogue: Option<Vec<StoryDialogueLine>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    /// Whether this shot says it needs no picture; false asks for one again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub art_not_needed: Option<bool>,
    /// The form each mentioned element travels as; an empty map clears them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_choices: Option<BTreeMap<String, String>>,
    /// The picture model drawn of this frame; a null hands it back to the
    /// step's own.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub image_model: Option<Option<String>>,
    /// The shot's reference pictures: an empty list leaves the shot with none
    /// of its own, and a null hands it back to the act's cast.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub references: Option<Option<Vec<StoryKeyframeReference>>>,
}

/// The fields a caller may move on an assembly, for `setStoryEdit`.
///
/// Every field is double-layered: left off leaves it where it was, and a null
/// takes it away — a story whose assembly was cleared is one that was never
/// assembled, and the undo of assembling it has to say so.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryEditPatch {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub timeline_id: Option<Option<TimelineId>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub clip_by_act: Option<Option<Vec<StoryEditClip>>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub assembled_digest: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "super::deserialize_double_option"
    )]
    pub chapter_cuts: Option<Option<Vec<StoryChapterCut>>>,
}

impl StoryDocument {
    /// Every asset this telling points at: its manuscript, its drawings, the
    /// clips it made, and the recordings its voices name.
    pub fn asset_references(&self) -> Vec<AssetId> {
        let mut found: Vec<AssetId> = self
            .narrator
            .iter()
            .chain(
                self.elements
                    .iter()
                    .filter_map(|element| element.voice.as_ref()),
            )
            .filter_map(|voice| voice.reference_asset_id.clone())
            .collect();
        if let Some(source) = &self.brief.source_asset_id {
            found.push(source.clone());
        }
        fn slot(found: &mut Vec<AssetId>, held: &StorySlot) {
            for take in &held.takes {
                found.extend(take.asset_ids.iter().cloned());
            }
            if let Some(pending) = &held.pending {
                for take in &pending.takes {
                    found.extend(take.asset_ids.iter().cloned());
                }
            }
        }
        for element in &self.elements {
            slot(&mut found, &element.main);
            if let Some(turnaround) = &element.turnaround {
                slot(&mut found, turnaround);
            }
            for form in element.variants.iter().flatten() {
                slot(&mut found, &form.main);
                if let Some(turnaround) = &form.turnaround {
                    slot(&mut found, turnaround);
                }
            }
        }
        for chapter in &self.chapters {
            for act in &chapter.acts {
                slot(&mut found, &act.video);
                if let Some(voice) = &act.voice {
                    slot(&mut found, voice);
                }
                if let Some(music) = &act.music {
                    slot(&mut found, music);
                }
                for keyframe in &act.keyframes {
                    slot(&mut found, &keyframe.art);
                    slot(&mut found, &keyframe.video);
                    for take in keyframe.voices.iter().flatten() {
                        slot(&mut found, &take.slot);
                    }
                    // A shot's reference pictures are kept alive by the list
                    // that names them, whether or not the words name them yet.
                    for reference in keyframe.references.iter().flatten() {
                        found.extend(reference.asset_id.iter().cloned());
                    }
                }
            }
        }
        let reference_assets: Vec<AssetId> = self
            .elements
            .iter()
            .flat_map(|element| {
                element.references.iter().flatten().chain(
                    element
                        .variants
                        .iter()
                        .flatten()
                        .flat_map(|form| form.references.iter().flatten()),
                )
            })
            .filter_map(|reference| match reference {
                StoryPictureReference::Asset { asset_id } => Some(asset_id.clone()),
                StoryPictureReference::Element { .. } => None,
            })
            .collect();
        found.extend(reference_assets);
        found
    }

    /// The act a chapter id and an act id name.
    pub fn act(&self, chapter_id: &str, act_id: &str) -> Option<&StoryAct> {
        self.chapters
            .iter()
            .find(|chapter| chapter.id == chapter_id)?
            .acts
            .iter()
            .find(|act| act.id == act_id)
    }

    /// The slot a target names, with the mistake it would be read as.
    ///
    /// Owned rather than borrowed: the two sound slots are absent on a telling
    /// that was never voiced, and an absent slot answers as the empty one — a
    /// take can be written into a place the reader has not asked about yet,
    /// and the undo of that write has nothing to put back.
    fn slot(&self, target: &StorySlotTarget) -> Result<StorySlot, CommandError> {
        match target {
            StorySlotTarget::Element {
                element_id,
                view,
                variant_id,
            } => {
                let element = self
                    .elements
                    .iter()
                    .find(|element| &element.id == element_id)
                    .ok_or_else(story_target_invalid)?;
                let (main, turnaround) = match variant_id {
                    Some(variant_id) => {
                        let form = element
                            .variants
                            .iter()
                            .flatten()
                            .find(|form| &form.id == variant_id)
                            .ok_or_else(story_target_invalid)?;
                        (&form.main, form.turnaround.as_ref())
                    }
                    None => (&element.main, element.turnaround.as_ref()),
                };
                match view {
                    StoryElementView::Main => Ok(main.clone()),
                    // A character's absent turnaround is an empty place rather
                    // than a missing one: one made before four-view slots
                    // existed can still have its first sheet written, and that
                    // write is what creates the slot. A scene or thing has no
                    // such place, and asking for one is still a mistake.
                    StoryElementView::Turnaround => match turnaround.cloned() {
                        Some(slot) => Ok(slot),
                        None if element.kind == StoryElementKind::Character => {
                            Ok(StorySlot::default())
                        }
                        None => Err(story_target_invalid()),
                    },
                }
            }
            StorySlotTarget::Keyframe {
                chapter_id,
                act_id,
                keyframe_id,
            } => self
                .keyframe(chapter_id, act_id, keyframe_id)
                .map(|keyframe| keyframe.art.clone())
                .ok_or_else(story_target_invalid),
            StorySlotTarget::KeyframeVideo {
                chapter_id,
                act_id,
                keyframe_id,
            } => self
                .keyframe(chapter_id, act_id, keyframe_id)
                .map(|keyframe| keyframe.video.clone())
                .ok_or_else(story_target_invalid),
            StorySlotTarget::ActVideo { chapter_id, act_id } => self
                .act(chapter_id, act_id)
                .map(|act| act.video.clone())
                .ok_or_else(story_target_invalid),
            StorySlotTarget::ActVoice { chapter_id, act_id } => self
                .act(chapter_id, act_id)
                .map(|act| act.voice.clone().unwrap_or_default())
                .ok_or_else(story_target_invalid),
            StorySlotTarget::ActMusic { chapter_id, act_id } => self
                .act(chapter_id, act_id)
                .map(|act| act.music.clone().unwrap_or_default())
                .ok_or_else(story_target_invalid),
            // The line's take is read off the shot, not off the line: a line
            // edited or taken out of the board leaves its take where it was,
            // so that what was said is not lost by what was said afterwards.
            StorySlotTarget::LineVoice {
                chapter_id,
                act_id,
                keyframe_id,
                line_id,
            } => self
                .keyframe(chapter_id, act_id, keyframe_id)
                .map(|keyframe| {
                    keyframe
                        .voices
                        .iter()
                        .flatten()
                        .find(|take| &take.line_id == line_id)
                        .map(|take| take.slot.clone())
                        .unwrap_or_default()
                })
                .ok_or_else(story_target_invalid),
        }
    }

    /// The slot a live target names, refusing a line that has left its shot.
    ///
    /// Ordinary story writes keep an orphaned reading as history, so `slot`
    /// deliberately looks only for the shot. Adoption is different: it records
    /// what the line says now, and therefore must not write a reading for a line
    /// that no longer exists.
    pub fn strict_slot(&self, target: &StorySlotTarget) -> Result<StorySlot, CommandError> {
        let slot = self.slot(target)?;
        if let StorySlotTarget::LineVoice {
            chapter_id,
            act_id,
            keyframe_id,
            line_id,
        } = target
        {
            let line_exists =
                self.keyframe(chapter_id, act_id, keyframe_id)
                    .is_some_and(|keyframe| {
                        keyframe
                            .dialogue
                            .iter()
                            .any(|line| line.id.as_deref() == Some(line_id.as_str()))
                    });
            if !line_exists {
                return Err(story_target_invalid());
            }
        }
        Ok(slot)
    }

    /// Whether a target still names the live object a card may produce for.
    ///
    /// This is the same strict lookup adoption uses, including the dialogue-line
    /// check for a line voice. It deliberately does not alter a stored link:
    /// deleting and undoing a story object must be able to restore production.
    pub fn strict_target(&self, target: &StorySlotTarget) -> Result<(), CommandError> {
        self.strict_slot(target).map(|_| ())
    }

    /// The take a line-voice target names, with the words it was read as.
    fn voice_take(&self, target: &StorySlotTarget) -> Option<StoryVoiceTake> {
        let StorySlotTarget::LineVoice {
            chapter_id,
            act_id,
            keyframe_id,
            line_id,
        } = target
        else {
            return None;
        };
        self.keyframe(chapter_id, act_id, keyframe_id)?
            .voices
            .iter()
            .flatten()
            .find(|take| &take.line_id == line_id)
            .cloned()
    }

    fn keyframe(
        &self,
        chapter_id: &str,
        act_id: &str,
        keyframe_id: &str,
    ) -> Option<&StoryKeyframe> {
        self.act(chapter_id, act_id)?
            .keyframes
            .iter()
            .find(|keyframe| keyframe.id == keyframe_id)
    }

    /// This story with a slot written where the target names it.
    fn with_slot(
        &self,
        target: &StorySlotTarget,
        slot: StorySlot,
        read: Option<StoryVoiceRead>,
    ) -> StoryDocument {
        let mut next = self.clone();
        match target {
            StorySlotTarget::Element {
                element_id,
                view,
                variant_id,
            } => {
                for element in next.elements.iter_mut() {
                    if &element.id != element_id {
                        continue;
                    }
                    if let Some(variant_id) = variant_id {
                        for form in element.variants.iter_mut().flatten() {
                            if &form.id != variant_id {
                                continue;
                            }
                            match view {
                                StoryElementView::Main => form.main = slot.clone(),
                                StoryElementView::Turnaround => {
                                    form.turnaround = Some(slot.clone())
                                }
                            }
                        }
                        continue;
                    }
                    match view {
                        StoryElementView::Main => element.main = slot.clone(),
                        StoryElementView::Turnaround => element.turnaround = Some(slot.clone()),
                    }
                }
            }
            StorySlotTarget::Keyframe {
                chapter_id,
                act_id,
                keyframe_id,
            } => {
                for chapter in next.chapters.iter_mut() {
                    if &chapter.id != chapter_id {
                        continue;
                    }
                    for act in chapter.acts.iter_mut() {
                        if &act.id != act_id {
                            continue;
                        }
                        for keyframe in act.keyframes.iter_mut() {
                            if &keyframe.id == keyframe_id {
                                keyframe.art = slot.clone();
                            }
                        }
                    }
                }
            }
            StorySlotTarget::KeyframeVideo {
                chapter_id,
                act_id,
                keyframe_id,
            } => {
                for chapter in next.chapters.iter_mut() {
                    if &chapter.id != chapter_id {
                        continue;
                    }
                    for act in chapter.acts.iter_mut() {
                        if &act.id != act_id {
                            continue;
                        }
                        for keyframe in act.keyframes.iter_mut() {
                            if &keyframe.id == keyframe_id {
                                keyframe.video = slot.clone();
                            }
                        }
                    }
                }
            }
            StorySlotTarget::ActVideo { chapter_id, act_id } => {
                for chapter in next.chapters.iter_mut() {
                    if &chapter.id != chapter_id {
                        continue;
                    }
                    for act in chapter.acts.iter_mut() {
                        if &act.id == act_id {
                            act.video = slot.clone();
                        }
                    }
                }
            }
            StorySlotTarget::ActVoice { chapter_id, act_id } => {
                for chapter in next.chapters.iter_mut() {
                    if &chapter.id != chapter_id {
                        continue;
                    }
                    for act in chapter.acts.iter_mut() {
                        if &act.id == act_id {
                            act.voice = kept_sound_slot(slot.clone());
                        }
                    }
                }
            }
            StorySlotTarget::ActMusic { chapter_id, act_id } => {
                for chapter in next.chapters.iter_mut() {
                    if &chapter.id != chapter_id {
                        continue;
                    }
                    for act in chapter.acts.iter_mut() {
                        if &act.id == act_id {
                            act.music = kept_sound_slot(slot.clone());
                        }
                    }
                }
            }
            StorySlotTarget::LineVoice {
                chapter_id,
                act_id,
                keyframe_id,
                line_id,
            } => {
                for chapter in next.chapters.iter_mut() {
                    if &chapter.id != chapter_id {
                        continue;
                    }
                    for act in chapter.acts.iter_mut() {
                        if &act.id != act_id {
                            continue;
                        }
                        for keyframe in act.keyframes.iter_mut() {
                            if &keyframe.id == keyframe_id {
                                with_voice_take(keyframe, line_id, slot.clone(), read.clone());
                            }
                        }
                    }
                }
            }
        }
        next
    }
}

/// A link's live production eligibility, derived rather than written back.
///
/// A draft never becomes production merely because its target exists. A
/// production claim becomes an effective draft when its story is absent, names
/// another document, or its strict target has gone away. The original link stays
/// intact so undoing that deletion restores the claim with it.
pub fn effective_link_mode(story: Option<&StoryDocument>, link: &StoryNodeLink) -> StoryLinkMode {
    if link.mode == StoryLinkMode::Draft {
        return StoryLinkMode::Draft;
    }
    let Some(story) = story.filter(|story| story.id == link.story_id) else {
        return StoryLinkMode::Draft;
    };
    if story.strict_target(&link.target).is_ok() {
        StoryLinkMode::Production
    } else {
        StoryLinkMode::Draft
    }
}

fn story_target_invalid() -> CommandError {
    CommandError::new("STORY_TARGET_INVALID", "The story does not hold that")
}

/// The refusal a pictureless shot and shot-at-a-time filming make together.
///
/// A shot said to need no picture has no frame for a clip of its own to open
/// on, so an act holding one is filmed whole. The command layer keeps that
/// true whatever wrote the command, while an act already in that state stays
/// editable so a board written before the rule can still be repaired.
fn story_granularity_pinned() -> CommandError {
    CommandError::new(
        "VALIDATION_FAILED",
        "A shot that needs no picture can only be filmed with its act: give it a picture first or film the act by act",
    )
}

/// Whether a shot of this act was said to need no picture at all.
fn act_has_pictureless_shot(act: &StoryAct) -> bool {
    act.keyframes.iter().any(|keyframe| keyframe.art_not_needed)
}

/// One of an act's two sound slots as the document keeps it.
///
/// An empty slot is kept as no slot at all: the two would say different things
/// about a place a reader has not asked about yet, and the undo of the first
/// take ever made for an act has to put the document back the way it was —
/// which is without the slot, not with an empty one.
/// One line's take kept on its shot, whole.
///
/// A slot that has come to hold nothing takes the whole entry with it: the two
/// would say different things about a line nobody has read yet, and the undo of
/// the first reading has to put the document back the way it was — without the
/// entry, not with an empty one. What the line was read as is kept beside the
/// takes, so the card can say the words the recording holds even after the line
/// beside them was rewritten. The entries stand in the order their lines do on
/// the board, so that two rooms holding the same reading write the same
/// document; a take whose line has left the shot is not on the board to be
/// ordered by, and comes last.
fn with_voice_take(
    keyframe: &mut StoryKeyframe,
    line_id: &str,
    slot: StorySlot,
    read: Option<StoryVoiceRead>,
) {
    let order: BTreeMap<&str, usize> = keyframe
        .dialogue
        .iter()
        .enumerate()
        .map(|(at, line)| (line.id.as_deref().unwrap_or(""), at))
        .collect();
    let held = keyframe.voices.take().unwrap_or_default();
    let before = held.iter().find(|take| take.line_id == line_id).cloned();
    let rest: Vec<StoryVoiceTake> = held
        .into_iter()
        .filter(|take| take.line_id != line_id)
        .collect();
    if slot.takes.is_empty() {
        keyframe.voices = if rest.is_empty() { None } else { Some(rest) };
        return;
    }
    let text = read
        .as_ref()
        .map(|read| read.text.clone())
        .or_else(|| before.as_ref().map(|take| take.text.clone()))
        .unwrap_or_default();
    let voice = read
        .as_ref()
        .map(|read| read.voice.clone())
        .or_else(|| before.as_ref().map(|take| take.voice.clone()))
        .unwrap_or_default();
    let mut voices = rest;
    voices.push(StoryVoiceTake {
        line_id: line_id.to_string(),
        text,
        voice,
        slot,
    });
    voices.sort_by_key(|take| {
        order
            .get(take.line_id.as_str())
            .copied()
            .unwrap_or(usize::MAX)
    });
    keyframe.voices = Some(voices);
}

fn kept_sound_slot(slot: StorySlot) -> Option<StorySlot> {
    if slot.takes.is_empty() {
        None
    } else {
        Some(slot)
    }
}

// -----------------------------------------------------------------------------
// Guardrails
// -----------------------------------------------------------------------------

/// An issue that belongs to no canvas, node, or timeline: a story's own.
///
/// The validator's own shape, built here because the story room is where a
/// story's troubles are known; `validate.rs` reads it for the same reason.
pub fn issue(code: &str, message: String) -> ValidationIssue {
    ValidationIssue {
        code: code.into(),
        message,
        canvas_id: None,
        node_id: None,
        port_id: None,
        edge_id: None,
        timeline_id: None,
        track_id: None,
        clip_id: None,
        transition_id: None,
    }
}

/// Hand-written prompts of one medium, as a document may carry them.
fn validate_prompt_overrides(
    issues: &mut Vec<ValidationIssue>,
    overrides: &Option<BTreeMap<String, StoryPromptOverride>>,
    medium: &str,
    limit_code: &str,
) {
    let Some(overrides) = overrides else {
        return;
    };
    if overrides.len() > MAX_VIDEO_PROMPT_OVERRIDES {
        issues.push(issue(
            limit_code,
            format!("Hand-written {medium} prompt limit reached"),
        ));
    }
    for (ask_id, wrote) in overrides {
        if ask_id.trim().is_empty() || ask_id.chars().count() > MAX_VIDEO_PROMPT_KEY_LENGTH {
            issues.push(issue(
                "VALIDATION_FAILED",
                format!("A hand-written {medium} prompt is filed under an invalid ask"),
            ));
        }
        if wrote.prompt.trim().is_empty()
            || wrote.prompt.chars().count() > crate::validate::MAX_PROMPT_LENGTH
        {
            issues.push(issue(
                "VALIDATION_FAILED",
                format!("A hand-written {medium} prompt is empty or too long"),
            ));
        }
        if wrote.auto.trim().is_empty() || wrote.auto.chars().count() > 64 {
            issues.push(issue(
                "VALIDATION_FAILED",
                format!("A hand-written {medium} prompt has no reading of its automatic words"),
            ));
        }
    }
}

/// A story that says a possible thing, read over a document this build did
/// not necessarily write.
pub fn validate_story(story: &StoryDocument) -> Vec<ValidationIssue> {
    let mut issues: Vec<ValidationIssue> = Vec::new();

    if story.name.is_empty() || story.name.chars().count() > STORY_NAME_MAX {
        issues.push(issue(
            "STORY_NAME_INVALID",
            "Story name is empty or too long".into(),
        ));
    }
    if story.schema_version > STORY_SCHEMA_VERSION {
        issues.push(issue(
            "STORY_SCHEMA_NEWER",
            "Story schema is newer than this build reads".into(),
        ));
    }
    if !(MIN_TOTAL_DURATION_MS..=MAX_TOTAL_DURATION_MS).contains(&story.brief.total_duration_ms) {
        issues.push(issue(
            "VALIDATION_FAILED",
            format!(
                "Story running time {} is out of range",
                story.brief.total_duration_ms
            ),
        ));
    }
    if !(MIN_CHAPTER_MS..=MAX_CHAPTER_MS).contains(&story.brief.chapter_ms) {
        issues.push(issue(
            "VALIDATION_FAILED",
            format!(
                "Story chapter length {} is out of range",
                story.brief.chapter_ms
            ),
        ));
    }
    if story.chapters.len() > MAX_CHAPTERS_PER_STORY {
        issues.push(issue("STORY_CHAPTER_LIMIT", "Chapter limit reached".into()));
    }
    let element_forms: usize = story
        .elements
        .iter()
        .map(|element| 1 + element.variants.iter().flatten().count())
        .sum();
    if element_forms > MAX_ELEMENTS_PER_STORY {
        issues.push(issue("STORY_ELEMENT_LIMIT", "Element limit reached".into()));
    }
    if story.max_reference_images > REFERENCE_IMAGES_MAX {
        issues.push(issue(
            "VALIDATION_FAILED",
            format!(
                "Story reference picture limit {} is out of range",
                story.max_reference_images
            ),
        ));
    }
    validate_prompt_overrides(
        &mut issues,
        &story.video_prompt_overrides,
        "video",
        "STORY_VIDEO_PROMPT_LIMIT",
    );
    validate_prompt_overrides(
        &mut issues,
        &story.image_prompt_overrides,
        "image",
        "STORY_IMAGE_PROMPT_LIMIT",
    );

    let mut slots: Vec<&StorySlot> = Vec::new();
    for element in &story.elements {
        slots.push(&element.main);
        if let Some(turnaround) = &element.turnaround {
            slots.push(turnaround);
        }
        for form in element.variants.iter().flatten() {
            slots.push(&form.main);
            if let Some(turnaround) = &form.turnaround {
                slots.push(turnaround);
            }
        }
    }
    for chapter in &story.chapters {
        if chapter.acts.len() > MAX_ACTS_PER_CHAPTER {
            issues.push(issue("STORY_ACT_LIMIT", "Act limit reached".into()));
        }
        for act in &chapter.acts {
            slots.push(&act.video);
            if act.keyframes.len() > MAX_KEYFRAMES_PER_ACT {
                issues.push(issue(
                    "STORY_KEYFRAME_LIMIT",
                    "Keyframe limit reached".into(),
                ));
            }
            if act
                .plan
                .as_ref()
                .is_some_and(|plan| plan.chars().count() > MAX_ACT_PLAN_CHARS)
            {
                issues.push(issue(
                    "VALIDATION_FAILED",
                    "An act's plan is longer than the story keeps".into(),
                ));
            }
            if let Some(transition) = &act.transition {
                if !(MIN_KEYFRAME_MS..=MAX_KEYFRAME_MS).contains(&transition.duration_ms) {
                    issues.push(issue(
                        "VALIDATION_FAILED",
                        format!(
                            "Transition duration {} is out of range",
                            transition.duration_ms
                        ),
                    ));
                }
            }
            for keyframe in &act.keyframes {
                slots.push(&keyframe.art);
                slots.push(&keyframe.video);
                if !(MIN_KEYFRAME_MS..=MAX_KEYFRAME_MS).contains(&keyframe.duration_ms) {
                    issues.push(issue(
                        "VALIDATION_FAILED",
                        format!("Shot duration {} is out of range", keyframe.duration_ms),
                    ));
                }
            }
        }
    }
    for held in slots {
        if held.takes.len() > MAX_TAKES_PER_SLOT {
            issues.push(issue(
                "STORY_SLOT_FULL",
                "A place holds too many takes".into(),
            ));
        }
        if let Some(pending) = &held.pending {
            if pending.count > MAX_IMAGES_PER_ASK
                || pending.takes.len() > MAX_IMAGES_PER_ASK
                || pending.takes.len() > pending.count
            {
                issues.push(issue(
                    "STORY_SLOT_FULL",
                    "A place is waiting on too many drawings at once".into(),
                ));
            }
        }
    }
    issues
}

/// One prompt a reader wrote by hand, as a command may write it.
fn check_prompt_override(wrote: &StoryPromptOverride, medium: &str) -> Result<(), CommandError> {
    if wrote.prompt.trim().is_empty()
        || wrote.prompt.chars().count() > crate::validate::MAX_PROMPT_LENGTH
    {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            format!("A hand-written {medium} prompt is empty or too long"),
        ));
    }
    if wrote.auto.trim().is_empty() || wrote.auto.chars().count() > 64 {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            format!("A hand-written {medium} prompt has no reading of its automatic words"),
        ));
    }
    Ok(())
}

// -----------------------------------------------------------------------------
// The commands
// -----------------------------------------------------------------------------

/// The stories a project carries, or carrying the field not at all when it has
/// none — the same honest reading the timelines give an unused cutting room.
fn with_stories(moka: &MokaFile, stories: Vec<StoryDocument>) -> MokaFile {
    MokaFile {
        stories: if stories.is_empty() {
            None
        } else {
            Some(stories)
        },
        ..moka.clone()
    }
}

fn story_of<'a>(moka: &'a MokaFile, story_id: &str) -> Result<&'a StoryDocument, CommandError> {
    moka.stories
        .iter()
        .flatten()
        .find(|story| story.id == story_id)
        .ok_or_else(|| CommandError::new("STORY_NOT_FOUND", "Story not found"))
}

/// Puts a changed story back as it was handed over.
///
/// The story's own `updated_at` is the caller's to move, the way a timeline's
/// is: one date that changed on every undo as well as every edit would say
/// less than the edits do.
fn replace_story(moka: &MokaFile, story: StoryDocument) -> MokaFile {
    let stories: Vec<StoryDocument> = moka
        .stories
        .iter()
        .flatten()
        .map(|held| {
            if held.id == story.id {
                story.clone()
            } else {
                held.clone()
            }
        })
        .collect();
    with_stories(moka, stories)
}

fn check_story_name(name: &str) -> Result<(), CommandError> {
    if name.is_empty() {
        return Err(CommandError::new(
            "STORY_NAME_INVALID",
            "Story name is empty",
        ));
    }
    if name.chars().count() > STORY_NAME_MAX {
        return Err(CommandError::new(
            "STORY_NAME_INVALID",
            "Story name is too long",
        ));
    }
    Ok(())
}

fn check_story_brief(brief: &StoryBrief) -> Result<(), CommandError> {
    if !(MIN_TOTAL_DURATION_MS..=MAX_TOTAL_DURATION_MS).contains(&brief.total_duration_ms) {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "Story running time is out of range",
        ));
    }
    if !(MIN_CHAPTER_MS..=MAX_CHAPTER_MS).contains(&brief.chapter_ms) {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "Story chapter length is out of range",
        ));
    }
    Ok(())
}

/// A picture an element's drawing is made from, and whether the story holds it.
fn check_picture_reference(
    story: &StoryDocument,
    reference: &StoryPictureReference,
) -> Result<(), CommandError> {
    match reference {
        StoryPictureReference::Asset { asset_id } => {
            if asset_id.trim().is_empty() {
                return Err(CommandError::new(
                    "VALIDATION_FAILED",
                    "The reference picture names no file",
                ));
            }
            Ok(())
        }
        StoryPictureReference::Element {
            element_id,
            variant_id,
        } => {
            let element = story
                .elements
                .iter()
                .find(|element| &element.id == element_id)
                .ok_or_else(story_target_invalid)?;
            if let Some(variant_id) = variant_id {
                if !element
                    .variants
                    .iter()
                    .flatten()
                    .any(|form| &form.id == variant_id)
                {
                    return Err(story_target_invalid());
                }
            }
            Ok(())
        }
    }
}

/// A story's own guardrails, read before anything of it is written down.
fn check_story(story: &StoryDocument) -> Result<(), CommandError> {
    check_story_name(&story.name)?;
    if story.schema_version > STORY_SCHEMA_VERSION {
        return Err(CommandError::new(
            "STORY_SCHEMA_NEWER",
            "Story schema is newer than this build reads",
        ));
    }
    if story.chapters.len() > MAX_CHAPTERS_PER_STORY {
        return Err(CommandError::new(
            "STORY_CHAPTER_LIMIT",
            "Chapter limit reached",
        ));
    }
    let element_forms: usize = story
        .elements
        .iter()
        .map(|element| 1 + element.variants.iter().flatten().count())
        .sum();
    if element_forms > MAX_ELEMENTS_PER_STORY {
        return Err(CommandError::new(
            "STORY_ELEMENT_LIMIT",
            "Element limit reached",
        ));
    }
    for element in &story.elements {
        let mut seen: Vec<&str> = Vec::new();
        for reference in element.references.iter().flatten() {
            check_picture_reference(story, reference)?;
        }
        for form in element.variants.iter().flatten() {
            for reference in form.references.iter().flatten() {
                check_picture_reference(story, reference)?;
            }
            let name = form.name.trim();
            if form.id.trim().is_empty()
                || seen.contains(&form.id.as_str())
                || name.is_empty()
                || name.chars().count() > STORY_NAME_MAX
            {
                return Err(CommandError::new(
                    "STORY_NAME_INVALID",
                    "An element's form has no usable name or id",
                ));
            }
            seen.push(form.id.as_str());
            if form.description.chars().count() > STORY_IDEA_MAX {
                return Err(CommandError::new(
                    "VALIDATION_FAILED",
                    "A form's description is too long",
                ));
            }
        }
    }
    if story.max_reference_images > REFERENCE_IMAGES_MAX {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "Story reference picture limit is out of range",
        ));
    }
    for chapter in &story.chapters {
        if chapter.acts.len() > MAX_ACTS_PER_CHAPTER {
            return Err(CommandError::new("STORY_ACT_LIMIT", "Act limit reached"));
        }
        for act in &chapter.acts {
            if act.keyframes.len() > MAX_KEYFRAMES_PER_ACT {
                return Err(CommandError::new(
                    "STORY_KEYFRAME_LIMIT",
                    "Keyframe limit reached",
                ));
            }
            if act
                .plan
                .as_ref()
                .is_some_and(|plan| plan.chars().count() > MAX_ACT_PLAN_CHARS)
            {
                return Err(CommandError::new(
                    "VALIDATION_FAILED",
                    "An act's plan is longer than the story keeps",
                ));
            }
        }
    }
    check_story_brief(&story.brief)
}

/// The take a place is using: the newest one kept.
pub fn current_take(slot: &StorySlot) -> Option<&StoryTake> {
    slot.takes.last()
}

/// Whether two takes hold exactly the same files in exactly the same order.
pub fn same_take_assets(one: &StoryTake, asset_ids: &[AssetId]) -> bool {
    one.asset_ids == asset_ids
}

/// A place with this take appended, unless its complete file list is already
/// kept. Pending drawings and every other take stay where they were; when the
/// place is full, the oldest take is the one let go.
pub fn with_take(mut slot: StorySlot, take: StoryTake) -> StorySlot {
    if slot
        .takes
        .iter()
        .any(|held| same_take_assets(held, &take.asset_ids))
    {
        return slot;
    }
    slot.takes.push(take);
    if slot.takes.len() > MAX_TAKES_PER_SLOT {
        let overflow = slot.takes.len() - MAX_TAKES_PER_SLOT;
        slot.takes.drain(0..overflow);
    }
    slot
}

/// Selects the take whose complete ordered file list matches, making it the
/// newest take without duplicating it. A partial match is not a match: one
/// segment of a multi-file take cannot stand for the whole recording.
pub fn slot_with_current(mut slot: StorySlot, asset_ids: &[AssetId]) -> StorySlot {
    let Some(index) = slot
        .takes
        .iter()
        .position(|held| same_take_assets(held, asset_ids))
    else {
        return slot;
    };
    let chosen = slot.takes.remove(index);
    slot.takes.push(chosen);
    slot
}

/// A slot a caller may file: the takes trimmed to what one place keeps, with
/// the oldest let go first, and no take kept twice. Drawings waiting to be
/// chosen between are kept as they are: dropping them would be losing work
/// the reader has already paid for.
fn check_slot(slot: StorySlot) -> StorySlot {
    let mut seen: BTreeSet<Vec<AssetId>> = BTreeSet::new();
    let takes: Vec<StoryTake> = slot
        .takes
        .into_iter()
        .filter(|take| seen.insert(take.asset_ids.clone()))
        .collect();
    let takes = if takes.len() > MAX_TAKES_PER_SLOT {
        takes[takes.len() - MAX_TAKES_PER_SLOT..].to_vec()
    } else {
        takes
    };
    let pending = slot.pending.map(|pending| {
        let mut seen: BTreeSet<Vec<AssetId>> = BTreeSet::new();
        let takes: Vec<StoryTake> = pending
            .takes
            .into_iter()
            .filter(|take| seen.insert(take.asset_ids.clone()))
            .collect();
        StoryPending {
            job_id: pending.job_id,
            count: pending.count.min(MAX_IMAGES_PER_ASK),
            takes: takes.into_iter().take(MAX_IMAGES_PER_ASK).collect(),
        }
    });
    StorySlot { takes, pending }
}

/// The voice a character or a narrator is given: a model and a tone named
/// within reason, and a pace and pitch the providers all accept.
fn check_voice(voice: &StoryVoiceProfile) -> Result<(), CommandError> {
    if voice.model.chars().count() > VOICE_MODEL_MAX
        || voice.voice.chars().count() > VOICE_NAME_MAX
        || voice
            .instructions
            .as_ref()
            .is_some_and(|instructions| instructions.chars().count() > VOICE_INSTRUCTIONS_MAX)
    {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "The voice's model, tone, or manner is too long",
        ));
    }
    if let Some(rate) = voice.rate {
        if !(VOICE_RATE_MIN..=VOICE_RATE_MAX).contains(&rate) {
            return Err(CommandError::new(
                "VALIDATION_FAILED",
                "The voice's pace is out of range",
            ));
        }
    }
    if let Some(pitch) = voice.pitch {
        if !(VOICE_PITCH_MIN..=VOICE_PITCH_MAX).contains(&pitch) {
            return Err(CommandError::new(
                "VALIDATION_FAILED",
                "The voice's pitch is out of range",
            ));
        }
    }
    Ok(())
}

/// What a line was read as, held to the bounds the line itself is: the words a
/// recording holds are as long as the words a shot may be written with, and the
/// tone is a name like any other.
fn check_voice_read(read: &StoryVoiceRead) -> Result<(), CommandError> {
    if read.text.chars().count() > MAX_DIALOGUE_LINE_LENGTH {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "Dialogue is too long for one shot",
        ));
    }
    if read.voice.chars().count() > VOICE_NAME_MAX {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "The voice's model, tone, or manner is too long",
        ));
    }
    Ok(())
}

fn check_dialogue(lines: &[StoryDialogueLine]) -> Result<(), CommandError> {
    if lines.len() > MAX_DIALOGUE_LINES_PER_KEYFRAME {
        return Err(CommandError::new(
            "VALIDATION_FAILED",
            "Dialogue is too long for one shot",
        ));
    }
    // A patch comes from a client that has read the document, so every line it
    // carries has a name: two lines sharing one would be two lines with one
    // take of it read aloud between them.
    let mut seen: Vec<&str> = Vec::with_capacity(lines.len());
    for line in lines {
        if line.text.trim().is_empty() {
            return Err(CommandError::new(
                "VALIDATION_FAILED",
                "A dialogue line has no words in it",
            ));
        }
        match line.id.as_deref() {
            Some(id) if !id.trim().is_empty() && !seen.contains(&id) => seen.push(id),
            _ => {
                return Err(CommandError::new(
                    "VALIDATION_FAILED",
                    "A dialogue line has no name of its own",
                ));
            }
        }
        if line.text.chars().count() > MAX_DIALOGUE_LINE_LENGTH {
            return Err(CommandError::new(
                "VALIDATION_FAILED",
                "Dialogue is too long for one shot",
            ));
        }
    }
    Ok(())
}

/// Applies one of the story room's commands and returns the new document plus
/// the inverse commands. Anything else is a programming error: `commands.rs`
/// routes only the story variants here.
pub fn apply_story_command(
    moka: &MokaFile,
    command: &DocumentCommand,
) -> Result<(MokaFile, Vec<DocumentCommand>), CommandError> {
    match command {
        DocumentCommand::AddStory { story, index } => {
            let stories = moka.stories.clone().unwrap_or_default();
            if stories.len() + 1 > MAX_STORIES_PER_PROJECT {
                return Err(CommandError::new(
                    "STORY_LIMIT_REACHED",
                    "Story limit reached",
                ));
            }
            if stories.iter().any(|held| held.id == story.id) {
                return Err(CommandError::new(
                    "STORY_ID_EXISTS",
                    "Story id already exists",
                ));
            }
            check_story(story)?;
            let at = index.unwrap_or(stories.len()).min(stories.len());
            let mut list = stories;
            list.insert(at, story.clone());
            Ok((
                with_stories(moka, list),
                vec![DocumentCommand::RemoveStory {
                    story_id: story.id.clone(),
                }],
            ))
        }
        DocumentCommand::RemoveStory { story_id } => {
            let stories = moka.stories.clone().unwrap_or_default();
            let Some(at) = stories.iter().position(|held| &held.id == story_id) else {
                return Err(CommandError::new("STORY_NOT_FOUND", "Story not found"));
            };
            let removed = stories[at].clone();
            let list: Vec<StoryDocument> = stories
                .into_iter()
                .filter(|held| &held.id != story_id)
                .collect();
            // Put back whole, at the place it was read: a story is a document
            // in its own right, so everything settled in it comes back with it.
            Ok((
                with_stories(moka, list),
                vec![DocumentCommand::AddStory {
                    story: removed,
                    index: Some(at),
                }],
            ))
        }
        DocumentCommand::RenameStory { story_id, name } => {
            let story = story_of(moka, story_id)?;
            check_story_name(name)?;
            let previous = story.name.clone();
            let mut next = story.clone();
            next.name = name.clone();
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::RenameStory {
                    story_id: story_id.clone(),
                    name: previous,
                }],
            ))
        }
        DocumentCommand::UpdateStoryBrief { story_id, patch } => {
            let story = story_of(moka, story_id)?;
            let previous = StoryBriefPatch {
                idea: patch.idea.as_ref().map(|_| story.brief.idea.clone()),
                source_asset_id: patch
                    .source_asset_id
                    .as_ref()
                    .map(|_| story.brief.source_asset_id.clone()),
                source_name: patch
                    .source_name
                    .as_ref()
                    .map(|_| story.brief.source_name.clone()),
                source_split: patch
                    .source_split
                    .as_ref()
                    .map(|_| story.brief.source_split),
                total_duration_ms: patch
                    .total_duration_ms
                    .map(|_| story.brief.total_duration_ms),
                chapter_ms: patch.chapter_ms.map(|_| story.brief.chapter_ms),
                aspect: patch.aspect.map(|_| story.brief.aspect),
                genre: patch.genre.as_ref().map(|_| story.brief.genre.clone()),
                style: patch.style.as_ref().map(|_| story.brief.style.clone()),
            };
            let mut brief = story.brief.clone();
            if let Some(idea) = &patch.idea {
                brief.idea = idea.clone();
            }
            // A key that is present moves, and a key carrying null goes: the
            // two rules are one rule, which is what makes the inverse exact.
            if let Some(source_asset_id) = &patch.source_asset_id {
                brief.source_asset_id = source_asset_id.clone();
            }
            if let Some(source_name) = &patch.source_name {
                brief.source_name = source_name.clone();
            }
            if let Some(source_split) = patch.source_split {
                brief.source_split = source_split;
            }
            if let Some(total) = patch.total_duration_ms {
                brief.total_duration_ms = total;
            }
            if let Some(chapter_ms) = patch.chapter_ms {
                brief.chapter_ms = chapter_ms;
            }
            if let Some(aspect) = patch.aspect {
                brief.aspect = aspect;
            }
            if let Some(genre) = &patch.genre {
                brief.genre = genre.clone();
            }
            if let Some(style) = &patch.style {
                brief.style = style.clone();
            }
            check_story_brief(&brief)?;
            let mut next = story.clone();
            next.brief = brief;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryBrief {
                    story_id: story_id.clone(),
                    patch: previous,
                }],
            ))
        }
        DocumentCommand::UpdateStoryGranularity {
            story_id,
            shot_granularity,
        } => {
            let story = story_of(moka, story_id)?;
            if *shot_granularity == StoryShotGranularity::Keyframe
                && story.shot_granularity != StoryShotGranularity::Keyframe
                && story
                    .chapters
                    .iter()
                    .flat_map(|chapter| &chapter.acts)
                    .any(|act| {
                        act.transition.is_none()
                            && act.shot_granularity.is_none()
                            && act_has_pictureless_shot(act)
                    })
            {
                return Err(story_granularity_pinned());
            }
            let previous = story.shot_granularity;
            let mut next = story.clone();
            next.shot_granularity = *shot_granularity;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryGranularity {
                    story_id: story_id.clone(),
                    shot_granularity: previous,
                }],
            ))
        }
        DocumentCommand::UpdateActGranularity {
            story_id,
            chapter_id,
            act_id,
            shot_granularity,
        } => {
            let story = story_of(moka, story_id)?;
            let act = story
                .act(chapter_id, act_id)
                .ok_or_else(story_target_invalid)?;
            let filming_now = act.shot_granularity.unwrap_or(story.shot_granularity);
            let filming_next = shot_granularity.unwrap_or(story.shot_granularity);
            if filming_next == StoryShotGranularity::Keyframe
                && filming_now != StoryShotGranularity::Keyframe
                && act_has_pictureless_shot(act)
            {
                return Err(story_granularity_pinned());
            }
            let previous = act.shot_granularity;
            let mut next = story.clone();
            for chapter in next.chapters.iter_mut() {
                if &chapter.id != chapter_id {
                    continue;
                }
                for held in chapter.acts.iter_mut() {
                    if &held.id != act_id {
                        continue;
                    }
                    held.shot_granularity = *shot_granularity;
                }
            }
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateActGranularity {
                    story_id: story_id.clone(),
                    chapter_id: chapter_id.clone(),
                    act_id: act_id.clone(),
                    shot_granularity: previous,
                }],
            ))
        }
        DocumentCommand::UpdateStoryReferenceLimit {
            story_id,
            max_reference_images,
        } => {
            let story = story_of(moka, story_id)?;
            if *max_reference_images > REFERENCE_IMAGES_MAX {
                return Err(CommandError::new(
                    "VALIDATION_FAILED",
                    "Story reference picture limit is out of range",
                ));
            }
            let previous = story.max_reference_images;
            let mut next = story.clone();
            next.max_reference_images = *max_reference_images;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryReferenceLimit {
                    story_id: story_id.clone(),
                    max_reference_images: previous,
                }],
            ))
        }
        DocumentCommand::SetStoryOverview { story_id, overview } => {
            let story = story_of(moka, story_id)?;
            let words = overview.trim();
            let mut next = story.clone();
            next.overview = if words.is_empty() {
                None
            } else {
                Some(words.to_string())
            };
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStoryOverview {
                    story_id: story_id.clone(),
                    overview: story.overview.clone().unwrap_or_default(),
                }],
            ))
        }
        DocumentCommand::SetStoryChapters { story_id, chapters } => {
            let story = story_of(moka, story_id)?;
            if chapters.len() > MAX_CHAPTERS_PER_STORY {
                return Err(CommandError::new(
                    "STORY_CHAPTER_LIMIT",
                    "Chapter limit reached",
                ));
            }
            let held: BTreeMap<&str, &Vec<StoryAct>> = story
                .chapters
                .iter()
                .map(|chapter| (chapter.id.as_str(), &chapter.acts))
                .collect();
            // A chapter that keeps its id keeps its board: re-writing an
            // outline is not a reason to throw away what was shot from it.
            // Versions are the writer's business, as they are on the client:
            // the command keeps what it is given, so undoing it restores the
            // revision the chapter held before.
            let merged: Vec<StoryChapter> = chapters
                .iter()
                .map(|chapter| StoryChapter {
                    acts: held
                        .get(chapter.id.as_str())
                        .map(|acts| (*acts).clone())
                        .unwrap_or_default(),
                    ..chapter.clone()
                })
                .collect();
            let removed: Vec<StoryChapter> = story
                .chapters
                .iter()
                .filter(|chapter| !chapters.iter().any(|held| held.id == chapter.id))
                .cloned()
                .collect();
            let mut next = story.clone();
            next.chapters = merged;
            check_story(&next)?;
            let mut inverse = vec![DocumentCommand::SetStoryChapters {
                story_id: story_id.clone(),
                chapters: story.chapters.clone(),
            }];
            inverse.extend(
                removed
                    .into_iter()
                    .filter(|chapter| !chapter.acts.is_empty())
                    .map(|chapter| DocumentCommand::SetStoryActs {
                        story_id: story_id.clone(),
                        chapter_id: chapter.id,
                        acts: chapter.acts,
                    }),
            );
            Ok((replace_story(moka, next), inverse))
        }
        DocumentCommand::SetStoryElements { story_id, elements } => {
            let story = story_of(moka, story_id)?;
            if elements.len() > MAX_ELEMENTS_PER_STORY {
                return Err(CommandError::new(
                    "STORY_ELEMENT_LIMIT",
                    "Element limit reached",
                ));
            }
            let held: BTreeMap<&str, &StoryElement> = story
                .elements
                .iter()
                .map(|element| (element.id.as_str(), element))
                .collect();
            // The drawings and the voice stay with the element they were made
            // for; what a new reading brings is its words, and the voice is
            // one of the reader's answers, so a re-listing that says nothing
            // of it leaves the voice standing.
            let merged: Vec<StoryElement> = elements
                .iter()
                .map(|element| match held.get(element.id.as_str()) {
                    Some(before) => StoryElement {
                        main: before.main.clone(),
                        turnaround: before.turnaround.clone(),
                        // Forms are the reader's work: a re-listing that says
                        // nothing of them leaves them where they were.
                        variants: element.variants.clone().or_else(|| before.variants.clone()),
                        references: element
                            .references
                            .clone()
                            .or_else(|| before.references.clone()),
                        voice: element.voice.clone().or_else(|| before.voice.clone()),
                        image_model: element
                            .image_model
                            .clone()
                            .or_else(|| before.image_model.clone()),
                        ratio: element.ratio.or(before.ratio),
                        ..element.clone()
                    },
                    None => element.clone(),
                })
                .collect();
            let mut next = story.clone();
            next.elements = merged;
            check_story(&next)?;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStoryElements {
                    story_id: story_id.clone(),
                    elements: story.elements.clone(),
                }],
            ))
        }
        DocumentCommand::UpdateStoryElement {
            story_id,
            element_id,
            patch,
        } => {
            let story = story_of(moka, story_id)?;
            let element = story
                .elements
                .iter()
                .find(|held| &held.id == element_id)
                .ok_or_else(story_target_invalid)?;
            if let Some(name) = &patch.name {
                let name = name.trim();
                if name.is_empty() || name.chars().count() > STORY_NAME_MAX {
                    return Err(CommandError::new(
                        "STORY_NAME_INVALID",
                        "Element name is empty or too long",
                    ));
                }
            }
            if let Some(description) = &patch.description {
                if description.chars().count() > STORY_IDEA_MAX {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "Description is too long",
                    ));
                }
            }
            if let Some(chapter_ids) = &patch.chapter_ids {
                if chapter_ids
                    .iter()
                    .any(|id| !story.chapters.iter().any(|chapter| &chapter.id == id))
                {
                    return Err(CommandError::new(
                        "STORY_TARGET_INVALID",
                        "Chapter not found in this story",
                    ));
                }
            }
            if let Some(Some(voice)) = &patch.voice {
                check_voice(voice)?;
            }
            if let Some(Some(model)) = &patch.image_model {
                let model = model.trim();
                if model.is_empty() || model.chars().count() > MODEL_REFERENCE_MAX {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "The element's picture model is not a model name",
                    ));
                }
            }
            if let Some(variants) = &patch.variants {
                let mut seen: Vec<&str> = Vec::new();
                for form in variants {
                    let name = form.name.trim();
                    if form.id.trim().is_empty()
                        || seen.contains(&form.id.as_str())
                        || name.is_empty()
                        || name.chars().count() > STORY_NAME_MAX
                    {
                        return Err(CommandError::new(
                            "STORY_NAME_INVALID",
                            "An element's form has no usable name or id",
                        ));
                    }
                    seen.push(form.id.as_str());
                    if form.description.chars().count() > STORY_IDEA_MAX {
                        return Err(CommandError::new(
                            "VALIDATION_FAILED",
                            "A form's description is too long",
                        ));
                    }
                    if let Some(model) = &form.image_model {
                        let model = model.trim();
                        if model.is_empty() || model.chars().count() > MODEL_REFERENCE_MAX {
                            return Err(CommandError::new(
                                "VALIDATION_FAILED",
                                "A form's picture model is not a model name",
                            ));
                        }
                    }
                    for reference in form.references.iter().flatten() {
                        check_picture_reference(story, reference)?;
                    }
                }
            }
            if let Some(Some(references)) = &patch.references {
                for reference in references {
                    check_picture_reference(story, reference)?;
                }
            }
            let previous = StoryElementPatch {
                name: patch.name.as_ref().map(|_| element.name.clone()),
                kind: patch.kind.map(|_| element.kind),
                description: patch
                    .description
                    .as_ref()
                    .map(|_| element.description.clone()),
                chapter_ids: patch
                    .chapter_ids
                    .as_ref()
                    .map(|_| element.chapter_ids.clone()),
                // A voice the element did not hold is written back as an
                // explicit clearing, so that undoing the first voice left on a
                // character takes it off again rather than leaving it standing.
                voice: patch.voice.as_ref().map(|_| element.voice.clone()),
                image_model: patch
                    .image_model
                    .as_ref()
                    .map(|_| element.image_model.clone()),
                ratio: patch.ratio.as_ref().map(|_| element.ratio),
                // Forms are written back whole; an element that held none is
                // undone by the empty list rather than by a null.
                variants: patch
                    .variants
                    .as_ref()
                    .map(|_| element.variants.clone().unwrap_or_default()),
                references: patch
                    .references
                    .as_ref()
                    .map(|_| element.references.clone()),
            };
            let mut next = story.clone();
            for held in next.elements.iter_mut() {
                if &held.id != element_id {
                    continue;
                }
                if let Some(name) = &patch.name {
                    held.name = name.trim().to_string();
                }
                if let Some(kind) = patch.kind {
                    held.kind = kind;
                }
                if let Some(description) = &patch.description {
                    held.description = description.clone();
                }
                if let Some(chapter_ids) = &patch.chapter_ids {
                    held.chapter_ids = chapter_ids.clone();
                }
                if let Some(voice) = &patch.voice {
                    held.voice = voice.clone();
                }
                if let Some(image_model) = &patch.image_model {
                    held.image_model = image_model
                        .as_ref()
                        .map(|model| model.trim().to_string())
                        .filter(|model| !model.is_empty());
                }
                if let Some(ratio) = &patch.ratio {
                    held.ratio = *ratio;
                }
                if let Some(variants) = &patch.variants {
                    held.variants = if variants.is_empty() {
                        None
                    } else {
                        Some(variants.clone())
                    };
                }
                if let Some(references) = &patch.references {
                    held.references = references.clone();
                }
            }
            check_story(&next)?;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryElement {
                    story_id: story_id.clone(),
                    element_id: element_id.clone(),
                    patch: previous,
                }],
            ))
        }
        DocumentCommand::UpdateStoryNarrator { story_id, narrator } => {
            let story = story_of(moka, story_id)?;
            if let Some(narrator) = narrator {
                check_voice(narrator)?;
            }
            let previous = story.narrator.clone();
            let mut next = story.clone();
            // A telling left without a voice of its own leaves the field off
            // rather than holding nothing: what it says then is that nobody
            // has said.
            next.narrator = narrator.clone();
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryNarrator {
                    story_id: story_id.clone(),
                    narrator: previous,
                }],
            ))
        }
        DocumentCommand::SetStoryActs {
            story_id,
            chapter_id,
            acts,
        } => {
            let story = story_of(moka, story_id)?;
            let chapter = story
                .chapters
                .iter()
                .find(|held| &held.id == chapter_id)
                .ok_or_else(story_target_invalid)?;
            if acts.len() > MAX_ACTS_PER_CHAPTER {
                return Err(CommandError::new("STORY_ACT_LIMIT", "Act limit reached"));
            }
            for act in acts {
                if act.keyframes.len() > MAX_KEYFRAMES_PER_ACT {
                    return Err(CommandError::new(
                        "STORY_KEYFRAME_LIMIT",
                        "Keyframe limit reached",
                    ));
                }
                if let Some(transition) = &act.transition {
                    if !(MIN_KEYFRAME_MS..=MAX_KEYFRAME_MS).contains(&transition.duration_ms) {
                        return Err(CommandError::new(
                            "VALIDATION_FAILED",
                            "Transition duration is out of range",
                        ));
                    }
                }
            }
            let held_acts: BTreeMap<&str, &StoryAct> = chapter
                .acts
                .iter()
                .map(|act| (act.id.as_str(), act))
                .collect();
            // A board written whole can carry a shot's picture waiver with it,
            // and a merge can join one act's shots to another's habit. A write
            // that would put a pictureless shot into a shot-at-a-time act is
            // refused; an act already in that state keeps it, so an older board
            // stays editable.
            for act in acts {
                if act.transition.is_some() {
                    continue;
                }
                let filming = act.shot_granularity.unwrap_or(story.shot_granularity);
                if filming != StoryShotGranularity::Keyframe || !act_has_pictureless_shot(act) {
                    continue;
                }
                let was = held_acts.get(act.id.as_str()).is_some_and(|before| {
                    before.shot_granularity.unwrap_or(story.shot_granularity)
                        == StoryShotGranularity::Keyframe
                        && act_has_pictureless_shot(before)
                });
                if !was {
                    return Err(story_granularity_pinned());
                }
            }
            let merged: Vec<StoryAct> = acts
                .iter()
                .map(|act| {
                    // A reference to an element that is no longer in the story
                    // is kept as it was written: the room draws it greyed out
                    // and says so, which is more use than a board that quietly
                    // lost the character it names.
                    let mut cleaned = act.clone();
                    let mut seen: BTreeSet<String> = BTreeSet::new();
                    cleaned.character_ids.retain(|id| seen.insert(id.clone()));
                    let mut seen: BTreeSet<String> = BTreeSet::new();
                    cleaned.prop_ids.retain(|id| seen.insert(id.clone()));
                    let Some(before) = held_acts.get(act.id.as_str()) else {
                        return cleaned;
                    };
                    let held_frames: BTreeMap<&str, &StoryKeyframe> = before
                        .keyframes
                        .iter()
                        .map(|keyframe| (keyframe.id.as_str(), keyframe))
                        .collect();
                    let keyframes: Vec<StoryKeyframe> = cleaned
                        .keyframes
                        .iter()
                        .map(|keyframe| match held_frames.get(keyframe.id.as_str()) {
                            Some(frame) => StoryKeyframe {
                                art: frame.art.clone(),
                                video: frame.video.clone(),
                                ..keyframe.clone()
                            },
                            None => keyframe.clone(),
                        })
                        .collect();
                    StoryAct {
                        video: before.video.clone(),
                        keyframes,
                        ..cleaned
                    }
                })
                .collect();
            let mut next = story.clone();
            if let Some(index) = next.chapters.iter().position(|held| &held.id == chapter_id) {
                next.chapters[index].acts = merged;
            }
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStoryActs {
                    story_id: story_id.clone(),
                    chapter_id: chapter_id.clone(),
                    acts: chapter.acts.clone(),
                }],
            ))
        }
        DocumentCommand::UpdateStoryAct {
            story_id,
            chapter_id,
            act_id,
            patch,
        } => {
            let story = story_of(moka, story_id)?;
            let act = story
                .act(chapter_id, act_id)
                .ok_or_else(story_target_invalid)?;
            if let Some(Some(plan)) = &patch.plan {
                if plan.chars().count() > MAX_ACT_PLAN_CHARS {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "The act's plan is longer than the story keeps",
                    ));
                }
            }
            if let Some(Some(model)) = &patch.video_model {
                let model = model.trim();
                if model.is_empty() || model.chars().count() > MODEL_REFERENCE_MAX {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "The act's video model is not a model name",
                    ));
                }
            }
            let previous = StoryActPatch {
                title: patch.title.as_ref().map(|_| act.title.clone()),
                summary: patch.summary.as_ref().map(|_| act.summary.clone()),
                plan: patch.plan.as_ref().map(|_| act.plan.clone()),
                continue_from_previous: patch
                    .continue_from_previous
                    .map(|_| act.continue_from_previous),
                character_ids: patch
                    .character_ids
                    .as_ref()
                    .map(|_| act.character_ids.clone()),
                scene_id: patch.scene_id.as_ref().map(|_| act.scene_id.clone()),
                prop_ids: patch.prop_ids.as_ref().map(|_| act.prop_ids.clone()),
                sound: patch.sound.as_ref().map(|_| act.sound.clone()),
                video_model: patch.video_model.as_ref().map(|_| act.video_model.clone()),
                voice_references: patch
                    .voice_references
                    .as_ref()
                    .map(|_| act.voice_references),
                shot_granularity: patch
                    .shot_granularity
                    .as_ref()
                    .map(|_| act.shot_granularity),
                transition: patch.transition.as_ref().map(|_| act.transition.clone()),
            };
            let mut next = story.clone();
            for chapter in next.chapters.iter_mut() {
                if &chapter.id != chapter_id {
                    continue;
                }
                for held in chapter.acts.iter_mut() {
                    if &held.id != act_id {
                        continue;
                    }
                    if let Some(title) = &patch.title {
                        held.title = title.clone();
                    }
                    if let Some(summary) = &patch.summary {
                        held.summary = summary.clone();
                    }
                    if let Some(plan) = &patch.plan {
                        held.plan = plan
                            .as_ref()
                            .map(|held| held.trim().to_string())
                            .filter(|held| !held.is_empty());
                    }
                    if let Some(on) = patch.continue_from_previous {
                        held.continue_from_previous = on;
                    }
                    if let Some(ids) = &patch.character_ids {
                        held.character_ids = ids.clone();
                    }
                    if let Some(scene) = &patch.scene_id {
                        held.scene_id = scene.clone();
                    }
                    if let Some(ids) = &patch.prop_ids {
                        held.prop_ids = ids.clone();
                    }
                    if let Some(sound) = &patch.sound {
                        held.sound = sound.clone();
                    }
                    if let Some(model) = &patch.video_model {
                        held.video_model = model.clone();
                    }
                    if let Some(on) = &patch.voice_references {
                        held.voice_references = *on;
                    }
                    if let Some(granularity) = &patch.shot_granularity {
                        held.shot_granularity = *granularity;
                    }
                    if let Some(transition) = &patch.transition {
                        held.transition = transition.clone();
                    }
                }
            }
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryAct {
                    story_id: story_id.clone(),
                    chapter_id: chapter_id.clone(),
                    act_id: act_id.clone(),
                    patch: previous,
                }],
            ))
        }
        DocumentCommand::UpdateStoryKeyframe {
            story_id,
            chapter_id,
            act_id,
            keyframe_id,
            patch,
        } => {
            let story = story_of(moka, story_id)?;
            let act = story
                .act(chapter_id, act_id)
                .ok_or_else(story_target_invalid)?;
            let keyframe = act
                .keyframes
                .iter()
                .find(|held| &held.id == keyframe_id)
                .ok_or_else(story_target_invalid)?;
            if patch.art_not_needed == Some(true)
                && act.shot_granularity.unwrap_or(story.shot_granularity)
                    == StoryShotGranularity::Keyframe
            {
                return Err(story_granularity_pinned());
            }
            if let Some(duration) = patch.duration_ms {
                if !(MIN_KEYFRAME_MS..=MAX_KEYFRAME_MS).contains(&duration) {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "Shot duration is out of range",
                    ));
                }
            }
            if let Some(dialogue) = &patch.dialogue {
                check_dialogue(dialogue)?;
            }
            if let Some(choices) = &patch.variant_choices {
                for (element_id, variant_id) in choices {
                    let element = story
                        .elements
                        .iter()
                        .find(|held| &held.id == element_id)
                        .ok_or_else(story_target_invalid)?;
                    if !element
                        .variants
                        .iter()
                        .flatten()
                        .any(|form| &form.id == variant_id)
                    {
                        return Err(story_target_invalid());
                    }
                }
            }
            if let Some(Some(model)) = &patch.image_model {
                let model = model.trim();
                if model.is_empty() || model.chars().count() > MODEL_REFERENCE_MAX {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "The frame's picture model is not a model name",
                    ));
                }
            }
            if let Some(Some(references)) = &patch.references {
                for reference in references {
                    let names_a_picture = reference
                        .asset_id
                        .as_deref()
                        .is_some_and(|held| !held.is_empty())
                        || reference
                            .element_id
                            .as_deref()
                            .is_some_and(|held| !held.is_empty());
                    if !names_a_picture {
                        return Err(CommandError::new(
                            "VALIDATION_FAILED",
                            "A shot's reference must name a picture",
                        ));
                    }
                }
            }
            let previous = StoryKeyframePatch {
                title: patch.title.as_ref().map(|_| keyframe.title.clone()),
                shot_size: patch.shot_size.map(|_| keyframe.shot_size),
                camera_move: patch.camera_move.map(|_| keyframe.camera_move),
                angle: patch.angle.map(|_| keyframe.angle),
                film_role: patch.film_role.map(|_| keyframe.film_role),
                content: patch.content.as_ref().map(|_| keyframe.content.clone()),
                motion: patch
                    .motion
                    .as_ref()
                    .map(|_| keyframe.motion.clone().unwrap_or_default()),
                dialogue: patch.dialogue.as_ref().map(|_| keyframe.dialogue.clone()),
                duration_ms: patch.duration_ms.map(|_| keyframe.duration_ms),
                art_not_needed: patch.art_not_needed.map(|_| keyframe.art_not_needed),
                variant_choices: patch
                    .variant_choices
                    .as_ref()
                    .map(|_| keyframe.variant_choices.clone()),
                image_model: patch
                    .image_model
                    .as_ref()
                    .map(|_| keyframe.image_model.clone()),
                references: patch
                    .references
                    .as_ref()
                    .map(|_| keyframe.references.clone()),
            };
            let mut next = story.clone();
            for chapter in next.chapters.iter_mut() {
                if &chapter.id != chapter_id {
                    continue;
                }
                for held in chapter.acts.iter_mut() {
                    if &held.id != act_id {
                        continue;
                    }
                    for frame in held.keyframes.iter_mut() {
                        if &frame.id != keyframe_id {
                            continue;
                        }
                        if let Some(title) = &patch.title {
                            frame.title = title.clone();
                        }
                        if let Some(shot_size) = patch.shot_size {
                            frame.shot_size = shot_size;
                        }
                        if let Some(camera_move) = patch.camera_move {
                            frame.camera_move = camera_move;
                        }
                        if let Some(angle) = patch.angle {
                            frame.angle = angle;
                        }
                        if let Some(film_role) = patch.film_role {
                            frame.film_role = film_role;
                        }
                        if let Some(content) = &patch.content {
                            frame.content = content.clone();
                        }
                        if let Some(motion) = &patch.motion {
                            frame.motion = if motion.trim().is_empty() {
                                None
                            } else {
                                Some(motion.clone())
                            };
                        }
                        if let Some(dialogue) = &patch.dialogue {
                            frame.dialogue = dialogue.clone();
                        }
                        if let Some(duration) = patch.duration_ms {
                            frame.duration_ms = duration;
                        }
                        if let Some(not_needed) = patch.art_not_needed {
                            frame.art_not_needed = not_needed;
                        }
                        if let Some(choices) = &patch.variant_choices {
                            frame.variant_choices = choices.clone();
                        }
                        if let Some(model) = &patch.image_model {
                            frame.image_model = model.clone();
                        }
                        if let Some(references) = &patch.references {
                            frame.references = references.clone();
                        }
                    }
                }
            }
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::UpdateStoryKeyframe {
                    story_id: story_id.clone(),
                    chapter_id: chapter_id.clone(),
                    act_id: act_id.clone(),
                    keyframe_id: keyframe_id.clone(),
                    patch: previous,
                }],
            ))
        }
        DocumentCommand::SetStoryVideoPromptOverrides { story_id, prompts } => {
            let story = story_of(moka, story_id)?;
            let mut previous: BTreeMap<String, Option<StoryPromptOverride>> = BTreeMap::new();
            for (ask_id, held) in prompts {
                if ask_id.trim().is_empty() || ask_id.chars().count() > MAX_VIDEO_PROMPT_KEY_LENGTH
                {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "A hand-written video prompt is filed under an invalid ask",
                    ));
                }
                if let Some(override_) = held {
                    check_prompt_override(override_, "video")?;
                }
                previous.insert(
                    ask_id.clone(),
                    story
                        .video_prompt_overrides
                        .as_ref()
                        .and_then(|held| held.get(ask_id))
                        .cloned(),
                );
            }
            let mut next = story.clone();
            let mut overrides = next.video_prompt_overrides.take().unwrap_or_default();
            for (ask_id, held) in prompts {
                match held {
                    Some(override_) => {
                        overrides.insert(ask_id.clone(), override_.clone());
                    }
                    None => {
                        overrides.remove(ask_id);
                    }
                }
            }
            if overrides.len() > MAX_VIDEO_PROMPT_OVERRIDES {
                return Err(CommandError::new(
                    "STORY_VIDEO_PROMPT_LIMIT",
                    "Hand-written video prompt limit reached",
                ));
            }
            // A telling with no hand-written words keeps no map at all.
            next.video_prompt_overrides = if overrides.is_empty() {
                None
            } else {
                Some(overrides)
            };
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStoryVideoPromptOverrides {
                    story_id: story_id.clone(),
                    prompts: previous,
                }],
            ))
        }
        DocumentCommand::SetStoryImagePromptOverrides { story_id, prompts } => {
            let story = story_of(moka, story_id)?;
            let mut previous: BTreeMap<String, Option<StoryPromptOverride>> = BTreeMap::new();
            for (ask_id, held) in prompts {
                if ask_id.trim().is_empty() || ask_id.chars().count() > MAX_VIDEO_PROMPT_KEY_LENGTH
                {
                    return Err(CommandError::new(
                        "VALIDATION_FAILED",
                        "A hand-written image prompt is filed under an invalid ask",
                    ));
                }
                if let Some(override_) = held {
                    check_prompt_override(override_, "image")?;
                }
                previous.insert(
                    ask_id.clone(),
                    story
                        .image_prompt_overrides
                        .as_ref()
                        .and_then(|held| held.get(ask_id))
                        .cloned(),
                );
            }
            let mut next = story.clone();
            let mut overrides = next.image_prompt_overrides.take().unwrap_or_default();
            for (ask_id, held) in prompts {
                match held {
                    Some(override_) => {
                        overrides.insert(ask_id.clone(), override_.clone());
                    }
                    None => {
                        overrides.remove(ask_id);
                    }
                }
            }
            if overrides.len() > MAX_VIDEO_PROMPT_OVERRIDES {
                return Err(CommandError::new(
                    "STORY_IMAGE_PROMPT_LIMIT",
                    "Hand-written image prompt limit reached",
                ));
            }
            // A telling with no hand-written words keeps no map at all.
            next.image_prompt_overrides = if overrides.is_empty() {
                None
            } else {
                Some(overrides)
            };
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStoryImagePromptOverrides {
                    story_id: story_id.clone(),
                    prompts: previous,
                }],
            ))
        }
        DocumentCommand::SetStorySlot {
            story_id,
            target,
            slot,
            read,
        } => {
            let story = story_of(moka, story_id)?;
            let previous = story.slot(target)?;
            if let Some(read) = read {
                check_voice_read(read)?;
            }
            // What the entry said before this write, so that the undo of
            // replacing one reading with another brings the old words and
            // their tone back.
            let before = story.voice_take(target);
            let said = read.clone().or_else(|| {
                before.as_ref().map(|take| StoryVoiceRead {
                    text: take.text.clone(),
                    voice: take.voice.clone(),
                })
            });
            let next = story.with_slot(target, check_slot(slot.clone()), said);
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStorySlot {
                    story_id: story_id.clone(),
                    target: target.clone(),
                    slot: previous,
                    read: before.map(|take| StoryVoiceRead {
                        text: take.text,
                        voice: take.voice,
                    }),
                }],
            ))
        }
        DocumentCommand::ConfirmStoryStep {
            story_id,
            step,
            confirmed,
        } => {
            let story = story_of(moka, story_id)?;
            let mut steps = story.confirmed_steps.clone();
            if *confirmed {
                if !steps.contains(step) {
                    steps.push(*step);
                }
            } else {
                steps.retain(|held| held != step);
            }
            // Kept in telling order rather than in the order the presses came,
            // so a document confirmed step by step reads as the telling does.
            steps.sort();
            steps.dedup();
            let mut next = story.clone();
            next.confirmed_steps = steps;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::ConfirmStoryStep {
                    story_id: story_id.clone(),
                    step: *step,
                    confirmed: !*confirmed,
                }],
            ))
        }
        DocumentCommand::SetStoryEdit { story_id, patch } => {
            let story = story_of(moka, story_id)?;
            if let Some(Some(timeline_id)) = &patch.timeline_id {
                let held = moka
                    .timelines
                    .iter()
                    .flatten()
                    .any(|timeline| &timeline.id == timeline_id);
                if !held {
                    return Err(CommandError::new(
                        "TIMELINE_NOT_FOUND",
                        "Timeline not found",
                    ));
                }
            }
            let shaped_digest = |digest: &str| {
                digest.len() == 8
                    && digest
                        .chars()
                        .all(|at| at.is_ascii_digit() || ('a'..='f').contains(&at))
            };
            for cut in patch.chapter_cuts.iter().flatten().flatten() {
                let held = moka
                    .timelines
                    .iter()
                    .flatten()
                    .any(|timeline| timeline.id == cut.timeline_id);
                if !held {
                    return Err(CommandError::new(
                        "TIMELINE_NOT_FOUND",
                        "Timeline not found",
                    ));
                }
                if let Some(digest) = &cut.assembled_digest {
                    if !shaped_digest(digest) {
                        return Err(CommandError::new(
                            "VALIDATION_FAILED",
                            "An assembly's digest is eight hexadecimal digits",
                        ));
                    }
                }
            }
            let previous = StoryEditPatch {
                timeline_id: patch
                    .timeline_id
                    .as_ref()
                    .map(|_| story.edit.timeline_id.clone()),
                clip_by_act: patch
                    .clip_by_act
                    .as_ref()
                    .map(|_| story.edit.clip_by_act.clone()),
                assembled_digest: patch
                    .assembled_digest
                    .as_ref()
                    .map(|_| story.edit.assembled_digest.clone()),
                chapter_cuts: patch
                    .chapter_cuts
                    .as_ref()
                    .map(|_| story.edit.chapter_cuts.clone()),
            };
            let mut edit = story.edit.clone();
            if let Some(timeline_id) = &patch.timeline_id {
                edit.timeline_id = timeline_id.clone();
            }
            if let Some(clips) = &patch.clip_by_act {
                edit.clip_by_act = clips.clone();
            }
            if let Some(digest) = &patch.assembled_digest {
                if let Some(digest) = digest {
                    if !shaped_digest(digest) {
                        return Err(CommandError::new(
                            "VALIDATION_FAILED",
                            "An assembly's digest is eight hexadecimal digits",
                        ));
                    }
                }
                edit.assembled_digest = digest.clone();
            }
            if let Some(cuts) = &patch.chapter_cuts {
                edit.chapter_cuts = cuts.clone();
            }
            let mut next = story.clone();
            next.edit = edit;
            Ok((
                replace_story(moka, next),
                vec![DocumentCommand::SetStoryEdit {
                    story_id: story_id.clone(),
                    patch: previous,
                }],
            ))
        }
        _ => Err(CommandError::new(
            "VALIDATION_FAILED",
            "Not a story command",
        )),
    }
}

#[cfg(test)]
mod outline_revision_tests {
    use super::*;

    fn chapter(title: &str, synopsis: &str) -> StoryChapter {
        StoryChapter {
            id: "chapter-1".into(),
            title: title.into(),
            synopsis: synopsis.into(),
            target_duration_ms: 60_000,
            acts: Vec::new(),
            revision: 1,
            board_revision: None,
            board_outline: None,
            outline_locked: false,
        }
    }

    fn act() -> StoryAct {
        StoryAct {
            id: "act-1".into(),
            title: String::new(),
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
            keyframes: Vec::new(),
            video: StorySlot::default(),
            shot_granularity: None,
            voice: None,
            music: None,
            video_model: None,
            voice_references: None,
            transition: None,
        }
    }

    #[test]
    fn counts_only_new_words_as_a_revision() {
        let held = chapter("一", "旧");
        assert_eq!(revise_chapter(&held, &chapter("一", "旧")).revision, 1);
        let revised = revise_chapter(&held, &chapter("一", "新"));
        assert_eq!(revised.revision, 2);
        // A chapter with no board keeps its two revisions together.
        assert_eq!(revised.board_revision, Some(2));
        assert!(revised.board_outline.is_none());
    }

    #[test]
    fn keeps_the_outline_a_board_was_written_from() {
        let mut held = chapter("一", "旧");
        held.acts = vec![act()];
        let revised = revise_chapter(&held, &chapter("一", "新"));
        assert_eq!(revised.revision, 2);
        assert_eq!(revised.board_revision, Some(1));
        assert_eq!(revised.board_outline.unwrap().synopsis, "旧");
    }

    #[test]
    fn keeps_the_older_board_outline_across_later_revisions() {
        let mut held = chapter("一", "旧");
        held.acts = vec![act()];
        let once = revise_chapter(&held, &chapter("一", "二稿"));
        let twice = revise_chapter(&once, &chapter("一", "三稿"));
        assert_eq!(twice.revision, 3);
        assert_eq!(twice.board_revision, Some(1));
        assert_eq!(twice.board_outline.unwrap().synopsis, "旧");
    }
}

#[cfg(test)]
mod target_key_tests {
    use super::*;

    #[test]
    fn spells_every_target_exactly_like_typescript() {
        assert_eq!(
            target_key(&StorySlotTarget::Element {
                element_id: "e1".into(),
                view: StoryElementView::Main,
                variant_id: None,
            }),
            "element:main:e1"
        );
        assert_eq!(
            target_key(&StorySlotTarget::Element {
                element_id: "e1".into(),
                view: StoryElementView::Turnaround,
                variant_id: Some("v1".into()),
            }),
            "element:turnaround:e1:v1"
        );
        assert_eq!(
            target_key(&StorySlotTarget::Keyframe {
                chapter_id: "c".into(),
                act_id: "a".into(),
                keyframe_id: "k".into(),
            }),
            "keyframe:c:a:k"
        );
        assert_eq!(
            target_key(&StorySlotTarget::ActVideo {
                chapter_id: "c".into(),
                act_id: "a".into(),
            }),
            "actVideo:c:a"
        );
        assert_eq!(
            target_key(&StorySlotTarget::KeyframeVideo {
                chapter_id: "c".into(),
                act_id: "a".into(),
                keyframe_id: "k".into(),
            }),
            "keyframeVideo:c:a:k"
        );
        assert_eq!(
            target_key(&StorySlotTarget::ActVoice {
                chapter_id: "c".into(),
                act_id: "a".into(),
            }),
            "actVoice:c:a"
        );
        assert_eq!(
            target_key(&StorySlotTarget::LineVoice {
                chapter_id: "c".into(),
                act_id: "a".into(),
                keyframe_id: "k".into(),
                line_id: "l".into(),
            }),
            "lineVoice:c:a:k:l"
        );
        assert_eq!(
            target_key(&StorySlotTarget::ActMusic {
                chapter_id: "c".into(),
                act_id: "a".into(),
            }),
            "actMusic:c:a"
        );
    }
}

#[cfg(test)]
mod effective_link_tests {
    use super::*;
    use crate::commands::make_node;
    use crate::{
        CanvasDocument, NodeKind, ProjectMetadata, ResourceRegistry, WorkflowNode,
        MOKA_FILE_VERSION,
    };

    const NOW: &str = "2026-01-01T00:00:00Z";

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
            schema_version: STORY_SCHEMA_VERSION,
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
                            text: "Words".into(),
                            tone: None,
                        }],
                        duration_ms: 1_000,
                        art: StorySlot::default(),
                        art_not_needed: false,
                        video: StorySlot::default(),
                        voices: Some(vec![StoryVoiceTake {
                            line_id: "line-1".into(),
                            text: "Words".into(),
                            voice: "velvet".into(),
                            slot: StorySlot::default(),
                        }]),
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
            elements: Vec::new(),
            shot_granularity: StoryShotGranularity::Act,
            max_reference_images: REFERENCE_IMAGES_DEFAULT,
            confirmed_steps: Vec::new(),
            edit: StoryEdit::default(),
            narrator: None,
            video_prompt_overrides: None,
            image_prompt_overrides: None,
            created_at: NOW.into(),
            updated_at: NOW.into(),
        }
    }

    fn production_link() -> StoryNodeLink {
        StoryNodeLink {
            story_id: "story-1".into(),
            target: line_target(),
            mode: StoryLinkMode::Production,
            take_set: None,
            projected_digest: Some("projection".into()),
        }
    }

    fn project() -> MokaFile {
        let mut node: WorkflowNode = make_node(NodeKind::Audio, "Voice".into(), 0.0, 0.0);
        node.id = "voice".into();
        node.story = Some(production_link());
        let mut canvas = CanvasDocument::empty("canvas-1".into(), "Canvas".into());
        canvas.story_id = Some("story-1".into());
        canvas.nodes = vec![node];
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
            resources: ResourceRegistry::default(),
            folders: None,
            timelines: None,
            stories: Some(vec![story()]),
            director_scenes: None,
            canvas: vec![canvas],
        }
    }

    fn live_mode(moka: &MokaFile) -> StoryLinkMode {
        let link = moka.canvas[0].nodes[0].story.as_ref().unwrap();
        effective_link_mode(
            moka.stories
                .iter()
                .flatten()
                .find(|story| story.id == link.story_id),
            link,
        )
    }

    #[test]
    fn deleting_a_story_only_derives_draft_and_undo_restores_production() {
        let moka = project();
        let original = moka.canvas[0].nodes[0].story.clone();
        assert_eq!(live_mode(&moka), StoryLinkMode::Production);

        let (removed, inverse) = apply_story_command(
            &moka,
            &DocumentCommand::RemoveStory {
                story_id: "story-1".into(),
            },
        )
        .unwrap();
        assert_eq!(removed.canvas[0].nodes[0].story, original);
        assert_eq!(live_mode(&removed), StoryLinkMode::Draft);

        let (restored, _) = apply_story_command(&removed, &inverse[0]).unwrap();
        assert_eq!(restored, moka);
        assert_eq!(live_mode(&restored), StoryLinkMode::Production);
    }

    #[test]
    fn deleting_a_chapter_restores_its_board_on_undo() {
        let moka = project();
        let (removed, inverse) = apply_story_command(
            &moka,
            &DocumentCommand::SetStoryChapters {
                story_id: "story-1".into(),
                chapters: Vec::new(),
            },
        )
        .unwrap();
        assert!(removed.stories.as_ref().unwrap()[0].chapters.is_empty());
        assert_eq!(live_mode(&removed), StoryLinkMode::Draft);

        let mut restored = removed;
        for command in inverse {
            restored = apply_story_command(&restored, &command).unwrap().0;
        }
        assert_eq!(restored, moka);
        assert_eq!(live_mode(&restored), StoryLinkMode::Production);
    }

    #[test]
    fn strict_line_voice_requires_the_dialogue_line_not_just_its_old_take() {
        let mut moka = project();
        let keyframe = &mut moka.stories.as_mut().unwrap()[0].chapters[0].acts[0].keyframes[0];
        assert!(!keyframe.voices.as_ref().unwrap().is_empty());
        keyframe.dialogue.clear();

        let valid = story();
        let story = &moka.stories.as_ref().unwrap()[0];
        assert_eq!(
            story.strict_target(&line_target()).unwrap_err().code,
            "STORY_TARGET_INVALID"
        );
        assert_eq!(live_mode(&moka), StoryLinkMode::Draft);
        assert_eq!(
            moka.canvas[0].nodes[0].story.as_ref().unwrap().mode,
            StoryLinkMode::Production,
            "deriving an effective mode never rewrites the stored link"
        );

        let mut draft = production_link();
        draft.mode = StoryLinkMode::Draft;
        assert_eq!(
            effective_link_mode(Some(&valid), &draft),
            StoryLinkMode::Draft,
            "a draft is not promoted merely because its target is live"
        );
    }
}
