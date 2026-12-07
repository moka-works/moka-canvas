import { Double, Long, deserialize, serialize } from "bson";
import {
  CANVAS_SCHEMA_VERSION,
  CANVAS_SCHEMA_VERSION_MIN,
  DEFAULT_CHAPTER_MS,
  DEFAULT_STORY_TRANSITION_MS,
  MOKA_FILE_VERSION,
  MOKA_MAGIC,
  NODE_PORTS,
  PROJECT_ASSET_CATEGORIES,
  REFERENCE_IMAGES_DEFAULT,
  REFERENCE_IMAGES_MAX,
  STORY_SCHEMA_VERSION,
  MARKER_COLORS,
  TIMELINE_SCHEMA_VERSION,
  TRANSITION_KINDS,
} from "./constants";
import type {
  MarkerColor,
  ProblemCode,
  ClipFilterPreset,
  TransitionKind,
} from "./constants";
import {
  STORY_ASPECTS,
  STORY_CAMERA_ANGLES,
  STORY_CAMERA_MOVES,
  STORY_ELEMENT_KINDS,
  STORY_FILM_ROLES,
  STORY_SHOT_GRANULARITIES,
  STORY_SHOT_SIZES,
} from "./types";
import { reconcilePorts } from "./factories";
import { newId } from "./ids";
import {
  recognizeKeyframeReferences,
  STORY_STEPS,
  type StoryStep,
} from "./story";
import type {
  AssetId,
  AssetGeneration,
  AssetGenerationInput,
  AssistantFailure,
  AssistantMessage,
  AssistantReference,
  AssistantRole,
  AssistantSession,
  AssistantToolCall,
  CanvasDocument,
  CanvasFolder,
  ClipAdjust,
  ClipKeyframe,
  GroupMembership,
  LocalResultSource,
  MokaFile,
  NodeData,
  NodeKind,
  ProjectMetadata,
  ResourceEntry,
  ResultSlot,
  RunStamp,
  StoryAct,
  StoryAspect,
  StoryKeyframeReference,
  StoryBrief,
  StoryChapter,
  StoryChapterCut,
  StoryDialogueLine,
  StoryDocument,
  StoryEdit,
  StoryEditClip,
  StoryElement,
  StoryElementVariant,
  StoryPictureReference,
  StoryKeyframe,
  StoryNodeLink,
  StorySlot,
  StorySlotTarget,
  StoryTake,
  StoryPromptOverride,
  StoryVoiceProfile,
  StoryVoiceTake,
  TextClipStyle,
  TimelineClip,
  TimelineDocument,
  TimelineTrack,
  TimelineTransition,
  WorkflowEdge,
  WorkflowNode,
} from "./types";
import { validateEdgeCandidate, validateResourcePath } from "./validate";
import { MokaCodecError } from "./codecError";
import { decodeDirectorScene, decodeDirectorState } from "./directorCodec";
import { encodeDirectorScene, encodeDirectorState } from "./directorCodec";
import type { DirectorState } from "./director";

export { MokaCodecError };

/** One part of a canvas that could not be read without guessing at its meaning. */
export interface CanvasDecodeIssue {
  kind: "node" | "edge" | "field";
  canvasId: string;
  nodeId?: string;
  edgeId?: string;
  /** The discarded field, or the nested field that made its owner invalid. */
  field?: string;
  /** The codec's original reason, retained for the eventual open-time report. */
  reason: string;
}

/** Pure data for the open-time UI; decoding itself has no presentation side effects. */
export interface CanvasDecodeReport {
  droppedNodes: number;
  droppedEdges: number;
  droppedFields: number;
  issues: CanvasDecodeIssue[];
}

export interface MokaDecodeResult {
  moka: MokaFile;
  report: CanvasDecodeReport;
}

function emptyDecodeReport(): CanvasDecodeReport {
  return { droppedNodes: 0, droppedEdges: 0, droppedFields: 0, issues: [] };
}

function reportDrop(
  report: CanvasDecodeReport,
  issue: CanvasDecodeIssue,
): void {
  if (issue.kind === "node") report.droppedNodes += 1;
  else if (issue.kind === "edge") report.droppedEdges += 1;
  else report.droppedFields += 1;
  report.issues.push(issue);
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asDouble(value: number): Double {
  return new Double(value);
}

function asLong(value: number): Long {
  return Long.fromNumber(value);
}

function unwrapNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return value;
  if (value instanceof Long) return value.toNumber();
  if (value instanceof Double) return value.valueOf();
  if (
    typeof value === "object" &&
    value !== null &&
    "toNumber" in value &&
    typeof (value as { toNumber: unknown }).toNumber === "function"
  ) {
    return (value as { toNumber: () => number }).toNumber();
  }
  return undefined;
}

function encodeViewport(viewport: { x: number; y: number; zoom: number }) {
  return {
    x: asDouble(viewport.x),
    y: asDouble(viewport.y),
    zoom: asDouble(viewport.zoom),
  };
}

function encodeBounds(bounds: {
  x: number;
  y: number;
  width: number;
  height: number;
}) {
  return {
    x: asDouble(bounds.x),
    y: asDouble(bounds.y),
    width: asDouble(bounds.width),
    height: asDouble(bounds.height),
  };
}

function encodeResultSlot(slot: ResultSlot): Record<string, unknown> {
  const doc: Record<string, unknown> = { id: slot.id, status: slot.status };
  if (slot.assetId !== undefined) doc.assetId = slot.assetId;
  if (slot.text !== undefined) doc.text = slot.text;
  if (slot.error !== undefined) doc.error = slot.error;
  doc.isPrimary = slot.isPrimary;
  if (slot.runId !== undefined) doc.runId = slot.runId;
  if (slot.digest !== undefined) doc.digest = slot.digest;
  if (slot.source !== undefined) doc.source = slot.source;
  return doc;
}

function encodeNodeData(
  kind: NodeKind,
  data: NodeData,
): Record<string, unknown> {
  const record = data as Record<string, unknown>;
  const doc: Record<string, unknown> = {};
  const put = (key: string) => {
    if (record[key] !== undefined) doc[key] = record[key];
  };
  switch (kind) {
    case "text":
      put("content");
      put("style");
      put("assetId");
      put("generation");
      break;
    case "script":
      put("storyId");
      break;
    case "image":
    case "audio":
    case "video":
      put("assetId");
      put("posterAssetId");
      put("audioCategory");
      put("generation");
      break;
    case "operation":
      put("operationType");
      put("parameters");
      put("executorKey");
      break;
    case "extension":
      // The same order the Rust NodeData declares: extension state sits after
      // the executor key and before the common result fields.
      put("parameters");
      put("extension");
      break;
    case "director":
      // The scene reference and the outputs last delivered from it sit where
      // the Rust NodeData puts them: after the extension state and before the
      // common result fields.
      if (record.director !== undefined)
        doc.director = encodeDirectorState(record.director as DirectorState);
      break;
    case "group":
      put("color");
      put("childNodeIds");
      break;
    case "export":
      put("format");
      put("parameters");
      break;
  }
  // A story controller has no generated result or extension-style metadata.
  if (kind === "script") return doc;
  if (record.resultSlots !== undefined) {
    doc.resultSlots = (record.resultSlots as ResultSlot[]).map(
      encodeResultSlot,
    );
  }
  if (record.resultNodeIds !== undefined)
    doc.resultNodeIds = record.resultNodeIds;
  if (record.metadata !== undefined) doc.metadata = record.metadata;
  return doc;
}

function encodeStoryTarget(target: StorySlotTarget): Record<string, unknown> {
  switch (target.kind) {
    case "element":
      return {
        kind: target.kind,
        elementId: target.elementId,
        view: target.view,
        ...(target.variantId !== undefined
          ? { variantId: target.variantId }
          : {}),
      };
    case "keyframe":
    case "keyframeVideo":
      return {
        kind: target.kind,
        chapterId: target.chapterId,
        actId: target.actId,
        keyframeId: target.keyframeId,
      };
    case "actVideo":
    case "actVoice":
    case "actMusic":
      return {
        kind: target.kind,
        chapterId: target.chapterId,
        actId: target.actId,
      };
    case "lineVoice":
      return {
        kind: target.kind,
        chapterId: target.chapterId,
        actId: target.actId,
        keyframeId: target.keyframeId,
        lineId: target.lineId,
      };
  }
}

function encodeStoryLink(link: StoryNodeLink): Record<string, unknown> {
  return {
    storyId: link.storyId,
    target: encodeStoryTarget(link.target),
    mode: link.mode,
    ...(link.takeSet !== undefined
      ? {
          takeSet: {
            id: link.takeSet.id,
            expectedParts: link.takeSet.expectedParts,
            part: link.takeSet.part,
          },
        }
      : {}),
    ...(link.projectedDigest !== undefined
      ? { projectedDigest: link.projectedDigest }
      : {}),
  };
}

function encodeNode(node: WorkflowNode): Record<string, unknown> {
  return {
    id: node.id,
    kind: node.kind,
    title: node.title,
    bounds: encodeBounds(node.bounds),
    zIndex: node.zIndex,
    ports: node.ports.map((port) => ({
      id: port.id,
      direction: port.direction,
      dataTypes: [...port.dataTypes],
      required: port.required,
      cardinality: port.cardinality,
      label: port.label,
    })),
    data: encodeNodeData(node.kind, node.data),
    ...(node.story !== undefined ? { story: encodeStoryLink(node.story) } : {}),
    ...(node.run !== undefined
      ? { run: { digest: node.run.digest, at: node.run.at } }
      : {}),
    ...(node.runDismissed !== undefined
      ? { runDismissed: node.runDismissed }
      : {}),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

function encodeEdge(edge: WorkflowEdge): Record<string, unknown> {
  return {
    id: edge.id,
    source: { nodeId: edge.source.nodeId, portId: edge.source.portId },
    target: { nodeId: edge.target.nodeId, portId: edge.target.portId },
    createdAt: edge.createdAt,
  };
}

function encodeGroup(group: GroupMembership): Record<string, unknown> {
  return { groupId: group.groupId, childNodeIds: [...group.childNodeIds] };
}

function encodeReference(
  reference: AssistantReference,
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    nodeId: reference.nodeId,
    title: reference.title,
    kind: reference.kind,
  };
  if (reference.assetId !== undefined) doc.assetId = reference.assetId;
  return doc;
}

function encodeToolCall(call: AssistantToolCall): Record<string, unknown> {
  const doc: Record<string, unknown> = { runId: call.runId };
  if (call.nodeId !== undefined) doc.nodeId = call.nodeId;
  doc.summary = call.summary;
  return doc;
}

function encodeMessage(message: AssistantMessage): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: message.id,
    role: message.role,
    text: message.text,
    createdAt: message.createdAt,
  };
  if (message.references !== undefined)
    doc.references = message.references.map(encodeReference);
  if (message.toolCalls !== undefined)
    doc.toolCalls = message.toolCalls.map(encodeToolCall);
  if (message.failure !== undefined)
    doc.failure = {
      code: message.failure.code,
      retryable: message.failure.retryable,
    };
  return doc;
}

function encodeSession(session: AssistantSession): Record<string, unknown> {
  return {
    id: session.id,
    title: session.title,
    messages: session.messages.map(encodeMessage),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function encodeCanvas(canvas: CanvasDocument): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: canvas.id,
    name: canvas.name,
    schemaVersion: canvas.schemaVersion,
    viewport: encodeViewport(canvas.viewport),
    nodes: canvas.nodes.map(encodeNode),
    edges: canvas.edges.map(encodeEdge),
    groups: canvas.groups.map(encodeGroup),
    settings: {
      background: canvas.settings.background,
      showMinimap: canvas.settings.showMinimap,
      snapToGrid: canvas.settings.snapToGrid,
    },
  };
  if (canvas.sessions !== undefined)
    doc.sessions = canvas.sessions.map(encodeSession);
  if (canvas.folderId !== undefined) doc.folderId = canvas.folderId;
  if (canvas.storyId !== undefined) doc.storyId = canvas.storyId;
  return doc;
}

function encodeFolder(folder: CanvasFolder): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: folder.id,
    name: folder.name,
  };
  if (folder.parentId !== undefined) doc.parentId = folder.parentId;
  doc.createdAt = folder.createdAt;
  return doc;
}

// ---------------------------------------------------------------------------
// The cutting room
// ---------------------------------------------------------------------------

function encodeAdjust(adjust: ClipAdjust): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    brightness: asDouble(adjust.brightness),
    contrast: asDouble(adjust.contrast),
    saturation: asDouble(adjust.saturation),
  };
  // Neutral white balance leaves no key behind, so a document written before
  // these axes existed comes back the way it went in.
  if (adjust.temperature !== undefined)
    doc.temperature = asDouble(adjust.temperature);
  if (adjust.tint !== undefined) doc.tint = asDouble(adjust.tint);
  return doc;
}

