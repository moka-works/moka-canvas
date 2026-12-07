//! The batch tools an outside caller has: `canvas.run_plan` reads what the
//! interface's own dialog reads, `canvas.run_batch` starts ordinary runs from
//! a confirmed plan, and `canvas.cancel_batch` stops them.

use axum::body::{to_bytes, Body};
use axum::http::{header, Request, StatusCode};
use moka_canvas::api::ApiState;
use moka_canvas::config::{parse_test_config, AppConfig, RuntimeMode};
use serde_json::{json, Value};
use std::path::Path;
use tower::ServiceExt;

fn test_app(root: &Path) -> axum::Router {
    let config: AppConfig = parse_test_config(root);
    let metadata_dir = config
        .metadata
        .dir
        .clone()
        .expect("the test configuration sets a metadata directory");
    let state = ApiState::new(config, RuntimeMode::Web, &metadata_dir).expect("the store opens");
    moka_canvas::server::router(state)
}

async fn body_json(response: axum::http::Response<Body>) -> Value {
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&bytes).expect("response body must be JSON")
}

fn json_request(method: &str, uri: &str, payload: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&payload).unwrap()))
        .unwrap()
}

async fn create_project(app: &axum::Router, directory: &Path) -> Value {
    let response = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/projects",
            json!({"directory": directory.to_string_lossy(), "name": "Batch tools"}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    body_json(response).await
}

async fn current(app: &axum::Router) -> Value {
    body_json(
        app.clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/projects/current")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await
}

async fn apply(app: &axum::Router, commands: Value) -> Value {
    let revision = current(app).await["moka"]["metadata"]["revision"]
        .as_i64()
        .unwrap();
    let response = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/projects/current/commands",
            json!({"expectedRevision": revision, "commands": commands}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    body_json(response).await
}

/// A tool call the way the interface's own assistant makes it.
async fn call_tool(app: &axum::Router, name: &str, input: Value) -> (StatusCode, Value) {
    call_tool_with(app, name, input, true).await
}

async fn call_tool_with(
    app: &axum::Router,
    name: &str,
    input: Value,
    acknowledge_risk: bool,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(json_request(
            "POST",
            &format!("/api/v1/agent/tools/{name}"),
            json!({"actor": "ui", "acknowledgeRisk": acknowledge_risk, "input": input}),
        ))
        .await
        .unwrap();
    let status = response.status();
    (status, body_json(response).await)
}

/// The plan the interface's own batch dialog reads.
async fn route_plan(app: &axum::Router, canvas_id: &str, scope: Value, mode: &str) -> Value {
    let response = app
        .clone()
        .oneshot(json_request(
            "POST",
            "/api/v1/projects/current/canvas/batch/plan",
            json!({"canvasId": canvas_id, "scope": scope, "mode": mode}),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    body_json(response).await
}

fn text_node(id: &str, content: &str) -> Value {
    json!({
        "id": id,
        "kind": "text",
        "title": "Script",
        "bounds": { "x": 0.0, "y": 0.0, "width": 280.0, "height": 200.0 },
        "zIndex": 0,
        "ports": [
            { "id": "out", "direction": "output", "dataTypes": ["text"], "required": false, "cardinality": "one", "label": "Text" }
        ],
        "data": { "content": content },
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z"
    })
}

fn operation_node(id: &str, parameters: Value) -> Value {
    json!({
        "id": id,
        "kind": "operation",
        "title": "Join",
        "bounds": { "x": 420.0, "y": 0.0, "width": 300.0, "height": 220.0 },
        "zIndex": 0,
        "ports": [
            { "id": "text", "direction": "input", "dataTypes": ["text"], "required": false, "cardinality": "many", "label": "Text" },
            { "id": "out", "direction": "output", "dataTypes": ["text", "image", "audio", "video"], "required": false, "cardinality": "many", "label": "Result" }
        ],
        "data": {
            "operationType": "deterministic.text",
            "executorKey": "deterministic",
            "parameters": parameters,
            "resultSlots": [],
            "resultNodeIds": []
        },
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z"
    })
}

fn edge(id: &str, source: (&str, &str), target: (&str, &str)) -> Value {
    json!({
        "id": id,
        "source": { "nodeId": source.0, "portId": source.1 },
        "target": { "nodeId": target.0, "portId": target.1 },
        "createdAt": "2026-01-01T00:00:00Z"
    })
}

async fn runs(app: &axum::Router) -> Vec<Value> {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/projects/current/runs")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    body_json(response).await.as_array().unwrap().clone()
}

async fn run_state(app: &axum::Router, run_id: &str) -> Value {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/v1/projects/current/runs/{run_id}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    body_json(response).await
}

fn is_terminal(run: &Value) -> bool {
    !matches!(run["status"].as_str(), Some("queued") | Some("running"))
}

async fn wait_for_terminal(app: &axum::Router, run_id: &str) -> Value {
    for _ in 0..400 {
        let run = run_state(app, run_id).await;
        if is_terminal(&run) {
            return run;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("run {run_id} did not reach a terminal state");
}

/// Two operation cards reading their own words, neither reading the other.
async fn two_independent_cards(app: &axum::Router, canvas_id: &str, slow: Value, fast: Value) {
    apply(
        app,
        json!([
            { "type": "addNode", "canvasId": canvas_id, "node": text_node("n-text-a", "The lake is quiet.") },
            { "type": "addNode", "canvasId": canvas_id, "node": text_node("n-text-b", "The keeper listens.") },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-slow", slow) },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-fast", fast) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-a", ("n-text-a", "out"), ("n-slow", "text")) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-b", ("n-text-b", "out"), ("n-fast", "text")) }
        ]),
    )
    .await;
}

#[tokio::test]
async fn the_plan_tool_answers_what_the_interface_reads_and_starts_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path());
    let created = create_project(&app, &temp.path().join("project")).await;
    let canvas_id = created["moka"]["canvas"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    two_independent_cards(&app, &canvas_id, json!({}), json!({})).await;

    let scope = json!({"kind": "nodes", "nodeIds": ["n-slow", "n-fast"]});
    let (status, planned) = call_tool(
        &app,
        "canvas.run_plan",
        json!({"canvasId": canvas_id, "scope": scope, "mode": "all"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    assert_eq!(planned["kind"], "command");
    let tool_plan = planned["data"].clone();

    let route = route_plan(&app, &canvas_id, scope.clone(), "all").await;

    // The same planner, so the same answer: everything but the id, which is
    // each reading's own.
    for key in [
        "canvasId",
        "documentRevision",
        "modelsRevision",
        "planDigest",
        "scope",
        "mode",
        "items",
        "skipped",
        "blocked",
        "nativeCallsByModel",
        "extensionNodes",
        "addedUpstream",
        "maxConcurrentRuns",
    ] {
        assert_eq!(
            tool_plan[key], route[key],
            "{key} differs between the two reads"
        );
    }
    assert_ne!(
        tool_plan["planId"], route["planId"],
        "each reading is its own plan"
    );
    assert!(tool_plan["planDigest"]
        .as_str()
        .unwrap()
        .starts_with("fnv1a64:"));
    assert!(tool_plan["modelsRevision"].as_u64().is_some());

    // A reading: nothing was reserved and nothing was started.
    assert!(runs(&app).await.is_empty());
}

#[tokio::test]
async fn a_stale_plan_is_refused_before_anything_is_started() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path());
    let created = create_project(&app, &temp.path().join("project")).await;
    let canvas_id = created["moka"]["canvas"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    two_independent_cards(&app, &canvas_id, json!({}), json!({})).await;

    let scope = json!({"kind": "nodes", "nodeIds": ["n-slow", "n-fast"]});
    let (_, planned) = call_tool(
        &app,
        "canvas.run_plan",
        json!({"canvasId": canvas_id, "scope": scope, "mode": "all"}),
    )
    .await;
    let plan = planned["data"].clone();
    let confirmed = json!({
        "canvasId": canvas_id,
        "planId": plan["planId"],
        "planDigest": plan["planDigest"],
        "documentRevision": plan["documentRevision"],
    });

    // A plan id this server never handed out describes nothing at all.
    let (status, refused) = call_tool(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": "plan-made-up",
            "planDigest": plan["planDigest"],
            "documentRevision": plan["documentRevision"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "CANVAS_BATCH_PLAN_STALE");
    assert!(runs(&app).await.is_empty());

    // The document moves after the confirmation: a card is added.
    apply(
        &app,
        json!([
            { "type": "addNode", "canvasId": canvas_id, "node": text_node("n-extra", "Later.") }
        ]),
    )
    .await;

    let (status, refused) = call_tool(&app, "canvas.run_batch", confirmed).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "CANVAS_BATCH_PLAN_STALE");
    assert_eq!(refused["details"]["planId"], plan["planId"]);
    assert!(
        refused["details"]["retryable"] == json!(true),
        "a stale plan says to read it again: {refused}"
    );
    assert!(
        runs(&app).await.is_empty(),
        "a refused batch spends nothing and starts nothing"
    );
}

#[tokio::test]
async fn a_plan_with_nothing_to_run_is_refused() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path());
    let created = create_project(&app, &temp.path().join("project")).await;
    let canvas_id = created["moka"]["canvas"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    two_independent_cards(&app, &canvas_id, json!({}), json!({})).await;

    // A text card has no executor, so the plan holds nothing to run.
    let (status, planned) = call_tool(
        &app,
        "canvas.run_plan",
        json!({
            "canvasId": canvas_id,
            "scope": {"kind": "nodes", "nodeIds": ["n-text-a"]},
            "mode": "all"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    assert_eq!(planned["data"]["items"], json!([]));

    let (status, refused) = call_tool(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": planned["data"]["planId"],
            "planDigest": planned["data"]["planDigest"],
            "documentRevision": planned["data"]["documentRevision"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert_eq!(refused["code"], "CANVAS_BATCH_EMPTY");
    assert!(runs(&app).await.is_empty());
}

#[tokio::test]
async fn a_started_batch_drives_ordinary_runs_in_dependency_order() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path());
    let created = create_project(&app, &temp.path().join("project")).await;
    let canvas_id = created["moka"]["canvas"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // A chain: the second card reads the first card's answer.
    apply(
        &app,
        json!([
            { "type": "addNode", "canvasId": canvas_id, "node": text_node("n-text", "The lake is quiet.") },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-first", json!({})) },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-second", json!({})) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-1", ("n-text", "out"), ("n-first", "text")) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-2", ("n-first", "out"), ("n-second", "text")) }
        ]),
    )
    .await;

    let (status, planned) = call_tool(
        &app,
        "canvas.run_plan",
        json!({
            "canvasId": canvas_id,
            "scope": {"kind": "nodes", "nodeIds": ["n-second"]},
            "mode": "all"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    let plan = planned["data"].clone();
    let items = plan["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "{plan}");
    assert_eq!(items[0]["nodeId"], "n-first");
    assert_eq!(items[1]["nodeId"], "n-second");
    assert_eq!(items[1]["dependencies"], json!(["n-first"]));

    let (status, started) = call_tool(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": plan["planId"],
            "planDigest": plan["planDigest"],
            "documentRevision": plan["documentRevision"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let batch = started["data"].clone();
    assert!(batch["batchId"].as_str().is_some());
    // The plan it used is answered whole, and the reader's is the one it used.
    assert_eq!(batch["plan"]["planDigest"], plan["planDigest"]);
    assert_eq!(batch["plan"]["items"], plan["items"]);
    // It answers at once: the upstream run is started, the reader waits on it.
    assert_eq!(batch["queued"], json!(["n-second"]));
    let first_run = batch["runs"][0]["runId"].as_str().unwrap().to_string();
    assert_eq!(batch["runs"][0]["nodeId"], "n-first");
    assert_eq!(batch["runs"].as_array().unwrap().len(), 1);

    let ended = wait_for_terminal(&app, &first_run).await;
    assert_eq!(ended["status"], "succeeded");
    assert_eq!(ended["requestedNodeIds"], json!(["n-first"]));

    // The reader is submitted once what it reads has landed, as a run of its
    // own — the batch never became a second executor.
    let mut second_run = None;
    for _ in 0..400 {
        if let Some(run) = runs(&app)
            .await
            .into_iter()
            .find(|run| run["requestedNodeIds"] == json!(["n-second"]))
        {
            second_run = Some(run);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let second_run = second_run.expect("the reader's own run was started");
    assert_ne!(second_run["id"], first_run);
    let ended = wait_for_terminal(&app, second_run["id"].as_str().unwrap()).await;
    assert_eq!(ended["status"], "succeeded");
    assert_eq!(
        ended["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["nodeId"] == "n-second")
            .unwrap()["outputText"],
        json!("The lake is quiet."),
        "the reader answered from the answer its upstream landed"
    );
}

#[tokio::test]
async fn the_cancel_tool_stops_a_batch_and_keeps_what_landed() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path());
    let created = create_project(&app, &temp.path().join("project")).await;
    let canvas_id = created["moka"]["canvas"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // One card nobody waits on, and a chain whose reader cannot start until
    // the slow card above it has answered.
    apply(
        &app,
        json!([
            { "type": "addNode", "canvasId": canvas_id, "node": text_node("n-text-a", "The lake is quiet.") },
            { "type": "addNode", "canvasId": canvas_id, "node": text_node("n-text-b", "The keeper listens.") },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-fast", json!({})) },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-slow", json!({"delayMs": 8000})) },
            { "type": "addNode", "canvasId": canvas_id, "node": operation_node("n-reader", json!({})) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-a", ("n-text-a", "out"), ("n-slow", "text")) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-b", ("n-text-b", "out"), ("n-fast", "text")) },
            { "type": "addEdge", "canvasId": canvas_id, "edge": edge("e-c", ("n-slow", "out"), ("n-reader", "text")) }
        ]),
    )
    .await;

    // A first batch that runs to the end, so there is something already done
    // to keep.
    let (status, planned) = call_tool(
        &app,
        "canvas.run_plan",
        json!({
            "canvasId": canvas_id,
            "scope": {"kind": "nodes", "nodeIds": ["n-fast"]},
            "mode": "all"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    let plan = planned["data"].clone();
    let (status, started) = call_tool(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": plan["planId"],
            "planDigest": plan["planDigest"],
            "documentRevision": plan["documentRevision"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let fast_run = started["data"]["runs"][0]["runId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        wait_for_terminal(&app, &fast_run).await["status"],
        "succeeded"
    );

    // A second batch over the chain, cancelled while the slow card is working.
    let (status, planned) = call_tool(
        &app,
        "canvas.run_plan",
        json!({
            "canvasId": canvas_id,
            "scope": {"kind": "nodes", "nodeIds": ["n-reader"]},
            "mode": "all"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    let plan = planned["data"].clone();
    let (status, started) = call_tool(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": plan["planId"],
            "planDigest": plan["planDigest"],
            "documentRevision": plan["documentRevision"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let batch_id = started["data"]["batchId"].as_str().unwrap().to_string();
    assert_eq!(started["data"]["queued"], json!(["n-reader"]));
    let slow_run = started["data"]["runs"][0]["runId"]
        .as_str()
        .unwrap()
        .to_string();

    let (status, cancelled) = call_tool(
        &app,
        "canvas.cancel_batch",
        json!({"batchId": batch_id.clone()}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    assert_eq!(cancelled["data"]["batchId"], json!(batch_id));
    let items = cancelled["data"]["items"].as_array().unwrap();
    let reader = items
        .iter()
        .find(|item| item["nodeId"] == "n-reader")
        .expect("the reader is in the batch");
    assert_eq!(
        reader["status"], "cancelled",
        "a node that was never submitted is cancelled outright: {reader}"
    );
    assert!(
        reader.get("runId").is_none(),
        "nothing was ever started for it: {reader}"
    );
    let slow = items
        .iter()
        .find(|item| item["nodeId"] == "n-slow")
        .expect("the slow card is in the batch");
    assert!(
        matches!(slow["status"].as_str(), Some("running") | Some("cancelled")),
        "a running node goes through the ordinary run's own cancel: {slow}"
    );
    assert!(cancelled["data"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|run| run["runId"] == json!(slow_run) && run["outcome"] == "cancelRequested"));

    // The slow run ends cancelled, and the reader was never asked for at all.
    let ended = wait_for_terminal(&app, &slow_run).await;
    assert_eq!(ended["status"], "cancelled");
    assert!(
        !runs(&app)
            .await
            .iter()
            .any(|run| run["requestedNodeIds"] == json!(["n-reader"])),
        "a cancelled node costs nothing"
    );

    // Nothing already done is rolled back.
    let opened = current(&app).await;
    let fast = opened["moka"]["canvas"][0]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["id"] == "n-fast")
        .unwrap();
    assert_eq!(
        fast["data"]["resultSlots"][0]["text"],
        json!("The keeper listens.")
    );

    // A batch nobody started is not one this server can cancel.
    let (status, refused) = call_tool(
        &app,
        "canvas.cancel_batch",
        json!({"batchId": "batch-made-up"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert_eq!(refused["code"], "CANVAS_BATCH_NOT_FOUND");
}

#[tokio::test]
async fn the_batch_tools_are_guarded_by_the_risk_they_carry() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path());
    let created = create_project(&app, &temp.path().join("project")).await;
    let canvas_id = created["moka"]["canvas"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    two_independent_cards(&app, &canvas_id, json!({}), json!({})).await;

    // Reading a plan costs nothing, so it needs no acknowledgement.
    let (status, planned) = call_tool_with(
        &app,
        "canvas.run_plan",
        json!({
            "canvasId": canvas_id,
            "scope": {"kind": "nodes", "nodeIds": ["n-slow", "n-fast"]},
            "mode": "all"
        }),
        false,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{planned}");
    let plan = planned["data"].clone();

    // A batch spends, so it is refused before anything happens.
    let (status, refused) = call_tool_with(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": plan["planId"],
            "planDigest": plan["planDigest"],
            "documentRevision": plan["documentRevision"],
        }),
        false,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], "AGENT_RISK_UNACKNOWLEDGED");
    assert_eq!(refused["details"]["risk"], "spend");
    assert!(
        runs(&app).await.is_empty(),
        "an unacknowledged spend starts nothing"
    );

    // Stopping a batch is a write, and a write is not acknowledged.
    let (status, started) = call_tool(
        &app,
        "canvas.run_batch",
        json!({
            "canvasId": canvas_id,
            "planId": plan["planId"],
            "planDigest": plan["planDigest"],
            "documentRevision": plan["documentRevision"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let batch_id = started["data"]["batchId"].as_str().unwrap().to_string();
    let (status, cancelled) = call_tool_with(
        &app,
        "canvas.cancel_batch",
        json!({"batchId": batch_id}),
        false,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
}
