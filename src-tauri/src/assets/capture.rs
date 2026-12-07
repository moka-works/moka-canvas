//! One picture cut out of a film, filed as a picture of the project.
//!
//! The two ends of a film are already taken out of it for previews and kept
//! among the project's derived bytes ([`super::frames`]). What this adds is
//! the other half: a picture a reader asked for, at a place they chose, filed
//! as an ordinary image asset — so it can be dropped on a canvas, referenced
//! by a card, or saved out like anything else on the shelf.
//!
//! Nothing here asks a model anything. A captured frame carries the film it
//! was cut from and the place it was cut at, and no run id: there is no
//! request whose inputs could have moved while it was answered, and no bill
//! to look at. It is filed through the same ingest an answer from a provider
//! goes through, which is what makes it an ordinary asset rather than a second
//! kind of thing.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::frames::{FrameAt, FrameEdge, Frames};
use crate::domain::{now_iso, AssetId, AssetProvenance, MokaFile, ResourceEntry};
use crate::generate::{file_incoming, Incoming};
use crate::project::{ProjectError, ProjectStore};

/// The moment asked for is outside the film: before its start, or at or past
/// its end, which in most muxers is no frame at all.
pub const FRAME_OUT_OF_RANGE: &str = "FRAME_OUT_OF_RANGE";

/// The film has no length on record, so no place in it can be spoken for.
///
/// A film whose duration was never probed could hold anything, and cutting a
/// picture out of it would either guess or fail obscurely inside ffmpeg. Both
/// ends are refused with it too, so a capture is one thing a reader can be
/// told about rather than two.
pub const FRAME_DURATION_UNKNOWN: &str = "FRAME_DURATION_UNKNOWN";

/// What a frame's provenance says made it, beside the picture tool's own word.
const CAPTURE_TOOL: &str = "captureFrame";

/// One ask: which film, and which picture of it.
#[derive(Debug, Clone)]
pub struct CaptureRequest {
    pub asset_id: AssetId,
    pub at: FrameAt,
}

/// Which picture of a film a caller asks for, as it arrives on the wire.
///
/// `"first"`, `"last"`, or `{ "ms": 1234 }` — the same word for a moment the
/// preview's playhead stands at, so a reader never types a number.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(untagged)]
pub enum CaptureAt {
    Edge(FrameEdge),
    Ms(AtMs),
}

/// The moment inside a film, in milliseconds from its start.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AtMs {
    pub ms: i64,
}

impl From<CaptureAt> for FrameAt {
    fn from(at: CaptureAt) -> Self {
        match at {
            CaptureAt::Edge(edge) => Self::Edge(edge),
            CaptureAt::Ms(AtMs { ms }) => Self::Ms(ms),
        }
    }
}

/// What landed, and the document revision it landed at.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureReport {
    pub entry: ResourceEntry,
    pub revision: i32,
    pub updated_at: String,
}

/// A capture that could not be made, with the reason in a shape a client can
/// branch on and the numbers it needs to say what was wrong.
#[derive(Debug)]
pub struct CaptureError {
    code: &'static str,
    message: String,
    details: Option<Value>,
}

