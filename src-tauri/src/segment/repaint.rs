//! Repainting one stretch of a film and filing the whole new film on the card.
//!
//! A card holds a film; a reader marks a stretch of it and asks for that
//! stretch to be filmed again. What comes back is not the stretch alone — it
//! is the whole film with the stretch replaced, because a card shows a film
//! and a story takes a film, and half a film is neither. The original stays
//! where it was: the new film joins the card's candidates and takes nothing
//! over, so choosing it is [`crate::story::adopt`]'s business exactly as it is
//! for a result a model made from scratch.
//!
//! Two paths lead there, and which one is taken is the model's own word, read
//! from its converter's declarations rather than guessed at:
//!
//! - a protocol that edits video and takes a time range is handed the film
//!   itself and the stretch, and answers with whatever it answers with —
//!   the whole film if it does that, and only the stretch if it does not, in
//!   which case it is spliced back in here;
//! - a protocol that edits video but takes no time range is handed the stretch
//!   this machine cut out of the film, and its answer is spliced back in.
//!
//! A protocol that declares no video editing at all is refused before anything
//! is cut or asked for, naming what it does declare.
//!
//! Nothing here asks for a model the card was not already using unless the
//! request names one, and nothing here changes the card's stamp, its current
//! result or any story.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::render::{self, Film, RenderError, Sound, Splice};
use crate::converter::registry::{declared_features, Features};
use crate::domain::{
    new_id, now_iso, AssetId, AssetProvenance, Capability, DocumentCommand, NodeKind, NodePatch,
    ResourceEntry, ResultSlot, ResultSlotSource, ResultSlotStatus, WorkflowNode,
};
use crate::generate::{
    file_incoming, Cancel, Gateway, GenerateInput, GenerateRequest, GenerateResult, Incoming,
    InputRole, ProviderError, TaskState,
};
use crate::imaging::local::{file_candidates, node_of, LOCAL_SOURCE_KIND};
use crate::project::store::FsProjectStore;
use crate::project::{ProjectError, ProjectStore};
use crate::workflow::digest::{canonical_json, fnv1a64};

/// The tool a repainted candidate's source names, beside the local kind.
pub const SEGMENT_TOOL: &str = "segmentSplice";

/// The version a repaint's digest is taken under.
///
/// Its own name rather than the picture tools': the two are identities of
/// different asks, and a change to one must not silently read as the other.
pub const SEGMENT_DIGEST_VERSION: &str = "canvas-segment-splice:v1";

/// The card holds no film to repaint.
pub const SEGMENT_NO_FILM: &str = "SEGMENT_NO_FILM";

/// The stretch asked for is not a stretch of the film: empty, before its
/// start, or past its end.
pub const SEGMENT_RANGE_INVALID: &str = "SEGMENT_RANGE_INVALID";

/// The film has no length on record, so no stretch of it can be spoken for.
pub const SEGMENT_DURATION_UNKNOWN: &str = "SEGMENT_DURATION_UNKNOWN";

/// The model behind the ask declares no way to repaint a stretch of a film.
pub const SEGMENT_MODEL_UNSUPPORTED: &str = "SEGMENT_MODEL_UNSUPPORTED";

/// The repainted stretch came back a different length from the one it
/// replaces, and nobody asked for it to be retimed.
pub const SEGMENT_DURATION_MISMATCH: &str = "SEGMENT_DURATION_MISMATCH";

/// The renderer could not cut, measure or splice.
pub const SEGMENT_RENDER_FAILED: &str = "SEGMENT_RENDER_FAILED";

/// What an answer may differ by before it is called a different length, when
/// the film's own frame rate cannot be read: one frame at twenty-five a
/// second.
const FALLBACK_FRAME_MS: i64 = 40;

/// How long between two looks at a shot being filmed.
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// What a reader may say about a repainted stretch that came back the wrong
/// length.
///
/// A repaint that changes the pace of a stretch is a decision, not a repair:
/// it is asked for by name, and the stretch's real speed is what a reader is
/// shown before they do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Retime {
    /// Stretch or squeeze the answer onto the stretch it replaces.
    KeepOriginal,
}

/// Which way the work is done, decided by what the model declares.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SegmentPath {
    /// The model is handed the film and the stretch, and edits it itself.
    Native,
    /// The stretch is cut out here, repainted, and spliced back in.
    CutAndRepaint,
}

/// One ask: which card, which stretch, and how to repaint it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRepaintRequest {
    /// Answer with what would be done rather than doing it.
    #[serde(default)]
    pub dry_run: bool,
    pub canvas_id: String,
    pub node_id: String,
    /// Milliseconds from the start of the film.
    pub in_ms: i64,
    pub out_ms: i64,
    /// A model configuration id. Empty or absent means the card's own.
    #[serde(default)]
    pub model: Option<String>,
    /// Whether the original film's sound stays. Absent means it does: a
    /// repaint that replaced the sound under a line of dialogue would be a
    /// different film from the one that was asked for.
    #[serde(default)]
    pub keep_original_audio: Option<bool>,
    /// What to do when the answer is not the length that was cut.
    #[serde(default)]
    pub retime: Option<Retime>,
}

