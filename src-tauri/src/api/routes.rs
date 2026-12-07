use super::dto::{
    ApplyCommandsRequest, AssetChangeResponse, AssetShelfRequest, CapabilitiesResponse,
    ClearUnusedRequest, ClearUnusedResponse, ClipExportRequest, CreateProjectRequest,
    DefaultsPatch, ExportRequest, ExportSettingsRequest, ExportSettingsResponse, FileNodeRequest,
    FileNodeResponse, FilesystemListing, FilesystemQuery, FilesystemWriteQuery,
    FilesystemWriteResponse, GenerateResponse, GenerationPreviewRequest, GenerationPreviewResponse,
    ImportProjectRequest, ImportSettingsRequest, ImportSettingsResponse, ModelKeyRequest,
    OpenProjectRequest, OpenProjectResponse, PackageResponse, PreferencesPatch, PreviewInput,
    PreviewSettingsRequest, PublicConfigResponse, ReorderModelsRequest, RevealRequest,
    RevisionQuery, RunStreamQuery, SaveResponse, SecretStorageRequest, SelfCheckResponse,
    SettingsSource, StartRunRequest, StartStoryJobRequest, StoryJobItemDraft, StoryJobQuery,
    UpsertModelRequest,
};
use super::problem::{json_or_problem, Problem};
use super::{filesystem, ApiState, ProjectSession};
use crate::assets::capture::{capture_frame, CaptureAt, CaptureReport, CaptureRequest};
use crate::assets::frames::FrameEdge;
use crate::clip::jobs::{drive, ExportRun, ExportTask};
use crate::clip::locate::ClipCapabilities;
use crate::clip::plan::build_plan_with;
use crate::config::RuntimeMode;
use crate::domain::{
    now_iso, DocumentCommand, ResourceRegistry, RunRecord, RunStatus, ValidationIssue,
};
use crate::generate::models::ModelsView;
use crate::generate::settings::{self, SettingsError};
use crate::generate::{
    collect_generation_inputs, Cancel, DeltaSink, GenerateInput, GenerateRequest, ProviderError,
    TaskState,
};
use crate::imaging::local::{file_local_result, LocalResultReport, LocalResultRequest};
use crate::imaging::{operate, OperatorReport, OperatorRequest};
use crate::metadata::{RecentProject, UiPreferences, UiPrefsPatch};
use crate::project::store::FsProjectStore;
use crate::project::{
    AssetShelfEdit, ByteRange, CreateProject, OpenProject, PackageScope, ProjectStore, StagedAsset,
};
use crate::segment::{repaint, RepaintContext, SegmentOutcome, SegmentRepaintRequest};
use crate::story::{StoryJobItem, StoryJobRecord};
use crate::workflow::events::RunEvent;
use axum::{
    body::{Body, Bytes},
    extract::{rejection::JsonRejection, FromRequest, Multipart, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use std::path::Path as FsPath;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc};
use tokio_util::io::ReaderStream;

fn problem_from_io(error: std::io::Error) -> Problem {
    Problem::from(error)
}

fn multipart_problem(error: axum::extract::multipart::MultipartError) -> Problem {
    Problem::new(
        error.status(),
        "VALIDATION_FAILED",
        format!("Multipart body is not valid: {}", error.body_text()),
    )
}

fn open_response(opened: OpenProject) -> OpenProjectResponse {
    OpenProjectResponse {
        root: opened.root.to_string_lossy().into_owned(),
        moka: opened.moka,
        self_check: opened.self_check,
        self_check_verified: opened.self_check_verified,
        format_report: opened.format_report,
    }
}

/// Records an opened project in the recent list.
///
/// A failure here is logged rather than returned: the project is already open,
/// and turning that into a failed request would trade a stale recent list for
/// an unusable editor. `/api/ready` is what reports a metadata directory that
/// has stopped accepting writes.
async fn upsert_recent(state: &ApiState, opened: &OpenProject) {
    let entry = RecentProject {
        id: opened.moka.metadata.id.clone(),
        name: opened.moka.metadata.name.clone(),
        path: opened.root.clone(),
        last_opened: now_iso(),
    };
    if let Err(error) = state.metadata.upsert_recent(&entry).await {
        tracing::warn!(
            target: "moka::metadata",
            code = error.code(),
            error = %error,
            "could not record the project in the recent list"
        );
    }
}

fn project_not_open() -> Problem {
    Problem::new(
        StatusCode::CONFLICT,
        "PROJECT_NOT_OPEN",
        "No project is open",
    )
}

pub async fn public_config(State(state): State<ApiState>) -> Json<PublicConfigResponse> {
    let config = &state.config;
    Json(PublicConfigResponse {
        product_name: config.public.product_name.clone(),
        max_upload_bytes: config.public.max_upload_bytes,
        allowed_media_types: config.public.allowed_media_types.clone(),
        limits: config.limits.effective(),
        story_max_parallel_items: config.story.max_parallel_items,
        capabilities: CapabilitiesResponse {
            mode: state.mode.as_str().to_string(),
            // The list a run is validated against rather than the one that was
            // configured, so what a client is told and what it gets cannot
            // disagree about which executors are switched off.
            executors: config.active_executors(),
            asset_categories: crate::project::package::asset_categories()
                .iter()
                .map(|category| category.to_string())
                .collect(),
        },
    })
}

pub async fn list_recent(
    State(state): State<ApiState>,
) -> Result<Json<Vec<RecentProject>>, Problem> {
    Ok(Json(state.metadata.list_recent().await?))
}

pub async fn remove_recent(
    State(state): State<ApiState>,
    Path(id): Path<String>,
) -> Result<StatusCode, Problem> {
    state.metadata.remove_recent(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// What one directory holds, for the file dialog a browser has to draw itself.
///
/// The desktop runtime is refused rather than served: it has the operating
/// system's own dialog, and a listing nobody there needs is a way of reading
/// this machine's directories that would otherwise not exist.
pub async fn browse_filesystem(
    State(state): State<ApiState>,
    Query(query): Query<FilesystemQuery>,
) -> Result<Json<FilesystemListing>, Problem> {
    if !matches!(state.mode, RuntimeMode::Web) {
        return Err(Problem::new(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "The desktop runtime asks the operating system which folder is meant",
        ));
    }
    Ok(Json(
        filesystem::list(query.path.as_deref(), query.extensions.as_deref())
            .await
            .map_err(Problem::from)?,
    ))
}

/// Writes bytes where a save dialog said, in either runtime.
///
/// The listing beside this answers only the web runtime, which has no dialog of
/// its own. A write is the other half of that same question in both runtimes:
/// whichever dialog named the path, the window holding the bytes cannot put
/// them on this machine's disk itself.
pub async fn write_file(
    Query(query): Query<FilesystemWriteQuery>,
    body: Bytes,
) -> Result<Json<FilesystemWriteResponse>, Problem> {
    let asked = query
        .path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let Some(asked) = asked else {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A destination path is required",
        ));
    };
    let destination = PathBuf::from(asked);
    let bytes = filesystem::write(&destination, &body)
        .await
        .map_err(Problem::from)?;
    Ok(Json(FilesystemWriteResponse {
        path: destination.to_string_lossy().into_owned(),
        bytes,
    }))
}

/// Shows a file this machine wrote in the platform's own file manager.
///
/// The asset route beside the project does the same for a file the project
/// holds; a file a render or a save put outside the project is not an asset, so
/// it is named by its path instead.
pub async fn reveal_path(
    json: Result<Json<RevealRequest>, JsonRejection>,
) -> Result<StatusCode, Problem> {
    let Json(request) = json_or_problem(json)?;
    let path = PathBuf::from(request.path.trim());
    let there = path.is_absolute()
        && tokio::fs::metadata(&path)
            .await
            .is_ok_and(|meta| meta.is_file());
    if !there {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Only a file that is there can be shown",
        ));
    }
    reveal_in_folder(&path)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Opens the folder this run keeps its own things in — the logs, the metadata,
/// the downloaded models and the node extensions — in the platform's own file
/// manager.
///
/// It takes no path: the folder is the one this process resolved for itself,
/// which is exactly where a reader looking for the logs will find them. Both
/// runtimes ask for the same thing here, so the button beside the keys behaves
/// alike in a window and in a browser.
pub async fn open_data_directory() -> Result<StatusCode, Problem> {
    let root = crate::metadata::paths::platform_default().map_err(|error| {
        Problem::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            error.to_string(),
        )
    })?;
    tokio::fs::create_dir_all(&root).await.map_err(|error| {
        Problem::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            format!("Could not reach {}: {error}", root.display()),
        )
    })?;
    open_directory(&root)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Whether a folder can take a project as it stands.
///
/// A folder that is not there yet counts, and so does one holding nothing but
/// macOS's own .DS_Store: a reader who picked a folder Finder has already
/// looked at has picked an empty folder, whatever was left beside it.
fn target_is_empty(path: &FsPath) -> std::io::Result<bool> {
    match std::fs::read_dir(path) {
        Ok(entries) => {
            for entry in entries {
                if entry?.file_name().to_str() != Some(".DS_Store") {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error),
    }
}

pub async fn create_project(
    State(state): State<ApiState>,
    json: Result<Json<CreateProjectRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<OpenProjectResponse>), Problem> {
    let Json(request) = json_or_problem(json)?;
    let name = request.name.trim();
    if name.is_empty() || request.directory.trim().is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Project name and directory are required",
        ));
    }
    // A folder that is free holds the project itself. A folder that already
    // holds something is somebody else's, and a project goes into a subfolder
    // of its own there only once the caller has said as much — the refusal is
    // what a client turns into that question.
    let directory = FsPath::new(request.directory.trim());
    let root = if request.use_subdirectory {
        directory.join(crate::assets::slugify(name))
    } else if target_is_empty(directory).map_err(problem_from_io)? {
        directory.to_path_buf()
    } else {
        return Err(Problem::new(
            StatusCode::CONFLICT,
            "TARGET_DIRECTORY_NOT_EMPTY",
            "The target folder is not empty; the project needs a subfolder of its own",
        ));
    };
    let (_, opened) = state
        .store
        .create_project(
            &root,
            CreateProject {
                name: name.to_string(),
                first_canvas_name: request.first_canvas_name,
            },
        )
        .await?;
    upsert_recent(&state, &opened).await;
    Ok((StatusCode::CREATED, Json(open_response(opened))))
}

pub async fn open_project(
    State(state): State<ApiState>,
    json: Result<Json<OpenProjectRequest>, JsonRejection>,
) -> Result<Json<OpenProjectResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    if request.path.trim().is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A project path is required",
        ));
    }
    let (session, opened) = state
        .store
        .open_project(FsPath::new(request.path.trim()))
        .await?;
    upsert_recent(&state, &opened).await;
    // The project is open, so there is somewhere for an answer to go again. The
    // sweep on open has already failed whatever cannot be picked up, and what is
    // left is waiting on a job a provider is still running — a run's step or a
    // story's shot, and the two are picked up by the machine that drives them.
    state.runs.resume_interrupted(&session).await;
    state.story_jobs.resume_interrupted(&session).await;
    Ok(Json(open_response(opened)))
}

pub async fn current_project(
    session: ProjectSession,
) -> Result<Json<OpenProjectResponse>, Problem> {
    let Some(opened) = session.0.current().await? else {
        return Err(project_not_open());
    };
    Ok(Json(open_response(opened)))
}

/// The file check on its own, for a room that was entered before it finished.
pub async fn current_self_check(
    session: ProjectSession,
) -> Result<Json<SelfCheckResponse>, Problem> {
    let Some((report, verified)) = session.0.self_check_status().await? else {
        return Err(project_not_open());
    };
    Ok(Json(SelfCheckResponse { report, verified }))
}

pub async fn apply_commands(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<ApplyCommandsRequest>, JsonRejection>,
) -> Result<Json<SaveResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    if request.commands.is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "At least one command is required",
        ));
    }
    let commands: Vec<DocumentCommand> = request.commands;
    // The launcher's card carries a project's name from the recent list, which
    // otherwise hears of a project only when one is opened — so a save that
    // carried the project's own words is the moment to write them down again.
    let wrote_metadata = commands
        .iter()
        .any(|command| matches!(command, DocumentCommand::UpdateProjectMetadata { .. }));
    let result = session
        .0
        .apply_commands(request.expected_revision, commands)
        .await?;
    if wrote_metadata {
        if let Some(opened) = session.0.current().await? {
            upsert_recent(&state, &opened).await;
        }
    }
    Ok(Json(SaveResponse {
        revision: result.revision,
        updated_at: result.updated_at,
    }))
}

/// Streams a multipart file field into the project's tmp directory.
async fn stage_field(
    mut field: axum::extract::multipart::Field<'_>,
    tmp_path: &FsPath,
    max_bytes: u64,
) -> Result<(), Problem> {
    let mut file = tokio::fs::File::create(tmp_path)
        .await
        .map_err(problem_from_io)?;
    let mut written: u64 = 0;
    let outcome = async {
        while let Some(chunk) = field.chunk().await.map_err(multipart_problem)? {
            written += chunk.len() as u64;
            if written > max_bytes {
                return Err(Problem::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "PAYLOAD_TOO_LARGE",
                    "The upload exceeds the configured size limit",
                ));
            }
            file.write_all(&chunk).await.map_err(problem_from_io)?;
        }
        file.flush().await.map_err(problem_from_io)?;
        Ok(())
    }
    .await;
    if outcome.is_err() {
        drop(file);
        let _ = std::fs::remove_file(tmp_path);
    }
    outcome
}

