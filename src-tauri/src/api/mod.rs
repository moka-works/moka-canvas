use crate::clip::jobs::ExportRegistry;
use crate::clip::locate::{CapabilityProbe, ClipCapabilities};
use crate::config::{AppConfig, RuntimeMode};
use crate::generate::{Gateway, ModelRepo};
use crate::metadata::{self, MetadataStore};
use crate::project::store::{FsProjectStore, ProjectRegistry};
use crate::story::StoryJobManager;
use crate::workflow::executor::DeterministicExecutor;
use crate::workflow::provider::ProviderExecutor;
use crate::workflow::runner::RunManager;
use crate::workflow::WorkflowExecutor;
use axum::extract::{FromRequestParts, Query};
use axum::http::request::Parts;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub mod auth;
pub mod dto;
pub mod filesystem;
pub mod problem;
pub mod routes;

#[derive(Clone)]
pub struct ApiState {
    pub mode: RuntimeMode,
    pub config: Arc<AppConfig>,
    /// Who this deployment asks for, when it asks at all. Absent on a desktop
    /// window and on a web deployment whose configuration names no account.
    pub auth: Option<Arc<auth::Auth>>,
    /// Every project this process holds open. A request that names one is
    /// answered about that project; a request that names none is answered
    /// about the last one opened, which is what a lone window always meant.
    pub store: Arc<ProjectRegistry>,
    pub metadata: Arc<dyn MetadataStore>,
    pub models: Arc<ModelRepo>,
    pub gateway: Arc<Gateway>,
    pub runs: Arc<RunManager>,
    /// The story room's batches, which drive generations of their own rather
    /// than steps of a graph.
    pub story_jobs: Arc<StoryJobManager>,
    /// Where the timeline exporter finds ffmpeg, and what it can do. Resolved
    /// once per process; a machine without one is not a failure to start.
    clip_probe: Arc<CapabilityProbe>,
    /// The first and last pictures of a film, taken with that same renderer.
    /// Held here so every preview can ask for one and every generated film can
    /// have its ends kept without asking the cutting room.
    frames: Arc<crate::assets::frames::Frames>,
    /// The one render this process may be running, and the handles it is
    /// polled with.
    pub exports: Arc<ExportRegistry>,
    /// Project-local conversations, written beside the document.
    pub agent_sessions: Arc<crate::agent::sessions::AgentSessionStore>,
    /// Answers from tasks that are not otherwise readable after they settle,
    /// such as a recognition result an agent later writes onto a timeline.
    pub agent_tasks: Arc<tokio::sync::Mutex<std::collections::HashMap<String, serde_json::Value>>>,
    /// A room an outside caller asked the window to stand on, taken by the
    /// window that reads it.
    pub focus: Arc<tokio::sync::Mutex<Option<serde_json::Value>>>,
    /// Root directory of the models tree: one directory per converter, each
    /// carrying its own `model.json`.
    converter_root: PathBuf,
    /// Root directory of the node definitions: one directory per extension,
    /// each carrying its own `node.json` and scripts.
    nodes_root: PathBuf,
}

impl ApiState {
    /// Opens the metadata directory before anything can serve a request.
    ///
    /// `root` is the location startup validation already resolved and checked
    /// for isolation, so the store never resolves it a second time.
    ///
    /// Fails when the directory is locked by another process, was written by a
    /// newer format version, or holds credentials with no master key available
    /// to open them.
    pub fn new(config: AppConfig, mode: RuntimeMode, root: &Path) -> anyhow::Result<Self> {
        let metadata = metadata::open(root, &config.metadata, mode)?;
        let converter_root = root
            .parent()
            .map(|p| p.join("models"))
            .unwrap_or_else(|| PathBuf::from("models"));
        let nodes_root = root
            .parent()
            .map(|p| p.join("nodes"))
            .unwrap_or_else(|| PathBuf::from("nodes"));
        // Rebuilt here rather than in `with_metadata` alone because the gate's
        // sessions are kept in the metadata directory, and this is where that
        // directory is known.
        let mut state = Self::with_metadata(config, mode, metadata, converter_root, nodes_root);
        state.auth = auth::Auth::open(&state.config.server.auth, mode, Some(root));
        Ok(state)
    }