function encodeTextStyle(style: TextClipStyle): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    color: style.color,
    bold: style.bold,
    italic: style.italic,
    align: style.align,
    position: style.position,
    background: style.background,
    strokeWidth: style.strokeWidth,
    strokeColor: style.strokeColor,
  };
  // The layout additions sit at the tail and stay off a style that never
  // asked for them, so a document written before they existed is unchanged.
  if (style.x !== undefined) doc.x = asDouble(style.x);
  if (style.y !== undefined) doc.y = asDouble(style.y);
  if (style.rotation !== undefined) doc.rotation = asLong(style.rotation);
  if (style.letterSpacing !== undefined)
    doc.letterSpacing = asLong(style.letterSpacing);
  if (style.lineHeight !== undefined)
    doc.lineHeight = asDouble(style.lineHeight);
  if (style.fadeMs !== undefined) doc.fadeMs = asLong(style.fadeMs);
  if (style.shadow !== undefined)
    doc.shadow = {
      color: style.shadow.color,
      offsetX: asLong(style.shadow.offsetX),
      offsetY: asLong(style.shadow.offsetY),
      blur: asLong(style.shadow.blur),
    };
  if (style.enter !== undefined) doc.enter = style.enter;
  if (style.enterMs !== undefined) doc.enterMs = asLong(style.enterMs);
  return doc;
}

function encodeClip(clip: TimelineClip): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: clip.id,
    trackId: clip.trackId,
    kind: clip.kind,
    label: clip.label,
    startMs: asLong(clip.startMs),
    durationMs: asLong(clip.durationMs),
    inPointMs: asLong(clip.inPointMs),
    outPointMs: asLong(clip.outPointMs),
    speed: asDouble(clip.speed),
    volume: asDouble(clip.volume),
    fadeInMs: asLong(clip.fadeInMs),
    fadeOutMs: asLong(clip.fadeOutMs),
    muted: clip.muted,
    opacity: asDouble(clip.opacity),
    createdAt: clip.createdAt,
    updatedAt: clip.updatedAt,
  };
  if (clip.assetId !== undefined) doc.assetId = clip.assetId;
  if (clip.adjust !== undefined) doc.adjust = encodeAdjust(clip.adjust);
  if (clip.freeze === true) doc.freeze = true;
  if (clip.reversed === true) doc.reversed = true;
  if (clip.linkId !== undefined) doc.linkId = clip.linkId;
  if (clip.blend !== undefined) doc.blend = clip.blend;
  if (clip.keyframes !== undefined)
    doc.keyframes = clip.keyframes.map((key) => ({
      atMs: asLong(key.atMs),
      ...(key.scale !== undefined ? { scale: asDouble(key.scale) } : {}),
      ...(key.x !== undefined ? { x: asDouble(key.x) } : {}),
      ...(key.y !== undefined ? { y: asDouble(key.y) } : {}),
    }));
  if (clip.mask !== undefined)
    doc.mask = {
      shape: clip.mask.shape,
      x: asDouble(clip.mask.x),
      y: asDouble(clip.mask.y),
      width: asDouble(clip.mask.width),
      height: asDouble(clip.mask.height),
      feather: asDouble(clip.mask.feather),
    };
  if (clip.transform !== undefined)
    doc.transform = {
      scale: asDouble(clip.transform.scale),
      x: asDouble(clip.transform.x),
      y: asDouble(clip.transform.y),
      rotation: asDouble(clip.transform.rotation),
      ...(clip.transform.crop !== undefined
        ? {
            crop: {
              top: asDouble(clip.transform.crop.top),
              right: asDouble(clip.transform.crop.right),
              bottom: asDouble(clip.transform.crop.bottom),
              left: asDouble(clip.transform.crop.left),
            },
          }
        : {}),
    };
  if (clip.filter !== undefined) doc.filter = clip.filter;
  if (clip.look !== undefined) doc.look = clip.look;
  if (clip.lookIntensity !== undefined)
    doc.lookIntensity = asDouble(clip.lookIntensity);
  if (clip.gradeEnabled !== undefined) doc.gradeEnabled = clip.gradeEnabled;
  if (clip.text !== undefined)
    doc.text = {
      content: clip.text.content,
      style: encodeTextStyle(clip.text.style),
    };
  return doc;
}

function encodeTrack(track: TimelineTrack): Record<string, unknown> {
  return {
    id: track.id,
    kind: track.kind,
    name: track.name,
    muted: track.muted,
    hidden: track.hidden,
    locked: track.locked,
    ...(track.collapsed !== undefined ? { collapsed: track.collapsed } : {}),
    ...(track.gainDb !== undefined ? { gainDb: track.gainDb } : {}),
    ...(track.solo !== undefined ? { solo: track.solo } : {}),
    ...(track.duckUnder !== undefined ? { duckUnder: track.duckUnder } : {}),
    createdAt: track.createdAt,
  };
}

function encodeTransition(
  transition: TimelineTransition,
): Record<string, unknown> {
  return {
    id: transition.id,
    afterClipId: transition.afterClipId,
    kind: transition.kind,
    durationMs: asLong(transition.durationMs),
    createdAt: transition.createdAt,
  };
}

function encodeTimeline(timeline: TimelineDocument): Record<string, unknown> {
  return {
    id: timeline.id,
    name: timeline.name,
    schemaVersion: timeline.schemaVersion,
    settings: {
      fps: timeline.settings.fps,
      width: timeline.settings.width,
      height: timeline.settings.height,
      background: timeline.settings.background,
    },
    tracks: timeline.tracks.map(encodeTrack),
    clips: timeline.clips.map(encodeClip),
    transitions: timeline.transitions.map(encodeTransition),
    ...(timeline.markers !== undefined
      ? {
          markers: timeline.markers.map((marker) => ({
            id: marker.id,
            atMs: asLong(marker.atMs),
            label: marker.label,
            color: marker.color,
          })),
        }
      : {}),
    ...(timeline.inPointMs !== undefined
      ? { inPointMs: timeline.inPointMs }
      : {}),
    ...(timeline.outPointMs !== undefined
      ? { outPointMs: timeline.outPointMs }
      : {}),
    createdAt: timeline.createdAt,
    updatedAt: timeline.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// The story room
// ---------------------------------------------------------------------------

function encodeStoryTake(take: StoryTake): Record<string, unknown> {
  // A take names its files in a list whatever their number; a document written
  // when a take was a single file carries a lone assetId, and decodeStoryTake
  // reads that as the one-file list it means.
  const doc: Record<string, unknown> = {
    assetIds: [...take.assetIds],
    createdAt: take.createdAt,
  };
  if (take.jobId !== undefined) doc.jobId = take.jobId;
  if (take.itemId !== undefined) doc.itemId = take.itemId;
  if (take.note !== undefined) doc.note = take.note;
  if (take.inMs !== undefined) doc.inMs = asLong(take.inMs);
  if (take.outMs !== undefined) doc.outMs = asLong(take.outMs);
  return doc;
}

function encodeStorySlot(slot: StorySlot): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    takes: slot.takes.map(encodeStoryTake),
  };
  if (slot.pending !== undefined) {
    doc.pending = {
      jobId: slot.pending.jobId,
      count: slot.pending.count,
      takes: slot.pending.takes.map(encodeStoryTake),
    };
  }
  return doc;
}

function encodeStoryDialogue(line: StoryDialogueLine): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: line.id,
    speaker: line.speaker,
    text: line.text,
  };
  if (line.characterId !== undefined) doc.characterId = line.characterId;
  if (line.tone !== undefined) doc.tone = line.tone;
  return doc;
}

function encodeStoryKeyframe(keyframe: StoryKeyframe): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: keyframe.id,
    title: keyframe.title,
    shotSize: keyframe.shotSize,
    cameraMove: keyframe.cameraMove,
    angle: keyframe.angle,
    content: keyframe.content,
    dialogue: keyframe.dialogue.map(encodeStoryDialogue),
    durationMs: asLong(keyframe.durationMs),
    art: encodeStorySlot(keyframe.art),
    video: encodeStorySlot(keyframe.video),
  };
  // A board that never told the still frame from the moving one carries no
  // motion, and the video prompt films the frame alone; the field is written
  // only where the board said something.
  if (keyframe.motion !== undefined && keyframe.motion !== "") {
    doc.motion = keyframe.motion;
  }
  // The plain role is written as silence, the way the Rust half reads it: a
  // board whose frames are all references keeps the shape it came in with.
  if (keyframe.filmRole !== undefined && keyframe.filmRole !== "reference") {
    doc.filmRole = keyframe.filmRole;
  }
  if (keyframe.artNotNeeded === true) {
    doc.artNotNeeded = true;
  }
  if (keyframe.voices !== undefined && keyframe.voices.length > 0) {
    doc.voices = keyframe.voices.map((take) => ({
      lineId: take.lineId,
      text: take.text,
      voice: take.voice,
      slot: encodeStorySlot(take.slot),
    }));
  }
  // An empty list is a shot the reader emptied, which is not a shot that never
  // kept one: it is written as it stands, the empty list and all.
  if (keyframe.references !== undefined) {
    doc.references = keyframe.references.map((reference) => ({
      ...(reference.assetId === undefined
        ? {}
        : { assetId: reference.assetId }),
      ...(reference.elementId === undefined
        ? {}
        : { elementId: reference.elementId }),
      ...(reference.variantId === undefined
        ? {}
        : { variantId: reference.variantId }),
      name: reference.name,
    }));
  }
  return doc;
}

function encodeStoryAct(act: StoryAct): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: act.id,
    title: act.title,
    summary: act.summary,
    characterIds: [...act.characterIds],
    propIds: [...act.propIds],
    sound: {
      music: act.sound.music,
      sfx: act.sound.sfx,
      ...(act.sound.ambience !== undefined
        ? { ambience: act.sound.ambience }
        : {}),
    },
    keyframes: act.keyframes.map(encodeStoryKeyframe),
    video: encodeStorySlot(act.video),
  };
  if (act.sceneId !== undefined) doc.sceneId = act.sceneId;
  if (act.plan !== undefined && act.plan.trim() !== "") doc.plan = act.plan;
  if (act.continueFromPrevious === true) doc.continueFromPrevious = true;
  // An act that has not chosen a granularity is left to the telling's, so the
  // field is written only where it says something the story does not.
  if (act.shotGranularity !== undefined)
    doc.shotGranularity = act.shotGranularity;
  if (act.videoModel !== undefined) doc.videoModel = act.videoModel;
  // Only the exception is written: an act that has not turned the recordings
  // off is left to the default.
  if (act.voiceReferences !== undefined)
    doc.voiceReferences = act.voiceReferences;
  // A slot that was never made is left out rather than written back empty:
  // the document says which of the two the reader has not asked for yet.
  if (act.voice !== undefined) doc.voice = encodeStorySlot(act.voice);
  if (act.music !== undefined) doc.music = encodeStorySlot(act.music);
  if (act.transition !== undefined) {
    doc.transition = {
      prompt: act.transition.prompt,
      durationMs: asLong(act.transition.durationMs),
    };
  }
  return doc;
}

function encodeStoryChapter(chapter: StoryChapter): Record<string, unknown> {
  const revision = chapter.revision ?? 1;
  const doc: Record<string, unknown> = {
    id: chapter.id,
    title: chapter.title,
    synopsis: chapter.synopsis,
    targetDurationMs: asLong(chapter.targetDurationMs),
    acts: chapter.acts.map(encodeStoryAct),
  };
  // A chapter with no version of its own is the outline a telling before
  // versions held, and is written as it always was.
  if (revision !== 1) doc.revision = revision;
  if (
    chapter.boardRevision !== undefined &&
    chapter.boardRevision !== revision
  ) {
    doc.boardRevision = chapter.boardRevision;
  }
  if (chapter.boardOutline !== undefined) {
    doc.boardOutline = {
      title: chapter.boardOutline.title,
      synopsis: chapter.boardOutline.synopsis,
    };
  }
  if (chapter.outlineLocked === true) doc.outlineLocked = true;
  return doc;
}

/**
 * One voice as the document carries it.
 *
 * Both words are written even when one is empty — an empty voice is a voice
 * handed to the next one, and leaving it off would say the profile was never
 * there — while a number nobody set is left off rather than written as
 * nothing, and so is a recording nobody named.
 */
function encodeStoryVoiceProfile(
  profile: StoryVoiceProfile,
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    model: profile.model,
    voice: profile.voice,
  };
  if (profile.rate !== undefined) doc.rate = profile.rate;
  if (profile.pitch !== undefined) doc.pitch = profile.pitch;
  if (profile.instructions !== undefined)
    doc.instructions = profile.instructions;
  if (profile.referenceAssetId !== undefined)
    doc.referenceAssetId = profile.referenceAssetId;
  return doc;
}

function encodePictureReference(
  reference: StoryPictureReference,
): Record<string, unknown> {
  if (reference.kind === "asset") {
    return { kind: "asset", assetId: reference.assetId };
  }
  return {
    kind: "element",
    elementId: reference.elementId,
    ...(reference.variantId === undefined
      ? {}
      : { variantId: reference.variantId }),
  };
}

function encodeStoryElementVariant(
  variant: StoryElementVariant,
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: variant.id,
    name: variant.name,
    description: variant.description,
    main: encodeStorySlot(variant.main),
  };
  if (variant.turnaround !== undefined)
    doc.turnaround = encodeStorySlot(variant.turnaround);
  if (variant.imageModel !== undefined) doc.imageModel = variant.imageModel;
  if (variant.ratio !== undefined) doc.ratio = variant.ratio;
  if (variant.references !== undefined && variant.references.length > 0)
    doc.references = variant.references.map(encodePictureReference);
  return doc;
}

function encodeStoryElement(element: StoryElement): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: element.id,
    kind: element.kind,
    name: element.name,
    description: element.description,
    chapterIds: [...element.chapterIds],
    main: encodeStorySlot(element.main),
  };
  if (element.turnaround !== undefined)
    doc.turnaround = encodeStorySlot(element.turnaround);
  if (element.voice !== undefined)
    doc.voice = encodeStoryVoiceProfile(element.voice);
  if (element.imageModel !== undefined) doc.imageModel = element.imageModel;
  if (element.ratio !== undefined) doc.ratio = element.ratio;
  if (element.variants !== undefined)
    doc.variants = element.variants.map(encodeStoryElementVariant);
  if (element.references !== undefined && element.references.length > 0)
    doc.references = element.references.map(encodePictureReference);
  return doc;
}