struct UploadFields {
    name: String,
    declared_mime: Option<String>,
    tmp_path: PathBuf,
    category_hint: Option<String>,
}

async fn read_upload(
    multipart: &mut Multipart,
    tmp_dir_root: &FsPath,
    max_bytes: u64,
) -> Result<UploadFields, Problem> {
    let mut file: Option<(String, Option<String>, PathBuf)> = None;
    let mut category_hint = None;
    while let Some(field) = multipart.next_field().await.map_err(multipart_problem)? {
        let field_name = field.name().map(str::to_owned);
        match field_name.as_deref() {
            Some("file") => {
                let name = field
                    .file_name()
                    .map(str::to_owned)
                    .unwrap_or_else(|| "upload.bin".to_string());
                let declared = field.content_type().map(str::to_owned);
                let tmp_path =
                    crate::assets::new_tmp_path(tmp_dir_root).map_err(problem_from_io)?;
                stage_field(field, &tmp_path, max_bytes).await?;
                file = Some((name, declared, tmp_path));
            }
            Some("categoryHint") => {
                let text = field.text().await.map_err(multipart_problem)?;
                if !text.trim().is_empty() {
                    category_hint = Some(text.trim().to_string());
                }
            }
            _ => {}
        }
    }
    let (name, declared_mime, tmp_path) = file.ok_or_else(|| {
        Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Multipart field \"file\" is required",
        )
    })?;
    Ok(UploadFields {
        name,
        declared_mime,
        tmp_path,
        category_hint,
    })
}

/// Has the first and last pictures of a newly arrived film taken in the
/// background.
///
/// A film is previewed from one of them, and a machine's first look should not
/// pay for two seeks into a file it has not watched yet. Nothing waits for
/// this: a preview asked for before the pictures are ready takes them itself,
/// and a transition that needs one waits where it can say why.
async fn warm_frames(
    state: &ApiState,
    session: &ProjectSession,
    entry: &crate::domain::ResourceEntry,
) {
    if !entry
        .mime
        .as_deref()
        .is_some_and(|mime| mime.starts_with("video/"))
    {
        return;
    }
    if let Ok(root) = session.0.project_root().await {
        state.frames().keep_in_background(root, vec![entry.clone()]);
    }
}

pub async fn upload_asset(
    State(state): State<ApiState>,
    session: ProjectSession,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<AssetChangeResponse>), Problem> {
    let root = session.0.project_root().await?;
    let max = state.config.server.max_upload_bytes;
    let upload = read_upload(&mut multipart, &root, max).await?;
    let change = session
        .0
        .add_asset(StagedAsset {
            name: upload.name,
            tmp_path: upload.tmp_path,
            declared_mime: upload.declared_mime,
            category_hint: upload.category_hint,
            provenance: None,
        })
        .await?;
    warm_frames(&state, &session, &change.entry).await;
    Ok((
        StatusCode::CREATED,
        Json(AssetChangeResponse {
            entry: change.entry,
            revision: change.revision,
            updated_at: change.updated_at,
        }),
    ))
}

/// Turns a recorded blocking reference into an MP4 with the machine's ffmpeg.
///
/// The file is only ever the desk's own recording: a video of any kind is
/// accepted, but a machine without ffmpeg says so by name rather than
/// pretending the format is unsupported. A failure keeps the original WebM
/// in the hands of the client, which uploads it instead.
pub async fn transcode_asset(
    State(state): State<ApiState>,
    session: ProjectSession,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<AssetChangeResponse>), Problem> {
    let root = session.0.project_root().await?;
    let max = state.config.server.max_upload_bytes;
    let upload = read_upload(&mut multipart, &root, max).await?;
    let cleanup = |paths: &[&PathBuf]| {
        for path in paths {
            let _ = std::fs::remove_file(path);
        }
    };
    let analysis = match crate::assets::analyze_staged(&upload.tmp_path) {
        Ok(analysis) => analysis,
        Err(error) => {
            cleanup(&[&upload.tmp_path]);
            return Err(error.into());
        }
    };
    if !analysis.mime.starts_with("video/") {
        cleanup(&[&upload.tmp_path]);
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "ASSET_INVALID",
            format!(
                "The transcoder only takes video; \"{}\" is {}",
                upload.name, analysis.mime
            ),
        ));
    }
    if analysis.probe.duration_ms.is_some_and(|ms| ms > 60_000) {
        cleanup(&[&upload.tmp_path]);
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A blocking reference longer than 60 seconds is not transcoded",
        ));
    }
    let Some(program) = state.clip_program() else {
        cleanup(&[&upload.tmp_path]);
        return Err(Problem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FFMPEG_UNAVAILABLE",
            crate::clip::locate::UNAVAILABLE_REASON,
        ));
    };
    let output = crate::assets::new_tmp_path(&root).map_err(problem_from_io)?;
    let run = tokio::process::Command::new(&program)
        .arg("-y")
        .arg("-i")
        .arg(&upload.tmp_path)
        .arg("-c:v")
        .arg("libx264")
        .arg("-pix_fmt")
        .arg("yuv420p")
        .arg("-movflags")
        .arg("+faststart")
        .arg("-an")
        .arg("-f")
        .arg("mp4")
        .arg(&output)
        .kill_on_drop(true)
        .output();
    let completed = tokio::time::timeout(Duration::from_secs(60), run).await;
    let result = match completed {
        Err(_) => {
            cleanup(&[&upload.tmp_path, &output]);
            return Err(Problem::new(
                StatusCode::GATEWAY_TIMEOUT,
                "DIRECTOR_TRANSCODE_FAILED",
                "ffmpeg did not finish the blocking reference within 60 seconds",
            ));
        }
        Ok(Err(error)) => {
            cleanup(&[&upload.tmp_path, &output]);
            return Err(Problem::new(
                StatusCode::BAD_GATEWAY,
                "DIRECTOR_TRANSCODE_FAILED",
                format!("ffmpeg could not be run: {error}"),
            ));
        }
        Ok(Ok(output)) => output,
    };
    if !result.status.success() {
        let stderr = String::from_utf8_lossy(&result.stderr);
        let tail: String = stderr
            .chars()
            .rev()
            .take(2_000)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        cleanup(&[&upload.tmp_path, &output]);
        return Err(Problem::new(
            StatusCode::BAD_GATEWAY,
            "DIRECTOR_TRANSCODE_FAILED",
            format!("ffmpeg exited with {}: {tail}", result.status),
        ));
    }
    let stem = FsPath::new(&upload.name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("blocking");
    let change = session
        .0
        .add_asset(StagedAsset {
            name: format!("{stem}.mp4"),
            tmp_path: output,
            declared_mime: Some("video/mp4".to_string()),
            category_hint: Some("videos".to_string()),
            provenance: None,
        })
        .await?;
    cleanup(&[&upload.tmp_path]);
    warm_frames(&state, &session, &change.entry).await;
    Ok((
        StatusCode::CREATED,
        Json(AssetChangeResponse {
            entry: change.entry,
            revision: change.revision,
            updated_at: change.updated_at,
        }),
    ))
}

/// What a caller asks of a film's frame: which end, and how wide.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetFrameQuery {
    pub edge: Option<FrameEdge>,
    pub w: Option<u32>,
}

/// One end of a film as a picture, taken now if it is not there yet.
///
/// The first frame is what every preview leads with, and the last is what a
/// bridge is filmed from. Neither is an asset: the picture is taken out of the
/// film when it is asked for, and kept among the project's derived bytes.
pub async fn stream_asset_frame(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    Query(query): Query<AssetFrameQuery>,
) -> Result<Response, Problem> {
    let asset = session.0.asset_file(&id, None).await?;
    let mime = asset.entry.mime.clone().unwrap_or_default();
    if !mime.starts_with("video/") {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "ASSET_INVALID",
            format!(
                "The frame cutter only takes video; \"{}\" is {mime}",
                asset.entry.name
            ),
        ));
    }
    frame_response(
        &state,
        &session,
        &asset.entry,
        &asset.path,
        query.edge.unwrap_or(FrameEdge::First),
        query.w,
    )
    .await
}

/// What a caller asks of a film's picture to keep: which one.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrameRequest {
    pub at: CaptureAt,
}

/// One picture cut out of a film and filed as an image of the project.
///
/// The ends and any moment inside the film are the same ask, and all of them
/// end on the shelf as an ordinary picture asset that says which film it was
/// cut from and where. The film is cut once per place: a second ask for the
/// same picture is answered with the picture the first ask filed rather than
/// decoding the file again and filing a second copy of it.
///
/// Refusals name what is wrong — a file that is not a video, a film whose
/// length was never read, a moment outside it, a machine with no renderer, a
/// cut ffmpeg could not make — and none of them files anything.
pub async fn capture_asset_frame(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    json: Result<Json<CaptureFrameRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<CaptureReport>), Problem> {
    let Json(request) = json_or_problem(json)?;
    let report = capture_frame(
        session.0.as_ref(),
        state.frames().as_ref(),
        CaptureRequest {
            asset_id: id,
            at: request.at.into(),
        },
    )
    .await?;
    Ok((StatusCode::CREATED, Json(report)))
}

/// The picture of one end, made if missing, at the width asked for.
async fn frame_response(
    state: &ApiState,
    session: &ProjectSession,
    entry: &crate::domain::ResourceEntry,
    source: &FsPath,
    edge: FrameEdge,
    width: Option<u32>,
) -> Result<Response, Problem> {
    let root = session.0.project_root().await?;
    let path = state.frames().ensure(&root, entry, source, edge).await?;
    let (bytes, mime) = match width {
        Some(width) => {
            let drawn =
                tokio::task::spawn_blocking(move || crate::assets::frames::picture(&path, width))
                    .await
                    .map_err(|error| {
                        Problem::new(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "INTERNAL",
                            error.to_string(),
                        )
                    })??;
            drawn
        }
        None => (
            tokio::fs::read(&path).await.map_err(problem_from_io)?,
            "image/png",
        ),
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_LENGTH, bytes.len().to_string())
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, DRAWN_CACHE_CONTROL)
        .body(Body::from(bytes))
        .map_err(|error| {
            Problem::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL",
                error.to_string(),
            )
        })
}

pub async fn replace_asset(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    mut multipart: Multipart,
) -> Result<Json<AssetChangeResponse>, Problem> {
    let root = session.0.project_root().await?;
    let max = state.config.server.max_upload_bytes;
    let upload = read_upload(&mut multipart, &root, max).await?;
    let change = session
        .0
        .replace_asset_bytes(
            &id,
            StagedAsset {
                name: upload.name,
                tmp_path: upload.tmp_path,
                declared_mime: upload.declared_mime,
                category_hint: upload.category_hint,
                provenance: None,
            },
        )
        .await?;
    warm_frames(&state, &session, &change.entry).await;
    Ok(Json(AssetChangeResponse {
        entry: change.entry,
        revision: change.revision,
        updated_at: change.updated_at,
    }))
}

/// Writes down what a reader says about an asset: the name it is known by, the
/// words it is filed under, what was noted about it, whether it is kept to
/// hand, and what it is a picture of. The file underneath is not looked at, so
/// saying a picture is a keeper costs nothing of the picture's and re-hashes
/// nothing.
pub async fn patch_asset_shelf(
    session: ProjectSession,
    Path(id): Path<String>,
    Json(request): Json<AssetShelfRequest>,
) -> Result<Json<AssetChangeResponse>, Problem> {
    let change = session
        .0
        .update_asset_shelf(
            &id,
            AssetShelfEdit {
                tags: request.tags,
                note: request.note,
                favorite: request.favorite,
                keyword: request.keyword,
                name: request.name,
            },
        )
        .await?;
    Ok(Json(AssetChangeResponse {
        entry: change.entry,
        revision: change.revision,
        updated_at: change.updated_at,
    }))
}

/// Puts what a node holds onto the shelf.
///
/// A text node's words are read out of the document on this side and written
/// into the project as a file of their own, so what the node says does not
/// travel up from the browser a second time. A node that already holds a file
/// keeps it: there is nothing to write, so the entry is marked as one to hand.
pub async fn file_node_asset(
    session: ProjectSession,
    Json(request): Json<FileNodeRequest>,
) -> Result<(StatusCode, Json<FileNodeResponse>), Problem> {
    let filed = session
        .0
        .file_node_as_asset(request.canvas_id.trim(), request.node_id.trim())
        .await?;
    let status = if filed.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(FileNodeResponse {
            entry: filed.change.entry,
            revision: filed.change.revision,
            updated_at: filed.change.updated_at,
            created: filed.created,
        }),
    ))
}