/// What would be done, before anything is done.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentPreflight {
    pub path: SegmentPath,
    pub source_asset_id: AssetId,
    pub duration_ms: i64,
    pub in_ms: i64,
    pub out_ms: i64,
    /// The model configuration the work would be asked through.
    pub model: String,
    pub keeps_original_audio: bool,
    /// How long the finished film is expected to be.
    pub expected_output_ms: i64,
    pub warnings: Vec<String>,
}

/// What the card holds once the film is filed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentReport {
    /// The whole list the card now carries, numbered as it stands.
    pub slots: Vec<ResultSlot>,
    /// The new film. One file, because a repaint's answer is one film.
    pub entries: Vec<ResourceEntry>,
    pub revision: i32,
    pub updated_at: String,
}

/// What a repaint answered with.
#[derive(Debug)]
pub enum SegmentOutcome {
    /// Nothing was done; this is what would be.
    Preflight(SegmentPreflight),
    /// The work was done and the new film filed on the card.
    Filed(SegmentReport),
}

/// A repaint that could not be made, with the reason in a shape a client can
/// branch on and the numbers it needs to say what was wrong.
#[derive(Debug)]
pub struct SegmentError {
    code: &'static str,
    message: String,
    details: Option<Value>,
}

impl SegmentError {
    fn refusal(code: &'static str, message: impl Into<String>, details: Option<Value>) -> Self {
        Self {
            code,
            message: message.into(),
            details,
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn details(&self) -> Option<&Value> {
        self.details.as_ref()
    }
}

impl std::fmt::Display for SegmentError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SegmentError {}

impl From<ProjectError> for SegmentError {
    fn from(error: ProjectError) -> Self {
        Self::refusal(error.code(), error.to_string(), None)
    }
}

impl From<std::io::Error> for SegmentError {
    fn from(error: std::io::Error) -> Self {
        Self::refusal("INTERNAL", format!("I/O error: {error}"), None)
    }
}

impl From<ProviderError> for SegmentError {
    fn from(error: ProviderError) -> Self {
        Self::refusal(error.code(), error.to_string(), error.details())
    }
}

impl From<RenderError> for SegmentError {
    fn from(error: RenderError) -> Self {
        Self::refusal(SEGMENT_RENDER_FAILED, error.message().to_string(), None)
    }
}

/// What one repaint works with: the open project, the gateway every
/// generation goes through, and the renderer this machine resolved.
pub struct RepaintContext<'a> {
    pub session: &'a Arc<FsProjectStore>,
    pub gateway: &'a Gateway,
    pub program: Option<&'a Path>,
}

/// Answers a repaint: what would be done, or the film that was made.
pub async fn repaint(
    context: &RepaintContext<'_>,
    request: SegmentRepaintRequest,
) -> Result<SegmentOutcome, SegmentError> {
    let plan = plan(context, &request).await?;
    if request.dry_run {
        return Ok(SegmentOutcome::Preflight(plan.preflight()));
    }
    execute(context, &request, plan).await
}

/// Everything the work needs, settled before anything is cut or asked for.
struct Plan {
    film: AssetId,
    entry: ResourceEntry,
    source: PathBuf,
    duration_ms: i64,
    in_ms: i64,
    out_ms: i64,
    path: SegmentPath,
    /// The resolved model configuration id, which is what the answer names.
    model: String,
    features: Features,
    keeps_original_audio: bool,
    warnings: Vec<String>,
    /// The prompt the card itself carries.
    prompt: String,
    /// The parameters the card itself carries.
    params: Map<String, Value>,
}

impl Plan {
    fn preflight(&self) -> SegmentPreflight {
        SegmentPreflight {
            path: self.path,
            source_asset_id: self.film.clone(),
            duration_ms: self.duration_ms,
            in_ms: self.in_ms,
            out_ms: self.out_ms,
            model: self.model.clone(),
            keeps_original_audio: self.keeps_original_audio,
            // Head, a stretch of the same length, and tail: the film that was
            // asked for is the film that comes back.
            expected_output_ms: self.duration_ms,
            warnings: self.warnings.clone(),
        }
    }
}

/// Settles the whole ask: which film, which stretch, which model, which path.
async fn plan(
    context: &RepaintContext<'_>,
    request: &SegmentRepaintRequest,
) -> Result<Plan, SegmentError> {
    let opened = current(context.session.as_ref()).await?;
    let node = node_of(&opened.moka, &request.canvas_id, &request.node_id)?;
    let film = current_film(node)?;
    let file = context.session.asset_file(&film, None).await?;
    let mime = file.entry.mime.clone().unwrap_or_default();
    if !mime.starts_with("video/") {
        return Err(SegmentError::refusal(
            "UNSUPPORTED_MEDIA_TYPE",
            format!(
                "A repaint works on a film; \"{}\" is {mime}",
                file.entry.name
            ),
            Some(json!({ "mime": mime })),
        ));
    }
    let Some(duration_ms) = file
        .entry
        .probe
        .as_ref()
        .and_then(|probe| probe.duration_ms)
    else {
        return Err(SegmentError::refusal(
            SEGMENT_DURATION_UNKNOWN,
            format!(
                "\"{}\" has no length on record, so no stretch of it can be repainted: import or replace the file so its duration is read again",
                file.entry.name
            ),
            Some(json!({ "durationMs": Value::Null })),
        ));
    };
    check_range(request.in_ms, request.out_ms, duration_ms, &file.entry.name)?;

    let spec = node.data.generation.as_ref();
    let prompt = spec.map(|spec| spec.prompt.clone()).unwrap_or_default();
    let params = spec
        .and_then(|spec| spec.params.as_ref())
        .and_then(|params| params.as_object())
        .cloned()
        .unwrap_or_default();
    let named = request
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_string)
        .or_else(|| {
            spec.map(|spec| spec.model.trim().to_string())
                .filter(|model| !model.is_empty())
        })
        .unwrap_or_default();

