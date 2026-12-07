use crate::domain::story::STORY_SCHEMA_VERSION;
use crate::domain::validate::resource_path_valid;
use crate::domain::{
    reconcile_ports, MokaFile, RunStamp, StoryNodeLink, WorkflowEdge, WorkflowNode,
    CANVAS_SCHEMA_VERSION, CANVAS_SCHEMA_VERSION_MIN, MOKA_FILE_VERSION,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const MOKA_MAGIC: [u8; 4] = [0x4d, 0x4f, 0x4b, 0x41];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatDropReport {
    pub dropped_nodes: usize,
    pub dropped_edges: usize,
    pub dropped_fields: usize,
    pub issues: Vec<FormatDropIssue>,
}

impl FormatDropReport {
    pub fn is_empty(&self) -> bool {
        self.dropped_nodes == 0 && self.dropped_edges == 0 && self.dropped_fields == 0
    }

    fn node(&mut self, canvas: &str, id: Option<String>, reason: String) {
        self.dropped_nodes += 1;
        self.issues.push(FormatDropIssue {
            kind: "node".to_string(),
            canvas_id: canvas.to_string(),
            node_id: id,
            edge_id: None,
            field: None,
            reason,
        });
    }

    fn edge(&mut self, canvas: &str, id: Option<String>, reason: String) {
        self.dropped_edges += 1;
        self.issues.push(FormatDropIssue {
            kind: "edge".to_string(),
            canvas_id: canvas.to_string(),
            node_id: None,
            edge_id: id,
            field: None,
            reason,
        });
    }

    fn field(&mut self, canvas: &str, node: Option<String>, field: &str, reason: &str) {
        self.dropped_fields += 1;
        self.issues.push(FormatDropIssue {
            kind: "field".to_string(),
            canvas_id: canvas.to_string(),
            node_id: node,
            edge_id: None,
            field: Some(field.to_string()),
            reason: reason.to_string(),
        });
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatDropIssue {
    pub kind: String,
    pub canvas_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edge_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub reason: String,
}

#[derive(Debug, Error)]
pub enum CodecError {
    #[error("canvas.moka does not start with the MOKA magic bytes")]
    MagicInvalid,
    #[error("canvas.moka contains invalid BSON: {0}")]
    BsonInvalid(String),
    #[error("canvas.moka version \"{0}\" is not supported (expected \"v1\")")]
    VersionUnsupported(String),
    #[error("canvas.moka schema version {0} is not supported")]
    SchemaUnsupported(i32),
    #[error("canvas.moka is missing required field \"{0}\"")]
    FieldMissing(&'static str),
    #[error("canvas.moka resource path escapes the project root: {0}")]
    PathEscape(String),
    #[error("canvas.moka would be {actual} bytes, exceeding the {limit} byte limit")]
    TooLarge { actual: usize, limit: u64 },
}

impl CodecError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::MagicInvalid => "MOKA_MAGIC_INVALID",
            Self::BsonInvalid(_) => "MOKA_BSON_INVALID",
            Self::VersionUnsupported(_) => "MOKA_VERSION_UNSUPPORTED",
            Self::SchemaUnsupported(_) => "MOKA_VERSION_UNSUPPORTED",
            Self::FieldMissing(_) => "MOKA_FIELD_MISSING",
            Self::PathEscape(_) => "PATH_ESCAPE",
            Self::TooLarge { .. } => "MOKA_TOO_LARGE",
        }
    }
}

pub fn encode_moka_file(moka: &MokaFile, max_bytes: Option<u64>) -> Result<Vec<u8>, CodecError> {
    let bson =
        bson::serialize_to_vec(moka).map_err(|error| CodecError::BsonInvalid(error.to_string()))?;
    let mut bytes = Vec::with_capacity(4 + bson.len());
    bytes.extend_from_slice(&MOKA_MAGIC);
    bytes.extend_from_slice(&bson);
    if let Some(limit) = max_bytes {
        if bytes.len() as u64 > limit {
            return Err(CodecError::TooLarge {
                actual: bytes.len(),
                limit,
            });
        }
    }
    Ok(bytes)
}

pub fn decode_moka_file(bytes: &[u8]) -> Result<MokaFile, CodecError> {
    decode_moka_file_with_report(bytes).map(|(moka, _)| moka)
}

pub fn decode_moka_file_with_report(
    bytes: &[u8],
) -> Result<(MokaFile, FormatDropReport), CodecError> {
    if bytes.len() < 5 {
        return Err(CodecError::BsonInvalid(
            "canvas.moka is too small to be valid".into(),
        ));
    }
    if bytes[..4] != MOKA_MAGIC {
        return Err(CodecError::MagicInvalid);
    }
    let mut document: bson::Document = bson::deserialize_from_slice(&bytes[4..])
        .map_err(|error| CodecError::BsonInvalid(error.to_string()))?;
    settle_steps(&mut document);
    let mut report = FormatDropReport::default();
    discard_invalid_canvas_parts(&mut document, &mut report);
    let mut moka: MokaFile = bson::deserialize_from_document(document)
        .map_err(|error| CodecError::BsonInvalid(error.to_string()))?;

    if moka.version.is_empty() {
        return Err(CodecError::FieldMissing("version"));
    }
    if moka.version != MOKA_FILE_VERSION {
        return Err(CodecError::VersionUnsupported(moka.version));
    }
    if moka.metadata.id.is_empty() {
        return Err(CodecError::FieldMissing("metadata.id"));
    }
    for entry in moka.resources.all() {
        if !resource_path_valid(&entry.path) {
            return Err(CodecError::PathEscape(entry.path.clone()));
        }
    }
    for canvas in moka.canvas.iter_mut() {
        // The current schema and the one before it are read. A v3 canvas holds
        // no extension node, so upgrading it is one number: what it holds was
        // already decodable under this build's rules. Anything older would
        // need rules this build no longer carries, and anything newer says the
        // app was rolled back over a document this build cannot know.
        if !(CANVAS_SCHEMA_VERSION_MIN..=CANVAS_SCHEMA_VERSION).contains(&canvas.schema_version) {
            return Err(CodecError::SchemaUnsupported(canvas.schema_version));
        }
        canvas.schema_version = CANVAS_SCHEMA_VERSION;
        for node in canvas.nodes.iter_mut() {
            let stored = std::mem::take(&mut node.ports);
            node.ports = reconcile_ports(node.kind, &stored);
        }
    }
    // A story written by a newer build is refused rather than read as though
    // its words meant what this build's words mean, the way a timeline is.
    for story in moka.stories.iter().flatten() {
        if story.schema_version > STORY_SCHEMA_VERSION {
            return Err(CodecError::SchemaUnsupported(story.schema_version));
        }
    }
    Ok((moka, report))
}

fn discard_invalid_canvas_parts(document: &mut bson::Document, report: &mut FormatDropReport) {
    const CANVAS_FIELDS: &[&str] = &[
        "id",
        "name",
        "schemaVersion",
        "viewport",
        "nodes",
        "edges",
        "groups",
        "settings",
        "sessions",
        "folderId",
        "storyId",
    ];
    const NODE_FIELDS: &[&str] = &[
        "id",
        "kind",
        "title",
        "bounds",
        "zIndex",
        "ports",
        "data",
        "createdAt",
        "updatedAt",
        "story",
        "run",
        "runDismissed",
    ];
    const EDGE_FIELDS: &[&str] = &["id", "source", "target", "createdAt"];

    let Some(bson::Bson::Array(canvases)) = document.get_mut("canvas") else {
        return;
    };
    for canvas in canvases.iter_mut() {
        let bson::Bson::Document(canvas) = canvas else {
            continue;
        };
        let canvas_id = match canvas.get("id") {
            Some(bson::Bson::String(id)) => id.clone(),
            _ => "unknown".to_string(),
        };
        discard_unknown_fields(canvas, CANVAS_FIELDS, &canvas_id, None, report);
        if canvas
            .get("storyId")
            .is_some_and(|value| !matches!(value, bson::Bson::String(_)))
        {
            canvas.remove("storyId");
            report.field(&canvas_id, None, "storyId", "invalidField");
        }

        let mut dropped_nodes = std::collections::BTreeSet::new();
        if let Some(bson::Bson::Array(nodes)) = canvas.get_mut("nodes") {
            nodes.retain_mut(|value| {
                let bson::Bson::Document(node) = value else {
                    report.node(&canvas_id, None, "invalidNode".to_string());
                    return false;
                };
                let node_id = match node.get("id") {
                    Some(bson::Bson::String(id)) => Some(id.clone()),
                    _ => None,
                };
                discard_unknown_fields(node, NODE_FIELDS, &canvas_id, node_id.clone(), report);
                for field in ["story", "run"] {
                    let invalid = match node.get(field) {
                        None => false,
                        Some(bson::Bson::Document(held)) if field == "story" => {
                            bson::deserialize_from_document::<StoryNodeLink>(held.clone()).is_err()
                        }
                        Some(bson::Bson::Document(held)) => {
                            bson::deserialize_from_document::<RunStamp>(held.clone()).is_err()
                        }
                        Some(_) => true,
                    };
                    if invalid {
                        node.remove(field);
                        report.field(&canvas_id, node_id.clone(), field, "invalidField");
                    }
                }
                if node
                    .get("runDismissed")
                    .is_some_and(|value| !matches!(value, bson::Bson::String(_)))
                {
                    node.remove("runDismissed");
                    report.field(&canvas_id, node_id.clone(), "runDismissed", "invalidField");
                }
                if let Err(error) = bson::deserialize_from_document::<WorkflowNode>(node.clone()) {
                    dropped_nodes.extend(node_id.clone());
                    report.node(&canvas_id, node_id, error.to_string());
                    return false;
                }
                true
            });
        }

        let node_ids = canvas
            .get("nodes")
            .and_then(record_array)
            .map(|nodes| {
                nodes
                    .iter()
                    .filter_map(|value| record(Some(value)))
                    .filter_map(|node| match node.get("id") {
                        Some(bson::Bson::String(id)) => Some(id.clone()),
                        _ => None,
                    })
                    .collect::<std::collections::BTreeSet<_>>()
            })
            .unwrap_or_default();
        if let Some(bson::Bson::Array(edges)) = canvas.get_mut("edges") {
            edges.retain_mut(|value| {
                let bson::Bson::Document(edge) = value else {
                    report.edge(&canvas_id, None, "invalidEdge".to_string());
                    return false;
                };
                let edge_id = match edge.get("id") {
                    Some(bson::Bson::String(id)) => Some(id.clone()),
                    _ => None,
                };
                discard_unknown_fields(edge, EDGE_FIELDS, &canvas_id, None, report);
                let decoded = bson::deserialize_from_document::<WorkflowEdge>(edge.clone());
                match decoded {
                    Ok(decoded)
                        if node_ids.contains(&decoded.source.node_id)
                            && node_ids.contains(&decoded.target.node_id) =>
                    {
                        true
                    }
                    Ok(_) => {
                        report.edge(&canvas_id, edge_id, "danglingEdge".to_string());
                        false
                    }
                    Err(error) => {
                        report.edge(&canvas_id, edge_id, error.to_string());
                        false
                    }
                }
            });
        }
        if !dropped_nodes.is_empty() {
            if let Some(bson::Bson::Array(groups)) = canvas.get_mut("groups") {
                groups.retain_mut(|value| {
                    let bson::Bson::Document(group) = value else {
                        return true;
                    };
                    let group_id = match group.get("groupId") {
                        Some(bson::Bson::String(id)) => id.clone(),
                        _ => return true,
                    };
                    if dropped_nodes.contains(&group_id) {
                        report.field(&canvas_id, Some(group_id), "group", "danglingGroup");
                        return false;
                    }
                    if let Some(bson::Bson::Array(children)) = group.get_mut("childNodeIds") {
                        let before = children.len();
                        children.retain(|child| match child {
                            bson::Bson::String(id) => !dropped_nodes.contains(id),
                            _ => true,
                        });
                        if children.len() != before {
                            report.field(
                                &canvas_id,
                                Some(group_id),
                                "childNodeIds",
                                "danglingGroupMember",
                            );
                        }
                    }
                    true
                });
            }
        }
    }
}

fn discard_unknown_fields(
    held: &mut bson::Document,
    allowed: &[&str],
    canvas: &str,
    node: Option<String>,
    report: &mut FormatDropReport,
) {
    let unknown = held
        .keys()
        .filter(|key| !allowed.contains(&key.as_str()))
        .cloned()
        .collect::<Vec<_>>();
    for field in unknown {
        held.remove(&field);
        report.field(canvas, node.clone(), &field, "unknownField");
    }
}

fn record_array(value: &bson::Bson) -> Option<&Vec<bson::Bson>> {
    match value {
        bson::Bson::Array(values) => Some(values),
        _ => None,
    }
}

/// The steps an older document had settled, written into the field that holds
/// them now.
///
/// A story written before the room confirmed whole steps said the same thing
/// one place at a time: a chapter agreed to, a description agreed to, a clip
/// agreed to. Reading those back is what keeps a telling someone had finished
/// standing where they left it rather than at the first step of five — and it
/// is read here rather than in the client because what the server holds in
/// memory is what the client is shown. The same reading stands in
/// `src/shared/domain/codec.ts`, which is where it is written when a file is
/// read outside the server.
fn settle_steps(moka: &mut bson::Document) {
    let Some(bson::Bson::Array(stories)) = moka.get_mut("stories") else {
        return;
    };
    for story in stories.iter_mut() {
        let bson::Bson::Document(story) = story else {
            continue;
        };
        // A document that says which steps were settled is read as it stands.
        if story.contains_key("confirmedSteps") {
            continue;
        }
        let chapters = rows(story.get("chapters"));
        let elements = rows(story.get("elements"));
        let acts: Vec<&bson::Bson> = chapters
            .iter()
            .flat_map(|chapter| rows(record(Some(chapter)).and_then(|held| held.get("acts"))))
            .collect();
        let mut steps: Vec<&str> = Vec::new();
        if record(story.get("brief")).is_some_and(|brief| {
            matches!(brief.get("idea"), Some(bson::Bson::String(words)) if !words.trim().is_empty())
                || brief.contains_key("sourceAssetId")
        }) {
            steps.push("idea");
        }
        if !chapters.is_empty()
            && chapters
                .iter()
                .all(|chapter| said(record(Some(chapter)), "synopsisConfirmed"))
        {
            steps.push("outline");
        }
        if !elements.is_empty()
            && elements.iter().all(|element| {
                let held = record(Some(element));
                said(held, "descriptionConfirmed")
                    && said(record(held.and_then(|each| each.get("main"))), "confirmed")
                    && match held.and_then(|each| each.get("turnaround")) {
                        None | Some(bson::Bson::Null) => true,
                        other => said(record(other), "confirmed"),
                    }
            })
        {
            steps.push("elements");
        }
        if !acts.is_empty()
            && acts.iter().all(|act| {
                let held = record(Some(act));
                said(held, "videoConfirmed")
                    && !rows(
                        record(held.and_then(|each| each.get("video")))
                            .and_then(|video| video.get("takes")),
                    )
                    .is_empty()
            })
        {
            steps.push("storyboard");
        }
        story.insert(
            "confirmedSteps",
            bson::Bson::Array(
                steps
                    .into_iter()
                    .map(|step| bson::Bson::String(step.into()))
                    .collect(),
            ),
        );
    }
}

/// A record, where the value is one.
fn record(value: Option<&bson::Bson>) -> Option<&bson::Document> {
    match value {
        Some(bson::Bson::Document(held)) => Some(held),
        _ => None,
    }
}

/// The entries of an array, where the value is one; nothing otherwise.
fn rows(value: Option<&bson::Bson>) -> Vec<&bson::Bson> {
    match value {
        Some(bson::Bson::Array(held)) => held.iter().collect(),
        _ => Vec::new(),
    }
}

/// Whether a record says true of a field: the old documents' way of agreeing.
fn said(held: Option<&bson::Document>, key: &str) -> bool {
    held.is_some_and(|held| matches!(held.get(key), Some(bson::Bson::Boolean(true))))
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN: &[u8] = include_bytes!("../../../fixtures/minimal.canvas.moka");

    #[test]
    fn keeps_a_re_save_byte_canonical() {
        let once = encode_moka_file(&decode_moka_file(GOLDEN).unwrap(), None).unwrap();
        let twice = encode_moka_file(&decode_moka_file(&once).unwrap(), None).unwrap();
        assert_eq!(once, twice);
    }

    /// Ports are derived data: the table wins for every port it knows, and a
    /// port it does not know stays behind the table's own.
    #[test]
    fn reads_ports_from_the_table_and_keeps_one_it_does_not_know() {
        let mut moka = decode_moka_file(GOLDEN).unwrap();
        let node = &mut moka.canvas[0].nodes[0];
        let kind = node.kind;
        node.ports = vec![crate::domain::PortDefinition {
            id: "handAdded".into(),
            direction: crate::domain::PortDirection::Input,
            data_types: vec![crate::domain::DataType::Text],
            required: false,
            cardinality: crate::domain::Cardinality::One,
            label: "Hand added".into(),
        }];
        let bytes = encode_moka_file(&moka, None).unwrap();

        let read = decode_moka_file(&bytes).unwrap();
        let ports = &read.canvas[0].nodes[0].ports;
        let mut expected: Vec<String> = crate::domain::derive_ports(kind)
            .into_iter()
            .map(|port| port.id)
            .collect();
        expected.push("handAdded".into());
        assert_eq!(
            ports.iter().map(|port| port.id.clone()).collect::<Vec<_>>(),
            expected
        );
    }

    #[test]
    fn refuses_a_canvas_schema_that_is_not_the_current_one_or_the_one_before() {
        for version in [CANVAS_SCHEMA_VERSION_MIN - 1, CANVAS_SCHEMA_VERSION + 1] {
            let mut moka = decode_moka_file(GOLDEN).unwrap();
            moka.canvas[0].schema_version = version;
            let bytes = encode_moka_file(&moka, None).unwrap();
            assert_eq!(
                decode_moka_file(&bytes).unwrap_err().code(),
                "MOKA_VERSION_UNSUPPORTED"
            );
        }
    }

    #[test]
    fn a_canvas_of_the_previous_schema_is_read_and_written_as_the_current_one() {
        let mut moka = decode_moka_file(GOLDEN).unwrap();
        moka.canvas[0].schema_version = CANVAS_SCHEMA_VERSION_MIN;
        let bytes = encode_moka_file(&moka, None).unwrap();
        let read = decode_moka_file(&bytes).unwrap();
        assert_eq!(read.canvas[0].schema_version, CANVAS_SCHEMA_VERSION);
    }

    #[test]
    fn drops_only_the_parts_of_an_old_canvas_it_cannot_read() {
        let moka = decode_moka_file(GOLDEN).unwrap();
        let valid_id = moka.canvas[0].nodes[0].id.clone();
        let bytes = encode_moka_file(&moka, None).unwrap();
        let mut document: bson::Document = bson::deserialize_from_slice(&bytes[4..]).unwrap();
        let canvas = document
            .get_mut("canvas")
            .unwrap()
            .as_array_mut()
            .unwrap()
            .first_mut()
            .unwrap()
            .as_document_mut()
            .unwrap();
        let nodes = canvas.get_mut("nodes").unwrap().as_array_mut().unwrap();
        let original_count = nodes.len();
        let mut unknown = nodes[0].as_document().unwrap().clone();
        unknown.insert("id", "future-node");
        unknown.insert("kind", "futureKind");
        nodes.push(bson::Bson::Document(unknown));
        let valid = nodes[0].as_document_mut().unwrap();
        valid.insert("story", 42);
        valid.insert("legacyField", "discard me");
        canvas
            .get_mut("edges")
            .unwrap()
            .as_array_mut()
            .unwrap()
            .push(bson::bson!({
                "id": "future-edge",
                "source": {"nodeId": valid_id, "portId": "text"},
                "target": {"nodeId": "future-node", "portId": "text"},
                "createdAt": "2026-01-01T00:00:00Z"
            }));
        let mut damaged = MOKA_MAGIC.to_vec();
        damaged.extend(bson::serialize_to_vec(&document).unwrap());

        let (read, report) = decode_moka_file_with_report(&damaged).unwrap();
        assert_eq!(read.canvas[0].nodes.len(), original_count);
        assert!(!read.canvas[0]
            .edges
            .iter()
            .any(|edge| edge.id == "future-edge"));
        assert_eq!(report.dropped_nodes, 1);
        assert_eq!(report.dropped_edges, 1);
        assert_eq!(report.dropped_fields, 2);
        assert!(report
            .issues
            .iter()
            .any(|issue| issue.reason == "unknownField"));
        assert_eq!(read.canvas[0].nodes[0].story, None);
    }
}