pub async fn delete_asset(
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<SaveResponse>, Problem> {
    let saved = session.0.remove_asset(&id).await?;
    Ok(Json(SaveResponse {
        revision: saved.revision,
        updated_at: saved.updated_at,
    }))
}

/// Clears the files a reader saw unused, in one write.
///
/// The ids are the reader's own answer to "which files are these", so the
/// sweep does what the confirmation said; the document still has the last
/// word, and a file anything holds is reported back as kept.
pub async fn clear_unused_assets(
    session: ProjectSession,
    json: Result<Json<ClearUnusedRequest>, JsonRejection>,
) -> Result<Json<ClearUnusedResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let cleared = session.0.remove_unused_assets(request.ids).await?;
    Ok(Json(ClearUnusedResponse {
        removed: cleared.removed,
        kept: cleared.kept,
        revision: cleared.revision,
        updated_at: cleared.updated_at,
    }))
}

pub async fn reveal_asset(
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<StatusCode, Problem> {
    let asset = session.0.asset_file(&id, None).await?;
    reveal_in_folder(&asset.path)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Opens the platform file manager with the asset selected. The path is
/// passed as a plain argv entry — no shell is involved.
#[cfg(target_os = "macos")]
fn reveal_in_folder(path: &std::path::Path) -> Result<(), Problem> {
    spawn_reveal("open", &[std::ffi::OsStr::new("-R"), path.as_os_str()])
}

#[cfg(target_os = "windows")]
fn reveal_in_folder(path: &std::path::Path) -> Result<(), Problem> {
    let select = format!("/select,{}", path.display());
    spawn_reveal("explorer", &[std::ffi::OsStr::new(&select)])
}

#[cfg(all(unix, not(target_os = "macos")))]
fn reveal_in_folder(path: &std::path::Path) -> Result<(), Problem> {
    let parent = path.parent().unwrap_or(path);
    spawn_reveal("xdg-open", &[parent.as_os_str()])
}

/// Opens a directory itself, rather than selecting something inside it.
#[cfg(target_os = "macos")]
fn open_directory(directory: &std::path::Path) -> Result<(), Problem> {
    spawn_reveal("open", &[directory.as_os_str()])
}

#[cfg(target_os = "windows")]
fn open_directory(directory: &std::path::Path) -> Result<(), Problem> {
    spawn_reveal("explorer", &[directory.as_os_str()])
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_directory(directory: &std::path::Path) -> Result<(), Problem> {
    spawn_reveal("xdg-open", &[directory.as_os_str()])
}

#[cfg(any(unix, target_os = "windows"))]
fn spawn_reveal(program: &str, args: &[&std::ffi::OsStr]) -> Result<(), Problem> {
    std::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| {
            Problem::new(
                StatusCode::BAD_GATEWAY,
                "REVEAL_FAILED",
                format!("Could not open the file manager: {error}"),
            )
        })
}

/// One of the tools that works on a picture the project already holds.
///
/// Answers 201 with what was filed rather than the picture itself: the bytes
/// are in the project now and reachable the way any other asset is, and sending
/// them back as well would double the cost of a tool whose whole product is a
/// new node.
pub async fn apply_picture_tool(
    session: ProjectSession,
    json: Result<Json<OperatorRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<OperatorReport>), Problem> {
    let Json(request) = json_or_problem(json)?;
    let report = operate(session.0.as_ref(), request).await?;
    Ok((StatusCode::CREATED, Json(report)))
}

/// A picture tool run on a card's own result, filed on that card.
///
/// The same tools as the route above and the same refusals, because it is the
/// same work; what differs is where the answer goes. Here it joins the
/// candidates of the card whose picture was worked on, carrying the picture it
/// was made from, so that choosing it later goes through the guarded adoption
/// rather than through a client writing a candidate of its own.
///
/// Answers 201 with the list the card now carries and the assets that were
/// filed. Nothing is asked of a model, the card's stamp and its current result
/// are left alone, and no story is written.
pub async fn canvas_local_result(
    session: ProjectSession,
    json: Result<Json<LocalResultRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<LocalResultReport>), Problem> {
    let Json(request) = json_or_problem(json)?;
    let report = file_local_result(session.0.as_ref(), request).await?;
    Ok((StatusCode::CREATED, Json(report)))
}

/// A stretch of a card's film repainted, and the whole new film filed on that
/// card.
///
/// `dryRun` answers 200 with what would be done — which path the model's own
/// declarations allow, the stretch, whether the film's sound stays, and what
/// a reader should know before confirming. Without it the work is done and the
/// answer is 201 with the list the card now carries and the film that was
/// filed, in the same shape a local picture result answers with.
///
/// Refusals name what is wrong: a card holding no film, a stretch that is not
/// a stretch of the film, a model that declares no way to repaint, a machine
/// with no renderer for the cut path, and a repainted stretch that came back
/// a different length from the one it replaces.
pub async fn canvas_segment_repaint(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<SegmentRepaintRequest>, JsonRejection>,
) -> Result<Response, Problem> {
    let Json(request) = json_or_problem(json)?;
    let program = state.clip_program();
    let outcome = repaint(
        &RepaintContext {
            session: &session.0,
            gateway: state.gateway.as_ref(),
            program: program.as_deref(),
        },
        request,
    )
    .await?;
    Ok(match outcome {
        SegmentOutcome::Preflight(preflight) => (StatusCode::OK, Json(preflight)).into_response(),
        SegmentOutcome::Filed(report) => (StatusCode::CREATED, Json(report)).into_response(),
    })
}

fn parse_range_header(value: Option<&str>, total: u64) -> Result<Option<ByteRange>, Problem> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(spec) = value.strip_prefix("bytes=") else {
        return Ok(None);
    };
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return Ok(None);
    };
    let range = if start_raw.is_empty() {
        // Suffix range: the last N bytes.
        let Ok(suffix) = end_raw.parse::<u64>() else {
            return Ok(None);
        };
        if suffix == 0 || total == 0 {
            return Ok(None);
        }
        let start = total.saturating_sub(suffix.min(total));
        ByteRange {
            start,
            end: Some(total - 1),
        }
    } else {
        let Ok(start) = start_raw.parse::<u64>() else {
            return Ok(None);
        };
        let end = if end_raw.is_empty() {
            None
        } else {
            match end_raw.parse::<u64>() {
                Ok(end) => Some(end),
                Err(_) => return Ok(None),
            }
        };
        ByteRange { start, end }
    };
    if range.start >= total {
        return Err(Problem::new(
            StatusCode::RANGE_NOT_SATISFIABLE,
            "VALIDATION_FAILED",
            format!(
                "Range start {} is beyond the asset length {}",
                range.start, total
            ),
        ));
    }
    Ok(Some(range))
}

/// What a caller asks of one asset beside the file itself.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetStreamQuery {
    /// A width in pixels: a picture is answered at that size, drawn from the
    /// project's own cache of drawings, and a film is answered with its own
    /// first frame at that size. Absent means the file itself.
    pub w: Option<u32>,
}

/// How a drawing is cached: its key is the picture's own digest, so the bytes
/// behind a URL cannot change, while the file itself may be replaced.
const DRAWN_CACHE_CONTROL: &str = "private, max-age=31536000, immutable";

pub async fn stream_asset(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    Query(query): Query<AssetStreamQuery>,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let asset = session.0.asset_file(&id, None).await?;

    // A picture asked for at a width is answered from the drawings the project
    // keeps beside it; a film is answered with its own first frame, taken now
    // where none has been; everything else, and anything that cannot be drawn,
    // is the file itself. Decoding and resizing is CPU work, so it is done off
    // the runtime's own threads.
    if let (Some(width), Some(mime)) = (query.w, asset.entry.mime.as_deref()) {
        if mime.starts_with("video/") {
            if let Ok(response) = frame_response(
                &state,
                &session,
                &asset.entry,
                &asset.path,
                FrameEdge::First,
                Some(width),
            )
            .await
            {
                return Ok(response);
            }
            // A frame the machine cannot take leaves the file answering as it
            // always did, so a player is not broken by a missing preview.
        } else if mime.starts_with("image/") {
            let root = session.0.project_root().await?;
            let entry = asset.entry.clone();
            let source = asset.path.clone();
            let original = source.clone();
            let drawn = tokio::task::spawn_blocking(move || {
                crate::assets::thumbs::thumb_for(&root, &entry, &source, width)
            })
            .await
            .map_err(|error| {
                Problem::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "INTERNAL",
                    error.to_string(),
                )
            })?
            .map_err(Problem::from)?;
            // A drawing is served as the whole of what was asked for, one small
            // body at a time; a range request for one gets the drawing.
            let bytes = tokio::fs::read(&drawn).await.map_err(problem_from_io)?;
            let mime = if std::path::Path::new(&drawn)
                .extension()
                .and_then(|extension| extension.to_str())
                == Some("jpg")
            {
                "image/jpeg"
            } else {
                asset
                    .entry
                    .mime
                    .as_deref()
                    .unwrap_or("application/octet-stream")
            };
            let mut response = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_LENGTH, bytes.len().to_string())
                .header(header::CONTENT_TYPE, mime)
                .body(Body::from(bytes))
                .map_err(|error| {
                    Problem::new(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "INTERNAL",
                        error.to_string(),
                    )
                })?;
            // A drawing is keyed by the digest of the picture it was made from,
            // so its bytes are the same for as long as the URL is; a fallback
            // to the file itself is not, since a file may be replaced under the
            // name the entry keeps.
            if drawn != original {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static(DRAWN_CACHE_CONTROL),
                );
            }
            return Ok(response);
        }
    }

    let mime = asset
        .entry
        .mime
        .clone()
        .unwrap_or_else(|| "application/octet-stream".to_string());
    serve_file(&asset.path, &mime, &headers).await
}

/// A film's proxy where one has been made, and the film itself otherwise.
pub async fn stream_asset_proxy(
    session: ProjectSession,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let asset = session.0.asset_file(&id, None).await?;
    let root = session.0.project_root().await?;
    let proxy = crate::assets::proxy::proxy_path(&root, &asset.entry);
    if proxy.is_file() {
        return serve_file(&proxy, "video/mp4", &headers).await;
    }
    let mime = asset
        .entry
        .mime
        .clone()
        .unwrap_or_else(|| "application/octet-stream".to_string());
    serve_file(&asset.path, &mime, &headers).await
}

/// Makes the low-bitrate copy a preview reads, when it is not there yet.
pub async fn make_asset_proxy(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<crate::assets::proxy::ProxyResult>, Problem> {
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        Problem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let asset = session.0.asset_file(&id, None).await?;
    let root = session.0.project_root().await?;
    let made = crate::assets::proxy::make(&program, &root, &asset.entry, &asset.path)
        .await
        .map_err(|error| Problem::new(StatusCode::UNPROCESSABLE_ENTITY, "ASSET_INVALID", error))?;
    Ok(Json(made))
}

/// The sound of one asset, for the player that only wants to hear it.
///
/// A film's sound read from the film itself is a whole picture file streamed
/// for its sound — dozens of small reads a second, against the same file the
/// preview is reading for its frames. The project's own copy of the sound is
/// answered where one has been made, and made where it has not; a file that
/// is not a film, and one whose sound cannot be taken out, are the file
/// itself, exactly what a voice read before any of this existed.
pub async fn stream_asset_audio(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let asset = session.0.asset_file(&id, None).await?;
    let mime = asset
        .entry
        .mime
        .clone()
        .unwrap_or_else(|| "application/octet-stream".to_string());
    // A sound file is already the smallest thing that plays it, and a picture
    // that is not a film has no sound to take out of it.
    if !mime.starts_with("video/") {
        return serve_file(&asset.path, &mime, &headers).await;
    }
    let root = session.0.project_root().await?;
    let entry = asset.entry.clone();
    let source = asset.path.clone();
    let program = state.clip_program();
    let file = crate::assets::audio::audio_for(&root, &entry, &source, program.as_deref())
        .await
        .map_err(Problem::from)?;
    let audio_mime = if file.extension().and_then(|extension| extension.to_str()) == Some("m4a") {
        "audio/mp4"
    } else {
        &mime
    };
    serve_file(&file, audio_mime, &headers).await
}

/// Serves a file's bytes, the whole of it or the range that was asked for.
///
/// Everything a reader plays is served this way: the file itself, the drawing
/// of a picture at a width, and the sound taken out of a film. The range is
/// what a player uses to read what it needs rather than all of it, so a
/// response that answers a range says so in as many words.
async fn serve_file(
    path: &std::path::Path,
    mime: &str,
    headers: &HeaderMap,
) -> Result<Response, Problem> {
    let mut file = tokio::fs::File::open(path).await.map_err(problem_from_io)?;
    let total = file.metadata().await.map_err(problem_from_io)?.len();
    let range = parse_range_header(
        headers
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok()),
        total,
    )?;

    let (status, content_range, length) = match range {
        None => (StatusCode::OK, None, total),
        Some(ByteRange { start, end }) => {
            let end = end
                .unwrap_or_else(|| total.saturating_sub(1))
                .min(total.saturating_sub(1));
            let length = end.saturating_sub(start).saturating_add(1);
            file.seek(std::io::SeekFrom::Start(start))
                .await
                .map_err(problem_from_io)?;
            (
                StatusCode::PARTIAL_CONTENT,
                Some(format!("bytes {start}-{end}/{total}")),
                length,
            )
        }
    };

    let body = Body::from_stream(ReaderStream::new(file.take(length)));
    let mut response = Response::builder()
        .status(status)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_str(mime)
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
        )
        .body(body)
        .map_err(|error| {
            Problem::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "INTERNAL",
                error.to_string(),
            )
        })?;
    if let Some(content_range) = content_range {
        if let Ok(value) = HeaderValue::from_str(&content_range) {
            response.headers_mut().insert(header::CONTENT_RANGE, value);
        }
    }
    Ok(response)
}

