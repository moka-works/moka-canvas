import {
  batchApi,
  isApiError,
  type BatchItem,
  type BatchMode,
  type CanvasBatchPlan,
} from "../../../api";
import type {
  CanvasId,
  NodeId,
  RunId,
  RunRecord,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { failureText } from "../../../shared/i18n/problems";
import { useModelStore } from "../../settings/modelStore";
import { useAppStore } from "../stores/appStore";
import {
  BATCH_STATUS_LABEL,
  batchIsActive,
  batchStatuses,
  useBatchStore,
  type BatchItemState,
  type BatchItemStatus,
} from "../stores/batchStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import {
  currentRunDigests,
  runDigestError,
  useRunDigestStore,
} from "../stores/runDigestStore";
import { untilRunEnds, useRunStore } from "../stores/runStore";
import { gateBatchItems } from "./batchGate";
import { failureDetail } from "./runFreshness";

/**
 * How many times one node waits for the run that holds it before it gives up.
 *
 * A node somebody else is generating is asked again once that run ends; a
 * server that keeps answering with the same refusal would otherwise hold a
 * batch open for ever, so the wait is counted and the last answer is kept.
 */
const HOLDER_ATTEMPTS = 20;

/** How long one wait for a holder this window cannot see lasts. */
const HOLDER_WAIT_MS = 30_000;

/** How many times a digest is asked for again while the document catches up. */
const DIGEST_ATTEMPTS = 3;

/** How long the coordinator waits before asking for the digests again. */
const DIGEST_RETRY_MS = 250;

/** What an empty plan says, by the mode that produced it. */
const EMPTY_BY_MODE: Record<BatchMode, string> = {
  missing: "editor:batch.emptyMissing",
  stale: "editor:batch.emptyStale",
  all: "editor:batch.emptyAll",
  downstream: "editor:batch.emptyDownstream",
};

/**
 * One batch, for as long as its record is on screen.
 *
 * The plan says what was confirmed; `items` is what is submitted now, since a
 * retry replaces its own entry with one computed from the current input.
 * Nothing here holds a request: every node is driven by the ordinary runner
 * through `useRunStore`, and this only decides when to ask and records how it
 * ended.
 */
interface Session {
  plan: CanvasBatchPlan;
  items: BatchItem[];
  /** Nodes this batch drove to a result; their answers move what reads them. */
  ranHere: Set<NodeId>;
  /** Nodes the reader cancelled; nothing they were doing is written back. */
  cancelled: Set<NodeId>;
  /** One task per node being verified, submitted or waited on. */
  inFlight: Map<NodeId, Promise<void>>;
  stopped: boolean;
  driving: boolean;
  wake: (() => void) | null;
}

let session: Session | null = null;
let starting = false;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How many runs this plan drives at once; never less than one. */
function ceiling(plan: CanvasBatchPlan): number {
  const asked = Math.floor(plan.maxConcurrentRuns);
  return Number.isFinite(asked) && asked > 0 ? asked : 1;
}

/**
 * What each node stands at, as the gate reads it.
 *
 * A node being verified or submitted still reads as queued in the store — it
 * is queued until the server has taken it — so it is told apart here, or the
 * gate would hand the same node out twice.
 */
function statusesFor(current: Session): Record<NodeId, BatchItemStatus> {
  const statuses = batchStatuses();
  for (const nodeId of current.inFlight.keys()) {
    if (statuses[nodeId] === "queued") statuses[nodeId] = "running";
  }
  return statuses;
}

/** Writes one item, unless the batch it belongs to is no longer the one on screen. */
function write(current: Session, nodeId: NodeId, item: BatchItemState): void {
  if (session !== current || current.stopped) return;
  if (current.cancelled.has(nodeId)) return;
  useBatchStore.getState().setItem(nodeId, item);
}

/** Says why a batch was not started, with the whole of the reason under it. */
function refuse(reason: string): void {
  useAppStore
    .getState()
    .pushToast(
      "error",
      i18n.t("editor:batchRun.startFailed"),
      undefined,
      reason,
    );
}

/** Why a plan holds nothing to run, in the server's own words where it has them. */
function emptyReason(plan: CanvasBatchPlan): string {
  const lines = [
    i18n.t(EMPTY_BY_MODE[plan.mode]),
    `planId=${plan.planId}`,
    `mode=${plan.mode}`,
  ];
  for (const blocked of plan.blocked) {
    const detail = blocked.detail === undefined ? "" : ` — ${blocked.detail}`;
    lines.push(`${blocked.nodeId}: ${blocked.reason}${detail}`);
  }
  return lines.join("\n");
}

