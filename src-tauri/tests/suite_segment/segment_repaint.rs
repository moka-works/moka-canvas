//! A stretch of a card's film repainted, over the route a client calls.
//!
//! What is under test is the whole ask rather than any one piece of it: what a
//! preflight answers for each path and each refusal, that the film that comes
//! back really is the original head, the repainted stretch and the original
//! tail with the film's own sound under it, that a stretch which came back the
//! wrong length is refused rather than quietly sped up, and that a repaint
//! files a candidate on the card and touches neither the card's own result nor
//! the story.
//!
//! The films are real and so is the renderer: they are made with ffmpeg here
//! and read back by decoding them. The model is a stand-in — a converter of
//! this file's own and a provider that answers with a film this file made —
//! because what is being proved is what this machine does with an answer, not
//! what a service would have filmed.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body, Bytes};
use axum::http::{header, Request, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine;
use moka_canvas::api::ApiState;
use moka_canvas::config::{parse_test_config, AppConfig, ClipConfig, RuntimeMode};
use moka_canvas::converter::deploy::ensure_deployed;
use moka_canvas::domain::commands::make_node;
use moka_canvas::domain::{
    DocumentCommand, GenerationInputMode, GenerationMode, GenerationSpec, MokaFile, NodeKind,
    NodePatch, ResultSlot, ResultSlotStatus, WorkflowNode, ASSET_CATEGORIES,
};
use moka_canvas::metadata::crypto::MASTER_KEY_FILE;
use moka_canvas::metadata::{self, Defaults, MetadataStore, ModelDraft, Protocol};
use moka_canvas::project::store::FsProjectStore;
use moka_canvas::project::ProjectStore;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

/// Long enough that masking keeps a recognisable head and tail.
const API_KEY: &str = "sk-test-1234567890abcd";

/// The story fixture's production video card, linked to the first act's video.
const STORY_CANVAS: &str = "00000000-0000-7000-8000-000000000002";
const FILM_CARD: &str = "00000000-0000-7000-8000-0000000000c9";
/// A canvas with no story and no cards, to put one of our own on.
const EMPTY_CANVAS: &str = "00000000-0000-7000-8000-000000000003";
/// The film that card holds, which the fixture registers as five seconds.
const FILM_ASSET: &str = "asset-act-video";
const FILM_PATH: &str = "assets/videos/act-video-00000000.mp4";

const PROMPT: &str = "a lighthouse at dusk";

/// A protocol that edits video and takes the stretch to work on.
const NATIVE_PROTOCOL: &str = "segmentNative";
/// A protocol that edits video and takes no stretch.
const CUT_PROTOCOL: &str = "segmentCut";
/// A protocol that says nothing about editing video at all.
const PLAIN_PROTOCOL: &str = "segmentPlain";

/// The script every stand-in protocol here shares: it hands the ask on, and
/// reads a film out of the answer. No job, so the answer travels with the
/// handle and the first poll finds it.
const SCRIPT: &str = r#"
function build_request(call, req, inputs)
    return {
        method = "POST",
        url = call.url,
        headers = {["Content-Type"] = "application/json"},
        body = json.encode({prompt = req.prompt, params = req.params, inputs = inputs}),
    }
end

function parse_response(status, headers, body)
    local payload = json.decode(body)
    return {items = {{base64 = payload.film, mime = "video/mp4"}}}
end
"#;

/// What one stand-in protocol declares about repainting a stretch of a film.
fn document(display: &str, features: Value) -> Value {
    json!({
        "displayName": display,
        "urlExample": "https://provider.test/v1/videos",
        "script": "segment.lua",
        "features": features,
        "version": 1
    })
}

/// The models tree every test in this binary reads, set up once.
///
/// The program reads one root, so it is a directory that outlives every test
/// here, with the three protocols this file invents placed in it before the
/// built-in converters deploy around them.
async fn models_root() -> &'static Path {
    static ROOT: tokio::sync::OnceCell<&'static Path> = tokio::sync::OnceCell::const_new();
    ROOT.get_or_init(|| async {
        let dir = std::env::temp_dir().join(format!("moka-segment-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.join("models");
        for (id, features) in [
            (
                NATIVE_PROTOCOL,
                json!({"videoEdit": true, "timeRange": true, "durationControl": true}),
            ),
            (CUT_PROTOCOL, json!({"videoEdit": true})),
            (PLAIN_PROTOCOL, json!({"job": true})),
        ] {
            let converter = root.join("video").join(id);
            std::fs::create_dir_all(&converter).expect("the converter directory is created");
            std::fs::write(
                converter.join("model.json"),
                document(id, features).to_string(),
            )
            .expect("the document is written");
            std::fs::write(converter.join("segment.lua"), SCRIPT).expect("the script is written");
        }
        ensure_deployed(&root)
            .await
            .expect("the built-in converters deploy");
        let root: &'static Path = Box::leak(root.into_boxed_path());
        root
    })
    .await
}

/// What the stand-in provider answers with, and what it was asked.
#[derive(Clone, Default)]
struct Provider(Arc<Mutex<ProviderState>>);

#[derive(Default)]
struct ProviderState {
    film: Vec<u8>,
    asked: Vec<Value>,
}

impl Provider {
    fn answer_with(&self, film: Vec<u8>) {
        self.0.lock().expect("not poisoned").film = film;
    }

    fn asked(&self) -> Vec<Value> {
        self.0.lock().expect("not poisoned").asked.clone()
    }

    fn film(&self) -> Vec<u8> {
        self.0.lock().expect("not poisoned").film.clone()
    }

    fn note(&self, payload: Value) {
        self.0.lock().expect("not poisoned").asked.push(payload);
    }
}

struct Harness {
    app: Router,
    store: Arc<FsProjectStore>,
    root: PathBuf,
    provider: Provider,
    /// Keeps the tree the store was opened in alive for the whole test.
    _tmp: TempDir,
}

/// The renderer every film here is made and read with.
fn ffmpeg() -> PathBuf {
    std::env::var_os("MOKA_FFMPEG")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("ffmpeg"))
}

/// Runs one ffmpeg command and insists it worked.
fn render(args: &[&str]) {
    let output = Command::new(ffmpeg())
        .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"])
        .args(args)
        .output()
        .expect("ffmpeg runs");
    assert!(
        output.status.success(),
        "ffmpeg failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// The film the fixture's card holds: a second of red, three of green, a
/// second of blue, with a tone under all of it. The stretch a repaint takes
/// is the green one.
fn original_film(path: &Path) {
    render(&[
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=320x240:r=25:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:s=320x240:r=25:d=3",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=320x240:r=25:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100:duration=5",
        "-filter_complex",
        "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
        "-map",
        "[v]",
        "-map",
        "3:a",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        path.to_str().expect("a path"),
    ]);
}

/// What a model answers with: a stretch of one colour, silent.
fn repainted(path: &Path, colour: &str, seconds: u32) {
    render(&[
        "-f",
        "lavfi",
        "-i",
        &format!("color=c={colour}:s=320x240:r=25:d={seconds}"),
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=mono",
        "-t",
        &seconds.to_string(),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        path.to_str().expect("a path"),
    ]);
}

/// The colour of the picture at one moment, read out of a decoded frame.
fn colour_at(file: &Path, at_ms: i64) -> (u8, u8, u8) {
    let scratch = std::env::temp_dir().join(format!(
        "moka-segment-frame-{}.png",
        moka_canvas::domain::new_id()
    ));
    let output = Command::new(ffmpeg())
        .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"])
        .arg("-ss")
        .arg(format!("{:.3}", at_ms as f64 / 1000.0))
        .arg("-i")
        .arg(file)
        .args(["-frames:v", "1", "-f", "image2"])
        .arg(&scratch)
        .output()
        .expect("ffmpeg runs");
    assert!(
        output.status.success(),
        "the frame could not be cut: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let bytes = std::fs::read(&scratch).expect("the frame is written");
    let _ = std::fs::remove_file(&scratch);
    let picture = image::load_from_memory(&bytes).expect("the frame is a picture");
    let pixel = picture.to_rgb8().get_pixel(160, 120).0;
    (pixel[0], pixel[1], pixel[2])
}

/// How loud one stretch of a file's sound is, in decibels, read out of a
/// decode rather than out of a header.
fn mean_volume(file: &Path, start_ms: i64, duration_ms: i64) -> f64 {
    let output = Command::new(ffmpeg())
        .args(["-nostdin", "-hide_banner"])
        .arg("-ss")
        .arg(format!("{:.3}", start_ms as f64 / 1000.0))
        .arg("-t")
        .arg(format!("{:.3}", duration_ms as f64 / 1000.0))
        .arg("-i")
        .arg(file)
        .args(["-vn", "-af", "volumedetect", "-f", "null", "-"])
        .output()
        .expect("ffmpeg runs");
    let said = String::from_utf8_lossy(&output.stderr).into_owned();
    said.lines()
        .find_map(|line| {
            let at = line.find("mean_volume: ")?;
            line[at + "mean_volume: ".len()..]
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
        .unwrap_or_else(|| panic!("ffmpeg said nothing about the sound: {said}"))
}

/// How long a file is, read out of a whole decode.
fn decoded_duration(file: &Path) -> i64 {
    let output = Command::new(ffmpeg())
        .args(["-nostdin", "-hide_banner", "-i"])
        .arg(file)
        .args(["-f", "null", "-"])
        .output()
        .expect("ffmpeg runs");
    let said = String::from_utf8_lossy(&output.stderr).into_owned();
    said.lines()
        .find_map(|line| {
            let rest = line.trim().strip_prefix("Duration: ")?;
            let token = rest.split(',').next()?.trim();
            let mut parts = token.split(':');
            let hours: i64 = parts.next()?.parse().ok()?;
            let minutes: i64 = parts.next()?.parse().ok()?;
            let (whole, fraction) = parts.next()?.split_once('.')?;
            let whole: i64 = whole.parse().ok()?;
            let fraction: i64 = format!("{fraction:0<3}").parse().ok()?;
            Some(((hours * 60 + minutes) * 60 + whole) * 1000 + fraction)
        })
        .unwrap_or_else(|| panic!("ffmpeg said nothing about the length: {said}"))
}

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("fixtures")
        .join(name)
}

/// The shared story fixture as a project on disk, with a real film where the
/// document says the card's film is.
///
/// Opening the fixture rather than building a story by hand is what makes the
/// last assertions worth anything: the card is linked to a live production
/// target, and a repaint has to leave that exactly as it found it.
async fn open_story_project(state: &ApiState, tmp: &TempDir) -> (Arc<FsProjectStore>, PathBuf) {
    let root = tmp.path().join("studio");
    for category in ASSET_CATEGORIES {
        std::fs::create_dir_all(root.join("assets").join(category)).unwrap();
    }
    std::fs::create_dir_all(root.join("output")).unwrap();
    std::fs::create_dir_all(root.join("history").join("runs")).unwrap();
    std::fs::create_dir_all(root.join("history").join("story-jobs")).unwrap();
    std::fs::create_dir_all(root.join("tmp")).unwrap();
    std::fs::copy(
        fixture_path("canvas-story.canvas.moka"),
        root.join("canvas.moka"),
    )
    .unwrap();
    original_film(&root.join(FILM_PATH));

    let (store, _opened) = state
        .store
        .open_project(&root)
        .await
        .expect("the fixture project opens");
    (store, root)
}

/// Opens the app over a temporary directory, with the models tree this binary
/// shares and a stand-in provider answering behind the three protocols.
async fn harness() -> Harness {
    harness_with(|config| config).await
}

/// The same, with the configuration a test needs to differ.
async fn harness_with(shape: impl FnOnce(AppConfig) -> AppConfig) -> Harness {
    let tmp = TempDir::new().expect("a temporary directory");
    let config = shape(parse_test_config(tmp.path()));
    let metadata_dir = config
        .metadata
        .dir
        .clone()
        .expect("the test configuration sets a metadata directory");
    std::fs::create_dir_all(&metadata_dir).expect("the metadata directory is created");
    let encoded = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    std::fs::write(metadata_dir.join(MASTER_KEY_FILE), encoded).expect("the master key is written");
    let store = metadata::open(&metadata_dir, &config.metadata, RuntimeMode::Web)
        .map(|store| store as Arc<dyn MetadataStore>)
        .expect("the store opens");

    let state = ApiState::with_metadata(
        config,
        RuntimeMode::Web,
        store,
        models_root().await.to_path_buf(),
        tmp.path().join("nodes"),
    );

    let provider = Provider::default();
    let answering = provider.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("an ephemeral port is available");
    let address = listener.local_addr().expect("the socket has an address");
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            Router::new().route(
                "/videos",
                post(move |body: Bytes| {
                    let answering = answering.clone();
                    async move {
                        let payload: Value =
                            serde_json::from_slice(&body).expect("the ask is JSON");
                        answering.note(payload);
                        Json(json!({
                            "film": base64::engine::general_purpose::STANDARD
                                .encode(answering.film()),
                        }))
                    }
                }),
            ),
        )
        .await;
    });
    let base_url = format!("http://{address}");

    for (id, protocol) in [
        ("native-model", NATIVE_PROTOCOL),
        ("cut-model", CUT_PROTOCOL),
        ("plain-model", PLAIN_PROTOCOL),
    ] {
        state
            .models
            .upsert(ModelDraft {
                id: id.into(),
                category: moka_canvas::domain::Capability::Video,
                protocol: Protocol::new(protocol),
                url: format!("{base_url}/videos"),
                model: id.into(),
                display_name: id.into(),
                max_video_seconds: None,
                reasoning_effort: None,
                max_tokens: None,
                temperature: None,
                params: Default::default(),
                scenes: Vec::new(),
                sub_models: Vec::new(),
                enabled: true,
                expected_revision: None,
            })
            .await
            .expect("the model is stored");
        state
            .models
            .set_key(id, Some(API_KEY))
            .await
            .expect("the credential is stored");
    }
    state
        .models
        .set_defaults(
            &Defaults {
                video: Some("cut-model".into()),
                ..Defaults::default()
            },
            None,
        )
        .await
        .expect("the default is stored");

    let (store, root) = open_story_project(&state, &tmp).await;
    let app = moka_canvas::server::router(state.clone());
    Harness {
        app,
        store,
        root,
        provider,
        _tmp: tmp,
    }
}

/// Gives the film card a prompt, a primary result and nothing else, which is
/// what a production card that has been run holds.
async fn prepare_card(store: &FsProjectStore) {
    let opened = store.current().await.unwrap().unwrap();
    let mut data = node_of(&opened.moka, FILM_CARD).data.clone();
    data.generation = Some(GenerationSpec {
        capability: moka_canvas::domain::Capability::Video,
        mode: GenerationMode::Generate,
        model: String::new(),
        prompt: PROMPT.to_string(),
        input_mode: GenerationInputMode::Upstream,
        params: Some(json!({ "resolution": "720" })),
        reference_node_ids: None,
        updated_at: "2026-01-01T00:00:00.000Z".to_string(),
    });
    data.result_slots = Some(vec![ResultSlot {
        id: "result".into(),
        status: ResultSlotStatus::Succeeded,
        asset_id: Some(FILM_ASSET.into()),
        text: None,
        error: None,
        is_primary: true,
        run_id: Some("run-fixture".into()),
        digest: Some("digest-fixture".into()),
        source: None,
    }]);
    store
        .apply_commands(
            opened.moka.metadata.revision,
            vec![DocumentCommand::UpdateNode {
                canvas_id: STORY_CANVAS.into(),
                node_id: FILM_CARD.into(),
                patch: NodePatch {
                    data: Some(data),
                    ..NodePatch::default()
                },
            }],
        )
        .await
        .expect("the card is prepared");
}

fn node_of<'a>(moka: &'a MokaFile, node_id: &str) -> &'a WorkflowNode {
    moka.canvas
        .iter()
        .find_map(|canvas| canvas.node(node_id))
        .unwrap_or_else(|| panic!("the fixture has no node {node_id}"))
}