/// Writes the open project out as a package.
///
/// The destination is the reader's own choice, made in a save dialog, so it is
/// asked for rather than invented: a package nobody said where to put is a
/// package written somewhere nobody asked for.
pub async fn export_package(
    session: ProjectSession,
    json: Result<Json<ExportRequest>, JsonRejection>,
) -> Result<Json<PackageResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let asked = request.destination.trim();
    if asked.is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A destination is required",
        ));
    }
    let report = session
        .0
        .export_package(
            FsPath::new(asked),
            request.allow_incomplete,
            PackageScope {
                personal_history: request.include_personal_history,
                referenced_assets_only: request.only_referenced_assets,
            },
        )
        .await?;
    Ok(Json(PackageResponse {
        destination: report.destination.to_string_lossy().into_owned(),
        entries: report.entries,
        bytes: report.bytes,
        incomplete: report.incomplete,
    }))
}

fn import_target(
    directory: &str,
    name: Option<&str>,
    fallback_stem: &str,
) -> Result<PathBuf, Problem> {
    if directory.trim().is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A target directory is required",
        ));
    }
    let name = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(fallback_stem);
    Ok(FsPath::new(directory.trim()).join(crate::assets::slugify(name)))
}

fn archive_stem(path: &FsPath) -> String {
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("imported-project");
    stem.strip_suffix(".mokapkg").unwrap_or(stem).to_string()
}

async fn finish_import(
    state: &ApiState,
    archive: &FsPath,
    directory: &str,
    name: Option<&str>,
) -> Result<(StatusCode, Json<OpenProjectResponse>), Problem> {
    let target = import_target(directory, name, &archive_stem(archive))?;
    // A package carried into a project of its own: the opened project is what
    // the answer speaks about, and the store it opened is left out of it.
    let (_session, opened) = state.store.import_package(archive, &target).await?;
    upsert_recent(state, &opened).await;
    Ok((StatusCode::CREATED, Json(open_response(opened))))
}

pub async fn import_project(
    State(state): State<ApiState>,
    headers: HeaderMap,
    request: Request,
) -> Result<(StatusCode, Json<OpenProjectResponse>), Problem> {
    let is_multipart = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.starts_with("multipart/form-data"))
        .unwrap_or(false);

    if !is_multipart {
        let json = Json::<ImportProjectRequest>::from_request(request, &state)
            .await
            .map_err(|rejection| {
                Problem::new(
                    rejection.status(),
                    "VALIDATION_FAILED",
                    format!("Request body is not valid: {}", rejection.body_text()),
                )
            })?;
        return finish_import(
            &state,
            FsPath::new(json.archive_path.trim()),
            &json.directory,
            json.name.as_deref(),
        )
        .await;
    }

    let mut multipart = Multipart::from_request(request, &state)
        .await
        .map_err(|rejection| {
            Problem::new(
                rejection.status(),
                "VALIDATION_FAILED",
                format!("Multipart body is not valid: {}", rejection.body_text()),
            )
        })?;
    let max = state.config.server.max_upload_bytes;
    let mut archive: Option<(String, PathBuf)> = None;
    let mut directory = None;
    let mut name = None;
    while let Some(field) = multipart.next_field().await.map_err(multipart_problem)? {
        let field_name = field.name().map(str::to_owned);
        match field_name.as_deref() {
            Some("file") => {
                let original = field
                    .file_name()
                    .map(str::to_owned)
                    .unwrap_or_else(|| "package.mokapkg.zip".to_string());
                let tmp_path =
                    std::env::temp_dir().join(format!("moka-import-{}.zip", uuid::Uuid::now_v7()));
                stage_field(field, &tmp_path, max).await?;
                archive = Some((original, tmp_path));
            }
            Some("directory") => {
                directory = Some(field.text().await.map_err(multipart_problem)?);
            }
            Some("name") => {
                let text = field.text().await.map_err(multipart_problem)?;
                if !text.trim().is_empty() {
                    name = Some(text.trim().to_string());
                }
            }
            _ => {}
        }
    }
    let (original, tmp_path) = archive.ok_or_else(|| {
        Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Multipart field \"file\" is required",
        )
    })?;
    let stem = archive_stem(FsPath::new(&original));
    let result = finish_import(
        &state,
        &tmp_path,
        directory.as_deref().unwrap_or(""),
        name.as_deref().or(Some(stem.as_str())),
    )
    .await;
    let _ = std::fs::remove_file(&tmp_path);
    result
}

pub async fn list_runs(session: ProjectSession) -> Result<Json<Vec<RunRecord>>, Problem> {
    let runs = session.0.list_runs().await?;
    Ok(Json(runs))
}

fn start_run_problem(error: crate::workflow::runner::StartRunError) -> Problem {
    use crate::workflow::runner::StartRunError;
    match error {
        StartRunError::Validation(issues) => Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RUN_VALIDATION_FAILED",
            "The requested run is not valid",
        )
        .with_details(serde_json::json!({ "issues": issues })),
        StartRunError::Store(error) => Problem::from(error),
        // The graph was sound and the step could still not be resolved into a
        // request: a model that is not configured, an input nothing feeds. It
        // is refused before anything is paid for, and says which node.
        StartRunError::Execution(error) => {
            let problem = Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                error.code,
                error.message.clone(),
            );
            match error.details {
                Some(details) => problem.with_details(details),
                None => problem,
            }
        }
        // The node is already being run with another input identity. This is
        // not a busy lock: the caller is told which run holds it and what it is
        // running, so it can open that run rather than ask again.
        StartRunError::NodeInProgress {
            run_id,
            canvas_id,
            node_id,
            current_digest,
            requested_digest,
        } => Problem::new(
            StatusCode::CONFLICT,
            "NODE_RUN_IN_PROGRESS",
            "That node is already being run with different inputs",
        )
        .with_details(serde_json::json!({
            "currentRunId": run_id,
            "canvasId": canvas_id,
            "nodeId": node_id,
            "currentDigest": current_digest,
            "requestedDigest": requested_digest,
        })),
    }
}

pub async fn start_run(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<StartRunRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<RunRecord>), Problem> {
    let Json(request) = json_or_problem(json)?;
    if request.canvas_id.trim().is_empty() || request.node_ids.is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A canvas id and at least one node id are required",
        ));
    }
    let run = state
        .runs
        .start(
            &session.0,
            &request.canvas_id,
            request.node_ids,
            None,
            // A blank is no conversation: the field is there or it is not, and an
            // empty id filed as a trace would be read as one that was lost.
            request
                .assistant_session_id
                .filter(|id| !id.trim().is_empty()),
        )
        .await
        .map_err(start_run_problem)?;
    Ok((StatusCode::CREATED, Json(run)))
}