/** Why another batch is in the way, with what it is still doing. */
function activeReason(): string {
  const state = useBatchStore.getState();
  const counts = new Map<BatchItemStatus, number>();
  for (const nodeId of state.order) {
    const held = state.items[nodeId];
    if (held === undefined) continue;
    counts.set(held.status, (counts.get(held.status) ?? 0) + 1);
  }
  const lines = [`planId=${state.planId ?? "unknown"}`];
  for (const [status, count] of counts) {
    lines.push(`${i18n.t(BATCH_STATUS_LABEL[status])}: ${count}`);
  }
  return lines.join("\n");
}

/**
 * Why this plan no longer describes what would run, or null when it does.
 *
 * Asked before the first submission and again for a plan made by a retry:
 * a document that moved, a model configuration that moved, or an edit of the
 * reader's that could not go out all mean the list that was confirmed is not
 * the list that would run, and the money would be spent on the list.
 */
async function staleReason(plan: CanvasBatchPlan): Promise<string | null> {
  await useProjectStore.getState().flush();
  const project = useProjectStore.getState();
  if (project.pending.length > 0) {
    const trouble = saveTrouble();
    return [trouble.message, trouble.detail].filter(Boolean).join("\n");
  }
  const moka = project.moka;
  if (moka === null) return i18n.t("editor:stores.noProjectOpen");
  if (useModelStore.getState().view === null) {
    await useModelStore.getState().load();
  }
  const modelsRevision = useModelStore.getState().view?.revision;
  const lines: string[] = [];
  if (moka.metadata.revision !== plan.documentRevision) {
    lines.push(
      `documentRevision: planned=${plan.documentRevision} stored=${moka.metadata.revision}`,
    );
  }
  if (modelsRevision !== plan.modelsRevision) {
    lines.push(
      `modelsRevision: planned=${plan.modelsRevision} current=${modelsRevision ?? "unknown"}`,
    );
  }
  if (!moka.canvas.some((canvas) => canvas.id === plan.canvasId)) {
    lines.push(`canvasId=${plan.canvasId}`);
  }
  if (lines.length === 0) return null;
  return [
    i18n.t("editor:batch.planStale"),
    ...lines,
    `planId=${plan.planId}`,
    `planDigest=${plan.planDigest}`,
  ].join("\n");
}

/**
 * What one node would send now, read from the server for the current document.
 *
 * Undefined means no answer describes the document on screen — it is still
 * being read back after a run, or the read failed — and a node is never
 * submitted on a guess.
 */
async function freshDigests(
  canvasId: CanvasId,
): Promise<Record<NodeId, string> | undefined> {
  for (let attempt = 0; attempt < DIGEST_ATTEMPTS; attempt += 1) {
    await useProjectStore.getState().untilAdopted();
    if (attempt > 0) await delay(DIGEST_RETRY_MS);
    await useRunDigestStore.getState().load(canvasId);
    const held = currentRunDigests(canvasId);
    if (held !== undefined) return held;
  }
  return undefined;
}

/**
 * One digest read at a time.
 *
 * The digest store cancels a read for a canvas when another one begins, so two
 * nodes verifying at once would leave one of them with no answer. They take
 * turns instead, and each still reads the document as it stands when its turn
 * comes.
 */
let digestReads: Promise<unknown> = Promise.resolve();

function readDigests(
  canvasId: CanvasId,
): Promise<Record<NodeId, string> | undefined> {
  const read = digestReads.then(() => freshDigests(canvasId));
  digestReads = read.then(
    () => undefined,
    () => undefined,
  );
  return read;
}

/**
 * Whether this node may still be run from this plan, or why it may not.
 *
 * The plan promised an input identity for each node it could prepare one for.
 * A node whose identity has moved since is not run from the plan that was
 * confirmed — unless this batch itself drove what it reads, since then the
 * input moved because of the work the reader asked for, and the ordinary run
 * resolves whatever the input is now. A node the plan could not prepare an
 * identity for — its upstream had no answer yet — is run once the server can
 * prepare one.
 */