    pub fn with_metadata(
        config: AppConfig,
        mode: RuntimeMode,
        metadata: Arc<dyn MetadataStore>,
        converter_root: PathBuf,
        nodes_root: PathBuf,
    ) -> Self {
        let config = Arc::new(config);
        let store = Arc::new(ProjectRegistry::new(Arc::clone(&config)));
        let models = Arc::new(ModelRepo::new(Arc::clone(&metadata)));
        // The same renderer the cutting room exports with, asked for one cut
        // instead: a recognition request names a window of a recording, and a
        // window is made with the program this deployment already has.
        let clip_probe = Arc::new(CapabilityProbe::new(&config.clip));
        let frames = Arc::new(crate::assets::frames::Frames::new(
            clip_probe.program().map(Path::to_path_buf),
        ));
        let gateway = Arc::new(Gateway::new(
            Arc::clone(&models),
            config.generate.clone(),
            Some(Arc::new(crate::clip::audio::Windows::new(Arc::clone(
                &clip_probe,
            )))),
            Some(Arc::clone(&frames)),
        ));
        let provider = Arc::new(ProviderExecutor::new(Arc::clone(&gateway)));
        let extensions = Arc::new(crate::extension::ExtensionExecutor::new(
            nodes_root.clone(),
            Arc::clone(&gateway),
            Arc::clone(&models),
        ));
        let executors: Vec<Arc<dyn WorkflowExecutor>> = vec![
            Arc::new(DeterministicExecutor::new()),
            Arc::clone(&provider) as Arc<dyn WorkflowExecutor>,
            extensions,
        ];
        let runs = RunManager::new(
            executors,
            config.active_executors(),
            config.generate.concurrent_runs(),
            Some(Arc::clone(&frames)),
        );
        let story_jobs =
            StoryJobManager::new(provider, config.story.clone(), Some(Arc::clone(&frames)));
        // In memory alone until `new` gives it the metadata directory; a test
        // that builds a state directly still gets the same gate.
        let auth = auth::Auth::open(&config.server.auth, mode, None);
        Self {
            mode,
            store,
            metadata,
            models,
            gateway,
            config,
            auth,
            runs,
            story_jobs,
            clip_probe,
            frames,
            exports: Arc::new(ExportRegistry::new()),
            agent_sessions: Arc::new(crate::agent::sessions::AgentSessionStore::new()),
            agent_tasks: Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new())),
            focus: Arc::new(tokio::sync::Mutex::new(None)),
            converter_root,
            nodes_root,
        }
    }

    /// What the machine's renderer can do, probed once and remembered.
    pub fn clip_capabilities(&self) -> ClipCapabilities {
        self.clip_probe.capabilities()
    }

    /// The renderer this process would run, where one was found.
    ///
    /// The path alone, without asking what the program can do: taking the
    /// sound out of a film uses one stream copy, and a program that turns out
    /// not to be able runs nothing and the file is answered as it is.
    pub fn clip_program(&self) -> Option<std::path::PathBuf> {
        self.clip_probe.program().map(|path| path.to_path_buf())
    }

    /// The first and last pictures of a film, taken with that same renderer.
    pub fn frames(&self) -> &Arc<crate::assets::frames::Frames> {
        &self.frames
    }

    /// The models directory: where converter scripts live. Used during
    /// startup to deploy built-in converters and by the API to list the
    /// available protocols.
    pub fn converter_root(&self) -> &Path {
        &self.converter_root
    }

    /// The nodes directory: where extension definitions live. Read afresh on
    /// every request so a definition dropped in shows up without a restart.
    pub fn nodes_root(&self) -> &Path {
        &self.nodes_root
    }
}

/// The header a client names its project in.
const PROJECT_HEADER: &str = "x-moka-project";

