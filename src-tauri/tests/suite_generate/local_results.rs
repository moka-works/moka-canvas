//! Local rework filed on the card that asked for it, through the same store the
//! route reaches it by.
//!
//! What is under test is the filing rather than the arithmetic: that a tool's
//! pieces become candidates on the card whose picture was worked on, that each
//! says what it was made from, and that a card keeps what it shows, what
//! stamped it and what it is linked to while that happens.

use moka_canvas::config::parse_test_config;
use moka_canvas::domain::commands::make_node;
use moka_canvas::domain::validate::MAX_RESULT_SLOTS;
use moka_canvas::domain::{
    DocumentCommand, MokaFile, NodeKind, ResultSlot, ResultSlotStatus, WorkflowNode,
    ASSET_CATEGORIES,
};
use moka_canvas::imaging::local::{file_local_result, LocalResultRequest};
use moka_canvas::imaging::Operator;
use moka_canvas::project::store::{FsProjectStore, ProjectRegistry};
use moka_canvas::project::ProjectStore;
use moka_canvas::workflow::digest::{canonical_json, fnv1a64};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tempfile::TempDir;

/// The fixture's production image card, linked to the hero's main drawing.
const STORY_CANVAS: &str = "00000000-0000-7000-8000-000000000002";
const HERO_CARD: &str = "00000000-0000-7000-8000-00000000000b";
/// A canvas with no story and no cards, to put one of our own on.
const EMPTY_CANVAS: &str = "00000000-0000-7000-8000-000000000003";

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("fixtures")
        .join(name)
}

/// A picture with something in it, so a cut of it can be told from a cut of any
/// other.
fn sheet(width: u32, height: u32) -> Vec<u8> {
    let mut pixels = image::RgbaImage::new(width, height);
    for (x, y, pixel) in pixels.enumerate_pixels_mut() {
        *pixel = image::Rgba([(x % 251) as u8, (y % 199) as u8, ((x + y) % 151) as u8, 255]);
    }
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(pixels)
        .write_to(
            &mut std::io::Cursor::new(&mut bytes),
            image::ImageFormat::Png,
        )
        .unwrap();
    bytes
}

/// The shared story fixture as a project on disk, with the picture its card
/// shows written where the document says it is.
///
/// Opening the fixture rather than building a story by hand is what makes the
/// last assertion in these tests worth anything: a card linked to a live
/// production target that must come out of a local result exactly as it went
/// in.
async fn story_project(tmp: &TempDir) -> (Arc<FsProjectStore>, PathBuf) {
    let config = Arc::new(parse_test_config(tmp.path()));
    let registry = Arc::new(ProjectRegistry::new(config));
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
    std::fs::write(
        root.join("assets")
            .join("images")
            .join("hero-main-00000000.png"),
        sheet(64, 48),
    )
    .unwrap();
    // A film the fixture registers, for the card that holds something which is
    // not a picture: the file has to be there for the refusal to be about what
    // it holds rather than about whether it is there.
    std::fs::write(
        root.join("assets")
            .join("videos")
            .join("act-video-00000000.mp4"),
        b"not really a film, and nothing reads it",
    )
    .unwrap();

    let (store, _opened) = registry.open_project(&root).await.unwrap();
    (store, root)
}

fn node_of<'a>(moka: &'a MokaFile, node_id: &str) -> &'a WorkflowNode {
    moka.canvas
        .iter()
        .find_map(|canvas| canvas.node(node_id))
        .unwrap_or_else(|| panic!("the fixture has no node {node_id}"))
}

fn ask(tool: Operator, params: serde_json::Value) -> LocalResultRequest {
    LocalResultRequest {
        canvas_id: STORY_CANVAS.into(),
        node_id: HERO_CARD.into(),
        tool,
        params,
    }
}

fn images_in(root: &Path) -> usize {
    std::fs::read_dir(root.join("assets").join("images"))
        .map(|entries| entries.count())
        .unwrap_or(0)
}