async function staleItemReason(
  current: Session,
  item: BatchItem,
): Promise<string | null> {
  const digests = await readDigests(current.plan.canvasId);
  if (digests === undefined) {
    return [
      runDigestError(current.plan.canvasId),
      `nodeId=${item.nodeId}`,
    ].join("\n");
  }
  const now = digests[item.nodeId];
  if (now === undefined) {
    return [
      i18n.t("editor:freshness.digestUnavailable"),
      `nodeId=${item.nodeId}`,
    ].join("\n");
  }
  if (item.digest === null || now === item.digest) return null;
  if (item.dependencies.some((dependency) => current.ranHere.has(dependency))) {
    return null;
  }
  return [
    i18n.t("editor:batch.planStale"),
    `nodeId=${item.nodeId}`,
    `planned=${item.digest}`,
    `current=${now}`,
  ].join("\n");
}

/** What a run said about one node, in full. */
function runFailure(record: RunRecord, nodeId: NodeId): string {
  const step = record.steps.find((entry) => entry.nodeId === nodeId);
  const said =
    (step === undefined ? null : failureText(step)) ?? failureText(record);
  const lines = [i18n.t("editor:batchRun.itemFailed")];
  if (said !== null) lines.push(said);
  lines.push(`runId=${record.id}`, `status=${record.status}`);
  const details = step?.errorDetails ?? record.errorDetails;
  if (details !== undefined) lines.push(JSON.stringify(details, null, 2));
  return lines.join("\n");
}

/** Records how the ordinary run of one node ended. */
function settle(
  current: Session,
  item: BatchItem,
  record: RunRecord | null,
): void {
  if (record === null) {
    // The run went away with the project that held it; nothing reports on it.
    write(current, item.nodeId, {
      status: "interrupted",
      error: [
        i18n.t("editor:batchRun.interrupted"),
        `nodeId=${item.nodeId}`,
      ].join("\n"),
    });
    return;
  }
  const step = record.steps.find((entry) => entry.nodeId === item.nodeId);
  const status = step?.status ?? record.status;
  if (status === "succeeded") {
    current.ranHere.add(item.nodeId);
    write(current, item.nodeId, { status: "done", runId: record.id });
    return;
  }
  if (status === "cancelled") {
    write(current, item.nodeId, { status: "cancelled", runId: record.id });
    return;
  }
  write(current, item.nodeId, {
    status: "failed",
    runId: record.id,
    error: runFailure(record, item.nodeId),
  });
}

/** Waits for the run that holds a node, so the node can be asked again after it. */
async function waitForHolder(holder: RunId): Promise<void> {
  try {
    // This window may not know that run yet; asking for the list lets it watch
    // the run end rather than guess how long it takes.
    await useRunStore.getState().load();
  } catch {
    // The wait below asks for the record again when it can.
  }
  await Promise.race([untilRunEnds(holder), delay(HOLDER_WAIT_MS)]);
}

/**
 * Drives one node: verify it, submit one ordinary run for it, wait for that run.
 *
 * The only thing that ever asks a provider is the run submitted here through
 * `useRunStore`, and the only thing waited on is that run's own record.
 */
async function runItem(current: Session, item: BatchItem): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    if (current.stopped || session !== current) return;
    if (current.cancelled.has(item.nodeId)) return;

    const stale = await staleItemReason(current, item);
    if (stale !== null) {
      write(current, item.nodeId, { status: "interrupted", error: stale });
      return;
    }

    // What the reader has typed goes out first: the run resolves its inputs
    // from the stored document, so an edit left waiting would not be in it.
    await useProjectStore.getState().flush();
    if (useProjectStore.getState().pending.length > 0) {
      const trouble = saveTrouble();
      write(current, item.nodeId, {
        status: "failed",
        error: [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      });
      return;
    }

    let record: RunRecord;
    try {
      record = await useRunStore
        .getState()
        .start(current.plan.canvasId, [item.nodeId]);
    } catch (error) {
      if (isApiError(error, "NODE_RUN_IN_PROGRESS")) {
        const holder = error.details?.currentRunId;
        if (typeof holder === "string" && attempt < HOLDER_ATTEMPTS) {
          // Somebody else is generating this node. It stays queued, and is
          // asked again once the run that holds it has finished.
          write(current, item.nodeId, { status: "queued" });
          await waitForHolder(holder);
          continue;
        }
        write(current, item.nodeId, {
          status: "interrupted",
          error: failureDetail(error),
        });
        return;
      }
      write(current, item.nodeId, {
        status: "failed",
        error: failureDetail(error),
      });
      return;
    }

    if (current.cancelled.has(item.nodeId)) {
      // Cancelled while the ask was on its way: stop the run it started.
      await useRunStore.getState().cancel(record.id);
      return;
    }
    write(current, item.nodeId, { status: "running", runId: record.id });
    const ended = await untilRunEnds(record.id);
    if (current.cancelled.has(item.nodeId)) return;
    settle(current, item, ended);
    return;
  }
}