function encodeStoryBrief(brief: StoryBrief): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    idea: brief.idea,
    totalDurationMs: asLong(brief.totalDurationMs),
    chapterMs: asLong(brief.chapterMs),
    aspect: brief.aspect,
    genre: brief.genre,
    style: brief.style,
  };
  if (brief.sourceAssetId !== undefined)
    doc.sourceAssetId = brief.sourceAssetId;
  if (brief.sourceName !== undefined) doc.sourceName = brief.sourceName;
  if (brief.sourceSplit !== undefined) doc.sourceSplit = brief.sourceSplit;
  return doc;
}

function encodeStoryEditClip(entry: StoryEditClip): Record<string, unknown> {
  return {
    actId: entry.actId,
    clipId: entry.clipId,
    ...(entry.keyframeId !== undefined ? { keyframeId: entry.keyframeId } : {}),
  };
}

function encodeStoryEdit(edit: StoryEdit): Record<string, unknown> {
  const doc: Record<string, unknown> = {};
  if (edit.timelineId !== undefined) doc.timelineId = edit.timelineId;
  if (edit.clipByAct !== undefined)
    doc.clipByAct = edit.clipByAct.map(encodeStoryEditClip);
  if (edit.assembledDigest !== undefined)
    doc.assembledDigest = edit.assembledDigest;
  if (edit.chapterCuts !== undefined)
    doc.chapterCuts = edit.chapterCuts.map((cut) => ({
      chapterId: cut.chapterId,
      timelineId: cut.timelineId,
      clipByAct: cut.clipByAct.map(encodeStoryEditClip),
      ...(cut.assembledDigest === undefined
        ? {}
        : { assembledDigest: cut.assembledDigest }),
    }));
  return doc;
}

function encodeStory(story: StoryDocument): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: story.id,
    name: story.name,
    schemaVersion: story.schemaVersion,
    brief: encodeStoryBrief(story.brief),
    chapters: story.chapters.map(encodeStoryChapter),
    elements: story.elements.map(encodeStoryElement),
    shotGranularity: story.shotGranularity,
    maxReferenceImages: story.maxReferenceImages,
    confirmedSteps: [...story.confirmedSteps],
    edit: encodeStoryEdit(story.edit),
    createdAt: story.createdAt,
    updatedAt: story.updatedAt,
  };
  if (story.narrator !== undefined)
    doc.narrator = encodeStoryVoiceProfile(story.narrator);
  if (story.overview !== undefined) doc.overview = story.overview;
  if (
    story.videoPromptOverrides !== undefined &&
    Object.keys(story.videoPromptOverrides).length > 0
  ) {
    doc.videoPromptOverrides = encodePromptOverrides(
      story.videoPromptOverrides,
    );
  }
  if (
    story.imagePromptOverrides !== undefined &&
    Object.keys(story.imagePromptOverrides).length > 0
  ) {
    doc.imagePromptOverrides = encodePromptOverrides(
      story.imagePromptOverrides,
    );
  }
  return doc;
}

/** Hand-written prompts, with keys written in order so the same telling gives the same bytes. */
function encodePromptOverrides(
  held: Record<string, StoryPromptOverride>,
): Record<string, Record<string, unknown>> {
  const overrides: Record<string, Record<string, unknown>> = {};
  for (const askId of Object.keys(held).sort()) {
    const override = held[askId]!;
    overrides[askId] = {
      prompt: override.prompt,
      auto: override.auto,
    };
  }
  return overrides;
}

function encodeProbe(
  probe: ResourceEntry["probe"],
): Record<string, unknown> | undefined {
  if (!probe) return undefined;
  const doc: Record<string, unknown> = {
    mime: probe.mime,
    bytes: asLong(probe.bytes),
    sha256: probe.sha256,
  };
  if (probe.width !== undefined) doc.width = probe.width;
  if (probe.height !== undefined) doc.height = probe.height;
  if (probe.durationMs !== undefined) doc.durationMs = asLong(probe.durationMs);
  if (probe.sampleRate !== undefined) doc.sampleRate = probe.sampleRate;
  if (probe.channels !== undefined) doc.channels = probe.channels;
  if (probe.codecSummary !== undefined) doc.codecSummary = probe.codecSummary;
  if (probe.posterAssetId !== undefined)
    doc.posterAssetId = probe.posterAssetId;
  return doc;
}

function encodeGeneration(
  generation: AssetGeneration | undefined,
): Record<string, unknown> | undefined {
  if (generation === undefined) return undefined;
  const doc: Record<string, unknown> = { prompt: generation.prompt };
  if (generation.system !== undefined) doc.system = generation.system;
  if (generation.inputs.length > 0) {
    doc.inputs = generation.inputs.map((input) => {
      const held: Record<string, unknown> = {
        role: input.role,
        assetId: input.assetId,
      };
      if (input.frame !== undefined) held.frame = input.frame;
      if (input.window !== undefined) {
        held.window = {
          startMs: asLong(input.window.startMs),
          durationMs: asLong(input.window.durationMs),
        };
      }
      return held;
    });
  }
  if (generation.params !== undefined) doc.params = generation.params;
  return doc;
}

function encodeProvenance(
  provenance: ResourceEntry["provenance"],
): Record<string, unknown> | undefined {
  if (!provenance) return undefined;
  const doc: Record<string, unknown> = {};
  if (provenance.runId !== undefined) doc.runId = provenance.runId;
  if (provenance.canvasId !== undefined) doc.canvasId = provenance.canvasId;
  if (provenance.operationNodeId !== undefined)
    doc.operationNodeId = provenance.operationNodeId;
  if (provenance.assistantSessionId !== undefined)
    doc.assistantSessionId = provenance.assistantSessionId;
  if (provenance.storyJobId !== undefined)
    doc.storyJobId = provenance.storyJobId;
  if (provenance.storyId !== undefined) doc.storyId = provenance.storyId;
  if (provenance.inputAssetIds !== undefined)
    doc.inputAssetIds = [...provenance.inputAssetIds];
  if (provenance.parameterSnapshot !== undefined)
    doc.parameterSnapshot = provenance.parameterSnapshot;
  const generation = encodeGeneration(provenance.generation);
  if (generation) doc.generation = generation;
  doc.createdAt = provenance.createdAt;
  return doc;
}

function encodeResource(entry: ResourceEntry): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    path: entry.path,
  };
  if (entry.mime !== undefined) doc.mime = entry.mime;
  if (entry.bytes !== undefined) doc.bytes = asLong(entry.bytes);
  if (entry.sha256 !== undefined) doc.sha256 = entry.sha256;
  doc.createdAt = entry.createdAt;
  doc.updatedAt = entry.updatedAt;
  const probe = encodeProbe(entry.probe);
  if (probe) doc.probe = probe;
  const provenance = encodeProvenance(entry.provenance);
  if (provenance) doc.provenance = provenance;
  if (entry.tags !== undefined) doc.tags = [...entry.tags];
  if (entry.note !== undefined) doc.note = entry.note;
  if (entry.favorite !== undefined) doc.favorite = entry.favorite;
  if (entry.origin !== undefined) doc.origin = entry.origin;
  if (entry.keyword !== undefined) doc.keyword = entry.keyword;
  return doc;
}

function encodeMetadata(metadata: ProjectMetadata): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    id: metadata.id,
    name: metadata.name,
  };
  if (metadata.description !== undefined)
    doc.description = metadata.description;
  if (metadata.coverPath !== undefined) doc.coverPath = metadata.coverPath;
  doc.revision = metadata.revision;
  doc.createdAt = metadata.createdAt;
  doc.updatedAt = metadata.updatedAt;
  return doc;
}

export function encodeMokaFile(moka: MokaFile, maxBytes?: number): Uint8Array {
  const categories = PROJECT_ASSET_CATEGORIES.filter(
    // A model shelf arrived without a schema version of its own: a project
    // that never held a model leaves the key off rather than writing an
    // empty list back into a document that came in without one.
    (category) =>
      category !== "models" || (moka.resources.models?.length ?? 0) > 0,
  );
  const doc: Record<string, unknown> = {
    version: moka.version,
    metadata: encodeMetadata(moka.metadata),
    resources: Object.fromEntries(
      categories.map((category) => [
        category,
        (moka.resources[category] ?? []).map(encodeResource),
      ]),
    ),
  };
  if (moka.folders !== undefined) doc.folders = moka.folders.map(encodeFolder);
  if (moka.timelines !== undefined)
    doc.timelines = moka.timelines.map(encodeTimeline);
  if (moka.stories !== undefined) doc.stories = moka.stories.map(encodeStory);
  if (moka.directorScenes !== undefined)
    doc.directorScenes = moka.directorScenes.map(encodeDirectorScene);
  doc.canvas = moka.canvas.map(encodeCanvas);
  const bson = serialize(doc);
  const bytes = new Uint8Array(4 + bson.length);
  bytes.set(MOKA_MAGIC, 0);
  bytes.set(bson, 4);
  if (maxBytes !== undefined && bytes.length > maxBytes) {
    throw new MokaCodecError(
      "MOKA_TOO_LARGE",
      `canvas.moka would be ${bytes.length} bytes, exceeding the ${maxBytes} byte limit`,
    );
  }
  return bytes;
}

function requireField<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) {
    throw new MokaCodecError(
      "MOKA_FIELD_MISSING",
      `canvas.moka is missing required field "${name}"`,
    );
  }
  return value;
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
  const field = requireField(value, name);
  if (typeof field !== "object" || Array.isArray(field)) {
    throw new MokaCodecError(
      "MOKA_FIELD_MISSING",
      `canvas.moka field "${name}" has the wrong shape`,
    );
  }
  return field as Record<string, unknown>;
}

function asArray(value: unknown, name: string): unknown[] {
  const field = requireField(value, name);
  if (!Array.isArray(field)) {
    throw new MokaCodecError(
      "MOKA_FIELD_MISSING",
      `canvas.moka field "${name}" has the wrong shape`,
    );
  }
  return field;
}

function asString(value: unknown, name: string): string {
  const field = requireField(value, name);
  if (typeof field !== "string") {
    throw new MokaCodecError(
      "MOKA_FIELD_MISSING",
      `canvas.moka field "${name}" has the wrong shape`,
    );
  }
  return field;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function decodeViewport(value: unknown): {
  x: number;
  y: number;
  zoom: number;
} {
  const doc = asRecord(value, "viewport");
  return {
    x: requireField(unwrapNumber(doc.x), "viewport.x"),
    y: requireField(unwrapNumber(doc.y), "viewport.y"),
    zoom: requireField(unwrapNumber(doc.zoom), "viewport.zoom"),
  };
}

function decodeBounds(value: unknown) {
  const doc = asRecord(value, "bounds");
  return {
    x: requireField(unwrapNumber(doc.x), "bounds.x"),
    y: requireField(unwrapNumber(doc.y), "bounds.y"),
    width: requireField(unwrapNumber(doc.width), "bounds.width"),
    height: requireField(unwrapNumber(doc.height), "bounds.height"),
  };
}

function decodeLongField(value: unknown): number | undefined {
  const unwrapped = unwrapNumber(value);
  return unwrapped === undefined ? undefined : Math.trunc(unwrapped);
}

function decodeProbe(value: unknown): ResourceEntry["probe"] {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "probe");
  return {
    mime: asString(doc.mime, "probe.mime"),
    bytes: requireField(decodeLongField(doc.bytes), "probe.bytes"),
    sha256: asString(doc.sha256, "probe.sha256"),
    width: decodeLongField(doc.width),
    height: decodeLongField(doc.height),
    durationMs: decodeLongField(doc.durationMs),
    sampleRate: decodeLongField(doc.sampleRate),
    channels: decodeLongField(doc.channels),
    codecSummary: optionalString(doc.codecSummary),
    posterAssetId: optionalString(doc.posterAssetId),
  };
}

function decodeGenerationInput(
  value: unknown,
  name: string,
): AssetGenerationInput {
  const doc = asRecord(value, name);
  const input: AssetGenerationInput = {
    role: asString(doc.role, `${name}.role`),
    assetId: asString(doc.assetId, `${name}.assetId`),
  };
  if (doc.frame === "first" || doc.frame === "last") input.frame = doc.frame;
  if (doc.window !== undefined && doc.window !== null) {
    const window = asRecord(doc.window, `${name}.window`);
    const startMs = decodeLongField(window.startMs);
    const durationMs = decodeLongField(window.durationMs);
    if (startMs !== undefined && durationMs !== undefined) {
      input.window = { startMs, durationMs };
    }
  }
  return input;
}

function decodeGeneration(value: unknown): AssetGeneration | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "provenance.generation");
  const generation: AssetGeneration = {
    prompt: asString(doc.prompt, "provenance.generation.prompt"),
    inputs:
      doc.inputs === undefined
        ? []
        : asArray(doc.inputs, "provenance.generation.inputs").map((input, at) =>
            decodeGenerationInput(input, `provenance.generation.inputs[${at}]`),
          ),
  };
  if (doc.system !== undefined)
    generation.system = asString(doc.system, "provenance.generation.system");
  if (
    typeof doc.params === "object" &&
    doc.params !== null &&
    !Array.isArray(doc.params)
  ) {
    generation.params = doc.params as Record<string, unknown>;
  }
  return generation;
}