/// The query parameter for the clients that cannot send one.
///
/// A browser fetches a picture or a recording through an `<img>` or a
/// `<video>` tag, and those carry no header of their own; the address is the
/// only place left to say which project is meant.
#[derive(serde::Deserialize)]
struct ProjectQuery {
    project: Option<String>,
}

/// Which project a request named, if it named one.
///
/// The header first and the query second, so a client that can set headers
/// speaks with one voice even when a media address beside it still carries the
/// parameter.
fn named_project(parts: &Parts) -> Option<String> {
    let named = |value: &str| {
        let value = value.trim();
        (!value.is_empty()).then(|| value.to_string())
    };
    let from_header = parts
        .headers
        .get(PROJECT_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(named);
    from_header.or_else(|| {
        Query::<ProjectQuery>::try_from_uri(&parts.uri)
            .ok()
            .and_then(|query| query.0.project)
            .as_deref()
            .and_then(named)
    })
}

/// The open project a handler is about, resolved before it runs.
///
/// Every route that reads or writes a project takes this: the project the
/// request names, or the one most recently opened when it names none. A
/// handler holds it for the whole call, so nothing it does can land in a
/// project another request opened in between.
pub struct ProjectSession(pub Arc<FsProjectStore>);

/// A request that may be about a project but does not need one.
///
/// Only the project lifecycle tools fit here: creating, opening, or importing
/// a project has to work before any project is open. Everything else asks for
/// [`ProjectSession`] and is refused with `PROJECT_NOT_OPEN`.
pub struct MaybeProjectSession(pub Option<ProjectSession>);

impl FromRequestParts<ApiState> for MaybeProjectSession {
    type Rejection = problem::Problem;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &ApiState,
    ) -> Result<Self, Self::Rejection> {
        let named = named_project(parts);
        match state.store.resolve(named.as_deref()) {
            Ok(store) => Ok(Self(Some(ProjectSession(store)))),
            Err(error) if error.code() == "PROJECT_NOT_OPEN" => Ok(Self(None)),
            Err(error) => Err(problem::Problem::from(error)),
        }
    }
}

impl FromRequestParts<ApiState> for ProjectSession {
    type Rejection = problem::Problem;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &ApiState,
    ) -> Result<Self, Self::Rejection> {
        let named = named_project(parts);
        state
            .store
            .resolve(named.as_deref())
            .map(ProjectSession)
            .map_err(problem::Problem::from)
    }
}