pub async fn get_run(
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<RunRecord>, Problem> {
    let run = session.0.get_run(&id).await?;
    Ok(Json(run))
}

pub async fn cancel_run(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<RunRecord>, Problem> {
    let run = state.runs.cancel(&session.0, &id).await?;
    Ok(Json(run))
}

pub async fn retry_run(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<RunRecord>), Problem> {
    let run = state
        .runs
        .retry(&session.0, &id)
        .await
        .map_err(start_run_problem)?;
    Ok((StatusCode::CREATED, Json(run)))
}

/// Refuses a batch with the status its first issue is filed under.
///
/// Several things can be wrong with one request, and a client reads the first
/// because that is the one it would fix first; the whole list travels beside it
/// so nothing is discovered one round trip at a time.
fn story_issues_problem(issues: Vec<ValidationIssue>, message: &str) -> Problem {
    let status = issues
        .first()
        .map(|issue| crate::api::problem::status_for_code(&issue.code))
        .unwrap_or(StatusCode::UNPROCESSABLE_ENTITY);
    Problem::new(status, "VALIDATION_FAILED", message)
        .with_details(serde_json::json!({ "issues": issues }))
}

/// Starts a batch of story generations.
///
/// The story is checked here and the pieces are checked here, and the model is
/// resolved once for the whole batch: forty drawings of one chapter go to the
/// model a reader is set to, not to forty readings of the settings that could
/// disagree with each other.
pub async fn start_story_job(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<StartStoryJobRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<StoryJobRecord>), Problem> {
    let Json(request) = json_or_problem(json)?;
    let opened = session.0.current().await?.ok_or_else(|| {
        Problem::new(
            StatusCode::CONFLICT,
            "PROJECT_NOT_OPEN",
            "No project is open",
        )
    })?;
    let items: Vec<StoryJobItem> = request
        .items
        .into_iter()
        .map(StoryJobItemDraft::into_item)
        .collect();

    let mut issues = match crate::story::validate_start(
        &opened.moka,
        &request.story_id,
        request.kind,
        &items,
        request.parallel,
        &opened.moka.resources,
        state.story_jobs.limits(),
    ) {
        Ok(()) => Vec::new(),
        Err(issues) => issues,
    };
    // Asked only once the request itself makes sense: a busy project is not a
    // reason to also report the four other things wrong with a batch. What is
    // bounded is how many batches a project drives at once, not how many a
    // story has out: two drawings of one story are two independent asks, and
    // the client is what keeps one place from being asked for twice.
    if issues.is_empty() {
        let jobs = session.0.list_story_jobs().await?;
        let active = jobs.iter().filter(|job| !job.status.is_terminal()).count();
        if active >= state.story_jobs.limits().max_active_jobs_per_project {
            issues.push(crate::story::validate::busy_issue(
                "This project already has a job in progress",
            ));
        }
    }
    if !issues.is_empty() {
        return Err(story_issues_problem(
            issues,
            "The requested story job is not valid",
        ));
    }

    // A reader may name the model a batch is asked of — the room's own choice,
    // kept on their machine — and a named one is resolved as it stands rather
    // than swapped for a default: a model that has since been disabled is said
    // to be disabled, which is a thing the room can be set right about. With
    // none named, the deployment answers: a telling's score is asked of the
    // music default and its lines of the speech default, and a capability with
    // none configured is said to be missing rather than served by the other.
    let named = request
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());
    let resolved = match named {
        Some(model) => state.models.resolve(model, request.kind.capability()).await,
        None => {
            state
                .models
                .resolve_default(request.kind.capability())
                .await
        }
    }
    .map_err(Problem::from)?;
    let job = state
        .story_jobs
        .start(
            &session.0,
            request.story_id,
            request.kind,
            resolved.config_id,
            request.parallel,
            items,
        )
        .await?;
    Ok((StatusCode::CREATED, Json(job)))
}

/// The batches a room is shown: the newest few, and every answer still owed one.
///
/// The window is what the room watches live — what is running, what just came
/// home. A settled record whose answer was never read in is not history yet:
/// it is a piece of writing the story is missing, and it is listed however old
/// it is, because a room that could not see it would either lose the answer or
/// write it in years later, over whatever the reader had said since.
pub async fn list_story_jobs(
    session: ProjectSession,
    Query(query): Query<StoryJobQuery>,
) -> Result<Json<Vec<StoryJobRecord>>, Problem> {
    let jobs = session.0.list_story_jobs().await?;
    let mine = |job: &StoryJobRecord| {
        query
            .story_id
            .as_deref()
            .map(|story_id| job.story_id == story_id)
            .unwrap_or(true)
    };
    let window = query.limit.unwrap_or(20).min(100);
    let mut listed = 0;
    let jobs = jobs
        .into_iter()
        .filter(|job| {
            if !mine(job) {
                return false;
            }
            listed += 1;
            listed <= window || job.read_at.is_none()
        })
        .collect();
    Ok(Json(jobs))
}

pub async fn get_story_job(
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<StoryJobRecord>, Problem> {
    let job = session.0.get_story_job(&id).await?;
    Ok(Json(job))
}

pub async fn cancel_story_job(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<StoryJobRecord>, Problem> {
    let job = state.story_jobs.cancel(&session.0, &id).await?;
    Ok(Json(job))
}

/// Says a batch's answer has been read into its story.
///
/// The room is the only thing that reads a document, so it is the only thing
/// that can say an answer has landed — and it says so once the batch has
/// settled, which is when no driver will write the record again. A batch still
/// being driven is answered as it stands and not marked: pieces of it are
/// still to come, and a mark on it would leave them unread by every room
/// opened after this one.
pub async fn read_story_job(
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<StoryJobRecord>, Problem> {
    let mut job = session.0.get_story_job(&id).await?;
    if job.status.is_terminal() && job.read_at.is_none() {
        job.read_at = Some(now_iso());
        job = session.0.update_story_job(job).await?;
    }
    Ok(Json(job))
}

/// What one node will send, answered by the same resolver a run uses.
///
/// The editor holds the document and could walk the graph itself, but then
/// there would be two answers to what a node feeds the model — the one on screen
/// and the one sent — and the disagreement between them is the hardest kind of
/// bug to find. So the walking happens here and the client only renders it.
pub async fn preview_generation(
    session: ProjectSession,
    json: Result<Json<GenerationPreviewRequest>, JsonRejection>,
) -> Result<Json<GenerationPreviewResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let opened = session.0.current().await?.ok_or_else(project_not_open)?;
    let canvas = opened
        .moka
        .canvas
        .iter()
        .find(|canvas| canvas.id == request.canvas_id)
        .ok_or_else(|| {
            Problem::new(
                StatusCode::NOT_FOUND,
                "CANVAS_NOT_FOUND",
                format!("Canvas {} is not in the open project", request.canvas_id),
            )
        })?;
    let node = canvas.node(&request.node_id).ok_or_else(|| {
        Problem::new(
            StatusCode::NOT_FOUND,
            "NODE_NOT_FOUND",
            format!("Node {} is not on that canvas", request.node_id),
        )
    })?;
    if node.data.generation.is_none() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "GENERATION_SPEC_MISSING",
            format!("Node \"{}\" has no generation to preview", node.title),
        ));
    }

    let resolved = collect_generation_inputs(canvas, node);
    let mut inputs = Vec::with_capacity(resolved.inputs.len());
    for (position, input) in resolved.inputs.iter().enumerate() {
        // Filled in the same pass, so a reference and the card behind it cannot
        // drift apart; a resolver that gave no source says so with an empty id
        // rather than borrowing a neighbour's.
        let source = resolved
            .input_sources
            .get(position)
            .cloned()
            .unwrap_or_default();
        inputs.push(preview_input(&session.0, &opened.moka.resources, input, source).await);
    }

    Ok(Json(GenerationPreviewResponse {
        prompt: resolved.prompt,
        inputs,
        truncated_chars: resolved.truncated_chars,
        unresolved: resolved.unresolved,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasDigestRequest {
    pub canvas_id: String,
}

/// The current input identity of every executable node on one canvas.
///
/// Beside the preview rather than under the generation routes: nothing is
/// asked of anybody and nothing is started, so a reader whose picture is stale
/// has no channel to go and configure and no bill to look at. Both revisions
/// travel with the answer, because a digest computed from an older document or
/// an older model configuration is not an answer about what is on screen.
pub async fn canvas_run_digest(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<CanvasDigestRequest>, JsonRejection>,
) -> Result<Json<CanvasRunDigestResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let opened = session.0.current().await?.ok_or_else(project_not_open)?;
    let answer = state
        .runs
        .canvas_input_digests(&opened.moka, &request.canvas_id)
        .await
        .map_err(start_run_problem)?;
    // A canvas whose nodes never reach a model still answers with the model
    // configuration's revision, so a caller can tell an answer computed before
    // a settings change from one computed after it.
    let models_revision = match answer.models_revision {
        Some(revision) => revision,
        None => {
            state
                .models
                .snapshot()
                .await
                .map_err(Problem::from)?
                .revision
        }
    };
    Ok(Json(CanvasRunDigestResponse {
        canvas_id: answer.canvas_id,
        document_revision: answer.document_revision,
        models_revision,
        digests: answer.digests,
    }))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasRunDigestResponse {
    pub canvas_id: String,
    pub document_revision: i32,
    pub models_revision: u64,
    pub digests: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasBatchPlanRequest {
    pub canvas_id: String,
    pub scope: crate::workflow::batch::BatchScope,
    pub mode: crate::workflow::batch::BatchMode,
}

/// What a batch over one canvas would do, read from the open document and the
/// current model configuration.
///
/// Beside the digest route for the same reason that one is beside the
/// generation routes: nothing is reserved, nothing is started and no provider
/// is asked anything. An execution set that turns out to be empty is an answer
/// like any other — there is nothing to do, and saying so is not a failure.
pub async fn canvas_batch_plan(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<CanvasBatchPlanRequest>, JsonRejection>,
) -> Result<Json<crate::workflow::batch::CanvasBatchPlan>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let opened = session.0.current().await?.ok_or_else(project_not_open)?;
    let mut plan = state
        .runs
        .canvas_batch_plan(
            &opened.moka,
            &request.canvas_id,
            request.scope,
            request.mode,
        )
        .await
        .map_err(start_run_problem)?;
    // A plan whose nodes never reach a model still answers with the model
    // configuration's revision, so a caller can tell a plan computed before a
    // settings change from one computed after it.
    if plan.models_revision.is_none() {
        plan.models_revision = Some(
            state
                .models
                .snapshot()
                .await
                .map_err(Problem::from)?
                .revision,
        );
    }
    Ok(Json(plan))
}

/// One reference, described from what the project recorded about its asset.
async fn preview_input(
    session: &FsProjectStore,
    resources: &ResourceRegistry,
    input: &GenerateInput,
    node_id: String,
) -> PreviewInput {
    let recorded = resources.find(&input.asset_id);
    // Asked of the store rather than trusted from the registry: it resolves the
    // path inside the project root and says whether a file is there, which is
    // the same answer a run gets when it comes to load the bytes.
    let reachable = session.asset_file(&input.asset_id, None).await.is_ok();
    let probe = recorded.and_then(|entry| entry.probe.as_ref());
    PreviewInput {
        role: input.role,
        node_id,
        asset_id: input.asset_id.clone(),
        name: recorded.map(|entry| entry.name.clone()),
        // What was measured at upload wins over what the client declared.
        mime: probe
            .map(|probe| probe.mime.clone())
            .or_else(|| recorded.and_then(|entry| entry.mime.clone())),
        bytes: probe
            .map(|probe| probe.bytes)
            .or_else(|| recorded.and_then(|entry| entry.bytes)),
        width: probe.and_then(|probe| probe.width),
        height: probe.and_then(|probe| probe.height),
        duration_ms: probe.and_then(|probe| probe.duration_ms),
        missing: !reachable,
    }
}

/// Every model write answers with the whole redacted view. The client is
/// holding a revision it has to keep current anyway, so handing back the
/// state it just caused costs one read and saves it a reconciliation.
async fn models_view(state: &ApiState) -> Result<Json<ModelsView>, Problem> {
    Ok(Json(state.models.view().await?))
}

pub async fn list_models(State(state): State<ApiState>) -> Result<Json<ModelsView>, Problem> {
    models_view(&state).await
}

pub async fn upsert_model(
    State(state): State<ApiState>,
    json: Result<Json<UpsertModelRequest>, JsonRejection>,
) -> Result<Json<ModelsView>, Problem> {
    let Json(request) = json_or_problem(json)?;
    // Read before the write: a credential only copies into a configuration
    // that did not exist yet, so an edit can never swap the key it has.
    let is_new = state.models.model(&request.model.id).await.is_err();
    let record = state.models.upsert(request.model).await?;
    // Second, so a credential is never stored against a configuration that
    // was refused. Blank counts as absent: the field arrives empty on every
    // edit that did not touch it, and treating that as a removal would
    // destroy a working key as a side effect of renaming a model.
    let api_key = request
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    if let Some(api_key) = api_key {
        state.models.set_key(&record.id, Some(api_key)).await?;
    } else if is_new {
        let source = request
            .copy_key_from
            .as_deref()
            .map(str::trim)
            .filter(|source| !source.is_empty());
        if let Some(source) = source {
            // A source with no key — or no longer there — copies nothing;
            // the creation itself is not something to refuse over it.
            if let Ok(key) = state.models.credential(source).await {
                state.models.set_key(&record.id, Some(&key)).await?;
            }
        }
    }
    models_view(&state).await
}

pub async fn delete_model(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Query(revision): Query<RevisionQuery>,
) -> Result<Json<ModelsView>, Problem> {
    state.models.delete(&id, revision.revision).await?;
    models_view(&state).await
}

pub async fn reorder_models(
    State(state): State<ApiState>,
    json: Result<Json<ReorderModelsRequest>, JsonRejection>,
) -> Result<Json<ModelsView>, Problem> {
    let Json(request) = json_or_problem(json)?;
    state
        .models
        .reorder(request.category, request.ids, request.expected_revision)
        .await?;
    models_view(&state).await
}

pub async fn set_model_key(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    json: Result<Json<ModelKeyRequest>, JsonRejection>,
) -> Result<Json<ModelsView>, Problem> {
    let Json(request) = json_or_problem(json)?;
    state
        .models
        .set_key(&id, request.api_key.as_deref())
        .await?;
    models_view(&state).await
}

/// Moves the master key protecting every stored credential between the file
/// tier and the OS keychain. The credentials keep opening either way: the key
/// is the same, only its home changes.
pub async fn set_secret_storage(
    State(state): State<ApiState>,
    json: Result<Json<SecretStorageRequest>, JsonRejection>,
) -> Result<Json<ModelsView>, Problem> {
    let Json(request) = json_or_problem(json)?;
    Ok(Json(
        state.models.set_secret_storage(request.storage).await?,
    ))
}

pub async fn patch_defaults(
    State(state): State<ApiState>,
    json: Result<Json<DefaultsPatch>, JsonRejection>,
) -> Result<Json<ModelsView>, Problem> {
    let Json(patch) = json_or_problem(json)?;
    let mut defaults = state.models.snapshot().await?.defaults;
    if let Some(text) = patch.text {
        defaults.text = text;
    }
    if let Some(image) = patch.image {
        defaults.image = image;
    }
    if let Some(speech) = patch.speech {
        defaults.speech = speech;
    }
    if let Some(music) = patch.music {
        defaults.music = music;
    }
    if let Some(video) = patch.video {
        defaults.video = video;
    }
    if let Some(asr) = patch.asr {
        defaults.asr = asr;
    }
    state
        .models
        .set_defaults(&defaults, patch.expected_revision)
        .await?;
    models_view(&state).await
}

pub async fn patch_preferences(
    State(state): State<ApiState>,
    json: Result<Json<PreferencesPatch>, JsonRejection>,
) -> Result<Json<ModelsView>, Problem> {
    let Json(patch) = json_or_problem(json)?;
    let mut preferences = state.models.snapshot().await?.preferences;
    if let Some(system_prompt) = patch.system_prompt {
        preferences.system_prompt = system_prompt;
    }
    if let Some(reasoning_effort) = patch.reasoning_effort {
        preferences.reasoning_effort = reasoning_effort;
    }
    if let Some(image) = patch.image {
        preferences.image = image;
    }
    if let Some(video) = patch.video {
        preferences.video = video;
    }
    if let Some(speech) = patch.speech {
        preferences.speech = speech;
    }
    if let Some(music) = patch.music {
        preferences.music = music;
    }
    if let Some(story) = patch.story {
        preferences.story = story;
    }
    state
        .models
        .set_preferences(&preferences, patch.expected_revision)
        .await?;
    models_view(&state).await
}

/// Writes the whole configuration where a save dialog said.
///
/// Credentials travel only when asked for, and only sealed under the
/// passphrase in the same request. The file is written private because a
/// sealed key is as sensitive as the key itself.
pub async fn export_settings(
    State(state): State<ApiState>,
    json: Result<Json<ExportSettingsRequest>, JsonRejection>,
) -> Result<Json<ExportSettingsResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let destination = request.destination.trim();
    if destination.is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A destination path is required",
        ));
    }
    let (document, keys) = state
        .models
        .export_settings(request.include_keys, request.passphrase.as_deref())
        .await?;
    let models = document.models.len();
    let bytes = serde_json::to_vec_pretty(&document).map_err(|error| {
        Problem::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            format!("the configuration could not be serialized: {error}"),
        )
    })?;
    let written = super::filesystem::write_private(FsPath::new(destination), &bytes)
        .await
        .map_err(Problem::from)?;
    Ok(Json(ExportSettingsResponse {
        destination: destination.to_string(),
        bytes: written,
        models,
        keys,
    }))
}

/// Validates an import and describes it, without writing anything.
pub async fn preview_settings_import(
    State(state): State<ApiState>,
    json: Result<Json<PreviewSettingsRequest>, JsonRejection>,
) -> Result<Json<settings::SettingsPreview>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let bytes = read_settings_source(&state, &request.source).await?;
    Ok(Json(
        state.models.preview_settings(&bytes, request.mode).await?,
    ))
}

/// Applies an import that was previewed.
pub async fn import_settings(
    State(state): State<ApiState>,
    json: Result<Json<ImportSettingsRequest>, JsonRejection>,
) -> Result<Json<ImportSettingsResponse>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let bytes = read_settings_source(&state, &request.source).await?;
    let expected = request.expected_digest.trim();
    if expected.is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A previewed file digest is required",
        ));
    }
    if !expected.eq_ignore_ascii_case(&settings::digest(&bytes)) {
        return Err(SettingsError::FileChanged.into());
    }
    let (view, report) = state
        .models
        .import_settings(
            &bytes,
            request.mode,
            request.include_keys,
            request.passphrase.as_deref(),
            request.expected_revision,
        )
        .await?;
    Ok(Json(ImportSettingsResponse { view, report }))
}