async fn ask(app: &Router, payload: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri("/api/v1/projects/current/canvas/segment_repaint")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&payload).unwrap()))
        .unwrap();
    let response = app
        .clone()
        .oneshot(request)
        .await
        .expect("the request is served");
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("the body is read");
    (
        status,
        serde_json::from_slice(&body)
            .unwrap_or_else(|_| json!({ "unparsed": String::from_utf8_lossy(&body) })),
    )
}

/// One ask about the fixture's film card, with whatever a test adds to it.
fn repaint_of(in_ms: i64, out_ms: i64) -> Value {
    json!({
        "canvasId": STORY_CANVAS,
        "nodeId": FILM_CARD,
        "inMs": in_ms,
        "outMs": out_ms,
    })
}

/// An ask with a few more words on it.
fn merge(mut base: Value, extra: Value) -> Value {
    if let (Some(base), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            base.insert(key.clone(), value.clone());
        }
    }
    base
}

fn code(body: &Value) -> &str {
    body["code"].as_str().unwrap_or("<no code>")
}

/// The film the stand-in provider answers with, made beside the project.
fn answer_film(tmp: &Path, colour: &str, seconds: u32) -> Vec<u8> {
    let path = tmp.join(format!("answer-{colour}-{seconds}.mp4"));
    repainted(&path, colour, seconds);
    std::fs::read(&path).expect("the answer film is written")
}