    // Resolved through the gateway rather than read off the document, so the
    // model a preflight names is the model a generation would be placed with —
    // the default for the capability included, and the routing of its scenes.
    let prepared = context
        .gateway
        .prepare(GenerateRequest {
            capability: Capability::Video,
            model: named.clone(),
            prompt: prompt.clone(),
            params: params.clone(),
            ..GenerateRequest::default()
        })
        .await
        .map_err(|error| unresolvable(&named, error))?;
    let model = prepared.model.config_id.clone();
    let features = declared_features(&prepared.model.protocol);
    let path = path_for(&features).ok_or_else(|| {
        SegmentError::refusal(
            SEGMENT_MODEL_UNSUPPORTED,
            format!(
                "The model {model} (protocol {}) declares no way to repaint a stretch of a film: it declares {}",
                prepared.model.protocol.wire_name(),
                declared_words(&features)
            ),
            Some(json!({
                "model": model,
                "protocol": prepared.model.protocol.wire_name(),
                "declares": declared_map(&features),
            })),
        )
    })?;
    if path == SegmentPath::CutAndRepaint && context.program.is_none() {
        return Err(SegmentError::refusal(
            "FFMPEG_UNAVAILABLE",
            format!(
                "{} has to be cut out of the film before it can be repainted, and this machine has no renderer: {}",
                file.entry.name,
                crate::clip::locate::UNAVAILABLE_REASON
            ),
            Some(json!({ "path": path })),
        ));
    }

    let keeps_original_audio = request.keep_original_audio != Some(false);
    let mut warnings = Vec::new();
    if prompt.trim().is_empty() {
        warnings.push(
            "The card carries no prompt, so the repaint has only the stretch itself to go on."
                .to_string(),
        );
    }
    if !features.duration_control {
        warnings.push(
            "This model cannot be asked for a length, so the repainted stretch may come back longer or shorter than the one it replaces; a splice refuses that unless retime is asked for."
                .to_string(),
        );
    }
    if !keeps_original_audio {
        warnings.push(
            "The repainted stretch keeps its own sound, so the film's original audio is not carried over it."
                .to_string(),
        );
    }

    Ok(Plan {
        film,
        entry: file.entry,
        source: file.path,
        duration_ms,
        in_ms: request.in_ms,
        out_ms: request.out_ms,
        path,
        model,
        features,
        keeps_original_audio,
        warnings,
        prompt,
        params,
    })
}

/// Which path a model's declarations allow, if any.
fn path_for(features: &Features) -> Option<SegmentPath> {
    if !features.video_edit {
        return None;
    }
    Some(if features.time_range {
        SegmentPath::Native
    } else {
        SegmentPath::CutAndRepaint
    })
}

/// What a model does declare, in words, for a refusal that has to say it.
fn declared_words(features: &Features) -> String {
    let mut declared: Vec<&str> = Vec::new();
    if features.video_edit {
        declared.push("videoEdit");
    }
    if features.time_range {
        declared.push("timeRange");
    }
    if features.duration_control {
        declared.push("durationControl");
    }
    if features.audio_reference {
        declared.push("audioReference");
    }
    if features.image_input {
        declared.push("imageInput");
    }
    if features.mask {
        declared.push("mask");
    }
    if features.job {
        declared.push("job");
    }
    if features.tool_calling {
        declared.push("toolCalling");
    }
    if features.needs_voice {
        declared.push("needsVoice");
    }
    if features.needs_reference_audio {
        declared.push("needsReferenceAudio");
    }
    if declared.is_empty() {
        "nothing".to_string()
    } else {
        declared.join(", ")
    }
}

/// The same declarations as a client reads them, for a refusal's details.
fn declared_map(features: &Features) -> Value {
    json!({
        "videoEdit": features.video_edit,
        "timeRange": features.time_range,
        "durationControl": features.duration_control,
    })
}