async fn add_card(
    store: &FsProjectStore,
    canvas_id: &str,
    kind: NodeKind,
    asset_id: Option<&str>,
) -> String {
    let mut node = make_node(kind, "A card".into(), 0.0, 0.0);
    node.data.asset_id = asset_id.map(str::to_string);
    let node_id = node.id.clone();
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
                canvas_id: canvas_id.into(),
                node,
            }],
        )
        .await
        .unwrap();
    node_id
}

#[tokio::test]
async fn a_cut_files_one_candidate_that_says_what_it_was_made_from() {
    let tmp = TempDir::new().unwrap();
    let (store, _root) = story_project(&tmp).await;
    let before = store.current().await.unwrap().unwrap().moka;
    let card_before = node_of(&before, HERO_CARD).clone();

    let params = json!({ "region": { "x": 8, "y": 4, "width": 20, "height": 10 } });
    let report = file_local_result(store.as_ref(), ask(Operator::Crop, params.clone()))
        .await
        .unwrap();

    // One piece, one candidate, filed beside the picture it came from.
    assert_eq!(report.entries.len(), 1);
    let made = &report.entries[0];
    let probe = made.probe.as_ref().expect("a picture is measured");
    assert_eq!((probe.width, probe.height), (Some(20), Some(10)));
    assert_eq!(report.slots.len(), 2, "the run's result and the new one");
    let candidate = &report.slots[1];
    assert_eq!(candidate.id, "result-2");
    assert_eq!(candidate.status, ResultSlotStatus::Succeeded);
    assert_eq!(candidate.asset_id.as_deref(), Some(made.id.as_str()));
    assert!(!candidate.is_primary, "a candidate, not the card's answer");

    let source = candidate
        .source
        .as_ref()
        .expect("a local result says where it came from");
    assert_eq!(source.kind, "local");
    assert_eq!(source.tool, "crop");
    assert_eq!(source.params, params);
    assert_eq!(source.from_asset_id, "asset-hero-main");

    // The digest is of the ask, so the same ask on the same picture is the same
    // ask, and a reader can tell one from another.
    assert_eq!(
        candidate.digest.as_deref(),
        Some(
            fnv1a64(&canonical_json(&json!({
                "version": "canvas-local-op:v1",
                "tool": "crop",
                "params": params,
                "fromAssetId": "asset-hero-main",
            })))
            .as_str()
        )
    );
    let run_id = candidate.run_id.clone().expect("a local run id");
    assert_ne!(
        run_id, "run-canvas-story",
        "nothing ran, so the id is this machine's own"
    );
    assert!(report.revision > before.metadata.revision);
    assert!(!report.updated_at.is_empty());

    // The card keeps what it showed, what stamped it, what it dismissed and
    // what it is linked to.
    let after = store.current().await.unwrap().unwrap().moka;
    let card = node_of(&after, HERO_CARD);
    assert_eq!(card.run, card_before.run);
    assert_eq!(card.run_dismissed, card_before.run_dismissed);
    assert_eq!(card.data.asset_id, card_before.data.asset_id);
    assert_eq!(card.story, card_before.story);
    let slots = card.data.result_slots.as_ref().unwrap();
    assert_eq!(
        slots[0],
        card_before.data.result_slots.as_ref().unwrap()[0],
        "the result the card shows is exactly as it was"
    );

    // And the story is exactly as it was: a local result is a candidate, and
    // choosing it is a separate act.
    assert_eq!(after.stories, before.stories);
}