function decodeProvenance(value: unknown): ResourceEntry["provenance"] {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "provenance");
  return {
    runId: optionalString(doc.runId),
    canvasId: optionalString(doc.canvasId),
    operationNodeId: optionalString(doc.operationNodeId),
    assistantSessionId: optionalString(doc.assistantSessionId),
    storyJobId: optionalString(doc.storyJobId),
    storyId: optionalString(doc.storyId),
    inputAssetIds: Array.isArray(doc.inputAssetIds)
      ? (doc.inputAssetIds as string[])
      : undefined,
    parameterSnapshot:
      typeof doc.parameterSnapshot === "object" &&
      doc.parameterSnapshot !== null
        ? (doc.parameterSnapshot as Record<string, unknown>)
        : undefined,
    generation: decodeGeneration(doc.generation),
    createdAt: asString(doc.createdAt, "provenance.createdAt"),
  };
}

function decodeResource(value: unknown): ResourceEntry {
  const doc = asRecord(value, "resources[]");
  const path = asString(doc.path, "resources[].path");
  if (!validateResourcePath(path)) {
    throw new MokaCodecError(
      "PATH_ESCAPE",
      `Resource path escapes the project root: ${path}`,
    );
  }
  const entry: ResourceEntry = {
    id: asString(doc.id, "resources[].id"),
    name: asString(doc.name, "resources[].name"),
    path,
    mime: optionalString(doc.mime),
    bytes: decodeLongField(doc.bytes),
    sha256: optionalString(doc.sha256),
    createdAt: asString(doc.createdAt, "resources[].createdAt"),
    updatedAt: asString(doc.updatedAt, "resources[].updatedAt"),
    probe: decodeProbe(doc.probe),
    provenance: decodeProvenance(doc.provenance),
    tags: Array.isArray(doc.tags) ? (doc.tags as string[]) : undefined,
    note: optionalString(doc.note),
    favorite: typeof doc.favorite === "boolean" ? doc.favorite : undefined,
    origin: optionalString(doc.origin) as ResourceEntry["origin"],
    keyword: optionalString(doc.keyword),
  };
  return entry;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** Structural validation only: whether the story still has this place is a projection concern. */
function decodeStoryTarget(value: unknown): StorySlotTarget | undefined {
  const doc = recordValue(value);
  if (!doc) return undefined;
  const elementId = nonEmptyString(doc.elementId);
  const chapterId = nonEmptyString(doc.chapterId);
  const actId = nonEmptyString(doc.actId);
  const keyframeId = nonEmptyString(doc.keyframeId);
  const lineId = nonEmptyString(doc.lineId);
  switch (doc.kind) {
    case "element":
      if (
        elementId === undefined ||
        (doc.view !== "main" && doc.view !== "turnaround")
      ) {
        return undefined;
      }
      return {
        kind: "element",
        elementId,
        view: doc.view,
        ...(nonEmptyString(doc.variantId) !== undefined
          ? { variantId: nonEmptyString(doc.variantId) }
          : {}),
      };
    case "keyframe":
    case "keyframeVideo":
      if (
        chapterId === undefined ||
        actId === undefined ||
        keyframeId === undefined
      ) {
        return undefined;
      }
      return { kind: doc.kind, chapterId, actId, keyframeId };
    case "actVideo":
    case "actVoice":
    case "actMusic":
      if (chapterId === undefined || actId === undefined) return undefined;
      return { kind: doc.kind, chapterId, actId };
    case "lineVoice":
      if (
        chapterId === undefined ||
        actId === undefined ||
        keyframeId === undefined ||
        lineId === undefined
      ) {
        return undefined;
      }
      return { kind: "lineVoice", chapterId, actId, keyframeId, lineId };
    default:
      return undefined;
  }
}

function storyTargetMatchesNode(
  target: StorySlotTarget,
  kind: NodeKind,
): boolean {
  const wanted =
    target.kind === "element" || target.kind === "keyframe"
      ? "image"
      : target.kind === "actVideo" || target.kind === "keyframeVideo"
        ? "video"
        : "audio";
  return kind === wanted;
}

interface NodeDecodeContext {
  canvasId: string;
  canvasStoryId?: string;
  nodeId: string;
  report: CanvasDecodeReport;
}

function dropNodeField(
  context: NodeDecodeContext,
  field: string,
  reason: string,
): void {
  reportDrop(context.report, {
    kind: "field",
    canvasId: context.canvasId,
    nodeId: context.nodeId,
    field,
    reason,
  });
}

function decodeStoryLink(
  value: unknown,
  kind: NodeKind,
  context: NodeDecodeContext,
): StoryNodeLink | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = (reason: string): undefined => {
    dropNodeField(context, "story", reason);
    return undefined;
  };
  const doc = recordValue(value);
  if (!doc) return invalid("story link must be an object");
  const storyId = nonEmptyString(doc.storyId);
  if (storyId === undefined) return invalid("story link requires a story id");
  if (doc.mode !== "production" && doc.mode !== "draft") {
    return invalid("story link mode must be production or draft");
  }
  if (kind !== "image" && kind !== "audio" && kind !== "video") {
    return invalid("only media nodes may carry a story link");
  }
  const target = decodeStoryTarget(doc.target);
  if (target === undefined) return invalid("story link target is invalid");
  if (!storyTargetMatchesNode(target, kind)) {
    return invalid(`story target ${target.kind} does not match ${kind}`);
  }
  if (
    doc.mode === "production" &&
    (context.canvasStoryId === undefined || context.canvasStoryId !== storyId)
  ) {
    return invalid("production link does not match the canvas story id");
  }

  const link: StoryNodeLink = { storyId, target, mode: doc.mode };
  if (doc.takeSet !== undefined && doc.takeSet !== null) {
    const takeSet = recordValue(doc.takeSet);
    const id = nonEmptyString(takeSet?.id);
    const expectedParts = unwrapNumber(takeSet?.expectedParts);
    const part = unwrapNumber(takeSet?.part);
    if (
      target.kind !== "actVideo" ||
      id === undefined ||
      expectedParts === undefined ||
      !Number.isInteger(expectedParts) ||
      expectedParts < 2 ||
      part === undefined ||
      !Number.isInteger(part) ||
      part < 0 ||
      part >= expectedParts
    ) {
      return invalid(
        "takeSet is valid only as a complete, zero-based actVideo part",
      );
    }
    link.takeSet = { id, expectedParts, part };
  }
  if (doc.projectedDigest !== undefined && doc.projectedDigest !== null) {
    const projectedDigest = nonEmptyString(doc.projectedDigest);
    if (projectedDigest === undefined) {
      dropNodeField(
        context,
        "story.projectedDigest",
        "projectedDigest must be a non-empty string",
      );
    } else {
      link.projectedDigest = projectedDigest;
    }
  }
  return link;
}

function decodeRunStamp(
  value: unknown,
  context: NodeDecodeContext,
): RunStamp | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = recordValue(value);
  const digest = nonEmptyString(doc?.digest);
  const at = nonEmptyString(doc?.at);
  if (digest === undefined || at === undefined) {
    dropNodeField(context, "run", "run stamp requires digest and at strings");
    return undefined;
  }
  return { digest, at };
}

/** The new per-candidate stamps are sanitized without rewriting legacy slot data. */
function decodeResultSlotStamps(
  data: Record<string, unknown>,
  context: NodeDecodeContext,
): void {
  if (!Array.isArray(data.resultSlots)) return;
  data.resultSlots = data.resultSlots.map((value, index) => {
    const slot = recordValue(value);
    if (!slot) return value;
    const next = { ...slot };
    for (const field of ["runId", "digest"] as const) {
      if (next[field] === undefined || next[field] === null) continue;
      const held = nonEmptyString(next[field]);
      if (held === undefined) {
        delete next[field];
        dropNodeField(
          context,
          `data.resultSlots[${index}].${field}`,
          `${field} must be a non-empty string`,
        );
      } else {
        next[field] = held;
      }
    }
    if (next.source !== undefined && next.source !== null) {
      const source = decodeLocalResultSource(next.source);
      if (source === undefined) {
        delete next.source;
        dropNodeField(
          context,
          `data.resultSlots[${index}].source`,
          "source must name a local tool, what it was asked for and the picture it worked on",
        );
      } else {
        next.source = source;
      }
    }
    return next;
  });
}

/**
 * What a locally made candidate says it was made from, when it says it properly.
 *
 * A candidate whose provenance cannot be read is not trusted as a local one:
 * the guard would refuse to put it into the story for want of the picture it
 * was made from, so a half-written record is dropped rather than kept as
 * something that looks like a reason.
 */
function decodeLocalResultSource(
  value: unknown,
): LocalResultSource | undefined {
  const doc = recordValue(value);
  if (!doc || doc.kind !== "local") return undefined;
  const tool = nonEmptyString(doc.tool);
  const fromAssetId = nonEmptyString(doc.fromAssetId);
  const params = recordValue(doc.params);
  if (tool === undefined || fromAssetId === undefined || params === null) {
    return undefined;
  }
  return {
    kind: "local",
    tool,
    params: { ...params },
    fromAssetId: fromAssetId as AssetId,
  };
}

function decodeNode(
  value: unknown,
  canvasId: string,
  canvasStoryId: string | undefined,
  report: CanvasDecodeReport,
): WorkflowNode {
  const doc = asRecord(value, "nodes[]");
  const id = asString(doc.id, "nodes[].id");
  const kindWord = asString(doc.kind, "nodes[].kind");
  if (!Object.prototype.hasOwnProperty.call(NODE_PORTS, kindWord)) {
    throw new MokaCodecError(
      "MOKA_BSON_INVALID",
      `Node kind "${kindWord}" is not one this build reads`,
    );
  }
  const kind = kindWord as NodeKind;
  const context: NodeDecodeContext = {
    canvasId,
    canvasStoryId,
    nodeId: id,
    report,
  };
  const data = { ...asRecord(doc.data, "nodes[].data") };
  if (kind === "script") {
    const storyId = nonEmptyString(data.storyId);
    if (storyId === undefined || storyId !== canvasStoryId) {
      throw new MokaCodecError(
        "MOKA_BSON_INVALID",
        "Script node data.storyId must match its production canvas",
      );
    }
    for (const field of Object.keys(data)) {
      if (field !== "storyId") {
        dropNodeField(
          context,
          `data.${field}`,
          "script nodes persist only their story id",
        );
      }
    }
  } else {
    decodeResultSlotStamps(data, context);
  }
  const story = decodeStoryLink(doc.story, kind, context);
  const run = decodeRunStamp(doc.run, context);
  let runDismissed: string | undefined;
  if (doc.runDismissed !== undefined && doc.runDismissed !== null) {
    runDismissed = nonEmptyString(doc.runDismissed);
    if (runDismissed === undefined) {
      dropNodeField(
        context,
        "runDismissed",
        "runDismissed must be a non-empty string",
      );
    }
  }
  return {
    id,
    kind,
    title: asString(doc.title, "nodes[].title"),
    bounds: decodeBounds(doc.bounds),
    zIndex: Math.trunc(
      requireField(unwrapNumber(doc.zIndex), "nodes[].zIndex"),
    ),
    ports: asArray(doc.ports, "nodes[].ports").map((port) => {
      const record = asRecord(port, "ports[]");
      return {
        id: asString(record.id, "ports[].id"),
        direction: asString(record.direction, "ports[].direction") as
          "input" | "output",
        dataTypes: asArray(record.dataTypes, "ports[].dataTypes") as never,
        required: Boolean(record.required),
        cardinality: asString(record.cardinality, "ports[].cardinality") as
          "one" | "many",
        label: asString(record.label, "ports[].label"),
      };
    }),
    data:
      kind === "script"
        ? { storyId: nonEmptyString(data.storyId)! }
        : (data as never),
    ...(story !== undefined ? { story } : {}),
    ...(run !== undefined ? { run } : {}),
    ...(runDismissed !== undefined ? { runDismissed } : {}),
    createdAt: asString(doc.createdAt, "nodes[].createdAt"),
    updatedAt: asString(doc.updatedAt, "nodes[].updatedAt"),
  };
}

function decodeEdge(value: unknown): WorkflowEdge {
  const doc = asRecord(value, "edges[]");
  const source = asRecord(doc.source, "edges[].source");
  const target = asRecord(doc.target, "edges[].target");
  return {
    id: asString(doc.id, "edges[].id"),
    source: {
      nodeId: asString(source.nodeId, "edges[].source.nodeId"),
      portId: asString(source.portId, "edges[].source.portId"),
    },
    target: {
      nodeId: asString(target.nodeId, "edges[].target.nodeId"),
      portId: asString(target.portId, "edges[].target.portId"),
    },
    createdAt: asString(doc.createdAt, "edges[].createdAt"),
  };
}

function decodeReference(value: unknown): AssistantReference {
  const doc = asRecord(value, "references[]");
  return {
    nodeId: asString(doc.nodeId, "references[].nodeId"),
    title: asString(doc.title, "references[].title"),
    kind: asString(doc.kind, "references[].kind") as NodeKind,
    assetId: optionalString(doc.assetId),
  };
}

function decodeToolCall(value: unknown): AssistantToolCall {
  const doc = asRecord(value, "toolCalls[]");
  return {
    runId: asString(doc.runId, "toolCalls[].runId"),
    nodeId: optionalString(doc.nodeId),
    summary: asString(doc.summary, "toolCalls[].summary"),
  };
}