/** Starts driving one node, unless it is already being driven. */
function startItem(current: Session, nodeId: NodeId): void {
  if (current.inFlight.has(nodeId)) return;
  const item = current.items.find((entry) => entry.nodeId === nodeId);
  if (item === undefined) return;
  const task = (async () => {
    try {
      await runItem(current, item);
    } catch (error) {
      write(current, nodeId, { status: "failed", error: failureDetail(error) });
    } finally {
      current.inFlight.delete(nodeId);
      current.wake?.();
    }
  })();
  current.inFlight.set(nodeId, task);
}

/** Marks a node whose dependency ended badly, and says which one and how. */
function markBlocked(current: Session, nodeId: NodeId, because: NodeId): void {
  const state = useBatchStore.getState();
  const dependency = state.items[because];
  const title = state.titles[because] ?? because;
  const how =
    dependency === undefined
      ? "unknown"
      : i18n.t(BATCH_STATUS_LABEL[dependency.status]);
  write(current, nodeId, {
    status: "blocked",
    error: [
      i18n.t("editor:batchRun.blocked"),
      `${title}: ${how}`,
      dependency?.error,
    ]
      .filter((line): line is string => line !== undefined && line !== "")
      .join("\n"),
  });
}

/**
 * Ends the nodes that can never start: nothing is running, nothing is ready
 * and nothing is blocked, so whatever is still queued is waiting for a
 * dependency that will not arrive.
 */
function interruptStranded(current: Session): void {
  const statuses = statusesFor(current);
  for (const item of current.items) {
    if (statuses[item.nodeId] !== "queued") continue;
    const unmet = item.dependencies
      .filter((dependency) => statuses[dependency] !== "done")
      .map(
        (dependency) => `${dependency}: ${statuses[dependency] ?? "unknown"}`,
      );
    write(current, item.nodeId, {
      status: "interrupted",
      error: [
        i18n.t("editor:batchRun.interrupted"),
        `nodeId=${item.nodeId}`,
        ...unmet,
      ].join("\n"),
    });
  }
}

/** Sleeps until something this batch was waiting for has changed. */
function waitForChange(current: Session): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const wake = () => {
      if (settled) return;
      settled = true;
      if (current.wake === wake) current.wake = null;
      resolve();
    };
    current.wake = wake;
  });
}

/**
 * Submits what is ready and waits for what is going.
 *
 * One pass of the gate decides both halves: the nodes that may be submitted
 * now, and the nodes a dependency ended badly for. Blocking is applied until
 * it stops spreading, so a branch that failed takes its own readers with it
 * while everything beside it goes on.
 */
async function drive(current: Session): Promise<void> {
  if (current.driving) {
    current.wake?.();
    return;
  }
  current.driving = true;
  try {
    for (;;) {
      if (current.stopped || session !== current) return;
      const max = ceiling(current.plan);
      for (;;) {
        const gate = gateBatchItems(
          current.items,
          statusesFor(current),
          max - current.inFlight.size,
        );
        if (gate.blocked.length === 0) break;
        for (const { nodeId, because } of gate.blocked) {
          markBlocked(current, nodeId, because);
        }
      }
      const gate = gateBatchItems(
        current.items,
        statusesFor(current),
        Math.max(0, max - current.inFlight.size),
      );
      for (const nodeId of gate.ready) startItem(current, nodeId);
      if (current.inFlight.size === 0) {
        interruptStranded(current);
        return;
      }
      await waitForChange(current);
    }
  } finally {
    current.driving = false;
  }
}

/**
 * Runs a confirmed plan, node by node, through the ordinary runner.
 *
 * Nothing here executes anything: each node is submitted as one ordinary run
 * of its own through `useRunStore`, at most `plan.maxConcurrentRuns` at a
 * time, and only once every node it reads has a result. The promise settles
 * when every item has settled — done, failed, blocked, cancelled or
 * interrupted — or at once when the batch was refused; a refusal is said on a
 * toast with the whole reason under it, and starts nothing.
 */