pub fn router() -> axum::Router<ApiState> {
    use axum::routing::{delete, get, post, put};
    axum::Router::new()
        .route("/api/v1/config", get(routes::public_config))
        .route("/api/v1/recent-projects", get(routes::list_recent))
        .route(
            "/api/v1/recent-projects/{id}",
            delete(routes::remove_recent),
        )
        .route("/api/v1/projects", post(routes::create_project))
        .route("/api/v1/projects/open", post(routes::open_project))
        .route("/api/v1/projects/import", post(routes::import_project))
        .route("/api/v1/projects/current", get(routes::current_project))
        // The file check lands behind a room: a client that entered before the
        // read finished asks here rather than reading the document again.
        .route(
            "/api/v1/projects/current/self-check",
            get(routes::current_self_check),
        )
        .route(
            "/api/v1/projects/current/commands",
            post(routes::apply_commands),
        )
        .route(
            "/api/v1/projects/current/assets",
            post(routes::upload_asset),
        )
        // A blocking reference recorded in the desk is WebM; a video model
        // that takes MP4 is given one by the machine's own renderer.
        .route(
            "/api/v1/projects/current/assets/transcode",
            post(routes::transcode_asset),
        )
        // A node's own work goes on the shelf through a route of its own: the
        // words are read out of the document here rather than sent up again.
        .route(
            "/api/v1/projects/current/assets/from-node",
            post(routes::file_node_asset),
        )
        // The sweep a reader asks for in the files room: one write for every
        // file the confirmed view showed as unused.
        .route(
            "/api/v1/projects/current/assets/clear-unused",
            post(routes::clear_unused_assets),
        )
        // What a reader says about an asset is written onto the entry itself, so
        // it is the entry's own address that takes the patch; the bytes have a
        // separate one.
        .route(
            "/api/v1/projects/current/assets/{id}",
            get(routes::stream_asset)
                .patch(routes::patch_asset_shelf)
                .delete(routes::delete_asset),
        )
        .route(
            "/api/v1/projects/current/assets/{id}/content",
            put(routes::replace_asset),
        )
        // The file's sound alone, for the room's voices: a whole picture file
        // streamed for its sound is what this exists to keep them out of.
        .route(
            "/api/v1/projects/current/assets/{id}/audio",
            get(routes::stream_asset_audio),
        )
        // One end of a film as a picture, for the previews that lead with the
        // first frame and the bridges filmed between two clips' ends.
        .route(
            "/api/v1/projects/current/assets/{id}/frame",
            get(routes::stream_asset_frame),
        )
        // A picture cut out of a film at a place a reader chose, filed on the
        // shelf as an image of the project rather than served and forgotten.
        .route(
            "/api/v1/projects/current/assets/{id}/capture",
            post(routes::capture_asset_frame),
        )
        // A low-bitrate copy for the preview, made on request; the file
        // itself answers where no proxy has been made.
        .route(
            "/api/v1/projects/current/assets/{id}/proxy",
            get(routes::stream_asset_proxy).post(routes::make_asset_proxy),
        )
        .route(
            "/api/v1/projects/current/assets/{id}/reveal",
            post(routes::reveal_asset),
        )
        // Beside the assets rather than under the generation routes: nothing is
        // asked of anybody, so a reader whose picture could not be worked on has
        // no channel to go and configure and no bill to look at.
        .route(
            "/api/v1/projects/current/tools",
            post(routes::apply_picture_tool),
        )
        .route(
            "/api/v1/projects/current/export",
            post(routes::export_package),
        )
        .route(
            "/api/v1/projects/current/runs",
            get(routes::list_runs).post(routes::start_run),
        )
        .route("/api/v1/projects/current/runs/{id}", get(routes::get_run))
        .route(
            "/api/v1/projects/current/runs/{id}/cancel",
            post(routes::cancel_run),
        )
        .route(
            "/api/v1/projects/current/runs/{id}/retry",
            post(routes::retry_run),
        )
        // The story room's batches, beside the runs: both ask a provider for
        // work, and neither is the other's business.
        .route(
            "/api/v1/projects/current/story/jobs",
            get(routes::list_story_jobs).post(routes::start_story_job),
        )
        .route(
            "/api/v1/projects/current/story/jobs/{id}",
            get(routes::get_story_job),
        )
        .route(
            "/api/v1/projects/current/story/jobs/{id}/cancel",
            post(routes::cancel_story_job),
        )
        // A batch's answer is written into the story by the room, so the room
        // is what says it has been: every room opened later leaves an answer
        // that says so alone.
        .route(
            "/api/v1/projects/current/story/jobs/{id}/read",
            post(routes::read_story_job),
        )
        // Beside the run routes rather than under /generate: it answers from the
        // open document, so it belongs where the rest of the document is read.
        .route(
            "/api/v1/projects/current/generate/preview",
            post(routes::preview_generation),
        )
        // What each executable node would send right now, as an identity a
        // result can be compared with. Reads the same document and the same
        // model configuration a run would, and starts nothing.
        .route(
            "/api/v1/projects/current/generate/digest",
            post(routes::canvas_run_digest),
        )
        // What a batch would do, computed from the same document and the same
        // model configuration. A plan is a reading; only a confirmed plan is
        // executed, and executing one goes through the ordinary run routes.
        .route(
            "/api/v1/projects/current/canvas/batch/plan",
            post(routes::canvas_batch_plan),
        )
        // A picture tool run on a card's own result: the same arithmetic as the
        // tools route, filed on the card as a candidate rather than left in the
        // library. Beside the batch plan because both are canvas work, and
        // beside the run routes because nothing is started and nothing is asked
        // of anybody.
        .route(
            "/api/v1/projects/current/canvas/local_result",
            post(routes::canvas_local_result),
        )
        // A stretch of a card's film repainted and the whole new film filed on
        // that card as a candidate. Beside the local result because it files
        // the same way, and above the run routes because a preflight starts
        // nothing and a confirmed repaint asks for one film rather than
        // running a graph.
        .route(
            "/api/v1/projects/current/canvas/segment_repaint",
            post(routes::canvas_segment_repaint),
        )
        .merge(model_router())
        .merge(settings_router())
        .merge(ui_router())
        .merge(generate_router())
        .merge(clip_router())
        .merge(filesystem_router())
        .route(
            "/api/v1/converter/protocols",
            get(routes::converter_protocols),
        )
        .route("/api/v1/extensions/nodes", get(routes::extension_nodes))
        .route("/api/v1/agent/tools", get(routes::agent_tools))
        .route(
            "/api/v1/agent/capabilities",
            get(routes::agent_capabilities),
        )
        .route("/api/v1/agent/chat", post(crate::agent::chat::chat))
        .route(
            "/api/v1/agent/context",
            get(crate::agent::chat::get_context),
        )
        .route(
            "/api/v1/agent/sessions",
            get(routes::agent_session_list).post(routes::agent_session_create),
        )
        .route(
            "/api/v1/agent/sessions/delete",
            post(routes::agent_session_delete_many),
        )
        .route(
            "/api/v1/agent/sessions/{id}",
            get(routes::agent_session_get)
                .patch(routes::agent_session_patch)
                .delete(routes::agent_session_delete),
        )
        .route(
            "/api/v1/agent/sessions/{id}/messages",
            post(routes::agent_session_append),
        )
        .route(
            "/api/v1/agent/sessions/{id}/messages/{messageId}",
            put(routes::agent_session_update_message),
        )
        .route("/api/v1/agent/tools/{name}", post(routes::agent_tool_call))
        .route("/api/v1/agent/changes", get(routes::agent_changes))
        .route(
            "/api/v1/agent/changes/{id}/undo",
            post(routes::agent_change_undo),
        )
        .route("/api/v1/agent/audit", get(routes::agent_audit))
        .merge(auth::router())
}