/// A model that cannot be resolved at all declares nothing to repaint with.
fn unresolvable(named: &str, error: ProviderError) -> SegmentError {
    let code = error.code();
    let asked = if named.is_empty() {
        "no video model is configured".to_string()
    } else {
        format!("model {named} could not be resolved")
    };
    match code {
        "PROVIDER_NOT_CONFIGURED"
        | "MODEL_CAPABILITY_MISMATCH"
        | "MODEL_SCENE_UNCONFIGURED"
        | "NOT_FOUND" => SegmentError::refusal(
            SEGMENT_MODEL_UNSUPPORTED,
            format!("A repaint needs a video model that edits video, and {asked}: {error}"),
            Some(json!({ "model": named, "reason": error.to_string() })),
        ),
        _ => SegmentError::from(error),
    }
}

/// The stretch a reader asked for, checked against the film it is a stretch of.
fn check_range(in_ms: i64, out_ms: i64, duration_ms: i64, name: &str) -> Result<(), SegmentError> {
    if in_ms >= 0 && in_ms < out_ms && out_ms <= duration_ms {
        return Ok(());
    }
    let why = if in_ms >= out_ms {
        format!("the stretch {in_ms}–{out_ms} ms is empty")
    } else if in_ms < 0 {
        format!("{in_ms} ms is before the start of the film")
    } else {
        format!("{out_ms} ms is past the end of the film")
    };
    Err(SegmentError::refusal(
        SEGMENT_RANGE_INVALID,
        format!(
            "\"{name}\" runs {duration_ms} ms, and {why}; a repaint needs 0 <= inMs < outMs <= {duration_ms}"
        ),
        Some(json!({ "inMs": in_ms, "outMs": out_ms, "durationMs": duration_ms })),
    ))
}