#[tokio::test]
async fn a_division_files_one_candidate_per_piece_in_reading_order() {
    let tmp = TempDir::new().unwrap();
    let (store, _root) = story_project(&tmp).await;

    let report = file_local_result(
        store.as_ref(),
        ask(Operator::Split, json!({ "rows": 2, "cols": 2 })),
    )
    .await
    .unwrap();

    assert_eq!(report.entries.len(), 4);
    let names: Vec<&str> = report
        .entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect();
    assert_eq!(
        names,
        [
            "hero-main-2-2-1-1.png",
            "hero-main-2-2-1-2.png",
            "hero-main-2-2-2-1.png",
            "hero-main-2-2-2-2.png",
        ]
    );

    // One candidate per piece, in the order the pieces were made, which is the
    // order the cells of a sheet are read in.
    let candidates = &report.slots[1..];
    assert_eq!(candidates.len(), 4);
    for (index, (slot, entry)) in candidates.iter().zip(&report.entries).enumerate() {
        assert_eq!(slot.id, format!("result-{}", index + 2));
        assert_eq!(slot.asset_id.as_deref(), Some(entry.id.as_str()));
        assert_eq!(slot.status, ResultSlotStatus::Succeeded);
        assert!(!slot.is_primary);
        let source = slot
            .source
            .as_ref()
            .expect("each piece says where it came from");
        assert_eq!(source.tool, "split");
        assert_eq!(source.from_asset_id, "asset-hero-main");
        assert_eq!(source.params, json!({ "rows": 2, "cols": 2 }));
    }
    // One ask is one local run, so the four pieces name one thing.
    let run_ids: std::collections::BTreeSet<&str> = candidates
        .iter()
        .filter_map(|slot| slot.run_id.as_deref())
        .collect();
    assert_eq!(run_ids.len(), 1);
    let digests: std::collections::BTreeSet<&str> = candidates
        .iter()
        .filter_map(|slot| slot.digest.as_deref())
        .collect();
    assert_eq!(digests.len(), 1);
}

#[tokio::test]
async fn a_full_card_lets_go_of_its_oldest_result_and_never_of_the_one_it_shows() {
    let tmp = TempDir::new().unwrap();
    let (store, _root) = story_project(&tmp).await;

    // A card already holding as many results as it may.
    let revision = store
        .current()
        .await
        .unwrap()
        .unwrap()
        .moka
        .metadata
        .revision;
    let mut data = node_of(&store.current().await.unwrap().unwrap().moka, HERO_CARD)
        .data
        .clone();
    let mut slots: Vec<ResultSlot> = vec![ResultSlot {
        id: "result".into(),
        status: ResultSlotStatus::Succeeded,
        asset_id: Some("asset-hero-main".into()),
        text: None,
        error: None,
        is_primary: true,
        run_id: Some("run-canvas-story".into()),
        digest: Some("digest-hero-main".into()),
        source: None,
    }];
    for index in 0..MAX_RESULT_SLOTS - 1 {
        slots.push(ResultSlot {
            id: format!("result-{}", index + 2),
            status: ResultSlotStatus::Succeeded,
            asset_id: Some("asset-hero-sheet".into()),
            text: None,
            error: None,
            is_primary: false,
            run_id: Some(format!("run-{index}")),
            digest: Some(format!("digest-{index}")),
            source: None,
        });
    }
    data.result_slots = Some(slots);
    store
        .apply_commands(
            revision,
            vec![DocumentCommand::UpdateNode {
                canvas_id: STORY_CANVAS.into(),
                node_id: HERO_CARD.into(),
                patch: moka_canvas::domain::NodePatch {
                    data: Some(data),
                    ..moka_canvas::domain::NodePatch::default()
                },
            }],
        )
        .await
        .unwrap();

    let report = file_local_result(
        store.as_ref(),
        ask(Operator::Crop, json!({ "ratio": "1:1" })),
    )
    .await
    .unwrap();

    assert_eq!(report.slots.len(), MAX_RESULT_SLOTS);
    assert!(
        report.slots[0].is_primary,
        "the card still shows what it did"
    );
    assert_eq!(report.slots[0].asset_id.as_deref(), Some("asset-hero-main"));
    // The oldest result that was not the card's own made way; the new candidate
    // is there, and so is everything after the one that fell off.
    assert_eq!(report.slots[1].run_id.as_deref(), Some("run-1"));
    let candidate = report.slots.last().unwrap();
    assert!(candidate.source.is_some());
    assert_eq!(
        candidate.asset_id.as_deref(),
        Some(report.entries[0].id.as_str())
    );
}