/// A generation request carries a prompt and references to assets already in
/// the project, never the assets themselves, so it gets the same tight ceiling
/// as a model write rather than the one an upload needs.
fn generate_router() -> axum::Router<ApiState> {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::{get, post};

    const MAX_GENERATE_BODY_BYTES: usize = 1024 * 1024;

    axum::Router::new()
        .route("/api/v1/generate/text", post(routes::generate_text))
        .route("/api/v1/generate/image", post(routes::generate_image))
        .route("/api/v1/generate/speech", post(routes::generate_speech))
        .route("/api/v1/generate/music", post(routes::generate_music))
        .route("/api/v1/generate/video", post(routes::generate_video))
        .route("/api/v1/generate/asr", post(routes::generate_asr))
        .route(
            "/api/v1/generate/tasks/{id}",
            get(routes::poll_generation_task),
        )
        .route("/api/v1/generate/stream", get(routes::stream_run_events))
        .route_layer(DefaultBodyLimit::max(MAX_GENERATE_BODY_BYTES))
}

/// Rendering a timeline to a video file.
///
/// Its own family of routes rather than one under the project: an export has a
/// handle of its own, is polled by it, and is cancelled by it, which is the
/// same shape the generation tasks answer with. The body is a timeline id and
/// nothing else — how to reach a renderer is never something a request says.
fn clip_router() -> axum::Router<ApiState> {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::{get, post};

    const MAX_CLIP_BODY_BYTES: usize = 64 * 1024;

    axum::Router::new()
        .route("/api/v1/clip/capabilities", get(routes::clip_capabilities))
        .route("/api/v1/clip/exports", get(routes::list_clip_exports))
        .route("/api/v1/clip/export", post(routes::start_clip_export))
        .route("/api/v1/clip/levels", post(routes::clip_levels))
        .route("/api/v1/clip/silence", post(routes::clip_silence))
        .route(
            "/api/v1/clip/export/{id}",
            get(routes::get_clip_export).delete(routes::cancel_clip_export),
        )
        .route_layer(DefaultBodyLimit::max(MAX_CLIP_BODY_BYTES))
}