/// Reads the file a preview or an apply is about.
///
/// A desktop names a path the operating system's dialog answered. A browser
/// sends the file's text instead: the server's disk is not the browser's disk,
/// so a path from a web client is refused rather than turned into a read of
/// this machine's files.
async fn read_settings_source(
    state: &ApiState,
    source: &SettingsSource,
) -> Result<Vec<u8>, Problem> {
    match (
        source
            .path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty()),
        source.text.as_deref(),
    ) {
        (Some(_), Some(_)) => Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Name either a path or the file's text, not both",
        )),
        (None, None) => Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A configuration file is required",
        )),
        (Some(path), None) => {
            if !matches!(state.mode, RuntimeMode::Native) {
                return Err(Problem::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "VALIDATION_FAILED",
                    "The web runtime sends the file's text; a server path is not read",
                ));
            }
            let path = PathBuf::from(path);
            if path.is_relative() {
                return Err(Problem::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "VALIDATION_FAILED",
                    "A configuration path must be absolute",
                ));
            }
            let metadata = tokio::fs::metadata(&path).await.map_err(|error| {
                SettingsError::FileReadFailed(format!("{}: {error}", path.display()))
            })?;
            if !metadata.is_file() {
                return Err(SettingsError::FileReadFailed(format!(
                    "{} is not a file",
                    path.display()
                ))
                .into());
            }
            let file = tokio::fs::File::open(&path).await.map_err(|error| {
                SettingsError::FileReadFailed(format!("{}: {error}", path.display()))
            })?;
            let mut bytes = Vec::new();
            let mut reader = file.take((settings::MAX_FILE_BYTES + 1) as u64);
            reader.read_to_end(&mut bytes).await.map_err(|error| {
                SettingsError::FileReadFailed(format!("{}: {error}", path.display()))
            })?;
            if bytes.len() > settings::MAX_FILE_BYTES {
                return Err(SettingsError::FileTooLarge {
                    bytes: bytes.len(),
                    limit: settings::MAX_FILE_BYTES,
                }
                .into());
            }
            Ok(bytes)
        }
        (None, Some(text)) => {
            if text.len() > settings::MAX_FILE_BYTES {
                return Err(SettingsError::FileTooLarge {
                    bytes: text.len(),
                    limit: settings::MAX_FILE_BYTES,
                }
                .into());
            }
            Ok(text.as_bytes().to_vec())
        }
    }
}

/// Interface choices, read whole when a window starts.
pub async fn get_ui_preferences(
    State(state): State<ApiState>,
) -> Result<Json<UiPreferences>, Problem> {
    Ok(Json(state.metadata.ui_preferences().await?))
}

/// The room an outside caller asked this window to stand on, if one is due.
///
/// Read once and taken: a focus is an instruction to move, not a setting the
/// window returns to every time it looks.
pub async fn take_ui_focus(State(state): State<ApiState>) -> Json<serde_json::Value> {
    let mut held = state.focus.lock().await;
    Json(held.take().unwrap_or(serde_json::Value::Null))
}

/// Applies what one window changed and answers with the merged whole.
pub async fn patch_ui_preferences(
    State(state): State<ApiState>,
    json: Result<Json<UiPrefsPatch>, JsonRejection>,
) -> Result<Json<UiPreferences>, Problem> {
    let Json(patch) = json_or_problem(json)?;
    Ok(Json(state.metadata.set_ui_preferences(&patch).await?))
}

/// Puts the interface back to its defaults.
pub async fn reset_ui_preferences(
    State(state): State<ApiState>,
) -> Result<Json<UiPreferences>, Problem> {
    Ok(Json(state.metadata.reset_ui_preferences().await?))
}

// ---------------------------------------------------------------- generation

/// How much of a stream is buffered before the writer waits for the reader.
/// Small enough that a client which stops reading cannot turn an answer into
/// memory, large enough that a fast provider is not stalled by one frame.
const STREAM_BUFFER_BYTES: usize = 64 * 1024;

/// What a caller can ask of a generation endpoint besides the request itself.
#[derive(Debug, Default, Deserialize)]
pub struct WaitOptions {
    /// The answer is wanted whole, but the connection it arrives over must not
    /// sit silent while a model works. Such an answer travels as an event
    /// stream with keep-alives, and its last frame is the answer or the
    /// refusal in the same shape a problem body would have carried.
    ///
    /// A webview gives up on a request that has said nothing for a minute,
    /// even while the provider is still working; a stream that is answered as
    /// one document cannot say anything until the document is whole.
    #[serde(default)]
    quiet: bool,
}

/// Written text, sent whole or as it arrives.
///
/// The two paths answer differently — a document or a stream — so the return
/// type is the response itself rather than a result the router unwraps.
pub async fn generate_text(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(options): Query<WaitOptions>,
    json: Result<Json<GenerateRequest>, JsonRejection>,
) -> Response {
    let request = match json_or_problem(json) {
        Ok(Json(request)) => request,
        Err(problem) => return problem.into_response(),
    };
    if options.quiet || request.wants_stream() {
        return stream_text(&state, Arc::clone(&session.0), request, options.quiet);
    }
    match state
        .gateway
        .text(&session.0, request, &DeltaSink::default(), &Cancel::new())
        .await
    {
        Ok(result) => Json(GenerateResponse::succeeded(result)).into_response(),
        Err(error) => Problem::from(error).into_response(),
    }
}

pub async fn generate_image(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(options): Query<WaitOptions>,
    json: Result<Json<GenerateRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match json_or_problem(json) {
        Ok(json) => json,
        Err(problem) => return problem.into_response(),
    };
    if options.quiet {
        let gateway = Arc::clone(&state.gateway);
        let session = Arc::clone(&session.0);
        return quiet_answer(async move {
            gateway
                .image(&session, request, &Cancel::new())
                .await
                .map(GenerateResponse::succeeded)
        });
    }
    match state
        .gateway
        .image(&session.0, request, &Cancel::new())
        .await
    {
        Ok(result) => Json(GenerateResponse::succeeded(result)).into_response(),
        Err(error) => Problem::from(error).into_response(),
    }
}

pub async fn generate_speech(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(options): Query<WaitOptions>,
    json: Result<Json<GenerateRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match json_or_problem(json) {
        Ok(json) => json,
        Err(problem) => return problem.into_response(),
    };
    if options.quiet {
        let gateway = Arc::clone(&state.gateway);
        let session = Arc::clone(&session.0);
        return quiet_answer(async move {
            gateway
                .speech(&session, request, &Cancel::new())
                .await
                .map(GenerateResponse::succeeded)
        });
    }
    match state
        .gateway
        .speech(&session.0, request, &Cancel::new())
        .await
    {
        Ok(result) => Json(GenerateResponse::succeeded(result)).into_response(),
        Err(error) => Problem::from(error).into_response(),
    }
}

pub async fn generate_music(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(options): Query<WaitOptions>,
    json: Result<Json<GenerateRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match json_or_problem(json) {
        Ok(json) => json,
        Err(problem) => return problem.into_response(),
    };
    if options.quiet {
        let gateway = Arc::clone(&state.gateway);
        let session = Arc::clone(&session.0);
        return quiet_answer(async move {
            gateway
                .music(&session, request, &Cancel::new())
                .await
                .map(GenerateResponse::succeeded)
        });
    }
    match state
        .gateway
        .music(&session.0, request, &Cancel::new())
        .await
    {
        Ok(result) => Json(GenerateResponse::succeeded(result)).into_response(),
        Err(error) => Problem::from(error).into_response(),
    }
}

/// A shot, started rather than waited out: the handle comes back at once and
/// is polled until the job ends.
pub async fn generate_video(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(options): Query<WaitOptions>,
    json: Result<Json<GenerateRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match json_or_problem(json) {
        Ok(json) => json,
        Err(problem) => return problem.into_response(),
    };
    if options.quiet {
        let gateway = Arc::clone(&state.gateway);
        let session = Arc::clone(&session.0);
        return quiet_answer(async move {
            gateway
                .video(&session, request, &Cancel::new())
                .await
                .map(|task| GenerateResponse::started(&task, None))
        });
    }
    match state
        .gateway
        .video(&session.0, request, &Cancel::new())
        .await
    {
        Ok(task) => Json(GenerateResponse::started(&task, None)).into_response(),
        Err(error) => Problem::from(error).into_response(),
    }
}

/// A recording, read back as words.
///
/// A job like a shot rather than a call waited out: recognizing an hour of
/// speech takes minutes, and the request carries the audio itself. What the
/// handle eventually answers with is text — the transcript — so a caller polls
/// it the same way it polls a shot.
pub async fn generate_asr(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(options): Query<WaitOptions>,
    json: Result<Json<GenerateRequest>, JsonRejection>,
) -> Response {
    let Json(request) = match json_or_problem(json) {
        Ok(json) => json,
        Err(problem) => return problem.into_response(),
    };
    if options.quiet {
        let gateway = Arc::clone(&state.gateway);
        let session = Arc::clone(&session.0);
        return quiet_answer(async move {
            gateway
                .transcribe(&session, request, &Cancel::new())
                .await
                .map(|task| GenerateResponse::started(&task, None))
        });
    }
    match state
        .gateway
        .transcribe(&session.0, request, &Cancel::new())
        .await
    {
        Ok(task) => Json(GenerateResponse::started(&task, None)).into_response(),
        Err(error) => Problem::from(error).into_response(),
    }
}