function decodeFailure(value: unknown): AssistantFailure | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "failure");
  return {
    code: asString(doc.code, "failure.code") as ProblemCode,
    retryable: Boolean(doc.retryable),
  };
}

function decodeMessage(value: unknown): AssistantMessage {
  const doc = asRecord(value, "messages[]");
  return {
    id: asString(doc.id, "messages[].id"),
    role: asString(doc.role, "messages[].role") as AssistantRole,
    text: asString(doc.text, "messages[].text"),
    createdAt: asString(doc.createdAt, "messages[].createdAt"),
    references: Array.isArray(doc.references)
      ? doc.references.map(decodeReference)
      : undefined,
    toolCalls: Array.isArray(doc.toolCalls)
      ? doc.toolCalls.map(decodeToolCall)
      : undefined,
    failure: decodeFailure(doc.failure),
  };
}

function decodeSession(value: unknown): AssistantSession {
  const doc = asRecord(value, "sessions[]");
  return {
    id: asString(doc.id, "sessions[].id"),
    title: asString(doc.title, "sessions[].title"),
    messages: asArray(doc.messages, "sessions[].messages").map(decodeMessage),
    createdAt: asString(doc.createdAt, "sessions[].createdAt"),
    updatedAt: asString(doc.updatedAt, "sessions[].updatedAt"),
  };
}

/**
 * The conversations a canvas carries, or undefined when it carries none.
 *
 * Undefined and not an empty list, so that a document written before
 * conversations existed is read and written back as the bytes it arrived with.
 */
function decodeSessions(value: unknown): AssistantSession[] | undefined {
  if (value === undefined || value === null) return undefined;
  return asArray(value, "sessions").map(decodeSession);
}

function normalizeCanvas(
  canvas: CanvasDocument,
  report: CanvasDecodeReport,
): CanvasDocument {
  // Older supported schemas are read without a field-by-field migrator. Only
  // the version marker moves; malformed parts are dropped by the node/edge
  // readers and reported rather than blocking the rest of the project.
  if (
    canvas.schemaVersion < CANVAS_SCHEMA_VERSION_MIN ||
    canvas.schemaVersion > CANVAS_SCHEMA_VERSION
  ) {
    throw new MokaCodecError(
      "MOKA_VERSION_UNSUPPORTED",
      `canvas.moka schema version ${canvas.schemaVersion} is not supported (expected ${CANVAS_SCHEMA_VERSION_MIN} through ${CANVAS_SCHEMA_VERSION})`,
    );
  }
  canvas.schemaVersion = CANVAS_SCHEMA_VERSION;
  canvas.nodes = canvas.nodes.flatMap((node) => {
    try {
      node.ports = reconcilePorts(node.kind, node.ports);
      if (node.kind === "script") {
        const allowed = new Set(NODE_PORTS.script.map((port) => port.id));
        const kept = node.ports.filter((port) => allowed.has(port.id));
        if (kept.length !== node.ports.length) {
          reportDrop(report, {
            kind: "field",
            canvasId: canvas.id,
            nodeId: node.id,
            field: "ports",
            reason: "script nodes keep only their declared optional text input",
          });
        }
        node.ports = kept;
      }
      if (node.kind === "extension") {
        decodeExtensionData(node.data as Record<string, unknown>);
      }
      if (node.kind === "director") {
        const data = node.data as Record<string, unknown>;
        data.director = decodeDirectorState(data.director);
      }
      return [node];
    } catch (error) {
      reportDrop(report, {
        kind: "node",
        canvasId: canvas.id,
        nodeId: node.id,
        reason: errorReason(error),
      });
      return [];
    }
  });
  return canvas;
}

/**
 * Reads an extension node's own data rather than trusting the document.
 *
 * Structural damage is refused here; a semantic question — a binding to a
 * model this machine no longer has, a port the definition dropped — belongs to
 * the panel, which can say what to repair. What a cast would let through is a
 * node with no definition id, a state that is not an object, or bindings whose
 * values are not strings.
 */
function decodeExtensionData(data: Record<string, unknown>): void {
  const fail = (field: string, why: string): never => {
    throw new MokaCodecError(
      "MOKA_BSON_INVALID",
      `extension node data.${field} ${why}`,
    );
  };
  const parameters = data.parameters;
  if (
    parameters !== undefined &&
    (typeof parameters !== "object" ||
      parameters === null ||
      Array.isArray(parameters))
  ) {
    fail("parameters", "must be an object");
  }
  const extension = data.extension;
  if (
    typeof extension !== "object" ||
    extension === null ||
    Array.isArray(extension)
  ) {
    fail("extension", "must be an object");
  }
  const state = extension as Record<string, unknown>;
  if (
    typeof state.extensionId !== "string" ||
    state.extensionId.trim() === ""
  ) {
    fail("extension.extensionId", "must be a non-empty string");
  }
  if (
    typeof state.definitionVersion !== "number" ||
    typeof state.apiVersion !== "number"
  ) {
    fail("extension", "must carry numeric versions");
  }
  if (
    typeof state.contractHash !== "string" ||
    state.contractHash.trim() === ""
  ) {
    fail("extension.contractHash", "must be a non-empty string");
  }
  if (
    typeof state.bindings !== "object" ||
    state.bindings === null ||
    Array.isArray(state.bindings) ||
    Object.values(state.bindings).some((value) => typeof value !== "string")
  ) {
    fail("extension.bindings", "must map slot ids to model configuration ids");
  }
  if (state.outputs !== undefined) {
    if (
      typeof state.outputs !== "object" ||
      state.outputs === null ||
      Array.isArray(state.outputs)
    ) {
      fail("extension.outputs", "must map port ids to values");
    }
    for (const [port, values] of Object.entries(
      state.outputs as Record<string, unknown>,
    )) {
      if (!Array.isArray(values)) {
        fail(`extension.outputs.${port}`, "must be a list");
      }
      for (const value of values as unknown[]) {
        if (
          typeof value !== "object" ||
          value === null ||
          Array.isArray(value)
        ) {
          fail(
            `extension.outputs.${port}`,
            "holds a value that is not an object",
          );
        }
        const held = value as Record<string, unknown>;
        if (typeof held.type !== "string") {
          fail(`extension.outputs.${port}`, "holds a value with no type");
        }
        if (held.type === "text" && typeof held.text !== "string") {
          fail(`extension.outputs.${port}`, "holds a text value with no words");
        }
        if (held.type !== "text" && typeof held.assetId !== "string") {
          fail(
            `extension.outputs.${port}`,
            "holds a media value with no asset",
          );
        }
      }
    }
  }
}

function decodeCanvas(
  value: unknown,
  report: CanvasDecodeReport,
): CanvasDocument {
  const doc = asRecord(value, "canvas[]");
  const settings = asRecord(doc.settings, "canvas[].settings");
  const id = asString(doc.id, "canvas[].id");
  const storyId = nonEmptyString(doc.storyId);
  if (
    doc.storyId !== undefined &&
    doc.storyId !== null &&
    storyId === undefined
  ) {
    reportDrop(report, {
      kind: "field",
      canvasId: id,
      field: "storyId",
      reason: "canvas storyId must be a non-empty string",
    });
  }
  const nodes: WorkflowNode[] = [];
  const nodeIds = new Set<string>();
  for (const held of asArray(doc.nodes, "canvas[].nodes")) {
    const nodeId = optionalString(recordValue(held)?.id);
    try {
      const node = decodeNode(held, id, storyId, report);
      if (nodeIds.has(node.id)) {
        throw new MokaCodecError(
          "MOKA_BSON_INVALID",
          `Duplicate node id "${node.id}"`,
        );
      }
      nodeIds.add(node.id);
      nodes.push(node);
    } catch (error) {
      reportDrop(report, {
        kind: "node",
        canvasId: id,
        ...(nodeId !== undefined ? { nodeId } : {}),
        reason: errorReason(error),
      });
    }
  }

  const canvas = normalizeCanvas(
    {
      id,
      name: asString(doc.name, "canvas[].name"),
      schemaVersion: Math.trunc(
        requireField(unwrapNumber(doc.schemaVersion), "canvas[].schemaVersion"),
      ),
      viewport: decodeViewport(doc.viewport),
      nodes,
      edges: [],
      groups: asArray(doc.groups, "canvas[].groups").map((group) => {
        const record = asRecord(group, "groups[]");
        return {
          groupId: asString(record.groupId, "groups[].groupId"),
          childNodeIds: asArray(
            record.childNodeIds,
            "groups[].childNodeIds",
          ) as string[],
        };
      }),
      settings: {
        background: asString(settings.background, "settings.background") as
          "dots" | "lines" | "blank",
        showMinimap: Boolean(settings.showMinimap),
        snapToGrid: Boolean(settings.snapToGrid),
      },
      sessions: decodeSessions(doc.sessions),
      folderId: optionalString(doc.folderId),
      ...(storyId !== undefined ? { storyId } : {}),
    },
    report,
  );

  const edgeIds = new Set<string>();
  for (const held of asArray(doc.edges, "canvas[].edges")) {
    const edgeId = optionalString(recordValue(held)?.id);
    try {
      const edge = decodeEdge(held);
      if (edgeIds.has(edge.id)) {
        throw new MokaCodecError(
          "MOKA_BSON_INVALID",
          `Duplicate edge id "${edge.id}"`,
        );
      }
      const valid = validateEdgeCandidate(canvas, edge.source, edge.target);
      if (!valid.ok) {
        reportDrop(report, {
          kind: "edge",
          canvasId: id,
          edgeId: edge.id,
          reason: `${valid.code}: ${valid.message}`,
        });
        continue;
      }
      edgeIds.add(edge.id);
      canvas.edges.push(edge);
    } catch (error) {
      reportDrop(report, {
        kind: "edge",
        canvasId: id,
        ...(edgeId !== undefined ? { edgeId } : {}),
        reason: errorReason(error),
      });
    }
  }
  return canvas;
}

/**
 * The folders a project has, or undefined when it has none.
 *
 * Undefined and not an empty list, so that a document written before folders
 * existed is read and written back as the bytes it arrived with.
 */
function decodeFolders(value: unknown): CanvasFolder[] | undefined {
  if (value === undefined || value === null) return undefined;
  return asArray(value, "folders").map((folder) => {
    const doc = asRecord(folder, "folders[]");
    return {
      id: asString(doc.id, "folders[].id"),
      name: asString(doc.name, "folders[].name"),
      parentId: optionalString(doc.parentId),
      createdAt: asString(doc.createdAt, "folders[].createdAt"),
    };
  });
}

// ---------------------------------------------------------------------------
// The cutting room
// ---------------------------------------------------------------------------

function decodeAdjust(value: unknown): ClipAdjust | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "clips[].adjust");
  const adjust: ClipAdjust = {
    brightness: requireField(unwrapNumber(doc.brightness), "adjust.brightness"),
    contrast: requireField(unwrapNumber(doc.contrast), "adjust.contrast"),
    saturation: requireField(unwrapNumber(doc.saturation), "adjust.saturation"),
  };
  const temperature = unwrapNumber(doc.temperature);
  if (temperature !== undefined) adjust.temperature = temperature;
  const tint = unwrapNumber(doc.tint);
  if (tint !== undefined) adjust.tint = tint;
  return adjust;
}

const TEXT_STYLE_KEYS = [
  "fontFamily",
  "fontSize",
  "color",
  "bold",
  "italic",
  "align",
  "position",
  "background",
  "strokeWidth",
  "strokeColor",
] as const;

const TEXT_ALIGNS = ["left", "center", "right"] as const;
const TEXT_POSITIONS = ["top", "center", "bottom"] as const;

/**
 * One of the words an enum field may hold, refused the way the other
 * language's deserializer would refuse it: a reader and a writer that
 * disagree about what a stored word means must not both accept the file.
 */
function oneOf<T extends string>(
  values: readonly T[],
  value: string,
  what: string,
): T {
  if (!values.includes(value as T))
    throw new MokaCodecError(
      "MOKA_BSON_INVALID",
      `${what} "${value}" is not one this build reads`,
    );
  return value as T;
}

function decodeTextStyle(value: unknown): TextClipStyle {
  const doc = asRecord(value, "clips[].text.style");
  const style: Record<string, unknown> = {};
  for (const key of TEXT_STYLE_KEYS) {
    if (key === "background") {
      // Null is a value here — no backing plate — so the key is asked for
      // by its presence rather than by its value.
      if (!("background" in doc))
        throw new MokaCodecError(
          "MOKA_FIELD_MISSING",
          `canvas.moka is missing required field "text.style.background"`,
        );
      style.background = doc.background;
      continue;
    }
    style[key] = requireField(doc[key], `text.style.${key}`);
  }
  style.align = oneOf(TEXT_ALIGNS, style.align as string, "Text align");
  style.position = oneOf(
    TEXT_POSITIONS,
    style.position as string,
    "Text position",
  );
  const x = unwrapNumber(doc.x);
  if (x !== undefined) style.x = x;
  const y = unwrapNumber(doc.y);
  if (y !== undefined) style.y = y;
  const rotation = unwrapNumber(doc.rotation);
  if (rotation !== undefined) style.rotation = rotation;
  const letterSpacing = unwrapNumber(doc.letterSpacing);
  if (letterSpacing !== undefined) style.letterSpacing = letterSpacing;
  const lineHeight = unwrapNumber(doc.lineHeight);
  if (lineHeight !== undefined) style.lineHeight = lineHeight;
  const fadeMs = unwrapNumber(doc.fadeMs);
  if (fadeMs !== undefined) style.fadeMs = fadeMs;
  if (doc.shadow !== undefined) {
    const shadow = asRecord(doc.shadow, "clips[].text.style.shadow");
    style.shadow = {
      color: requireField(shadow.color, "text.style.shadow.color"),
      offsetX: requireField(
        unwrapNumber(shadow.offsetX),
        "text.style.shadow.offsetX",
      ),
      offsetY: requireField(
        unwrapNumber(shadow.offsetY),
        "text.style.shadow.offsetY",
      ),
      blur: requireField(unwrapNumber(shadow.blur), "text.style.shadow.blur"),
    };
  }
  const enter = doc.enter;
  if (enter !== undefined) {
    if (
      enter !== "none" &&
      enter !== "zoom" &&
      enter !== "slideUp" &&
      enter !== "slideDown"
    )
      throw new MokaCodecError(
        "MOKA_BSON_INVALID",
        `Text enter "${String(enter)}" is not one this build reads`,
      );
    style.enter = enter;
  }
  const enterMs = unwrapNumber(doc.enterMs);
  if (enterMs !== undefined) style.enterMs = enterMs;
  return style as unknown as TextClipStyle;
}