/// Model configuration carries a credential in the request body, and a model
/// document is small by nature, so these routes get a far tighter ceiling than
/// asset uploads. The limit is applied last for a request, so it replaces the
/// one the server router sets rather than adding to it.
fn model_router() -> axum::Router<ApiState> {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::{delete, get, patch, post, put};

    const MAX_PROVIDER_BODY_BYTES: usize = 1024 * 1024;

    axum::Router::new()
        .route(
            "/api/v1/models",
            get(routes::list_models).put(routes::upsert_model),
        )
        .route("/api/v1/models/{id}", delete(routes::delete_model))
        .route("/api/v1/models/order", put(routes::reorder_models))
        .route("/api/v1/models/{id}/key", post(routes::set_model_key))
        .route("/api/v1/models/defaults", patch(routes::patch_defaults))
        .route(
            "/api/v1/models/preferences",
            patch(routes::patch_preferences),
        )
        .route(
            "/api/v1/system/secret-storage",
            put(routes::set_secret_storage),
        )
        .route_layer(DefaultBodyLimit::max(MAX_PROVIDER_BODY_BYTES))
}

/// Configuration transfer: the whole model document out, and back in.
///
/// A browser sends the file's text as a JSON string, so the escaped body can
/// be larger than the file itself; the file ceiling is enforced independently
/// by the handler. The separate router keeps that larger ceiling away from the
/// ordinary model writes beside it.
fn settings_router() -> axum::Router<ApiState> {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::post;

    const MAX_TRANSFER_BODY_BYTES: usize = 16 * 1024 * 1024;

    axum::Router::new()
        .route("/api/v1/models/export", post(routes::export_settings))
        .route(
            "/api/v1/models/import/preview",
            post(routes::preview_settings_import),
        )
        .route("/api/v1/models/import", post(routes::import_settings))
        .route_layer(DefaultBodyLimit::max(MAX_TRANSFER_BODY_BYTES))
}

/// Interface choices: language, palette, panel geometry, and the places the
/// last visit left. A document of names and numbers, so the ceiling is small.
fn ui_router() -> axum::Router<ApiState> {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::get;

    const MAX_UI_BODY_BYTES: usize = 256 * 1024;

    axum::Router::new()
        .route(
            "/api/v1/ui-prefs",
            get(routes::get_ui_preferences)
                .patch(routes::patch_ui_preferences)
                .delete(routes::reset_ui_preferences),
        )
        .route("/api/v1/ui/focus", get(routes::take_ui_focus))
        .route_layer(DefaultBodyLimit::max(MAX_UI_BODY_BYTES))
}

/// Where a file dialog's questions are answered.
///
/// Beside the project routes rather than under them: a listing answers where a
/// project could be, and does so before one exists. The listing itself is
/// served only to the web runtime, which has no dialog of its own — the
/// desktop asks the operating system instead, and a listing nobody there needs
/// is a way of reading this machine's directories that would otherwise not
/// exist. A write and a reveal are the other halves of the same question in
/// both runtimes, and so is opening the app's own data folder;
/// `api::filesystem` keeps the rules for all of them.
///
/// The body ceiling is a picture's or a subtitle's worth — a listing, a reveal
/// and opening the data folder carry no body at all — and it replaces the
/// server router's upload ceiling for these routes rather than adding to it.
fn filesystem_router() -> axum::Router<ApiState> {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::{get, post, put};

    const MAX_WRITE_BODY_BYTES: usize = 256 * 1024 * 1024;

    axum::Router::new()
        .route("/api/v1/filesystem", get(routes::browse_filesystem))
        .route("/api/v1/filesystem/file", put(routes::write_file))
        .route("/api/v1/filesystem/reveal", post(routes::reveal_path))
        .route(
            "/api/v1/filesystem/data-directory",
            post(routes::open_data_directory),
        )
        .route_layer(DefaultBodyLimit::max(MAX_WRITE_BODY_BYTES))
}