/// One look at a job this server started.
pub async fn poll_generation_task(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<GenerateResponse>, Problem> {
    match state.gateway.poll(&session.0, &id, &Cancel::new()).await? {
        TaskState::Pending { retry_after_ms } => {
            // Still tracked, because a job that is running is the only kind
            // that answers with a wait; looked up here rather than up front so
            // a finished job does not pay for a handle it will not report.
            let tracked = state.gateway.tasks().get(&id)?;
            Ok(Json(GenerateResponse::started(
                &tracked,
                Some(retry_after_ms),
            )))
        }
        TaskState::Succeeded(result) => Ok(Json(GenerateResponse::succeeded(result))),
        // The job ended badly rather than this request failing, but the two
        // carry the same information and a client reads one shape either way:
        // what went wrong, and whether waiting could fix it.
        TaskState::Failed { message, retryable } => Err(Problem::from(if retryable {
            ProviderError::Unreachable(message)
        } else {
            ProviderError::Rejected(message)
        })),
    }
}

/// How often a quiet stream says it is still there, and how often it looks at
/// the record to check the run still is.
///
/// The comment is for anything sitting between the two that would otherwise
/// drop a connection with nothing on it. The look is for a run whose driver
/// stopped without saying so: a stream that never ends is worse than one that
/// ends a quarter of a minute late.
const FOLLOW_INTERVAL: Duration = Duration::from_secs(15);

/// A comment rather than an event, which is what the format calls the traffic
/// a listener is not meant to see.
const KEEP_ALIVE: &str = ": keep-alive\n\n";

/// What a run is doing, while it is doing it.
///
/// A shortcut to the record rather than a second copy of it. The frames say
/// which words have arrived and how far along a step is; when the run ends the
/// stream says so and closes, and the listener goes and reads the record it
/// should have been reading all along. A client that never connects, or one
/// that drops half way, loses the typewriter and nothing else.
pub async fn stream_run_events(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(query): Query<RunStreamQuery>,
) -> Response {
    let run_id = query.run_id.trim().to_string();
    // Joined before the record is read, so an ending cannot slip through the
    // gap between the two: a run that ends after this point says so on a
    // channel this listener is already on.
    let mut listener = state.runs.events().follow(&run_id);
    let run = match session.0.get_run(&run_id).await {
        Ok(run) => run,
        Err(error) => {
            // Closed only when there is no such run: a channel belonging to one
            // that is going would cut off every other listener joined to it,
            // and an unreadable store says nothing about whether it is.
            if error.code() == "RUN_NOT_FOUND" {
                state.runs.events().close(&run_id);
            }
            return Problem::from(error).into_response();
        }
    };

    let (mut writer, reader) = tokio::io::duplex(STREAM_BUFFER_BYTES);
    let store = Arc::clone(&session.0);
    let following = run_id.clone();

    tokio::spawn(async move {
        // Already over, so already said everything it was going to: the frame
        // is built from the record, which is where the listener reads next.
        if !is_going(run.status) {
            let _ = frame(&mut writer, "done", &ending(&run)).await;
            return;
        }
        let mut ticker = tokio::time::interval(FOLLOW_INTERVAL);
        // The first tick is immediate, and spent here so the loop's are spaced.
        ticker.tick().await;
        loop {
            tokio::select! {
                event = listener.recv() => match event {
                    Ok(event) => {
                        let (name, body) = event.as_frame();
                        let last = event.is_done();
                        if frame(&mut writer, name, &body).await.is_err() {
                            // The listener has gone; nothing to say it to.
                            return;
                        }
                        if last {
                            return;
                        }
                    }
                    // Further behind than the channel holds. A display may lose
                    // a frame and catch up from the record, which is cheaper
                    // than keeping words for a listener that stopped reading.
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    // Closed with nothing said, so the run ended without this
                    // stream hearing how: the record is asked instead.
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                _ = ticker.tick() => match store.get_run(&following).await {
                    Ok(run) if is_going(run.status) => {
                        if writer.write_all(KEEP_ALIVE.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                    Ok(run) => {
                        let _ = frame(&mut writer, "done", &ending(&run)).await;
                        return;
                    }
                    // Gone, which is an ending of a sort and nothing left to
                    // say about it.
                    Err(_) => return,
                },
            }
        }
        if let Ok(run) = store.get_run(&following).await {
            let _ = frame(&mut writer, "done", &ending(&run)).await;
        }
    });

    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(ReaderStream::new(reader)),
    )
        .into_response()
}

/// Whether a run still has something left to say.
fn is_going(status: RunStatus) -> bool {
    matches!(status, RunStatus::Queued | RunStatus::Running)
}

/// The frame that ends a run's stream, built from the record rather than from
/// what a driver remembered saying, so the two cannot disagree.
fn ending(run: &RunRecord) -> serde_json::Value {
    RunEvent::done(run.id.clone(), run.status, run.error.clone())
        .as_frame()
        .1
}

/// A text answer sent as it arrives.
///
/// The frames are written into one end of a pipe and served from the other,
/// which is where a delta callback that cannot wait meets a response body that
/// is a stream of bytes.
///
/// `quiet` asks for the answer rather than the pieces: the stream is still the
/// shape it arrives in, because a connection with nothing on it for a minute
/// is one a webview gives up on, but the deltas are dropped and only the
/// closing frame is read.
fn stream_text(
    state: &ApiState,
    session: Arc<FsProjectStore>,
    request: GenerateRequest,
    quiet: bool,
) -> Response {
    let (mut writer, reader) = tokio::io::duplex(STREAM_BUFFER_BYTES);
    let (deltas, mut received) = mpsc::unbounded_channel::<String>();
    let sink = if quiet {
        // The provider is still asked for a stream where its converter can
        // give one: a long answer held whole at the far end is the one a
        // gateway gives up on, and the pieces here have no reader anyway.
        DeltaSink::unwatched()
    } else {
        DeltaSink::new(std::sync::Arc::new(move |chunk: &str| {
            // A send that fails means the writer has gone, which the task
            // notices when it tries the next frame.
            let _ = deltas.send(chunk.to_string());
        }))
    };
    let cancel = Cancel::new();
    let watching = cancel.clone();
    let gateway = state.gateway.clone();

    tokio::spawn(async move {
        let mut pending = Box::pin(gateway.text(&session, request, &sink, &watching));
        let mut ticker = tokio::time::interval(FOLLOW_INTERVAL);
        // The first tick is immediate, and spent here so the loop's are spaced.
        ticker.tick().await;
        let outcome = loop {
            tokio::select! {
                Some(chunk) = received.recv() => {
                    if frame(&mut writer, "delta", &serde_json::json!({ "text": chunk }))
                        .await
                        .is_err()
                    {
                        watching.cancel();
                        return;
                    }
                }
                _ = ticker.tick() => {
                    // A model deliberating before its first word says nothing
                    // for as long as it likes, and the caller's connection has
                    // to hear that it is still there.
                    if writer.write_all(KEEP_ALIVE.as_bytes()).await.is_err() {
                        watching.cancel();
                        return;
                    }
                }
                answered = &mut pending => break answered,
            }
        };
        // An answer can land with deltas still queued behind it, and the frame
        // that ends the stream has to be the last thing a caller reads.
        drop(pending);
        drop(sink);
        while let Some(chunk) = received.recv().await {
            if frame(&mut writer, "delta", &serde_json::json!({ "text": chunk }))
                .await
                .is_err()
            {
                return;
            }
        }
        let answer = outcome.map(GenerateResponse::succeeded);
        let _ = frame(&mut writer, "done", &closing(answer)).await;
    });

    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(ReaderStream::new(reader)),
    )
        .into_response()
}

/// A whole answer sent over an event stream.
///
/// The keep-alive is the whole of why it is a stream: an answer that is one
/// document cannot open its connection until the document is whole, and a
/// webview gives up on a request that has said nothing for a minute. Deltas
/// have no meaning for a picture or a sound, so the stream carries none.
fn quiet_answer<F>(answer: F) -> Response
where
    F: std::future::Future<Output = Result<GenerateResponse, ProviderError>> + Send + 'static,
{
    let (mut writer, reader) = tokio::io::duplex(STREAM_BUFFER_BYTES);
    tokio::spawn(async move {
        let mut pending = Box::pin(answer);
        let mut ticker = tokio::time::interval(FOLLOW_INTERVAL);
        // The first tick is immediate, and spent here so the loop's are spaced.
        ticker.tick().await;
        let outcome = loop {
            tokio::select! {
                answered = &mut pending => break answered,
                _ = ticker.tick() => {
                    if writer.write_all(KEEP_ALIVE.as_bytes()).await.is_err() {
                        // The caller has gone; nothing to say it to.
                        return;
                    }
                }
            }
        };
        let _ = frame(&mut writer, "done", &closing(outcome)).await;
    });

    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(ReaderStream::new(reader)),
    )
        .into_response()
}

/// The frame that ends a stream.
///
/// A failure travels inside it rather than as a problem body: the status line
/// went out with the first frame, and there is no second one to send.
fn closing<T: serde::Serialize>(outcome: Result<T, ProviderError>) -> serde_json::Value {
    match outcome {
        Ok(answer) => serde_json::to_value(answer).unwrap_or_default(),
        Err(error) => serde_json::json!({ "error": failure(&error) }),
    }
}

/// The failure a closing frame names, in the shape a problem body would have
/// carried: the message and what is behind it travel together, because the
/// frame is the whole of what a client reads when the stream it is listening
/// to turns out to be a failure.
fn failure(error: &ProviderError) -> serde_json::Value {
    let mut failure = serde_json::json!({
        "code": error.code(),
        "message": error.to_string(),
        "retryable": error.retryable(),
    });
    if let Some(details) = error.details() {
        failure["details"] = details;
    }
    failure
}

/// One server-sent event. The body is compact JSON, which is what the format
/// needs: a raw newline would end the frame before the data did.
async fn frame(
    writer: &mut tokio::io::DuplexStream,
    event: &str,
    body: &serde_json::Value,
) -> std::io::Result<()> {
    writer
        .write_all(format!("event: {event}\ndata: {body}\n\n").as_bytes())
        .await
}

/// Returns the list of available converter protocols, read from the models
/// directory so a converter added or removed under it shows up here.
pub async fn converter_protocols(
    State(state): State<ApiState>,
) -> Result<Json<serde_json::Value>, Problem> {
    use crate::converter::registry::ConverterRegistry;
    let registry = ConverterRegistry::load(state.converter_root());
    let protocols = registry.protocols();
    Ok(Json(serde_json::json!({ "protocols": protocols })))
}

/// The extension node definitions installed on this machine, read fresh so a
/// directory dropped in appears without a restart. A definition that cannot
/// be read is listed under `problems` rather than making the menu empty.
pub async fn extension_nodes(
    State(state): State<ApiState>,
) -> Result<Json<serde_json::Value>, Problem> {
    use crate::extension::ExtensionRegistry;
    let registry = ExtensionRegistry::load(state.nodes_root());
    let nodes: Vec<_> = registry
        .definitions()
        .iter()
        .map(|definition| definition.view())
        .collect();
    Ok(Json(serde_json::json!({
        "root": state.nodes_root().to_string_lossy(),
        "nodes": nodes,
        "problems": registry.problems(),
    })))
}

// ---------------------------------------------------------------------------
// The export pipeline: what the machine can do, and the three calls one
// render is asked for, polled with, and stopped by.
// ---------------------------------------------------------------------------

/// What the machine's renderer can do. Never an error: a machine without one
/// answers that it has none, with the note a reader needs to fix that.
pub async fn clip_capabilities(State(state): State<ApiState>) -> Json<ClipCapabilities> {
    Json(state.clip_capabilities())
}

/// Starts one render.
///
/// Answers with a handle at once — a render takes minutes — and the plan is
/// built before the handle is handed out, so a timeline that cannot be
/// rendered is refused here rather than inside a task nobody is watching.
pub async fn clip_silence(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<crate::api::dto::ClipSilenceRequest>, JsonRejection>,
) -> Result<Json<crate::clip::silence::SilenceReport>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        Problem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let opened = session.0.current().await?.ok_or_else(project_not_open)?;
    let timeline = opened
        .moka
        .timelines
        .as_ref()
        .and_then(|timelines| {
            timelines
                .iter()
                .find(|timeline| timeline.id == request.timeline_id)
        })
        .cloned()
        .ok_or_else(|| {
            Problem::new(
                StatusCode::NOT_FOUND,
                "TIMELINE_NOT_FOUND",
                "Timeline not found",
            )
        })?;
    let report = crate::clip::silence::detect(
        &program,
        &opened.root,
        &opened.moka,
        &timeline,
        &request.clip_ids,
    )
    .await;
    Ok(Json(report))
}

pub async fn clip_levels(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<crate::api::dto::ClipLevelsRequest>, JsonRejection>,
) -> Result<Json<crate::clip::levels::LevelReport>, Problem> {
    let Json(request) = json_or_problem(json)?;
    let capabilities = state.clip_capabilities();
    let program = capabilities.path.clone().ok_or_else(|| {
        Problem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        )
    })?;
    let opened = session.0.current().await?.ok_or_else(project_not_open)?;
    let timeline = opened
        .moka
        .timelines
        .as_ref()
        .and_then(|timelines| {
            timelines
                .iter()
                .find(|timeline| timeline.id == request.timeline_id)
        })
        .cloned()
        .ok_or_else(|| {
            Problem::new(
                StatusCode::NOT_FOUND,
                "TIMELINE_NOT_FOUND",
                "Timeline not found",
            )
        })?;
    let report = crate::clip::levels::balance(
        &program,
        &opened.root,
        &opened.moka,
        &timeline,
        &request.clip_ids,
    )
    .await;
    Ok(Json(report))
}

pub async fn list_clip_exports(
    State(state): State<ApiState>,
) -> Json<Vec<crate::clip::jobs::ExportTask>> {
    Json(state.exports.pending())
}

pub async fn start_clip_export(
    State(state): State<ApiState>,
    session: ProjectSession,
    json: Result<Json<ClipExportRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ExportTask>), Problem> {
    let Json(request) = json_or_problem(json)?;
    let timeline_id = request.timeline_id.trim().to_string();
    if timeline_id.is_empty() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A timeline id is required",
        ));
    }
    // Checked before the machine is asked for anything: a destination nobody
    // could write to costs no render.
    let destination = render_destination(&request.destination)?;
    let loudness = match request.audio_loudness {
        None => None,
        Some(value) if [-14, -16, -23].contains(&value) => Some(value as f64),
        Some(other) => {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                format!("Unknown loudness target {other}; use -14, -16 or -23 LUFS"),
            ))
        }
    };
    let audio_only = match request.format.as_deref() {
        None | Some("mp4") => false,
        Some("wav") => true,
        Some(other) => {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                format!("Unknown export format \"{other}\""),
            ))
        }
    };
    let subtitles = match request.subtitles.as_deref() {
        None | Some("burn") => crate::clip::plan::SubtitleMode::Burn,
        Some("soft") => crate::clip::plan::SubtitleMode::Soft,
        Some("none") => crate::clip::plan::SubtitleMode::None,
        Some(other) => {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                format!("Unknown subtitle mode \"{other}\""),
            ))
        }
    };
    if subtitles == crate::clip::plan::SubtitleMode::Soft && audio_only {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "A WAV export cannot carry subtitles",
        ));
    }
    if let (Some(width), Some(height)) = (request.width, request.height) {
        let even = |value: i32| value % 2 == 0;
        if !even(width)
            || !even(height)
            || !(144..=4320).contains(&width)
            || !(144..=4320).contains(&height)
        {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                "An export frame is even and between 144 and 4320 pixels",
            ));
        }
    } else if request.width.is_some() || request.height.is_some() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Width and height are given together",
        ));
    }
    if let Some(fps) = request.fps {
        if ![24, 25, 30, 60].contains(&fps) {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                format!("Unknown frame rate {fps}"),
            ));
        }
    }
    if let (Some(x), Some(y)) = (request.reframe_x, request.reframe_y) {
        if !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                "The reframe runs from 0 to 1 on each axis",
            ));
        }
    } else if request.reframe_x.is_some() || request.reframe_y.is_some() {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "Reframe x and y are given together",
        ));
    }
    let crf = match request.quality.as_deref() {
        None | Some("high") => 18,
        Some("web") => 23,
        Some(other) => {
            return Err(Problem::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                format!("Unknown export quality \"{other}\""),
            ))
        }
    };

    let capabilities = state.clip_capabilities();
    if !capabilities.available {
        return Err(Problem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FFMPEG_UNAVAILABLE",
            capabilities
                .reason
                .unwrap_or_else(|| crate::clip::locate::UNAVAILABLE_REASON.to_string()),
        ));
    }
    let opened = session.0.current().await?.ok_or_else(project_not_open)?;
    let timeline = opened
        .moka
        .timelines
        .as_ref()
        .and_then(|timelines| timelines.iter().find(|timeline| timeline.id == timeline_id))
        .cloned()
        .ok_or_else(|| {
            Problem::new(
                StatusCode::NOT_FOUND,
                "TIMELINE_NOT_FOUND",
                "Timeline not found",
            )
        })?;

    let sources = crate::clip::sources_for(&opened.root, &opened.moka, &timeline);
    let plan = build_plan_with(
        &sources,
        &timeline,
        &opened.moka,
        &capabilities,
        &crate::clip::plan::PlanOptions {
            loudness_lufs: loudness,
            subtitles,
            width: request.width,
            height: request.height,
            fps: request.fps,
            reframe_x: request.reframe_x,
            reframe_y: request.reframe_y,
        },
    )?;
    if audio_only && !plan.audio {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "This timeline has no sound to export",
        ));
    }
    let reservation = state.exports.begin(&timeline_id)?;
    let Some(program) = capabilities.path.clone() else {
        // An available capability always names its program; this keeps the
        // refusal where a missing one is refused rather than unwrapping.
        return Err(Problem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FFMPEG_UNAVAILABLE",
            crate::clip::locate::UNAVAILABLE_REASON,
        ));
    };
    let run = ExportRun {
        id: reservation.task.id.clone(),
        timeline_id: timeline_id.clone(),
        plan,
        program,
        encoder: capabilities
            .video_encoder
            .unwrap_or_else(|| "libx264".to_string()),
        crf,
        audio_only,
        temp_root: opened.root.join("tmp"),
        destination,
        timeout: state.config.clip.timeout(),
    };
    let registry = Arc::clone(&state.exports);
    tokio::spawn(async move {
        drive(registry, run, reservation.cancel).await;
    });
    Ok((StatusCode::ACCEPTED, Json(reservation.task)))
}