#[tokio::test]
async fn a_card_with_no_picture_and_an_ask_a_tool_cannot_do_are_refused_with_the_real_reason() {
    let tmp = TempDir::new().unwrap();
    let (store, root) = story_project(&tmp).await;
    let before = store.current().await.unwrap().unwrap().moka;
    let files_before = images_in(&root);

    // A picture card that holds nothing at all: the ask is fine, the card has
    // nothing to work on.
    let empty_card = add_card(&store, EMPTY_CANVAS, NodeKind::Image, None).await;
    let error = file_local_result(
        store.as_ref(),
        LocalResultRequest {
            canvas_id: EMPTY_CANVAS.into(),
            node_id: empty_card.clone(),
            tool: Operator::Crop,
            params: json!({ "ratio": "1:1" }),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "CANVAS_LOCAL_NO_ASSET");
    assert!(error.to_string().contains(&empty_card), "{error}");

    // A card of another kind, which has no picture in it whatever it holds.
    let words = add_card(&store, EMPTY_CANVAS, NodeKind::Text, None).await;
    let error = file_local_result(
        store.as_ref(),
        LocalResultRequest {
            canvas_id: EMPTY_CANVAS.into(),
            node_id: words,
            tool: Operator::Crop,
            params: json!({ "ratio": "1:1" }),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "UNSUPPORTED_MEDIA_TYPE");
    assert!(error.to_string().contains("text card"), "{error}");

    // A picture card holding something that is not a picture: the tool says so
    // in its own words, naming the kind of thing it was given.
    let video_card = add_card(
        &store,
        EMPTY_CANVAS,
        NodeKind::Image,
        Some("asset-act-video"),
    )
    .await;
    let error = file_local_result(
        store.as_ref(),
        LocalResultRequest {
            canvas_id: EMPTY_CANVAS.into(),
            node_id: video_card,
            tool: Operator::Crop,
            params: json!({ "ratio": "1:1" }),
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "UNSUPPORTED_MEDIA_TYPE");
    assert!(error.to_string().contains("video/"), "{error}");

    // A division past what the tool will make, which is the tool's own refusal.
    let error = file_local_result(
        store.as_ref(),
        ask(Operator::Split, json!({ "rows": 9, "cols": 9 })),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "VALIDATION_FAILED");
    assert!(error.to_string().contains("64"), "{error}");

    // A division that makes more pieces than a card can list is refused rather
    // than filed short: the pieces are made, found to have nowhere to be
    // listed, and taken back again.
    let error = file_local_result(
        store.as_ref(),
        ask(Operator::Split, json!({ "rows": 5, "cols": 5 })),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "RESULT_SLOT_LIMIT");
    assert!(error.to_string().contains("25"), "{error}");
    assert!(error.to_string().contains("16"), "{error}");

    // A cut of a region that misses the picture is refused by the tool, in the
    // picture's own terms.
    let error = file_local_result(
        store.as_ref(),
        ask(
            Operator::Crop,
            json!({ "region": { "x": 400, "y": 0, "width": 5, "height": 5 } }),
        ),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "VALIDATION_FAILED");
    assert!(error.to_string().contains("64 by 48"), "{error}");

    // Nothing that was refused wrote anything, anywhere.
    assert_eq!(images_in(&root), files_before);
    let after = store.current().await.unwrap().unwrap().moka;
    assert_eq!(
        node_of(&after, HERO_CARD).data.result_slots,
        node_of(&before, HERO_CARD).data.result_slots
    );
    assert_eq!(after.stories, before.stories);
}