/// A card of a kind that holds no film, on the empty canvas.
async fn empty_video_card(store: &FsProjectStore) -> String {
    let node = make_node(NodeKind::Video, "An empty card".into(), 0.0, 0.0);
    let id = node.id.clone();
    let revision = store
        .current()
        .await
        .unwrap()
        .unwrap()
        .moka
        .metadata
        .revision;
    store
        .apply_commands(
            revision,
            vec![DocumentCommand::AddNode {
                canvas_id: EMPTY_CANVAS.into(),
                node,
            }],
        )
        .await
        .expect("the card is added");
    id
}

// ---------------------------------------------------------------- preflight

/// What a model can do about a repaint is declared in its converter's own
/// document, and reaches a client through the protocol list it already reads.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_declarations_reach_a_client_through_the_protocol_list_it_reads() {
    let harness = harness().await;
    let request = Request::builder()
        .uri("/api/v1/converter/protocols")
        .body(Body::empty())
        .unwrap();
    let response = harness
        .app
        .clone()
        .oneshot(request)
        .await
        .expect("the request is served");
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("the body is read");
    let offered: Value = serde_json::from_slice(&body).expect("the list is JSON");

    let native = &offered["protocols"]["video"][NATIVE_PROTOCOL]["features"];
    assert_eq!(native["videoEdit"], true);
    assert_eq!(native["timeRange"], true);
    assert_eq!(native["durationControl"], true);

    // A protocol that says nothing about one of them is not read as offering
    // it: an absent declaration is not a promise.
    let cut = &offered["protocols"]["video"][CUT_PROTOCOL]["features"];
    assert_eq!(cut["videoEdit"], true);
    assert!(cut["timeRange"].is_null());
    assert!(cut["durationControl"].is_null());

    let plain = &offered["protocols"]["video"][PLAIN_PROTOCOL]["features"];
    assert!(plain["videoEdit"].is_null());
}