/// The path a render is asked to land at, as the server will write it.
///
/// A destination is the one thing a render request says about the machine's own
/// disk, and a save dialog is the only thing that produces one: the folder it
/// names has to be there, because a save never invents a folder, and the target
/// itself must not be a directory, because a file has to be able to land.
fn render_destination(asked: &str) -> Result<PathBuf, Problem> {
    let refused = |message: String| {
        Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            message,
        ))
    };
    let asked = asked.trim();
    if asked.is_empty() {
        return refused("A destination is required".to_string());
    }
    let destination = PathBuf::from(asked);
    if destination.is_relative() {
        return refused(format!("{} is not an absolute path", destination.display()));
    }
    if std::fs::metadata(&destination).is_ok_and(|meta| meta.is_dir()) {
        return refused(format!("{} is a directory", destination.display()));
    }
    let folder = destination.parent().filter(|folder| folder.is_dir());
    if folder.is_none() {
        return refused(format!(
            "The destination's folder does not exist: {}",
            destination.display()
        ));
    }
    Ok(destination)
}

/// What has become of a render.
pub async fn get_clip_export(
    State(state): State<ApiState>,
    Path(id): Path<String>,
) -> Result<Json<ExportTask>, Problem> {
    Ok(Json(state.exports.snapshot(&id)?))
}

/// Stops a render. A handle whose render already ended is answered with how
/// it ended, since a stop request and a finish can cross in flight.
pub async fn cancel_clip_export(
    State(state): State<ApiState>,
    Path(id): Path<String>,
) -> Result<Json<ExportTask>, Problem> {
    Ok(Json(state.exports.cancel(&id)?))
}

#[derive(serde::Deserialize)]
pub struct AgentToolsQuery {
    surface: Option<String>,
    pack: Option<String>,
    detail: Option<String>,
}

/// The tool catalog, filtered for the caller's surface.
///
/// An external caller sees the tools it may run; the interface asks with no
/// surface and gets the whole contract, including the app tools it executes
/// itself.
pub async fn agent_tools(
    axum::extract::Query(query): axum::extract::Query<AgentToolsQuery>,
) -> Result<Json<serde_json::Value>, Problem> {
    use crate::agent::catalog::{catalog, ToolSurface};
    let catalog = catalog();
    let surface = match query.surface.as_deref() {
        None | Some("") | Some("all") => None,
        Some("external") => Some(ToolSurface::External),
        Some("app") => Some(ToolSurface::App),
        Some(other) => {
            return Err(Problem::new(
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "VALIDATION_FAILED",
                format!("unknown surface '{other}'"),
            ))
        }
    };
    let summary = query.detail.as_deref() == Some("summary");
    let mut tools = Vec::new();
    for tool in &catalog.tools {
        if let Some(surface) = surface {
            if !tool.accepts_surface(surface) {
                continue;
            }
        }
        if let Some(pack) = &query.pack {
            if &tool.pack != pack {
                continue;
            }
        }
        if summary {
            tools.push(serde_json::json!({
                "name": tool.name,
                "version": tool.version,
                "kind": tool.kind,
                "pack": tool.pack,
                "surface": tool.surface,
                "title": tool.title,
                "description": tool.description,
                "risk": tool.risk,
                "kindLabel": tool.kind.as_str(),
                "surfaceLabel": tool.surface.as_str(),
                "riskLabel": tool.risk.as_str(),
                "mutates": tool.mutates,
            }));
        } else {
            tools.push(serde_json::to_value(tool).unwrap_or_default());
        }
    }
    Ok(Json(serde_json::json!({
        "catalogVersion": crate::agent::catalog::CATALOG_VERSION,
        "catalogHash": catalog.hash(),
        "packs": catalog.packs(),
        "tools": tools,
    })))
}

/// What the catalog is and which surfaces it serves, in one small answer.
pub async fn agent_capabilities() -> Json<serde_json::Value> {
    use crate::agent::catalog::{catalog, packs, CATALOG_VERSION};
    let catalog = catalog();
    Json(serde_json::json!({
        "catalogVersion": CATALOG_VERSION,
        "catalogHash": catalog.hash(),
        "packs": packs(),
        "surfaces": ["both", "app", "external"],
        "toolCount": catalog.tools.len(),
    }))
}

// ---------------------------------------------------------------------------
// Agent sessions. Conversations live beside the document: these routes never
// touch `canvas.moka` and never move its revision.
// ---------------------------------------------------------------------------

use crate::agent::sessions::{AgentMessage, SessionError};

fn session_problem(error: SessionError) -> Problem {
    Problem::new(
        StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        error.code,
        error.message,
    )
}

async fn session_root(session: &ProjectSession) -> Result<PathBuf, Problem> {
    session.0.project_root().await.map_err(Problem::from)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListQuery {
    q: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCreateBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    scope: Option<serde_json::Value>,
}

pub async fn agent_session_list(
    State(state): State<ApiState>,
    session: ProjectSession,
    Query(query): Query<SessionListQuery>,
) -> Result<Json<crate::agent::sessions::SessionList>, Problem> {
    let root = session_root(&session).await?;
    state
        .agent_sessions
        .list(
            &root,
            query.q.as_deref(),
            query.limit.unwrap_or(20),
            query.cursor.as_deref(),
        )
        .await
        .map(Json)
        .map_err(session_problem)
}

pub async fn agent_session_create(
    State(state): State<ApiState>,
    session: ProjectSession,
    Json(body): Json<SessionCreateBody>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session_root(&session).await?;
    let created = state
        .agent_sessions
        .create(&root, body.title, body.model, body.scope)
        .await
        .map_err(session_problem)?;
    Ok(Json(serde_json::json!({ "session": created })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGetQuery {
    limit: Option<usize>,
    before: Option<String>,
}

pub async fn agent_session_get(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    Query(query): Query<SessionGetQuery>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session_root(&session).await?;
    let found = state
        .agent_sessions
        .get(
            &root,
            &id,
            query.limit.unwrap_or(100),
            query.before.as_deref(),
        )
        .await
        .map_err(session_problem)?;
    Ok(Json(serde_json::json!({ "session": found })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPatchBody {
    #[serde(default)]
    title: Option<String>,
    /// An empty string clears the model override; absence leaves it alone.
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    scope: Option<serde_json::Value>,
}

pub async fn agent_session_patch(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    Json(body): Json<SessionPatchBody>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session_root(&session).await?;
    let model = body.model.map(|model| {
        let model = model.trim().to_string();
        (!model.is_empty()).then_some(model)
    });
    let patched = state
        .agent_sessions
        .patch(&root, &id, body.title, model, body.scope)
        .await
        .map_err(session_problem)?;
    Ok(Json(serde_json::json!({ "session": patched })))
}

pub async fn agent_session_delete(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<StatusCode, Problem> {
    let root = session_root(&session).await?;
    state
        .agent_sessions
        .delete(&root, &id)
        .await
        .map_err(session_problem)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDeleteManyBody {
    ids: Vec<String>,
}

pub async fn agent_session_delete_many(
    State(state): State<ApiState>,
    session: ProjectSession,
    Json(body): Json<SessionDeleteManyBody>,
) -> Result<Json<serde_json::Value>, Problem> {
    if !crate::agent::sessions::valid_ids(&body.ids) {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            "ids must be unique and contain no path characters",
        ));
    }
    let root = session_root(&session).await?;
    let (deleted, warnings) = state
        .agent_sessions
        .delete_many(&root, &body.ids)
        .await
        .map_err(session_problem)?;
    Ok(Json(
        serde_json::json!({ "deleted": deleted, "warnings": warnings }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMessageBody {
    #[serde(default)]
    id: Option<String>,
    role: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    turn_id: Option<String>,
    #[serde(default)]
    step_index: Option<u32>,
    #[serde(default)]
    tool_calls: Vec<serde_json::Value>,
    #[serde(default)]
    references: Vec<serde_json::Value>,
    #[serde(default)]
    scope: Option<serde_json::Value>,
    #[serde(default)]
    failure: Option<serde_json::Value>,
}

impl SessionMessageBody {
    fn into_message(self) -> AgentMessage {
        AgentMessage {
            id: self
                .id
                .filter(|id| !id.trim().is_empty())
                .unwrap_or_else(crate::domain::new_id),
            role: self.role,
            text: self.text,
            created_at: self.created_at.unwrap_or_else(crate::domain::now_iso),
            turn_id: self.turn_id,
            step_index: self.step_index,
            tool_calls: self.tool_calls,
            references: self.references,
            scope: self.scope,
            failure: self.failure,
        }
    }
}

pub async fn agent_session_append(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
    Json(body): Json<SessionMessageBody>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session_root(&session).await?;
    let (summary, trimmed) = state
        .agent_sessions
        .append(&root, &id, body.into_message())
        .await
        .map_err(session_problem)?;
    Ok(Json(
        serde_json::json!({ "session": summary, "trimmed": trimmed }),
    ))
}

pub async fn agent_session_update_message(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path((id, message_id)): Path<(String, String)>,
    Json(body): Json<SessionMessageBody>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session_root(&session).await?;
    let (summary, trimmed) = state
        .agent_sessions
        .update_message(&root, &id, &message_id, body.into_message())
        .await
        .map_err(session_problem)?;
    Ok(Json(
        serde_json::json!({ "session": summary, "trimmed": trimmed }),
    ))
}

// ---------------------------------------------------------------------------
// Tool execution. The runner enforces the contract: a command is planned,
// CAS-submitted, and recorded with its inverse; an effect runs once and gets
// an audit instead.
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallBody {
    #[serde(default = "empty_object")]
    input: serde_json::Value,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    acknowledge_risk: bool,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    actor: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    turn_id: Option<String>,
}

fn empty_object() -> serde_json::Value {
    serde_json::json!({})
}

pub async fn agent_tool_call(
    State(state): State<ApiState>,
    session: super::MaybeProjectSession,
    Path(name): Path<String>,
    Json(body): Json<ToolCallBody>,
) -> Result<Json<crate::agent::runner::ToolResponse>, Problem> {
    let actor = body.actor.unwrap_or_else(|| "http".into());
    if !matches!(actor.as_str(), "ui" | "app" | "cli" | "mcp" | "http") {
        return Err(Problem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION_FAILED",
            format!("unknown actor '{actor}'"),
        ));
    }
    let request = crate::agent::runner::ToolRequest {
        input: body.input,
        dry_run: body.dry_run,
        acknowledge_risk: body.acknowledge_risk,
        idempotency_key: body.idempotency_key,
        request_id: body.request_id,
        actor,
        session_id: body.session_id,
        turn_id: body.turn_id,
    };
    let response = crate::agent::runner::invoke(&state, session.0.as_ref(), &name, request)
        .await
        .map_err(Problem::from)?;
    Ok(Json(response))
}

#[derive(Debug, Deserialize)]
pub struct AgentChangesQuery {
    limit: Option<usize>,
}

pub async fn agent_changes(
    session: ProjectSession,
    Query(query): Query<AgentChangesQuery>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session.0.project_root().await.map_err(Problem::from)?;
    Ok(Json(serde_json::json!({
        "changes": crate::agent::journal::list_changes(&root, query.limit.unwrap_or(50)),
    })))
}

pub async fn agent_change_undo(
    State(state): State<ApiState>,
    session: ProjectSession,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Problem> {
    crate::agent::runner::undo_change(&state, &session, &id)
        .await
        .map(Json)
        .map_err(Problem::from)
}

pub async fn agent_audit(
    session: ProjectSession,
    Query(query): Query<AgentChangesQuery>,
) -> Result<Json<serde_json::Value>, Problem> {
    let root = session.0.project_root().await.map_err(Problem::from)?;
    Ok(Json(serde_json::json!({
        "audit": crate::agent::journal::list_audit(&root, query.limit.unwrap_or(50)),
    })))
}