export async function startCanvasBatch(plan: CanvasBatchPlan): Promise<void> {
  if (plan.items.length === 0) {
    // An empty plan would be an empty run: nothing is asked for and nothing
    // is billed, so the reason is said rather than a run started.
    refuse(emptyReason(plan));
    return;
  }
  if (starting || batchIsActive()) {
    refuse(activeReason());
    return;
  }
  starting = true;
  try {
    const stale = await staleReason(plan);
    if (stale !== null) {
      refuse(stale);
      return;
    }
    const next: Session = {
      plan,
      items: [...plan.items],
      ranHere: new Set(),
      cancelled: new Set(),
      inFlight: new Map(),
      stopped: false,
      driving: false,
      wake: null,
    };
    session = next;
    useBatchStore.getState().begin(plan);
    await drive(next);
  } finally {
    starting = false;
  }
}

/**
 * Stops one node.
 *
 * A node that has not been submitted is cancelled here and never will be, so
 * nothing is spent on it. A node already generating is handed to the ordinary
 * run's own cancel; a job the provider has taken may still run, and a result
 * that already landed stays.
 */
export function cancelBatchItem(nodeId: NodeId): void {
  const state = useBatchStore.getState();
  const held = state.items[nodeId];
  if (held === undefined) return;
  const current = session;
  if (held.status === "queued") {
    current?.cancelled.add(nodeId);
    state.setItem(nodeId, { status: "cancelled" });
    current?.wake?.();
    return;
  }
  if (held.status === "running" && held.runId !== undefined) {
    // The run itself is asked to stop; the item stays generating until it
    // says it has, and a run that finished first keeps what it made.
    void useRunStore.getState().cancel(held.runId);
  }
}

/** Cancels every node that has not been submitted; nothing is billed for them. */
export function cancelBatchQueued(): void {
  const current = session;
  const state = useBatchStore.getState();
  for (const [nodeId, held] of Object.entries(state.items)) {
    if (held.status === "queued") current?.cancelled.add(nodeId);
  }
  state.cancelQueued();
  current?.wake?.();
}

/**
 * Asks for one node again, from the input it has now.
 *
 * The plan that put this node in the batch described a document that has since
 * moved — that is what a failed or blocked node is — so it is planned again
 * for this node alone and run against what it would send today, never against
 * what the old plan promised. It waits on nothing of the old plan's.
 */
export async function retryBatchItem(nodeId: NodeId): Promise<void> {
  const current = session;
  const held = useBatchStore.getState().items[nodeId];
  if (current === null || current.stopped || held === undefined) return;
  if (held.status === "queued" || held.status === "running") return;

  let fresh: CanvasBatchPlan;
  try {
    await useProjectStore.getState().flush();
    fresh = await batchApi.plan(
      current.plan.canvasId,
      { kind: "nodes", nodeIds: [nodeId] },
      "all",
    );
  } catch (error) {
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:freshness.rerunFailed"),
        undefined,
        failureDetail(error),
      );
    return;
  }

  const item = fresh.items.find((entry) => entry.nodeId === nodeId);
  if (item === undefined) {
    const blocked = fresh.blocked.find((entry) => entry.nodeId === nodeId);
    const skipped = fresh.skipped.find((entry) => entry.nodeId === nodeId);
    const lines = [`nodeId=${nodeId}`, `planId=${fresh.planId}`];
    if (blocked !== undefined) {
      lines.push(
        `${blocked.reason}${blocked.detail === undefined ? "" : ` — ${blocked.detail}`}`,
      );
    }
    if (skipped !== undefined) lines.push(skipped.reason);
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:freshness.rerunFailed"),
        undefined,
        lines.join("\n"),
      );
    return;
  }

  const stale = await staleReason(fresh);
  if (stale !== null) {
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:freshness.rerunFailed"),
        undefined,
        stale,
      );
    return;
  }

  current.items = [
    ...current.items.filter((entry) => entry.nodeId !== nodeId),
    { ...item, dependencies: [] },
  ];
  current.cancelled.delete(nodeId);
  current.ranHere.delete(nodeId);
  useBatchStore.getState().setItem(nodeId, { status: "queued" });
  current.wake?.();
  await drive(current);
}

/**
 * Puts the batch record away.
 *
 * A run already submitted keeps going and keeps its result; only what this
 * window was recording about it is let go.
 */
export function clearBatch(): void {
  const current = session;
  session = null;
  if (current !== null) {
    current.stopped = true;
    current.wake?.();
  }
  useBatchStore.getState().clear();
}