impl CaptureError {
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

impl std::fmt::Display for CaptureError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for CaptureError {}

impl From<ProjectError> for CaptureError {
    fn from(error: ProjectError) -> Self {
        Self::refusal(error.code(), error.to_string(), None)
    }
}

impl From<std::io::Error> for CaptureError {
    fn from(error: std::io::Error) -> Self {
        Self::refusal("INTERNAL", format!("I/O error: {error}"), None)
    }
}

/// Cuts one picture out of a film and files it as an image of the project.
///
/// The picture is cut once per film and place: the same ask twice reads the
/// cached picture rather than decoding the film again, and answers with the
/// picture the first ask filed rather than filing a second copy of it. Nothing
/// is filed when the ask is refused, so a refusal leaves the shelf as it was.
pub async fn capture_frame(
    store: &dyn ProjectStore,
    frames: &Frames,
    request: CaptureRequest,
) -> Result<CaptureReport, CaptureError> {
    let CaptureRequest { asset_id, at } = request;
    let film = store.asset_file(&asset_id, None).await?;
    let mime = film.entry.mime.clone().unwrap_or_default();
    if !mime.starts_with("video/") {
        return Err(CaptureError::refusal(
            "UNSUPPORTED_MEDIA_TYPE",
            format!(
                "A frame can only be cut out of a video; \"{}\" is {mime}",
                film.entry.name
            ),
            Some(json!({ "mime": mime })),
        ));
    }
    let Some(duration_ms) = film
        .entry
        .probe
        .as_ref()
        .and_then(|probe| probe.duration_ms)
    else {
        return Err(CaptureError::refusal(
            FRAME_DURATION_UNKNOWN,
            format!(
                "\"{}\" has no length on record, so no place in it can be cut: import or replace the file so its duration is read again",
                film.entry.name
            ),
            Some(json!({ "durationMs": Value::Null })),
        ));
    };
    if let FrameAt::Ms(ms) = at {
        if ms < 0 || ms >= duration_ms {
            return Err(CaptureError::refusal(
                FRAME_OUT_OF_RANGE,
                format!(
                    "{ms} ms is outside \"{}\", which runs {duration_ms} ms",
                    film.entry.name
                ),
                Some(json!({ "ms": ms, "durationMs": duration_ms })),
            ));
        }
    }

    let root = store.project_root().await?;
    // A picture of this film at this place is one picture, however many times
    // it is asked for: the film is not cut twice and the shelf does not grow a
    // second copy of what it already holds. The film is asked for again first,
    // so a capture of a file that has since been replaced is not answered with
    // the picture of the old one.
    let opened = current(store).await?;
    if let Some(filed) = already_filed(&opened.moka, &film.entry, at) {
        if store.asset_file(&filed.id, None).await.is_ok() {
            return Ok(CaptureReport {
                entry: filed,
                revision: opened.moka.metadata.revision,
                updated_at: opened.moka.metadata.updated_at,
            });
        }
    }

    let picture = frames.ensure_at(&root, &film.entry, &film.path, at).await?;
    let bytes = tokio::fs::read(&picture).await?;
    let mut entries = file_incoming(
        store,
        vec![Incoming {
            name: frame_name(&film.entry.name, at),
            bytes,
            mime: "image/png".to_string(),
            category_hint: None,
            provenance: provenance(&film.entry, at),
        }],
    )
    .await?;
    let Some(entry) = entries.pop() else {
        return Err(CaptureError::refusal(
            "INTERNAL",
            "the frame was cut but nothing was filed",
            None,
        ));
    };
    // The document the file landed in, read back after the write rather than
    // guessed at: the ingest path answers with the entries and leaves the
    // revision to whoever asked for them.
    let opened = current(store).await?;
    Ok(CaptureReport {
        entry,
        revision: opened.moka.metadata.revision,
        updated_at: opened.moka.metadata.updated_at,
    })
}

/// What the picture is called on the shelf: the film it came from, and the
/// place it was cut at, so two frames of one film are told apart by name.
fn frame_name(film_name: &str, at: FrameAt) -> String {
    let stem = film_name
        .rsplit_once('.')
        .map_or(film_name, |(stem, _)| stem);
    let stem: String = stem.chars().take(40).collect();
    format!("{stem}-frame-{}.png", at.tag())
}

/// Where the picture came from: the film, and the place in it.
///
/// No run, no canvas, no card and no conversation — nothing was asked of
/// anybody, so there is nothing of the kind to point at. The digest of the
/// film is kept with it so that a second ask for the same place can tell
/// whether this picture is still a picture of the file the entry holds now.
fn provenance(film: &ResourceEntry, at: FrameAt) -> AssetProvenance {
    AssetProvenance {
        run_id: None,
        canvas_id: None,
        operation_node_id: None,
        assistant_session_id: None,
        story_job_id: None,
        story_id: None,
        input_asset_ids: Some(vec![film.id.clone()]),
        parameter_snapshot: Some(json!({
            "tool": CAPTURE_TOOL,
            "sourceAssetId": film.id,
            "sourceSha256": film.sha256,
            "at": at_value(at),
        })),
        generation: None,
        created_at: now_iso(),
    }
}

/// The picture this film was already cut into at this place, if the project
/// still holds it.
///
/// Read out of what each picture says it was cut from rather than out of a
/// name, so a picture a reader renamed is still the same picture. A film
/// whose bytes have changed since is another film as far as this goes: its
/// picture is cut again rather than answered with the old one.
fn already_filed(moka: &MokaFile, film: &ResourceEntry, at: FrameAt) -> Option<ResourceEntry> {
    moka.resources
        .all()
        .find(|entry| {
            entry
                .mime
                .as_deref()
                .is_some_and(|mime| mime.starts_with("image/"))
                && entry
                    .provenance
                    .as_ref()
                    .and_then(|provenance| provenance.parameter_snapshot.as_ref())
                    .is_some_and(|snapshot| {
                        snapshot["tool"] == json!(CAPTURE_TOOL)
                            && snapshot["sourceAssetId"] == json!(film.id)
                            && snapshot["at"] == at_value(at)
                            // Both or neither: a film with no digest on record
                            // is a file this cannot compare, so it is cut
                            // again rather than matched to a guess.
                            && snapshot["sourceSha256"] == json!(film.sha256)
                            && !snapshot["sourceSha256"].is_null()
                    })
        })
        .cloned()
}

/// The open project's document.
async fn current(store: &dyn ProjectStore) -> Result<crate::project::OpenProject, ProjectError> {
    store
        .current()
        .await?
        .ok_or_else(|| ProjectError::domain("PROJECT_NOT_OPEN", "No project is open"))
}

/// The place as it was asked for, so a provenance reads back as the ask did.
fn at_value(at: FrameAt) -> Value {
    match at {
        FrameAt::Edge(edge) => Value::String(edge.as_str().to_string()),
        FrameAt::Ms(ms) => json!({ "ms": ms }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_is_named_after_the_film_and_the_place() {
        assert_eq!(
            frame_name("shot.mp4", FrameAt::Edge(FrameEdge::First)),
            "shot-frame-first.png"
        );
        assert_eq!(
            frame_name("shot.mp4", FrameAt::Edge(FrameEdge::Last)),
            "shot-frame-last.png"
        );
        assert_eq!(
            frame_name("shot.mp4", FrameAt::Ms(1234)),
            "shot-frame-1234ms.png"
        );
        // A name with no ending still gets one, so the shelf can file it.
        assert_eq!(frame_name("shot", FrameAt::Ms(0)), "shot-frame-0ms.png");
    }

    #[test]
    fn the_place_is_written_as_it_was_asked_for() {
        assert_eq!(at_value(FrameAt::Edge(FrameEdge::Last)), json!("last"));
        assert_eq!(at_value(FrameAt::Ms(1234)), json!({ "ms": 1234 }));
    }

    #[test]
    fn the_ask_arrives_as_an_end_or_a_moment() {
        let edge: CaptureAt = serde_json::from_str("\"first\"").unwrap();
        assert_eq!(FrameAt::from(edge), FrameAt::Edge(FrameEdge::First));
        let moment: CaptureAt = serde_json::from_str(r#"{ "ms": 1234 }"#).unwrap();
        assert_eq!(FrameAt::from(moment), FrameAt::Ms(1234));
        // A word that is no end, and a moment that is no number, are refused
        // by the body rather than read as one of the other kind.
        assert!(serde_json::from_str::<CaptureAt>("\"middle\"").is_err());
        assert!(serde_json::from_str::<CaptureAt>(r#"{ "ms": "1234" }"#).is_err());
        assert!(serde_json::from_str::<CaptureAt>(r#"{ "seconds": 1 }"#).is_err());
    }

    #[test]
    fn nothing_ran_so_nothing_is_stamped_on_the_frame() {
        let film = film_entry("a1", Some("0123456789abcdef"));
        let record = provenance(&film, FrameAt::Ms(30));
        assert!(record.run_id.is_none());
        assert!(record.canvas_id.is_none());
        assert!(record.operation_node_id.is_none());
        assert_eq!(
            record.input_asset_ids.as_deref(),
            Some(&["a1".to_string()][..])
        );
        let snapshot = record.parameter_snapshot.expect("what it was cut with");
        assert_eq!(snapshot["tool"], CAPTURE_TOOL);
        assert_eq!(snapshot["sourceAssetId"], "a1");
        assert_eq!(snapshot["sourceSha256"], "0123456789abcdef");
        assert_eq!(snapshot["at"], json!({ "ms": 30 }));
    }

    #[test]
    fn a_picture_of_this_film_at_this_place_is_found_again() {
        let film = film_entry("a1", Some("0123456789abcdef"));
        let mut held = film_entry("i1", None);
        held.mime = Some("image/png".into());
        held.provenance = Some(provenance(&film, FrameAt::Ms(30)));
        // The same film at another place, and the same place in a film whose
        // bytes have changed since, are other pictures.
        let mut elsewhere = held.clone();
        elsewhere.id = "i2".into();
        elsewhere.provenance = Some(provenance(&film, FrameAt::Ms(31)));
        let mut replaced = held.clone();
        replaced.id = "i3".into();
        replaced.provenance = Some(provenance(
            &film_entry("a1", Some("fedcba9876543210")),
            FrameAt::Ms(30),
        ));
        // And a picture nothing was cut from is nobody's frame.
        let mut other = held.clone();
        other.id = "i4".into();
        other.provenance = None;

        let moka = moka_holding(vec![held.clone(), elsewhere, replaced, other]);

        let found = already_filed(&moka, &film, FrameAt::Ms(30)).expect("the picture filed");
        assert_eq!(found.id, "i1");
        assert!(already_filed(&moka, &film, FrameAt::Edge(FrameEdge::First)).is_none());
    }

    fn film_entry(id: &str, sha: Option<&str>) -> ResourceEntry {
        ResourceEntry {
            id: id.to_string(),
            name: "shot.mp4".into(),
            path: format!("assets/videos/{id}.mp4"),
            mime: Some("video/mp4".into()),
            bytes: Some(1024),
            sha256: sha.map(str::to_string),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            probe: None,
            provenance: None,
            tags: None,
            note: None,
            favorite: None,
            origin: None,
            keyword: None,
        }
    }

    fn moka_holding(images: Vec<ResourceEntry>) -> MokaFile {
        use crate::domain::{ProjectMetadata, ResourceRegistry, MOKA_FILE_VERSION};
        MokaFile {
            version: MOKA_FILE_VERSION.to_string(),
            metadata: ProjectMetadata {
                id: "p1".into(),
                name: "Demo".into(),
                description: None,
                cover_path: None,
                revision: 0,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
            },
            resources: ResourceRegistry {
                images,
                ..Default::default()
            },
            folders: None,
            timelines: None,
            stories: None,
            director_scenes: None,
            canvas: Vec::new(),
        }
    }
}