const TRACK_KINDS = ["video", "audio", "text"] as const;

function decodeClip(value: unknown): TimelineClip {
  const doc = asRecord(value, "timelines[].clips[]");
  const clip: TimelineClip = {
    id: asString(doc.id, "clips[].id"),
    trackId: asString(doc.trackId, "clips[].trackId"),
    kind: oneOf(TRACK_KINDS, asString(doc.kind, "clips[].kind"), "Clip kind"),
    label: asString(doc.label, "clips[].label"),
    startMs: requireField(decodeLongField(doc.startMs), "clips[].startMs"),
    durationMs: requireField(
      decodeLongField(doc.durationMs),
      "clips[].durationMs",
    ),
    inPointMs: requireField(
      decodeLongField(doc.inPointMs),
      "clips[].inPointMs",
    ),
    outPointMs: requireField(
      decodeLongField(doc.outPointMs),
      "clips[].outPointMs",
    ),
    speed: requireField(unwrapNumber(doc.speed), "clips[].speed"),
    volume: requireField(unwrapNumber(doc.volume), "clips[].volume"),
    fadeInMs: requireField(decodeLongField(doc.fadeInMs), "clips[].fadeInMs"),
    fadeOutMs: requireField(
      decodeLongField(doc.fadeOutMs),
      "clips[].fadeOutMs",
    ),
    muted: Boolean(doc.muted),
    opacity: requireField(unwrapNumber(doc.opacity), "clips[].opacity"),
    createdAt: asString(doc.createdAt, "clips[].createdAt"),
    updatedAt: asString(doc.updatedAt, "clips[].updatedAt"),
  };
  if (doc.assetId !== undefined)
    clip.assetId = asString(doc.assetId, "clips[].assetId");
  if (doc.adjust !== undefined) clip.adjust = decodeAdjust(doc.adjust);
  if (doc.freeze === true) clip.freeze = true;
  if (doc.reversed === true) clip.reversed = true;
  if (doc.linkId !== undefined)
    clip.linkId = asString(doc.linkId, "clips[].linkId");
  if (doc.transform !== undefined) {
    const transform = asRecord(doc.transform, "clips[].transform");
    const crop =
      transform.crop === undefined
        ? undefined
        : (() => {
            const held = asRecord(transform.crop, "clips[].transform.crop");
            return {
              top: requireField(
                unwrapNumber(held.top),
                "clips[].transform.crop.top",
              ),
              right: requireField(
                unwrapNumber(held.right),
                "clips[].transform.crop.right",
              ),
              bottom: requireField(
                unwrapNumber(held.bottom),
                "clips[].transform.crop.bottom",
              ),
              left: requireField(
                unwrapNumber(held.left),
                "clips[].transform.crop.left",
              ),
            };
          })();
    clip.transform = {
      scale: requireField(
        unwrapNumber(transform.scale),
        "clips[].transform.scale",
      ),
      x: requireField(unwrapNumber(transform.x), "clips[].transform.x"),
      y: requireField(unwrapNumber(transform.y), "clips[].transform.y"),
      rotation: requireField(
        unwrapNumber(transform.rotation),
        "clips[].transform.rotation",
      ),
      ...(crop !== undefined ? { crop } : {}),
    };
  }
  if (doc.blend !== undefined) {
    const blend = asString(doc.blend, "clips[].blend");
    if (blend !== "multiply" && blend !== "screen" && blend !== "overlay")
      throw new MokaCodecError(
        "MOKA_BSON_INVALID",
        `Clip blend "${blend}" is not one this build reads`,
      );
    clip.blend = blend;
  }
  if (doc.keyframes !== undefined) {
    clip.keyframes = asArray(doc.keyframes, "clips[].keyframes").map((key) => {
      const entry = asRecord(key, "clips[].keyframes[]");
      const held: ClipKeyframe = {
        atMs: requireField(decodeLongField(entry.atMs), "keyframes[].atMs"),
      };
      const scale = unwrapNumber(entry.scale);
      if (scale !== undefined) held.scale = scale;
      const x = unwrapNumber(entry.x);
      if (x !== undefined) held.x = x;
      const y = unwrapNumber(entry.y);
      if (y !== undefined) held.y = y;
      return held;
    });
  }
  if (doc.mask !== undefined) {
    const mask = asRecord(doc.mask, "clips[].mask");
    const shape = asString(mask.shape, "clips[].mask.shape");
    if (shape !== "rect" && shape !== "ellipse")
      throw new MokaCodecError(
        "MOKA_BSON_INVALID",
        `Clip mask shape "${shape}" is not one this build reads`,
      );
    clip.mask = {
      shape,
      x: requireField(unwrapNumber(mask.x), "clips[].mask.x"),
      y: requireField(unwrapNumber(mask.y), "clips[].mask.y"),
      width: requireField(unwrapNumber(mask.width), "clips[].mask.width"),
      height: requireField(unwrapNumber(mask.height), "clips[].mask.height"),
      feather: requireField(unwrapNumber(mask.feather), "clips[].mask.feather"),
    };
  }
  if (doc.filter !== undefined) {
    const filter = asString(doc.filter, "clips[].filter") as ClipFilterPreset;
    clip.filter = filter;
  }
  if (doc.look !== undefined) clip.look = asString(doc.look, "clips[].look");
  if (doc.lookIntensity !== undefined)
    clip.lookIntensity = requireField(
      unwrapNumber(doc.lookIntensity),
      "clips[].lookIntensity",
    );
  if (doc.gradeEnabled !== undefined)
    clip.gradeEnabled = Boolean(doc.gradeEnabled);
  if (doc.text !== undefined) {
    const textDoc = asRecord(doc.text, "clips[].text");
    clip.text = {
      content: asString(textDoc.content, "clips[].text.content"),
      style: decodeTextStyle(textDoc.style),
    };
  }
  return clip;
}

function decodeTrack(value: unknown): TimelineTrack {
  const doc = asRecord(value, "timelines[].tracks[]");
  return {
    id: asString(doc.id, "tracks[].id"),
    kind: oneOf(TRACK_KINDS, asString(doc.kind, "tracks[].kind"), "Track kind"),
    name: asString(doc.name, "tracks[].name"),
    muted: Boolean(doc.muted),
    hidden: Boolean(doc.hidden),
    locked: Boolean(doc.locked),
    ...(doc.collapsed === undefined
      ? {}
      : { collapsed: Boolean(doc.collapsed) }),
    ...(doc.gainDb === undefined
      ? {}
      : {
          gainDb: requireField(unwrapNumber(doc.gainDb), "tracks[].gainDb"),
        }),
    ...(doc.solo === undefined ? {} : { solo: Boolean(doc.solo) }),
    ...(doc.duckUnder === undefined
      ? {}
      : { duckUnder: asString(doc.duckUnder, "tracks[].duckUnder") }),
    createdAt: asString(doc.createdAt, "tracks[].createdAt"),
  };
}

function decodeTransition(value: unknown): TimelineTransition {
  const doc = asRecord(value, "timelines[].transitions[]");
  const kind = asString(doc.kind, "transitions[].kind") as TransitionKind;
  if (!TRANSITION_KINDS.includes(kind)) {
    throw new MokaCodecError(
      "MOKA_BSON_INVALID",
      `Transition kind "${kind}" is not one this build reads`,
    );
  }
  return {
    id: asString(doc.id, "transitions[].id"),
    afterClipId: asString(doc.afterClipId, "transitions[].afterClipId"),
    kind,
    durationMs: requireField(
      decodeLongField(doc.durationMs),
      "transitions[].durationMs",
    ),
    createdAt: asString(doc.createdAt, "transitions[].createdAt"),
  };
}

function decodeTimeline(value: unknown): TimelineDocument {
  const doc = asRecord(value, "timelines[]");
  const settings = asRecord(doc.settings, "timelines[].settings");
  const schemaVersion = Math.trunc(
    requireField(unwrapNumber(doc.schemaVersion), "timelines[].schemaVersion"),
  );
  if (schemaVersion > TIMELINE_SCHEMA_VERSION) {
    throw new MokaCodecError(
      "MOKA_VERSION_UNSUPPORTED",
      `Timeline schema version ${schemaVersion} is not supported (expected ${TIMELINE_SCHEMA_VERSION} or earlier)`,
    );
  }
  return {
    id: asString(doc.id, "timelines[].id"),
    name: asString(doc.name, "timelines[].name"),
    schemaVersion,
    settings: {
      fps: Math.trunc(
        requireField(unwrapNumber(settings.fps), "timelines[].settings.fps"),
      ),
      width: Math.trunc(
        requireField(
          unwrapNumber(settings.width),
          "timelines[].settings.width",
        ),
      ),
      height: Math.trunc(
        requireField(
          unwrapNumber(settings.height),
          "timelines[].settings.height",
        ),
      ),
      background: asString(
        settings.background,
        "timelines[].settings.background",
      ),
    },
    tracks: asArray(doc.tracks, "timelines[].tracks").map(decodeTrack),
    clips: asArray(doc.clips, "timelines[].clips").map(decodeClip),
    transitions: asArray(doc.transitions, "timelines[].transitions").map(
      decodeTransition,
    ),
    ...(doc.markers === undefined
      ? {}
      : {
          markers: asArray(doc.markers, "timelines[].markers").map((value) => {
            const marker = asRecord(value, "timelines[].markers[]");
            const color = asString(marker.color, "timelines[].markers[].color");
            if (!(MARKER_COLORS as readonly string[]).includes(color))
              throw new MokaCodecError(
                "MOKA_BSON_INVALID",
                `timelines[].markers[].color is not one of ${MARKER_COLORS.join(", ")}`,
              );
            return {
              id: asString(marker.id, "timelines[].markers[].id"),
              atMs: Math.trunc(
                requireField(
                  unwrapNumber(marker.atMs),
                  "timelines[].markers[].atMs",
                ),
              ),
              label: asString(marker.label, "timelines[].markers[].label"),
              color: color as MarkerColor,
            };
          }),
        }),
    ...(doc.inPointMs === undefined
      ? {}
      : {
          inPointMs:
            doc.inPointMs === null
              ? null
              : Math.trunc(
                  requireField(
                    unwrapNumber(doc.inPointMs),
                    "timelines[].inPointMs",
                  ),
                ),
        }),
    ...(doc.outPointMs === undefined
      ? {}
      : {
          outPointMs:
            doc.outPointMs === null
              ? null
              : Math.trunc(
                  requireField(
                    unwrapNumber(doc.outPointMs),
                    "timelines[].outPointMs",
                  ),
                ),
        }),
    createdAt: asString(doc.createdAt, "timelines[].createdAt"),
    updatedAt: asString(doc.updatedAt, "timelines[].updatedAt"),
  };
}

/**
 * The timelines a project has cut, or undefined when it has cut none.
 *
 * Undefined and not an empty list, so that a document written before the
 * cutting room existed is read and written back as the bytes it arrived with.
 */
function decodeTimelines(value: unknown): TimelineDocument[] | undefined {
  if (value === undefined || value === null) return undefined;
  return asArray(value, "timelines").map(decodeTimeline);
}

/**
 * One of the words an enum field holds, or the fallback when it holds another.
 *
 * A board is words a model wrote and a reader edited, and a word this build
 * does not know is not a reason to refuse the whole project: the shot is read
 * as the plainest thing it could be, which is what a reader looking at one
 * odd row would have assumed anyway. Words whose meaning changes what is done
 * with them — a track's kind, a transition — are refused instead.
 */
function fallbackOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
  fallback: T,
): T {
  return typeof value === "string" && values.includes(value as T)
    ? (value as T)
    : fallback;
}

/**
 * How many reference pictures a frame may carry, as a document holds it.
 *
 * A document written before the limit existed says nothing, and the default is
 * what it meant; one that says a number no command would accept is read as the
 * nearest bound rather than refusing the whole story.
 */
function decodeReferenceImages(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.min(REFERENCE_IMAGES_MAX, Math.max(0, value))
    : REFERENCE_IMAGES_DEFAULT;
}

