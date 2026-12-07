//! Stable, byte-for-byte input identities for canvas runs.
//!
//! The digest is over the same prepared request an executor receives. In
//! particular, generation parameters and routing are prepared by the Gateway
//! before these lines are built; this module never resolves a default model or
//! merges a preference on its own.

use super::{ExecutionRequest, WorkflowValue};
use crate::domain::WorkflowNode;
use serde_json::Value;
use std::collections::BTreeMap;

pub const DIGEST_VERSION: &str = "canvas-run-digest:v1";
pub const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
pub const FNV_PRIME: u64 = 0x00000100000001b3;

/// FNV-1a 64 over UTF-8 bytes, with the algorithm name made explicit so a
/// future digest version cannot be mistaken for this one.
pub fn fnv1a64(text: &str) -> String {
    let mut hash = FNV_OFFSET_BASIS;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("fnv1a64:{hash:016x}")
}

/// JSON with recursively sorted object keys and JSON's own string escaping.
/// Array order is significant and is therefore retained.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::String(value) => serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into()),
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(values) => {
            let sorted: BTreeMap<&String, &Value> = values.iter().collect();
            format!(
                "{{{}}}",
                sorted
                    .into_iter()
                    .map(|(key, value)| format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_else(|_| "\"\"".into()),
                        canonical_json(value)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
    }
}

pub fn digest_lines(lines: &[String]) -> String {
    fnv1a64(&lines.join("\n"))
}

/// The normalized request behind one scheduled step. Layout, titles, colours,
/// groups, timestamps and story targets never enter these lines. Port names
/// and binding names are sorted; values within one port retain request order.
pub fn normalized_lines(node: &WorkflowNode, request: &ExecutionRequest) -> Vec<String> {
    let mut lines = vec![
        DIGEST_VERSION.to_string(),
        format!("kind:{}", node.kind.as_str()),
    ];
    lines.push(format!(
        "contract:{}",
        request
            .extension
            .as_ref()
            .map(|extension| extension.contract_hash.as_str())
            .unwrap_or_default()
    ));

    if let (Some(spec), Some(generation)) = (&node.data.generation, &request.generation) {
        let prepared = request.prepared_generation.as_ref();
        let generation_line = serde_json::json!({
            "capability": generation.capability.as_str(),
            "configId": prepared.map(|prepared| prepared.model.config_id.as_str()).unwrap_or_default(),
            "inputMode": spec.input_mode,
            "mode": generation.text_param("mode"),
            "model": prepared.map(|prepared| prepared.model.model.as_str()).unwrap_or(&generation.model),
            "prompt": generation.prompt,
            "scene": prepared.and_then(|prepared| prepared.model.scene),
            "system": generation.system,
        });
        lines.push(format!("generation:{}", canonical_json(&generation_line)));
        for (key, value) in &generation.params {
            lines.push(format!("param:{key}={}", canonical_json(value)));
        }
        for (index, input) in generation.inputs.iter().enumerate() {
            lines.push(format!(
                "reference:{}={}",
                input.role.as_str(),
                input.asset_id
            ));
            if input.window.is_some() || input.frame.is_some() {
                lines.push(format!(
                    "referenceOption:{index}={}",
                    canonical_json(&serde_json::json!({
                        "frame": input.frame.map(|frame| frame.as_str()),
                        "window": input.window,
                    }))
                ));
            }
        }
    } else {
        lines.push(format!(
            "operation:{}:{}",
            request.operation_type,
            canonical_json(&request.parameters)
        ));
    }

    if let Some(extension) = &request.extension {
        for (slot, binding) in &extension.bindings {
            lines.push(format!("binding:{slot}={binding}"));
        }
    }

    for (port, values) in &request.inputs {
        for value in values {
            let (source, value) = match value {
                WorkflowValue::Text { text, source } => {
                    (source, serde_json::json!({"kind": "text", "text": text}))
                }
                WorkflowValue::Media {
                    media_type,
                    asset_id,
                    source,
                } => (
                    source,
                    serde_json::json!({
                        "assetId": asset_id,
                        "kind": "media",
                        "mediaType": media_type.as_str(),
                    }),
                ),
                WorkflowValue::Artifact {
                    asset_id,
                    media_type,
                    source,
                } => (
                    source,
                    serde_json::json!({
                        "assetId": asset_id,
                        "kind": "artifact",
                        "mediaType": media_type.map(|kind| kind.as_str()),
                    }),
                ),
            };
            lines.push(format!(
                "edge:{}<-{}:{}:{}",
                port,
                source.node_id,
                source.port_id,
                canonical_json(&value)
            ));
        }
    }
    lines
}

pub fn execution_digest(node: &WorkflowNode, request: &ExecutionRequest) -> String {
    digest_lines(&normalized_lines(node, request))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::commands::make_node;
    use crate::domain::{Capability, GenerationInputMode, GenerationSpec, NodeData, NodeKind};
    use crate::generate::DeltaSink;
    use crate::generate::GenerateRequest;
    use crate::workflow::{ExtensionInvocation, LogSink};
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        fnv1a64: FnvFixture,
        canonical_json: Vec<JsonFixture>,
        cases: Vec<LineFixture>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FnvFixture {
        offset_basis: String,
        prime: String,
        vectors: Vec<VectorFixture>,
    }

    #[derive(Deserialize)]
    struct VectorFixture {
        utf8: String,
        digest: String,
    }

    #[derive(Deserialize)]
    struct JsonFixture {
        value: Value,
        expected: String,
    }

    #[derive(Deserialize)]
    struct LineFixture {
        lines: Vec<String>,
        digest: String,
    }

    /// The one shared contract, as this build computes it.
    ///
    /// Rust is the authority for the file: the TypeScript runner reads the same
    /// JSON and never normalizes on its own, so a change here is a change to
    /// both languages at once. `UPDATE_FIXTURES=1` rewrites the file; every
    /// other run checks that what is committed is still what this build makes.
    fn fixture() -> Value {
        let vectors = [
            "",
            "a",
            "foobar",
            DIGEST_VERSION,
            "灯火\n\"quoted\"\\",
            "🎬 canvas",
            "{\"a\":1,\"b\":[2,3]}",
        ]
        .into_iter()
        .map(|utf8| serde_json::json!({"utf8": utf8, "digest": fnv1a64(utf8)}))
        .collect::<Vec<_>>();
        let values = [
            serde_json::json!({}),
            serde_json::json!([]),
            serde_json::json!(null),
            serde_json::json!(true),
            serde_json::json!(-12),
            serde_json::json!("灯火\n\"q\""),
            serde_json::json!({"b": 1, "a": {"d": [3, 2, 1], "c": null}}),
            serde_json::json!([{"z": 1, "y": 2}, {"a": "b"}]),
            serde_json::json!({"é": 1, "e": 2, "Z": 3, "a": 4}),
        ];
        let canonical = values
            .into_iter()
            .map(|value| {
                let expected = canonical_json(&value);
                serde_json::json!({"value": value, "expected": expected})
            })
            .collect::<Vec<_>>();
        let cases = [
            vec![],
            vec![String::new()],
            vec!["one".to_string(), "two".to_string()],
            vec![
                DIGEST_VERSION.to_string(),
                "kind:image".to_string(),
                "contract:".to_string(),
                "generation:{\"capability\":\"image\"}".to_string(),
                "param:seed=7".to_string(),
                "reference:reference=asset-1".to_string(),
                "edge:text<-node-a:out:{\"kind\":\"text\",\"text\":\"灯火\"}".to_string(),
            ],
        ]
        .into_iter()
        .map(|lines| {
            let digest = digest_lines(&lines);
            serde_json::json!({"lines": lines, "digest": digest})
        })
        .collect::<Vec<_>>();
        serde_json::json!({
            "fnv1a64": {
                "offsetBasis": format!("{FNV_OFFSET_BASIS:x}"),
                "prime": format!("{FNV_PRIME:x}"),
                "vectors": vectors,
            },
            "canonicalJson": canonical,
            "cases": cases,
        })
    }

    fn fixture_path() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("fixtures")
            .join("canvas-run-digest.json")
    }

    #[test]
    fn the_shared_fixture_pins_fnv_canonical_json_and_normalized_lines() {
        let fixture: Fixture =
            serde_json::from_str(include_str!("../../../fixtures/canvas-run-digest.json"))
                .expect("the cross-language digest fixture is valid");
        assert_eq!(fixture.fnv1a64.offset_basis, "cbf29ce484222325");
        assert_eq!(fixture.fnv1a64.prime, "100000001b3");
        for vector in fixture.fnv1a64.vectors {
            assert_eq!(fnv1a64(&vector.utf8), vector.digest);
        }
        for case in fixture.canonical_json {
            assert_eq!(canonical_json(&case.value), case.expected);
        }
        for case in fixture.cases {
            assert_eq!(digest_lines(&case.lines), case.digest);
        }
    }

    /// The committed file is what this build generates, or the TypeScript
    /// runner is being handed a contract Rust no longer keeps.
    #[test]
    fn the_shared_fixture_is_what_this_build_generates() {
        let generated = fixture();
        if std::env::var("UPDATE_FIXTURES").is_ok_and(|value| !value.trim().is_empty()) {
            let mut text =
                serde_json::to_string_pretty(&generated).expect("the fixture is serializable");
            text.push('\n');
            std::fs::write(fixture_path(), text).expect("the fixture is written");
        }
        let on_disk = std::fs::read_to_string(fixture_path()).expect("the fixture is on disk");
        let held: Value = serde_json::from_str(&on_disk).expect("the fixture is valid JSON");
        assert_eq!(
            held, generated,
            "run `UPDATE_FIXTURES=1 cargo test -p moka-canvas workflow::digest` to regenerate it"
        );
    }

    fn request(node: &WorkflowNode) -> ExecutionRequest {
        ExecutionRequest {
            run_id: "run-1".into(),
            canvas_id: "canvas-1".into(),
            node_id: node.id.clone(),
            operation_type: "generate.image".into(),
            parameters: Value::Null,
            inputs: BTreeMap::new(),
            generation: node.data.generation.as_ref().map(|spec| GenerateRequest {
                capability: spec.capability,
                model: spec.model.clone(),
                prompt: spec.prompt.clone(),
                params: spec
                    .params
                    .as_ref()
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default(),
                ..GenerateRequest::default()
            }),
            prepared_generation: None,
            extension: None,
            resumed: false,
            deltas: DeltaSink::default(),
            logs: LogSink::default(),
        }
    }

    #[test]
    fn layout_titles_and_story_targets_are_not_digest_inputs() {
        let mut node = make_node(NodeKind::Image, "Original".into(), 0.0, 0.0);
        node.data = NodeData {
            generation: Some(GenerationSpec {
                capability: Capability::Image,
                input_mode: GenerationInputMode::Upstream,
                prompt: "a lantern\n\"灯火\"".into(),
                ..GenerationSpec::default()
            }),
            ..NodeData::default()
        };
        let before = execution_digest(&node, &request(&node));
        node.title = "Renamed".into();
        node.bounds.x = 999.0;
        node.bounds.width = 640.0;
        node.data.color = Some("red".into());
        node.data.story_id = Some("another-story".into());
        assert_eq!(execution_digest(&node, &request(&node)), before);
    }

    #[test]
    fn bindings_are_sorted_while_same_port_input_order_is_retained() {
        let node = make_node(NodeKind::Extension, "Extension".into(), 0.0, 0.0);
        let mut request = request(&node);
        request.operation_type = "extension".into();
        request.extension = Some(ExtensionInvocation {
            extension_id: "extension".into(),
            definition_version: 1,
            api_version: 1,
            contract_hash: "contract".into(),
            bindings: BTreeMap::from([("z".into(), "last".into()), ("a".into(), "first".into())]),
            node_title: "Excluded".into(),
            ports: Vec::new(),
        });
        let source = super::super::ValueProvenance {
            node_id: "source".into(),
            port_id: "out".into(),
        };
        request.inputs.insert(
            "text".into(),
            vec![
                WorkflowValue::Text {
                    text: "first".into(),
                    source: source.clone(),
                },
                WorkflowValue::Text {
                    text: "second".into(),
                    source,
                },
            ],
        );
        let lines = normalized_lines(&node, &request);
        assert!(
            lines
                .iter()
                .position(|line| line == "binding:a=first")
                .unwrap()
                < lines
                    .iter()
                    .position(|line| line == "binding:z=last")
                    .unwrap()
        );
        assert!(
            lines
                .iter()
                .position(|line| line.contains("first"))
                .unwrap()
                < lines
                    .iter()
                    .position(|line| line.contains("second"))
                    .unwrap()
        );
    }
}