/// The film the card shows, which is the one a repaint works on.
///
/// The primary result when a run made one, and otherwise the file the card
/// holds. A card of another kind, or one holding nothing, is refused here
/// rather than handed to a renderer that would say it more obscurely.
fn current_film(node: &WorkflowNode) -> Result<AssetId, SegmentError> {
    if node.kind != NodeKind::Video {
        return Err(SegmentError::refusal(
            "UNSUPPORTED_MEDIA_TYPE",
            format!(
                "card {} is a {} card, and a repaint works on a film",
                node.id,
                node.kind.as_str()
            ),
            None,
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
            SegmentError::refusal(
                SEGMENT_NO_FILM,
                format!(
                    "card {} holds no film to repaint: it shows no result and has no file of its own",
                    node.id
                ),
                None,
            )
        })
}

/// Does the work: cut or hand over the stretch, ask for it again, and put the
/// answer back into a whole film.
async fn execute(
    context: &RepaintContext<'_>,
    request: &SegmentRepaintRequest,
    plan: Plan,
) -> Result<SegmentOutcome, SegmentError> {
    let root = context.session.project_root().await?;
    let scratch = Scratch::new(&root)?;
    // Measured once and used for the splice's shape and for what counts as the
    // same length: the film this machine holds, not what a provider says
    // about its own answer.
    let Some(program) = context.program else {
        return Err(no_renderer(&plan.entry.name));
    };
    let source = render::inspect(program, &plan.source).await?;
    let tolerance = source.frame_ms().unwrap_or(FALLBACK_FRAME_MS);
    let asked_ms = request.out_ms - request.in_ms;

    let mut cut_ms = None;
    let answer = match plan.path {
        SegmentPath::CutAndRepaint => {
            let cut = scratch.path.join("window.mp4");
            render::cut(program, &plan.source, request.in_ms, request.out_ms, &cut).await?;
            let cut_film = render::inspect(program, &cut).await?;
            cut_ms = Some(cut_film.duration_ms);
            // The stretch travels to the model as an asset of the project, the
            // only thing a gateway will carry: it is filed, used, and taken
            // back again so that a stretch nobody asked to keep does not stay
            // on the shelf.
            let mut filed = file_incoming(
                context.session.as_ref(),
                vec![Incoming {
                    name: window_name(&plan.entry.name, request.in_ms, request.out_ms),
                    bytes: tokio::fs::read(&cut).await?,
                    mime: "video/mp4".to_string(),
                    category_hint: None,
                    provenance: provenance(
                        "segmentCut",
                        &plan.film,
                        json!({
                            "inMs": request.in_ms,
                            "outMs": request.out_ms,
                        }),
                    ),
                }],
            )
            .await?;
            let Some(window_entry) = filed.pop() else {
                return Err(SegmentError::refusal(
                    "INTERNAL",
                    "the stretch was cut but nothing was filed",
                    None,
                ));
            };
            let answered = ask(
                context,
                &plan,
                request,
                GenerateInput {
                    role: InputRole::ControlVideo,
                    asset_id: window_entry.id.clone(),
                    window: None,
                    frame: None,
                },
                asked_seconds(&plan, asked_ms),
            )
            .await;
            // The stretch has served its purpose whichever way the ask went.
            let _ = context.session.remove_asset(&window_entry.id).await;
            answered?
        }
        SegmentPath::Native => {
            // The film itself travels, with the stretch named in the ask: a
            // protocol that takes a time range cuts it on the far side.
            ask(
                context,
                &plan,
                request,
                GenerateInput {
                    role: InputRole::ControlVideo,
                    asset_id: plan.film.clone(),
                    window: None,
                    frame: None,
                },
                asked_seconds(&plan, plan.duration_ms),
            )
            .await?
        }
    };

    let repainted = write_answer(&scratch.path, &answer).await?;
    // Decoded whole before anything is spliced: a file that will not decode is
    // not a film to cut into, whatever the provider called it.
    let answered = render::inspect(program, &repainted).await?;
    // The length the answer has to land on: what was actually cut out where
    // this machine cut it, and the stretch that was asked for where the model
    // was handed the film itself.
    let replaces_ms = cut_ms.unwrap_or(asked_ms);
    let whole = if plan.path == SegmentPath::Native
        && (answered.duration_ms - source.duration_ms).abs() <= tolerance
    {
        // A native answer that is the whole film is already the film.
        tokio::fs::read(&repainted).await?
    } else {
        splice_back(
            context,
            program,
            &plan,
            request,
            &scratch.path,
            &repainted,
            &source,
            &answered,
            replaces_ms,
            tolerance,
        )
        .await?
    };

    let mut entries = file_incoming(
        context.session.as_ref(),
        vec![Incoming {
            name: film_name(&plan.entry.name, request.in_ms, request.out_ms),
            bytes: whole,
            mime: "video/mp4".to_string(),
            category_hint: None,
            provenance: provenance(
                SEGMENT_TOOL,
                &plan.film,
                json!({
                    "inMs": request.in_ms,
                    "outMs": request.out_ms,
                    "model": plan.model,
                    "keepsOriginalAudio": plan.keeps_original_audio,
                }),
            ),
        }],
    )
    .await?;
    let Some(entry) = entries.pop() else {
        return Err(SegmentError::refusal(
            "INTERNAL",
            "the film was made but nothing was filed",
            None,
        ));
    };

    let report = file_candidate(context.session.as_ref(), request, &plan, &entry).await?;
    Ok(SegmentOutcome::Filed(report))
}

/// Puts the repainted stretch back between the film's head and tail.
///
/// A stretch that came back a different length is refused rather than
/// stretched or trimmed in silence: the reader is told both lengths and is
/// asked to choose, and the answer they paid for is kept on the shelf so that
/// nothing is lost by refusing.
#[allow(clippy::too_many_arguments)]
async fn splice_back(
    context: &RepaintContext<'_>,
    program: &Path,
    plan: &Plan,
    request: &SegmentRepaintRequest,
    scratch: &Path,
    repainted: &Path,
    source: &Film,
    answered: &Film,
    replaces_ms: i64,
    tolerance: i64,
) -> Result<Vec<u8>, SegmentError> {
    let mut retime_to_ms = None;
    if (answered.duration_ms - replaces_ms).abs() > tolerance {
        let Some(Retime::KeepOriginal) = request.retime else {
            // Kept rather than thrown away: the stretch was filmed and paid
            // for, and a reader who would rather trim it than retime it can
            // still get at it.
            let kept = keep_repainted(context, plan, request, repainted).await?;
            return Err(SegmentError::refusal(
                SEGMENT_DURATION_MISMATCH,
                format!(
                    "The repainted stretch is {} ms long where the {replaces_ms} ms it replaces was cut; nothing was sped up or trimmed. Ask again with retime \"keepOriginal\" to stretch it onto the original, or use the repainted stretch on its own.",
                    answered.duration_ms
                ),
                Some(json!({
                    "windowMs": replaces_ms,
                    "repaintedMs": answered.duration_ms,
                    "retime": Value::Null,
                    "repaintedAssetId": kept,
                })),
            ));
        };
        let tempo = render::retime_rate(answered.duration_ms, replaces_ms);
        if !render::retime_is_safe(tempo) {
            let kept = keep_repainted(context, plan, request, repainted).await?;
            return Err(SegmentError::refusal(
                SEGMENT_DURATION_MISMATCH,
                format!(
                    "The repainted stretch is {} ms long where the {replaces_ms} ms it replaces was cut, and fitting it would mean playing it at {tempo:.2}× — too far to do safely. The repainted stretch was kept on its own.",
                    answered.duration_ms
                ),
                Some(json!({
                    "windowMs": replaces_ms,
                    "repaintedMs": answered.duration_ms,
                    "speed": tempo,
                    "repaintedAssetId": kept,
                })),
            ));
        }
        retime_to_ms = Some(replaces_ms);
    }

    let into = scratch.join("film.mp4");
    render::splice(
        program,
        &Splice {
            source: plan.source.clone(),
            window: repainted.to_path_buf(),
            window_ms: answered.duration_ms,
            in_ms: request.in_ms,
            out_ms: request.out_ms,
            film: *source,
            sound: if plan.keeps_original_audio {
                Sound::Original
            } else {
                Sound::Window
            },
            retime_to_ms,
        },
        &into,
    )
    .await?;
    // Read whole and decoded once more: a film that will not decode is not a
    // film to file on a card, whatever the splice said about it.
    let made = render::inspect(program, &into).await?;
    if made.duration_ms <= 0 {
        return Err(SegmentError::refusal(
            SEGMENT_RENDER_FAILED,
            "the spliced film came out with no length to it".to_string(),
            None,
        ));
    }
    Ok(tokio::fs::read(&into).await?)
}

/// Files the repainted stretch on its own, so that a refused splice loses
/// nothing, and answers with the id it was filed under.
async fn keep_repainted(
    context: &RepaintContext<'_>,
    plan: &Plan,
    request: &SegmentRepaintRequest,
    repainted: &Path,
) -> Result<Option<AssetId>, SegmentError> {
    let mut filed = file_incoming(
        context.session.as_ref(),
        vec![Incoming {
            name: format!(
                "{}-repainted-{}-{}.mp4",
                stem(&plan.entry.name),
                request.in_ms,
                request.out_ms
            ),
            bytes: tokio::fs::read(repainted).await?,
            mime: "video/mp4".to_string(),
            category_hint: None,
            provenance: provenance(
                "segmentRepaint",
                &plan.film,
                json!({
                    "inMs": request.in_ms,
                    "outMs": request.out_ms,
                    "model": plan.model,
                }),
            ),
        }],
    )
    .await?;
    Ok(filed.pop().map(|entry| entry.id))
}

/// Asks the model for the stretch, through the gateway every generation goes
/// through and with the card's own words.
async fn ask(
    context: &RepaintContext<'_>,
    plan: &Plan,
    request: &SegmentRepaintRequest,
    input: GenerateInput,
    seconds: Option<i64>,
) -> Result<Vec<u8>, SegmentError> {
    let mut params = plan.params.clone();
    if plan.path == SegmentPath::Native {
        // The stretch is named in the ask rather than cut here; a converter
        // that declares `timeRange` is the one that reads these.
        params.insert("inMs".to_string(), json!(request.in_ms));
        params.insert("outMs".to_string(), json!(request.out_ms));
    }
    if let Some(seconds) = seconds {
        params.insert("seconds".to_string(), json!(seconds));
    }
    let ask = GenerateRequest {
        capability: Capability::Video,
        model: plan.model.clone(),
        prompt: plan.prompt.clone(),
        params,
        inputs: vec![input],
        ..GenerateRequest::default()
    };
    let cancel = Cancel::new();
    let task = context.gateway.video(context.session, ask, &cancel).await?;
    let answered = wait_out(context, &task.id, &cancel).await;
    // The job was placed for this call alone, so its note goes with it.
    context.gateway.settle_job(context.session, &task.id).await;
    let result = answered?;
    let film = result
        .items
        .iter()
        .find(|item| item.mime.starts_with("video/") || item.kind == Capability::Video)
        .ok_or_else(|| {
            SegmentError::from(ProviderError::NoOutput(
                "the answer carried no film to splice back".to_string(),
            ))
        })?;
    Ok(film.bytes.clone())
}

/// Waits out a shot this call started, one look at a time.
async fn wait_out(
    context: &RepaintContext<'_>,
    task: &str,
    cancel: &Cancel,
) -> Result<GenerateResult, SegmentError> {
    let ceiling = context.gateway.poll_ceiling();
    for _ in 0..ceiling {
        match context.gateway.poll(context.session, task, cancel).await? {
            TaskState::Succeeded(result) => return Ok(result),
            TaskState::Failed { message, retryable } => {
                return Err(SegmentError::from(if retryable {
                    ProviderError::Unreachable(message)
                } else {
                    ProviderError::Rejected(message)
                }))
            }
            TaskState::Pending { retry_after_ms } => {
                let delay = if retry_after_ms > 0 {
                    Duration::from_millis(retry_after_ms)
                } else {
                    POLL_INTERVAL
                };
                cancel.wait(delay).await?;
            }
        }
    }
    Err(SegmentError::from(ProviderError::Timeout(
        "the repaint was still being filmed after the last look".to_string(),
    )))
}

/// The length to ask the model for, where asking is possible and exact.
///
/// A converter reads whole seconds, so a stretch that is not a whole number of
/// them is not asked for at all rather than asked for a length that would
/// come back wrong.
fn asked_seconds(plan: &Plan, length_ms: i64) -> Option<i64> {
    if plan.params.contains_key("seconds") || !plan.features.duration_control {
        return None;
    }
    (length_ms >= 1_000 && length_ms % 1_000 == 0).then_some(length_ms / 1_000)
}

/// Writes the model's answer where the renderer can read it.
async fn write_answer(scratch: &Path, bytes: &[u8]) -> Result<PathBuf, SegmentError> {
    let into = scratch.join("repainted.mp4");
    tokio::fs::write(&into, bytes).await?;
    Ok(into)
}

/// Files the new film on the card as one candidate, beside the film it was
/// made from.
async fn file_candidate(
    session: &dyn ProjectStore,
    request: &SegmentRepaintRequest,
    plan: &Plan,
    entry: &ResourceEntry,
) -> Result<SegmentReport, SegmentError> {
    let opened = current(session).await?;
    let node = node_of(&opened.moka, &request.canvas_id, &request.node_id)?;
    let params = json!({
        "inMs": request.in_ms,
        "outMs": request.out_ms,
        "model": plan.model,
        "keepsOriginalAudio": plan.keeps_original_audio,
    });
    let run_id = new_id();
    let digest = segment_digest(&params, &plan.film);
    let candidate = ResultSlot {
        id: String::new(),
        status: ResultSlotStatus::Succeeded,
        asset_id: Some(entry.id.clone()),
        text: None,
        error: None,
        // Beside the film the card shows, never in place of it.
        is_primary: false,
        run_id: Some(run_id),
        digest: Some(digest),
        source: Some(ResultSlotSource {
            kind: LOCAL_SOURCE_KIND.to_string(),
            tool: SEGMENT_TOOL.to_string(),
            params,
            from_asset_id: plan.film.clone(),
        }),
    };
    let slots = match file_candidates(
        node.data.result_slots.as_deref().unwrap_or(&[]),
        vec![candidate],
    ) {
        Ok(slots) => slots,
        Err(error) => {
            // The film is in the library and nothing would point at it, so it
            // is taken back rather than left where nobody can reach it from
            // the card.
            let _ = session.remove_asset(&entry.id).await;
            return Err(SegmentError::from(error));
        }
    };

    let mut data = node.data.clone();
    data.result_slots = Some(slots.clone());
    // A plain patch: the card keeps its stamp, its dismissal and its link to a
    // story, and no story is named here at all.
    let saved = session
        .apply_commands(
            opened.moka.metadata.revision,
            vec![DocumentCommand::UpdateNode {
                canvas_id: request.canvas_id.clone(),
                node_id: request.node_id.clone(),
                patch: NodePatch {
                    data: Some(data),
                    ..NodePatch::default()
                },
            }],
        )
        .await?;
    Ok(SegmentReport {
        slots,
        entries: vec![entry.clone()],
        revision: saved.revision,
        updated_at: saved.updated_at,
    })
}

/// The identity of one repaint: the stretch, the model, whether the sound
/// stays, and the film they were asked about.
pub fn segment_digest(params: &Value, from: &AssetId) -> String {
    fnv1a64(&canonical_json(&json!({
        "version": SEGMENT_DIGEST_VERSION,
        "tool": SEGMENT_TOOL,
        "params": params,
        "fromAssetId": from,
    })))
}

fn no_renderer(name: &str) -> SegmentError {
    SegmentError::refusal(
        "FFMPEG_UNAVAILABLE",
        format!(
            "\"{name}\" has to be measured and spliced, and this machine has no renderer: {}",
            crate::clip::locate::UNAVAILABLE_REASON
        ),
        None,
    )
}

/// Where the pieces of one repaint are written, and removed again.
struct Scratch {
    path: PathBuf,
}

impl Scratch {
    fn new(root: &Path) -> Result<Self, SegmentError> {
        let path = crate::assets::tmp_dir(root).join(format!("segment-{}", new_id()));
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// What a cut stretch is called on the shelf while it is being repainted.
fn window_name(film: &str, in_ms: i64, out_ms: i64) -> String {
    format!("{}-window-{in_ms}-{out_ms}.mp4", stem(film))
}

/// What the finished film is called on the shelf.
fn film_name(film: &str, in_ms: i64, out_ms: i64) -> String {
    format!("{}-repaint-{in_ms}-{out_ms}.mp4", stem(film))
}

fn stem(name: &str) -> String {
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    stem.chars().take(40).collect()
}

/// Where a file this machine made came from: the film, and the ask.
fn provenance(tool: &str, film: &AssetId, snapshot: Value) -> AssetProvenance {
    AssetProvenance {
        run_id: None,
        canvas_id: None,
        operation_node_id: None,
        assistant_session_id: None,
        story_job_id: None,
        story_id: None,
        input_asset_ids: Some(vec![film.clone()]),
        parameter_snapshot: Some(json!({
            "tool": tool,
            "sourceAssetId": film,
            "params": snapshot,
        })),
        generation: None,
        created_at: now_iso(),
    }
}

async fn current(session: &dyn ProjectStore) -> Result<crate::project::OpenProject, SegmentError> {
    session
        .current()
        .await?
        .ok_or_else(|| ProjectError::domain("PROJECT_NOT_OPEN", "No project is open").into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn features(video_edit: bool, time_range: bool, duration_control: bool) -> Features {
        Features {
            video_edit,
            time_range,
            duration_control,
            ..Features::default()
        }
    }

    #[test]
    fn a_model_that_edits_video_and_takes_a_range_is_asked_natively() {
        assert_eq!(
            path_for(&features(true, true, false)),
            Some(SegmentPath::Native)
        );
    }

    #[test]
    fn a_model_that_edits_video_without_a_range_is_given_the_cut_stretch() {
        assert_eq!(
            path_for(&features(true, false, false)),
            Some(SegmentPath::CutAndRepaint)
        );
    }

    #[test]
    fn a_model_that_declares_no_video_editing_offers_no_path_at_all() {
        assert_eq!(path_for(&features(false, true, true)), None);
        assert_eq!(path_for(&Features::default()), None);
    }

    #[test]
    fn a_refusal_names_what_the_model_does_declare() {
        let words = declared_words(&features(false, false, true));
        assert!(words.contains("durationControl"), "{words}");
        assert!(!words.contains("videoEdit"), "{words}");
        assert_eq!(declared_words(&Features::default()), "nothing");
        let map = declared_map(&features(true, false, false));
        assert_eq!(map["videoEdit"], json!(true));
        assert_eq!(map["timeRange"], json!(false));
    }

    #[test]
    fn a_stretch_outside_the_film_is_refused_with_both_ends_and_the_length() {
        let error = check_range(1_000, 1_000, 4_000, "shot.mp4").unwrap_err();
        assert_eq!(error.code(), SEGMENT_RANGE_INVALID);
        let details = error.details().expect("the numbers");
        assert_eq!(details["inMs"], json!(1_000));
        assert_eq!(details["outMs"], json!(1_000));
        assert_eq!(details["durationMs"], json!(4_000));

        assert_eq!(
            check_range(-1, 2_000, 4_000, "shot.mp4")
                .unwrap_err()
                .code(),
            SEGMENT_RANGE_INVALID
        );
        assert_eq!(
            check_range(1_000, 4_001, 4_000, "shot.mp4")
                .unwrap_err()
                .code(),
            SEGMENT_RANGE_INVALID
        );
        // The film's own ends are inside it.
        assert!(check_range(0, 4_000, 4_000, "shot.mp4").is_ok());
        assert!(check_range(0, 1, 4_000, "shot.mp4").is_ok());
    }

    #[test]
    fn a_length_is_asked_for_only_where_it_can_be_asked_for_exactly() {
        let mut plan = plan_with(features(true, false, true));
        assert_eq!(asked_seconds(&plan, 2_000), Some(2));
        // Half a second cannot be asked for in whole seconds.
        assert_eq!(asked_seconds(&plan, 2_500), None);
        // A model that cannot be told a length is not told one.
        plan.features = features(true, false, false);
        assert_eq!(asked_seconds(&plan, 2_000), None);
        // The card's own setting wins over anything this would add.
        plan.features = features(true, false, true);
        plan.params.insert("seconds".to_string(), json!(6));
        assert_eq!(asked_seconds(&plan, 2_000), None);
    }

    #[test]
    fn a_repaints_digest_is_of_the_ask_and_the_film() {
        let params = json!({ "inMs": 1_000, "outMs": 2_000 });
        let digest = segment_digest(&params, &"asset-1".to_string());
        assert_eq!(
            digest,
            fnv1a64(&canonical_json(&json!({
                "version": SEGMENT_DIGEST_VERSION,
                "tool": SEGMENT_TOOL,
                "params": params,
                "fromAssetId": "asset-1",
            })))
        );
        // Another stretch of the same film is another ask.
        assert_ne!(
            digest,
            segment_digest(
                &json!({ "inMs": 1_000, "outMs": 2_500 }),
                &"asset-1".to_string()
            )
        );
    }

    #[test]
    fn the_files_are_named_after_the_film_and_the_stretch() {
        assert_eq!(
            window_name("shot.mp4", 1_000, 2_000),
            "shot-window-1000-2000.mp4"
        );
        assert_eq!(
            film_name("shot.mp4", 1_000, 2_000),
            "shot-repaint-1000-2000.mp4"
        );
        assert_eq!(stem("a.very.long.name.mp4"), "a.very.long.name");
    }

    fn plan_with(features: Features) -> Plan {
        Plan {
            film: "asset-1".to_string(),
            entry: ResourceEntry {
                id: "asset-1".into(),
                name: "shot.mp4".into(),
                path: "assets/videos/shot.mp4".into(),
                mime: Some("video/mp4".into()),
                bytes: Some(1),
                sha256: None,
                created_at: String::new(),
                updated_at: String::new(),
                probe: None,
                provenance: None,
                tags: None,
                note: None,
                favorite: None,
                origin: None,
                keyword: None,
            },
            source: PathBuf::from("/films/shot.mp4"),
            duration_ms: 4_000,
            in_ms: 1_000,
            out_ms: 3_000,
            path: SegmentPath::CutAndRepaint,
            model: "a-model".into(),
            features,
            keeps_original_audio: true,
            warnings: Vec::new(),
            prompt: "a prompt".into(),
            params: Map::new(),
        }
    }
}