function decodeStoryTake(value: unknown): StoryTake {
  const doc = asRecord(value, "stories[].takes[]");
  // The list is what a take is; a document from when a take was a single file
  // carries it as a lone assetId, which is the one-file list it means.
  const assetIds =
    doc.assetIds === undefined
      ? [asString(doc.assetId, "takes[].assetId")]
      : asArray(doc.assetIds, "takes[].assetIds").map((held) =>
          asString(held, "takes[].assetIds[]"),
        );
  const take: StoryTake = {
    assetIds,
    createdAt: asString(doc.createdAt, "takes[].createdAt"),
  };
  if (doc.jobId !== undefined) take.jobId = optionalString(doc.jobId);
  if (doc.itemId !== undefined) take.itemId = optionalString(doc.itemId);
  if (doc.note !== undefined) take.note = optionalString(doc.note);
  const inMs = decodeLongField(doc.inMs);
  if (inMs !== undefined) take.inMs = inMs;
  const outMs = decodeLongField(doc.outMs);
  if (outMs !== undefined) take.outMs = outMs;
  return take;
}

function decodeStorySlot(value: unknown): StorySlot {
  const doc = asRecord(value, "stories[].slots[]");
  const slot: StorySlot = {
    takes: asArray(doc.takes, "slots[].takes").map(decodeStoryTake),
  };
  if (doc.pending !== undefined) {
    const pending = asRecord(doc.pending, "slots[].pending");
    slot.pending = {
      jobId: asString(pending.jobId, "slots[].pending.jobId"),
      count: Math.trunc(
        requireField(unwrapNumber(pending.count), "slots[].pending.count"),
      ),
      takes: asArray(pending.takes, "slots[].pending.takes").map(
        decodeStoryTake,
      ),
    };
  }
  return slot;
}

function decodeStoryDialogue(value: unknown): StoryDialogueLine {
  const doc = asRecord(value, "keyframes[].dialogue[]");
  const line: StoryDialogueLine = {
    // A line written before lines had names is given one as it is read: the
    // document is saved whole, so the name lands on disk with the next save
    // and every read after that sees the same one.
    id: doc.id === undefined ? newId() : asString(doc.id, "dialogue[].id"),
    speaker: asString(doc.speaker, "dialogue[].speaker"),
    text: asString(doc.text, "dialogue[].text"),
  };
  if (doc.characterId !== undefined)
    line.characterId = optionalString(doc.characterId);
  if (doc.tone !== undefined) line.tone = optionalString(doc.tone);
  return line;
}

function decodeStoryKeyframe(value: unknown): StoryKeyframe {
  const doc = asRecord(value, "stories[].keyframes[]");
  const keyframe: StoryKeyframe = {
    id: asString(doc.id, "keyframes[].id"),
    title: asString(doc.title, "keyframes[].title"),
    shotSize: fallbackOneOf(STORY_SHOT_SIZES, doc.shotSize, "medium"),
    cameraMove: fallbackOneOf(STORY_CAMERA_MOVES, doc.cameraMove, "static"),
    angle: fallbackOneOf(STORY_CAMERA_ANGLES, doc.angle, "eyeLevel"),
    content: asString(doc.content, "keyframes[].content"),
    dialogue: asArray(doc.dialogue, "keyframes[].dialogue").map(
      decodeStoryDialogue,
    ),
    durationMs: requireField(
      decodeLongField(doc.durationMs),
      "keyframes[].durationMs",
    ),
    art: decodeStorySlot(doc.art),
    video: decodeStorySlot(doc.video),
  };
  const motion = optionalString(doc.motion);
  if (motion !== undefined && motion !== "") keyframe.motion = motion;
  // A frame nobody has said anything about stays a frame nobody has said
  // anything about: reference is what the absence means, and the word is
  // written down only when some other one was.
  if (doc.filmRole !== undefined) {
    keyframe.filmRole = fallbackOneOf(
      STORY_FILM_ROLES,
      doc.filmRole,
      "reference",
    );
  }
  if (doc.artNotNeeded === true) keyframe.artNotNeeded = true;
  const voices = decodeStoryVoices(doc.voices);
  if (voices !== undefined) keyframe.voices = voices;
  const references = decodeStoryReferences(
    doc.references ?? doc.extraReferences,
  );
  if (references !== undefined) keyframe.references = references;
  const choices = decodeStoryVariantChoices(doc.variantChoices);
  if (choices !== undefined) keyframe.variantChoices = choices;
  return keyframe;
}

/** Which form each mentioned element travels as, as a document holds it. */
function decodeStoryVariantChoices(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "keyframes[].variantChoices");
  const choices: Record<string, string> = {};
  for (const [elementId, variantId] of Object.entries(doc)) {
    if (typeof variantId === "string" && variantId !== "")
      choices[elementId] = variantId;
  }
  return Object.keys(choices).length === 0 ? undefined : choices;
}

/**
 * The pictures a shot is drawn from, as a document holds them.
 *
 * An entry that names neither a file nor an element is not a reference: it
 * could never travel with an ask, and reading it back as one would put a
 * nameless place in the prompt. Older documents kept these pictures apart as
 * `extraReferences`; they are the shot's references now, and an entry nobody
 * named is kept with an empty name so the sheet still holds its picture.
 */
function decodeStoryReferences(
  value: unknown,
): StoryKeyframeReference[] | undefined {
  if (value === undefined) return undefined;
  const held = asArray(value, "keyframes[].references").flatMap(
    (entry): StoryKeyframeReference[] => {
      const doc = asRecord(entry, "keyframes[].references[]");
      const assetId = optionalString(doc.assetId);
      const elementId = optionalString(doc.elementId);
      const variantId = optionalString(doc.variantId);
      const name = optionalString(doc.name) ?? "";
      if (elementId !== undefined && elementId !== "") {
        return [
          {
            elementId,
            ...(variantId !== undefined && variantId !== ""
              ? { variantId }
              : {}),
            name,
          },
        ];
      }
      if (assetId === undefined || assetId === "") return [];
      return [{ assetId, name }];
    },
  );
  // A list a document spells empty is the shot's own answer — the reader took
  // every picture out of it — and is not the same as a list never written.
  return held;
}

/**
 * The lines of a shot read aloud, as a document carries them.
 *
 * A line's take is kept by the line's own name, so a telling written before
 * lines had names has no takes to read: one that names nothing would be a
 * take no line could ever be told apart by.
 */
function decodeStoryVoices(value: unknown): StoryVoiceTake[] | undefined {
  if (value === undefined) return undefined;
  const takes = asArray(value, "keyframes[].voices").flatMap((entry) => {
    const doc = asRecord(entry, "keyframes[].voices[]");
    const lineId = optionalString(doc.lineId);
    if (lineId === undefined || lineId === "") return [];
    return [
      {
        lineId,
        text: asString(doc.text, "voices[].text"),
        voice: optionalString(doc.voice) ?? "",
        slot: decodeStorySlot(doc.slot),
      },
    ];
  });
  return takes.length === 0 ? undefined : takes;
}

function decodeStoryAct(value: unknown): StoryAct {
  const doc = asRecord(value, "stories[].acts[]");
  const sound = asRecord(doc.sound ?? {}, "acts[].sound");
  const act: StoryAct = {
    id: asString(doc.id, "acts[].id"),
    title: asString(doc.title, "acts[].title"),
    summary: asString(doc.summary, "acts[].summary"),
    characterIds: asArray(doc.characterIds ?? [], "acts[].characterIds").map(
      (id) => asString(id, "acts[].characterIds[]"),
    ),
    propIds: asArray(doc.propIds ?? [], "acts[].propIds").map((id) =>
      asString(id, "acts[].propIds[]"),
    ),
    sound: {
      music: optionalString(sound.music) ?? "",
      sfx: optionalString(sound.sfx) ?? "",
      ...(sound.ambience !== undefined
        ? { ambience: optionalString(sound.ambience) }
        : {}),
    },
    keyframes: asArray(doc.keyframes ?? [], "acts[].keyframes").map(
      decodeStoryKeyframe,
    ),
    video: decodeStorySlot(doc.video),
  };
  if (doc.sceneId !== undefined) act.sceneId = optionalString(doc.sceneId);
  const plan = optionalString(doc.plan);
  if (plan !== undefined) act.plan = plan;
  if (doc.continueFromPrevious === true) act.continueFromPrevious = true;
  const videoModel = optionalString(doc.videoModel);
  if (videoModel !== undefined) act.videoModel = videoModel;
  if (doc.voiceReferences === true || doc.voiceReferences === false)
    act.voiceReferences = doc.voiceReferences;
  if (doc.shotGranularity !== undefined)
    act.shotGranularity = fallbackOneOf(
      STORY_SHOT_GRANULARITIES,
      doc.shotGranularity,
      "act",
    );
  if (doc.voice !== undefined) act.voice = decodeStorySlot(doc.voice);
  if (doc.music !== undefined) act.music = decodeStorySlot(doc.music);
  if (doc.transition !== undefined) {
    const transition = asRecord(doc.transition, "acts[].transition");
    // Bridges written before the ends were fixed read as they are: the words
    // and the length are the bridge, and the ends are the neighbours' clips.
    act.transition = {
      prompt: optionalString(transition.prompt) ?? "",
      durationMs:
        decodeLongField(transition.durationMs) ?? DEFAULT_STORY_TRANSITION_MS,
    };
  }
  return act;
}

function decodeStoryChapter(value: unknown): StoryChapter {
  const doc = asRecord(value, "stories[].chapters[]");
  const chapter: StoryChapter = {
    id: asString(doc.id, "chapters[].id"),
    title: asString(doc.title, "chapters[].title"),
    synopsis: asString(doc.synopsis, "chapters[].synopsis"),
    targetDurationMs: requireField(
      decodeLongField(doc.targetDurationMs),
      "chapters[].targetDurationMs",
    ),
    acts: asArray(doc.acts ?? [], "chapters[].acts").map(decodeStoryAct),
  };
  const revision = decodeLongField(doc.revision);
  if (revision !== undefined) chapter.revision = revision;
  const boardRevision = decodeLongField(doc.boardRevision);
  if (boardRevision !== undefined) chapter.boardRevision = boardRevision;
  if (doc.boardOutline !== undefined && doc.boardOutline !== null) {
    const outline = asRecord(doc.boardOutline, "chapters[].boardOutline");
    chapter.boardOutline = {
      title: asString(outline.title, "chapters[].boardOutline.title"),
      synopsis: asString(outline.synopsis, "chapters[].boardOutline.synopsis"),
    };
  }
  if (doc.outlineLocked === true) chapter.outlineLocked = true;
  return chapter;
}

function decodeStoryElement(value: unknown): StoryElement {
  const doc = asRecord(value, "stories[].elements[]");
  const element: StoryElement = {
    id: asString(doc.id, "elements[].id"),
    kind: fallbackOneOf(STORY_ELEMENT_KINDS, doc.kind, "prop"),
    name: asString(doc.name, "elements[].name"),
    description: asString(doc.description, "elements[].description"),
    chapterIds: asArray(doc.chapterIds ?? [], "elements[].chapterIds").map(
      (id) => asString(id, "elements[].chapterIds[]"),
    ),
    main: decodeStorySlot(doc.main),
  };
  if (doc.turnaround !== undefined)
    element.turnaround = decodeStorySlot(doc.turnaround);
  if (doc.voice !== undefined)
    element.voice = decodeStoryVoiceProfile(doc.voice, "elements[].voice");
  const imageModel = optionalString(doc.imageModel);
  if (imageModel !== undefined) element.imageModel = imageModel;
  const ratio = optionalString(doc.ratio);
  if (ratio !== undefined && STORY_ASPECTS.includes(ratio as StoryAspect)) {
    element.ratio = ratio as StoryAspect;
  }
  const variants = decodeStoryElementVariants(doc.variants);
  if (variants !== undefined) element.variants = variants;
  const references = decodePictureReferences(doc.references ?? doc.reference);
  if (references !== undefined) element.references = references;
  return element;
}

/**
 * The pictures an element or a form is drawn from, as a document carries them.
 *
 * Older documents kept one picture under `reference`; that one is read as a
 * list of one, so a telling written before an element could name several
 * keeps what it named.
 */
function decodePictureReferences(
  value: unknown,
): StoryPictureReference[] | undefined {
  if (value === undefined || value === null) return undefined;
  const entries = Array.isArray(value) ? value : [value];
  const references = entries.flatMap((entry) => {
    const reference = decodePictureReference(entry);
    return reference === undefined ? [] : [reference];
  });
  return references.length === 0 ? undefined : references;
}

/** The picture one form is drawn from, as a document carries it. */
function decodePictureReference(
  value: unknown,
): StoryPictureReference | undefined {
  if (value === undefined || value === null) return undefined;
  const doc = asRecord(value, "elements[].reference");
  const kind = optionalString(doc.kind);
  if (kind === "element") {
    const elementId = optionalString(doc.elementId);
    if (elementId === undefined || elementId === "") return undefined;
    const variantId = optionalString(doc.variantId);
    return {
      kind: "element",
      elementId,
      ...(variantId !== undefined && variantId !== "" ? { variantId } : {}),
    };
  }
  if (kind === "asset") {
    const assetId = optionalString(doc.assetId);
    if (assetId === undefined || assetId === "") return undefined;
    return { kind: "asset", assetId };
  }
  return undefined;
}

/**
 * The forms an element takes, as a document carries them.
 *
 * A form with no id or no name could never be switched to or drawn, so it is
 * not read back as one; a list that comes back empty is the absence it was.
 */