/// What a preflight answers, for each path a model's declarations allow.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_preflight_answers_with_the_path_the_model_declares() {
    let harness = harness().await;
    prepare_card(&harness.store).await;

    // The card names no model, so the deployment's default answers — and that
    // default is a protocol that edits video but takes no stretch.
    let (status, body) = ask(
        &harness.app,
        merge(repaint_of(1_000, 4_000), json!({"dryRun": true})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["path"], "cutAndRepaint");
    assert_eq!(body["sourceAssetId"], FILM_ASSET);
    assert_eq!(body["durationMs"], 5_000);
    assert_eq!(body["inMs"], 1_000);
    assert_eq!(body["outMs"], 4_000);
    assert_eq!(body["model"], "cut-model");
    assert_eq!(body["keepsOriginalAudio"], true);
    assert_eq!(body["expectedOutputMs"], 5_000);
    // A model that cannot be asked for a length says so before anything runs.
    let warnings = body["warnings"].as_array().expect("warnings");
    assert!(
        warnings
            .iter()
            .any(|warning| warning.as_str().unwrap_or_default().contains("length")),
        "{warnings:?}"
    );
    assert!(harness.provider.asked().is_empty(), "nothing was asked");

    // A model named by the request answers for itself.
    let (status, body) = ask(
        &harness.app,
        merge(
            repaint_of(1_000, 4_000),
            json!({"dryRun": true, "model": "native-model"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["path"], "native");
    assert_eq!(body["model"], "native-model");

    // And the sound is only dropped when a reader says so.
    let (status, body) = ask(
        &harness.app,
        merge(
            repaint_of(1_000, 4_000),
            json!({"dryRun": true,
            "keepOriginalAudio": false}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["keepsOriginalAudio"], false);
}

/// Every way the ask itself can be wrong, refused with the real reason and
/// with nothing cut, asked or filed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_preflight_refuses_every_ask_that_cannot_be_made() {
    let harness = harness().await;
    prepare_card(&harness.store).await;
    let before = harness.store.current().await.unwrap().unwrap().moka;

    // A card that holds no film.
    let empty = empty_video_card(&harness.store).await;
    let (status, body) = ask(
        &harness.app,
        json!({
            "dryRun": true,
            "canvasId": EMPTY_CANVAS,
            "nodeId": empty,
            "inMs": 0,
            "outMs": 1_000,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(code(&body), "SEGMENT_NO_FILM");
    assert!(body["message"].as_str().unwrap().contains(&empty), "{body}");

    // A card of another kind.
    let (status, body) = ask(
        &harness.app,
        json!({
            "dryRun": true,
            "canvasId": STORY_CANVAS,
            "nodeId": "00000000-0000-7000-8000-00000000000b",
            "inMs": 0,
            "outMs": 1_000,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{body}");
    assert_eq!(code(&body), "UNSUPPORTED_MEDIA_TYPE");

    // An empty stretch, one before the film, one past its end.
    for (in_ms, out_ms) in [(1_000, 1_000), (-1, 2_000), (1_000, 5_001)] {
        let (status, body) = ask(
            &harness.app,
            merge(repaint_of(in_ms, out_ms), json!({"dryRun": true})),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
        assert_eq!(code(&body), "SEGMENT_RANGE_INVALID");
        assert_eq!(body["details"]["inMs"], in_ms);
        assert_eq!(body["details"]["outMs"], out_ms);
        assert_eq!(body["details"]["durationMs"], 5_000);
    }

    // A model that declares no way to repaint a stretch, naming what it does
    // declare instead.
    let (status, body) = ask(
        &harness.app,
        merge(
            repaint_of(1_000, 4_000),
            json!({"dryRun": true, "model": "plain-model"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(code(&body), "SEGMENT_MODEL_UNSUPPORTED");
    let message = body["message"].as_str().unwrap();
    assert!(message.contains("plain-model"), "{message}");
    assert!(message.contains("job"), "{message}");
    assert_eq!(body["details"]["declares"]["videoEdit"], false);

    // A model that does not exist at all is the same refusal, said plainly.
    let (status, body) = ask(
        &harness.app,
        merge(
            repaint_of(1_000, 4_000),
            json!({"dryRun": true, "model": "no-such-model"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(code(&body), "SEGMENT_MODEL_UNSUPPORTED");

    // Nothing was cut, asked or written.
    assert!(harness.provider.asked().is_empty());
    let after = harness.store.current().await.unwrap().unwrap().moka;
    assert_eq!(
        node_of(&after, FILM_CARD).data.result_slots,
        node_of(&before, FILM_CARD).data.result_slots
    );
    assert_eq!(after.stories, before.stories);
}

/// The cut path needs a renderer, and a machine without one is told so rather
/// than handed a film it cannot cut.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_machine_with_no_renderer_refuses_the_cut_path() {
    let harness = harness_with(|mut config| {
        config.clip = ClipConfig {
            ffmpeg_path: Some(PathBuf::from("/nowhere/at/all/ffmpeg")),
            ..ClipConfig::default()
        };
        config
    })
    .await;
    prepare_card(&harness.store).await;

    let (status, body) = ask(
        &harness.app,
        merge(repaint_of(1_000, 4_000), json!({"dryRun": true})),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(code(&body), "FFMPEG_UNAVAILABLE");
    assert!(
        body["message"].as_str().unwrap().contains("ffmpeg"),
        "{body}"
    );

    // The native path needs none, so it still answers.
    let (status, body) = ask(
        &harness.app,
        merge(
            repaint_of(1_000, 4_000),
            json!({"dryRun": true, "model": "native-model"}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["path"], "native");
}

// ---------------------------------------------------------------- execution

/// The whole film: the original head, the repainted stretch, the original
/// tail, and the film's own sound under all of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cut_repaint_files_a_whole_film_that_keeps_the_head_the_tail_and_the_sound() {
    let harness = harness().await;
    prepare_card(&harness.store).await;
    let before = harness.store.current().await.unwrap().unwrap().moka;
    let card_before = node_of(&before, FILM_CARD).clone();
    let videos_before = videos_in(&harness.root);
    let answer = answer_film(&harness.root, "magenta", 3);
    harness.provider.answer_with(answer);

    let (status, body) = ask(&harness.app, repaint_of(1_000, 4_000)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["entries"].as_array().expect("entries").len(), 1);
    let entry = &body["entries"][0];
    let made = harness.root.join(entry["path"].as_str().expect("a path"));
    assert!(made.is_file(), "the new film is in the project");

    // Decoded, not trusted: the film is five seconds, red at its head, the
    // repainted colour in the middle and blue at its tail.
    let duration = decoded_duration(&made);
    assert!(
        (4_900..=5_100).contains(&duration),
        "the film runs {duration} ms"
    );
    let (red, green, _) = colour_at(&made, 500);
    assert!(
        red > 150 && green < 110,
        "the head is not red: {red},{green}"
    );
    let (red, green, blue) = colour_at(&made, 2_500);
    assert!(
        red > 150 && blue > 150 && green < 110,
        "the middle is not the repaint: {red},{green},{blue}"
    );
    let (red, green, blue) = colour_at(&made, 4_500);
    assert!(
        blue > 150 && red < 110,
        "the tail is not blue: {red},{green},{blue}"
    );

    // The film's own sound stayed under the repainted stretch, which is
    // silent in the answer the model gave.
    let original = harness.root.join(FILM_PATH);
    let kept = mean_volume(&made, 1_000, 3_000);
    let had = mean_volume(&original, 1_000, 3_000);
    assert!(
        kept > -40.0 && (kept - had).abs() < 3.0,
        "the original sound is gone: {kept} dB against {had} dB"
    );

    // One candidate, beside the result the card shows, saying where it came
    // from.
    let slots = body["slots"].as_array().expect("slots");
    assert_eq!(slots.len(), 2);
    let candidate = &slots[1];
    assert_eq!(candidate["id"], "result-2");
    assert_eq!(candidate["status"], "succeeded");
    assert_eq!(candidate["isPrimary"], false);
    assert_eq!(candidate["assetId"], entry["id"]);
    assert_eq!(candidate["source"]["kind"], "local");
    assert_eq!(candidate["source"]["tool"], "segmentSplice");
    assert_eq!(candidate["source"]["fromAssetId"], FILM_ASSET);
    assert_eq!(
        candidate["source"]["params"],
        json!({
            "inMs": 1_000,
            "outMs": 4_000,
            "model": "cut-model",
            "keepsOriginalAudio": true,
        })
    );
    assert!(candidate["runId"].is_string());
    assert!(candidate["digest"].is_string());
    // The answer carries the document revision it landed at, the way a local
    // picture result does.
    let opened = harness.store.current().await.unwrap().unwrap();
    assert_eq!(body["revision"], opened.moka.metadata.revision);
    assert!(body["updatedAt"].is_string());

    // The card keeps what it showed, what stamped it and what it is linked to,
    // and the story is exactly as it was.
    let after = harness.store.current().await.unwrap().unwrap().moka;
    let card = node_of(&after, FILM_CARD);
    assert_eq!(card.run, card_before.run);
    assert_eq!(card.run_dismissed, card_before.run_dismissed);
    assert_eq!(card.data.asset_id, card_before.data.asset_id);
    assert_eq!(card.story, card_before.story);
    assert_eq!(
        slots[0],
        serde_json::to_value(&card_before.data.result_slots.as_ref().unwrap()[0]).unwrap()
    );
    assert_eq!(after.stories, before.stories);

    // The stretch that was cut for the model is gone again: nothing is left on
    // the shelf that nobody asked to keep.
    assert_eq!(videos_in(&harness.root), videos_before + 1);

    // What the model was handed: the card's own words, its own parameters,
    // and the cut stretch rather than the whole film.
    let asked = harness.provider.asked();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["prompt"], PROMPT);
    assert_eq!(asked[0]["params"]["resolution"], "720");
    let inputs = asked[0]["inputs"].as_array().expect("inputs");
    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0]["role"], "controlVideo");
    let original_sha = sha256_of(&original);
    assert_ne!(
        inputs[0]["sha256"].as_str().unwrap_or_default(),
        original_sha.as_str(),
        "the cut path must not hand the model the whole film"
    );
    assert!(asked[0]["params"].get("inMs").is_none());
}

/// The repainted stretch keeps its own sound only when a reader asks for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_repainted_stretch_is_heard_only_when_its_sound_is_asked_for() {
    let harness = harness().await;
    prepare_card(&harness.store).await;
    let answer = answer_film(&harness.root, "magenta", 3);
    harness.provider.answer_with(answer);

    let (status, body) = ask(
        &harness.app,
        merge(
            repaint_of(1_000, 4_000),
            json!({"keepOriginalAudio": false}),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let made = harness
        .root
        .join(body["entries"][0]["path"].as_str().expect("a path"));

    // The film's own sound is still under its head and tail, and the silent
    // answer is what is heard where the stretch was repainted.
    assert!(mean_volume(&made, 0, 1_000) > -40.0);
    assert!(
        mean_volume(&made, 1_500, 2_000) < -60.0,
        "the repainted stretch's own silence should be heard"
    );
    assert!(mean_volume(&made, 4_000, 1_000) > -40.0);
    assert_eq!(
        body["slots"][1]["source"]["params"]["keepsOriginalAudio"],
        false
    );
}

/// A stretch that came back the wrong length is refused with both lengths,
/// and is only fitted when a reader asks for it by name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stretch_of_the_wrong_length_is_refused_and_retimed_only_when_asked() {
    let harness = harness().await;
    prepare_card(&harness.store).await;
    let before = harness.store.current().await.unwrap().unwrap().moka;
    // Four seconds of answer for the three seconds that were cut.
    let answer = answer_film(&harness.root, "magenta", 4);
    harness.provider.answer_with(answer);

    let (status, body) = ask(&harness.app, repaint_of(1_000, 4_000)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(code(&body), "SEGMENT_DURATION_MISMATCH");
    assert_eq!(body["details"]["windowMs"], 3_000);
    assert_eq!(body["details"]["repaintedMs"], 4_000);
    // The answer that was paid for is kept rather than thrown away.
    let kept = body["details"]["repaintedAssetId"]
        .as_str()
        .expect("the repainted stretch was kept");
    assert!(harness.store.asset_file(kept, None).await.is_ok());
    // Nothing was filed on the card.
    let after = harness.store.current().await.unwrap().unwrap().moka;
    assert_eq!(
        node_of(&after, FILM_CARD).data.result_slots,
        node_of(&before, FILM_CARD).data.result_slots
    );

    // Asked again with the retime named, it is fitted onto the stretch it
    // replaces — and the film comes out the length the original was.
    let (status, body) = ask(
        &harness.app,
        merge(repaint_of(1_000, 4_000), json!({"retime": "keepOriginal"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let made = harness
        .root
        .join(body["entries"][0]["path"].as_str().expect("a path"));
    let duration = decoded_duration(&made);
    assert!(
        (4_900..=5_100).contains(&duration),
        "the retimed film runs {duration} ms"
    );
    let (red, green, blue) = colour_at(&made, 2_500);
    assert!(
        red > 150 && blue > 150 && green < 110,
        "the middle is not the repaint: {red},{green},{blue}"
    );
    let (red, _, blue) = colour_at(&made, 4_500);
    assert!(blue > 150 && red < 110, "the tail is not blue");
}

/// A model that takes the stretch itself is handed the film and the stretch,
/// and an answer that is only the stretch is spliced back in all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_native_path_hands_the_model_the_film_and_the_stretch() {
    let harness = harness().await;
    prepare_card(&harness.store).await;
    let answer = answer_film(&harness.root, "magenta", 3);
    harness.provider.answer_with(answer);

    let (status, body) = ask(
        &harness.app,
        merge(repaint_of(1_000, 4_000), json!({"model": "native-model"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let made = harness
        .root
        .join(body["entries"][0]["path"].as_str().expect("a path"));

    // The answer was only the stretch, so it was put back between the film's
    // own head and tail.
    let duration = decoded_duration(&made);
    assert!(
        (4_900..=5_100).contains(&duration),
        "the film runs {duration} ms"
    );
    let (red, green, _) = colour_at(&made, 500);
    assert!(red > 150 && green < 110, "the head is not red");
    let (_, _, blue) = colour_at(&made, 4_500);
    assert!(blue > 150, "the tail is not blue");

    // What the model was handed: the film itself, and the stretch in words.
    let asked = harness.provider.asked();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["params"]["inMs"], 1_000);
    assert_eq!(asked[0]["params"]["outMs"], 4_000);
    assert_eq!(asked[0]["params"]["seconds"], 5);
    let inputs = asked[0]["inputs"].as_array().expect("inputs");
    assert_eq!(
        inputs[0]["sha256"].as_str().unwrap_or_default(),
        sha256_of(&harness.root.join(FILM_PATH)).as_str(),
        "the native path hands over the film itself"
    );
    assert_eq!(
        body["slots"][1]["source"]["params"]["model"],
        "native-model"
    );
}

fn videos_in(root: &Path) -> usize {
    std::fs::read_dir(root.join("assets").join("videos"))
        .map(|entries| entries.count())
        .unwrap_or(0)
}

fn sha256_of(file: &Path) -> String {
    use sha2::Digest;
    let bytes = std::fs::read(file).expect("the file is read");
    hex::encode(sha2::Sha256::digest(&bytes))
}