function decodeStoryElementVariants(
  value: unknown,
): StoryElementVariant[] | undefined {
  if (value === undefined || value === null) return undefined;
  const forms = asArray(value, "elements[].variants").flatMap((entry) => {
    const doc = asRecord(entry, "elements[].variants[]");
    const id = optionalString(doc.id);
    const name = optionalString(doc.name);
    if (id === undefined || id === "" || name === undefined) return [];
    const form: StoryElementVariant = {
      id,
      name,
      description: optionalString(doc.description) ?? "",
      main: decodeStorySlot(doc.main ?? { takes: [] }),
    };
    if (doc.turnaround !== undefined)
      form.turnaround = decodeStorySlot(doc.turnaround);
    const imageModel = optionalString(doc.imageModel);
    if (imageModel !== undefined) form.imageModel = imageModel;
    const ratio = optionalString(doc.ratio);
    if (ratio !== undefined && STORY_ASPECTS.includes(ratio as StoryAspect)) {
      form.ratio = ratio as StoryAspect;
    }
    const references = decodePictureReferences(doc.references ?? doc.reference);
    if (references !== undefined) form.references = references;
    return [form];
  });
  return forms.length === 0 ? undefined : forms;
}

/**
 * One voice, as a document carries it.
 *
 * The two words that say who reads and in what voice are read as written — a
 * voice left out is handed to the next one, which is a different answer from a
 * voice holding nothing — while the two numbers are read only when they are
 * numbers: a pace nobody could measure is not a pace to read at. A recording
 * is read only when it is named, and a voice that names none is handed on
 * with nothing to copy.
 */
function decodeStoryVoiceProfile(
  value: unknown,
  where: string,
): StoryVoiceProfile {
  const doc = asRecord(value, where);
  const profile: StoryVoiceProfile = {
    model: optionalString(doc.model) ?? "",
    voice: optionalString(doc.voice) ?? "",
  };
  if (typeof doc.rate === "number" && Number.isFinite(doc.rate))
    profile.rate = doc.rate;
  if (typeof doc.pitch === "number" && Number.isFinite(doc.pitch))
    profile.pitch = doc.pitch;
  const instructions = optionalString(doc.instructions);
  if (instructions !== undefined) profile.instructions = instructions;
  const reference = optionalString(doc.referenceAssetId);
  if (reference !== undefined) profile.referenceAssetId = reference;
  return profile;
}

function decodeStoryBrief(value: unknown): StoryBrief {
  const doc = asRecord(value, "stories[].brief");
  const brief: StoryBrief = {
    idea: asString(doc.idea, "brief.idea"),
    totalDurationMs: requireField(
      decodeLongField(doc.totalDurationMs),
      "brief.totalDurationMs",
    ),
    // Documents written before an episode could be told its own length read
    // as the minute it used to be.
    chapterMs: decodeLongField(doc.chapterMs) ?? DEFAULT_CHAPTER_MS,
    aspect: fallbackOneOf(STORY_ASPECTS, doc.aspect, "16:9"),
    genre: asString(doc.genre, "brief.genre"),
    style: asString(doc.style, "brief.style"),
  };
  if (doc.sourceAssetId !== undefined)
    brief.sourceAssetId = optionalString(doc.sourceAssetId);
  if (doc.sourceName !== undefined)
    brief.sourceName = optionalString(doc.sourceName);
  if (doc.sourceSplit !== undefined)
    brief.sourceSplit = Boolean(doc.sourceSplit);
  return brief;
}

function decodeStoryEditClips(value: unknown, where: string): StoryEditClip[] {
  return asArray(value, where).map((entry) => {
    const row = asRecord(entry, `${where}[]`);
    const held: StoryEditClip = {
      actId: asString(row.actId, `${where}[].actId`),
      clipId: asString(row.clipId, `${where}[].clipId`),
    };
    if (row.keyframeId !== undefined)
      held.keyframeId = optionalString(row.keyframeId);
    return held;
  });
}

function decodeStoryEdit(value: unknown): StoryEdit {
  const doc = asRecord(value ?? {}, "stories[].edit");
  const edit: StoryEdit = {};
  if (doc.timelineId !== undefined)
    edit.timelineId = optionalString(doc.timelineId);
  if (doc.clipByAct !== undefined)
    edit.clipByAct = decodeStoryEditClips(doc.clipByAct, "edit.clipByAct");
  if (doc.assembledDigest !== undefined)
    edit.assembledDigest = optionalString(doc.assembledDigest);
  if (doc.chapterCuts !== undefined) {
    edit.chapterCuts = asArray(doc.chapterCuts, "edit.chapterCuts").map(
      (entry): StoryChapterCut => {
        const row = asRecord(entry, "edit.chapterCuts[]");
        const cut: StoryChapterCut = {
          chapterId: asString(row.chapterId, "chapterCuts[].chapterId"),
          timelineId: asString(row.timelineId, "chapterCuts[].timelineId"),
          clipByAct: decodeStoryEditClips(
            row.clipByAct,
            "chapterCuts[].clipByAct",
          ),
        };
        if (row.assembledDigest !== undefined)
          cut.assembledDigest = optionalString(row.assembledDigest);
        return cut;
      },
    );
  }
  return edit;
}

/**
 * The steps an older document had settled, read from the answers it kept.
 *
 * A story written before the room confirmed whole steps said the same thing
 * one place at a time: a chapter agreed to, a description agreed to, a clip
 * agreed to. Reading those back is what keeps a telling someone had finished
 * standing where they left it rather than at the first step of five.
 */
function decodeSteps(
  value: unknown,
  doc: Record<string, unknown>,
): StoryStep[] {
  if (value !== undefined) {
    return STORY_STEPS.filter((step) =>
      asArray(value, "stories[].confirmedSteps").some((held) => held === step),
    );
  }
  const steps: StoryStep[] = [];
  const brief = asRecord(doc.brief ?? {}, "stories[].brief");
  if (
    String(brief.idea ?? "").trim() !== "" ||
    brief.sourceAssetId !== undefined
  ) {
    steps.push("idea");
  }
  const chapters = asArray(doc.chapters ?? [], "stories[].chapters");
  if (
    chapters.length > 0 &&
    chapters.every((held) =>
      Boolean(asRecord(held, "chapters[]").synopsisConfirmed),
    )
  ) {
    steps.push("outline");
  }
  const elements = asArray(doc.elements ?? [], "stories[].elements");
  if (
    elements.length > 0 &&
    elements.every((held) => {
      const element = asRecord(held, "elements[]");
      if (!element.descriptionConfirmed) return false;
      if (!asRecord(element.main ?? {}, "elements[].main").confirmed)
        return false;
      return (
        element.turnaround === undefined ||
        Boolean(asRecord(element.turnaround, "elements[].turnaround").confirmed)
      );
    })
  ) {
    steps.push("elements");
  }
  const acts = chapters.flatMap((held) =>
    asArray(asRecord(held, "chapters[]").acts ?? [], "chapters[].acts"),
  );
  if (
    acts.length > 0 &&
    acts.every((held) => {
      const act = asRecord(held, "acts[]");
      const files = asArray(
        asRecord(act.video ?? {}, "acts[].video").takes ?? [],
        "acts[].video.takes",
      );
      return Boolean(act.videoConfirmed) && files.length > 0;
    })
  ) {
    steps.push("storyboard");
  }
  return steps;
}

function decodePromptOverrides(
  value: unknown,
  field: string,
): Record<string, StoryPromptOverride> {
  const doc = asRecord(value, field);
  const overrides: Record<string, StoryPromptOverride> = {};
  for (const [askId, held] of Object.entries(doc)) {
    const at = `${field}.${askId}`;
    const entry = asRecord(held, at);
    overrides[askId] = {
      prompt: asString(entry.prompt, `${at}.prompt`),
      auto: asString(entry.auto, `${at}.auto`),
    };
  }
  return overrides;
}

function decodeStory(value: unknown): StoryDocument {
  const doc = asRecord(value, "stories[]");
  const schemaVersion = Math.trunc(
    requireField(unwrapNumber(doc.schemaVersion), "stories[].schemaVersion"),
  );
  if (schemaVersion > STORY_SCHEMA_VERSION) {
    throw new MokaCodecError(
      "MOKA_VERSION_UNSUPPORTED",
      `Story schema version ${schemaVersion} is not supported (expected ${STORY_SCHEMA_VERSION} or earlier)`,
    );
  }
  const story: StoryDocument = {
    id: asString(doc.id, "stories[].id"),
    name: asString(doc.name, "stories[].name"),
    schemaVersion,
    brief: decodeStoryBrief(doc.brief),
    chapters: asArray(doc.chapters ?? [], "stories[].chapters").map(
      decodeStoryChapter,
    ),
    elements: asArray(doc.elements ?? [], "stories[].elements").map(
      decodeStoryElement,
    ),
    shotGranularity: fallbackOneOf(
      STORY_SHOT_GRANULARITIES,
      doc.shotGranularity,
      "act",
    ),
    maxReferenceImages: decodeReferenceImages(doc.maxReferenceImages),
    confirmedSteps: decodeSteps(doc.confirmedSteps, doc),
    edit: decodeStoryEdit(doc.edit),
    createdAt: asString(doc.createdAt, "stories[].createdAt"),
    updatedAt: asString(doc.updatedAt, "stories[].updatedAt"),
  };
  if (doc.narrator !== undefined)
    story.narrator = decodeStoryVoiceProfile(
      doc.narrator,
      "stories[].narrator",
    );
  if (doc.overview !== undefined)
    story.overview = asString(doc.overview, "stories[].overview");
  if (doc.videoPromptOverrides !== undefined)
    story.videoPromptOverrides = decodePromptOverrides(
      doc.videoPromptOverrides,
      "stories[].videoPromptOverrides",
    );
  if (doc.imagePromptOverrides !== undefined)
    story.imagePromptOverrides = decodePromptOverrides(
      doc.imagePromptOverrides,
      "stories[].imagePromptOverrides",
    );
  // A shot's words and its reference list are two views of one thing: a
  // document written before the list existed still says which pictures its
  // words call in, so those are recognized among the references as it reads.
  story.chapters = story.chapters.map((chapter) => ({
    ...chapter,
    acts: chapter.acts.map((act) => ({
      ...act,
      keyframes: act.keyframes.map((keyframe) =>
        recognizeKeyframeReferences(story, keyframe),
      ),
    })),
  }));
  return story;
}

/**
 * The stories a project has told, or undefined when it has told none.
 *
 * Undefined and not an empty list, for the reason the timelines give: a
 * document written before the story room existed is read and written back as
 * the bytes it arrived with.
 */
function decodeStories(value: unknown): StoryDocument[] | undefined {
  if (value === undefined || value === null) return undefined;
  return asArray(value, "stories").map(decodeStory);
}

export function decodeMokaFileWithReport(bytes: Uint8Array): MokaDecodeResult {
  const report = emptyDecodeReport();
  if (bytes.length < 5) {
    throw new MokaCodecError(
      "MOKA_BSON_INVALID",
      "canvas.moka is too small to be valid",
    );
  }
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== MOKA_MAGIC[i]) {
      throw new MokaCodecError(
        "MOKA_MAGIC_INVALID",
        "canvas.moka does not start with the MOKA magic bytes",
      );
    }
  }
  let doc: Record<string, unknown>;
  try {
    doc = deserialize(bytes.subarray(4)) as Record<string, unknown>;
  } catch (error) {
    throw new MokaCodecError(
      "MOKA_BSON_INVALID",
      `canvas.moka contains invalid BSON: ${(error as Error).message}`,
    );
  }

  const version = asString(doc.version, "version");
  if (version !== MOKA_FILE_VERSION) {
    throw new MokaCodecError(
      "MOKA_VERSION_UNSUPPORTED",
      `canvas.moka version "${version}" is not supported (expected "v1")`,
    );
  }

  const metadataDoc = asRecord(doc.metadata, "metadata");
  const metadata: ProjectMetadata = {
    id: asString(metadataDoc.id, "metadata.id"),
    name: asString(metadataDoc.name, "metadata.name"),
    description: optionalString(metadataDoc.description),
    coverPath: optionalString(metadataDoc.coverPath),
    revision: Math.trunc(
      requireField(unwrapNumber(metadataDoc.revision), "metadata.revision"),
    ),
    createdAt: asString(metadataDoc.createdAt, "metadata.createdAt"),
    updatedAt: asString(metadataDoc.updatedAt, "metadata.updatedAt"),
  };

  const resourcesDoc = asRecord(doc.resources, "resources");
  const resources = Object.fromEntries(
    PROJECT_ASSET_CATEGORIES.map((category) => [
      category,
      asArray(resourcesDoc[category] ?? [], `resources.${category}`).map(
        decodeResource,
      ),
    ]),
  ) as MokaFile["resources"];

  const canvas = asArray(doc.canvas, "canvas").map((held) =>
    decodeCanvas(held, report),
  );
  const folders = decodeFolders(doc.folders);
  const timelines = decodeTimelines(doc.timelines);
  const stories = decodeStories(doc.stories);
  const directorScenes =
    doc.directorScenes === undefined || doc.directorScenes === null
      ? undefined
      : asArray(doc.directorScenes, "directorScenes").map((scene) =>
          decodeDirectorScene(scene),
        );

  return {
    moka: {
      version: MOKA_FILE_VERSION,
      metadata,
      resources,
      ...(folders !== undefined ? { folders } : {}),
      ...(timelines !== undefined ? { timelines } : {}),
      ...(stories !== undefined ? { stories } : {}),
      ...(directorScenes !== undefined ? { directorScenes } : {}),
      canvas,
    },
    report,
  };
}

/** The established document-only entry; callers that surface open reports use the other one. */
export function decodeMokaFile(bytes: Uint8Array): MokaFile {
  return decodeMokaFileWithReport(bytes).moka;
}
