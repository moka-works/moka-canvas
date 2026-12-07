import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  CAMERA_ANGLE_LABELS,
  CAMERA_MOVE_LABELS,
  FILM_ROLE_LABELS,
  MAX_KEYFRAME_MS,
  MAX_KEYFRAME_MOTION,
  MIN_KEYFRAME_MS,
  SHOT_SIZE_LABELS,
  STORY_CAMERA_ANGLES,
  STORY_CAMERA_MOVES,
  STORY_FILM_ROLES,
  STORY_SHOT_SIZES,
  actCast,
  actGranularity,
  createKeyframe,
  currentTake,
  elementForm,
  elementOf,
  recognizeReferences,
  referenceName,
  referenceTake,
  stripMentionNamed,
  choosePendingTake,
  keyframeAt,
  newId,
  slotWithoutTake,
  slotWithCurrent,
  storyMentions,
  takeFile,
  voiceTakeOf,
  withTake,
  type StoryGuess,
} from "../../../shared/domain";
import type {
  AssetId,
  StoryAct,
  StoryDialogueLine,
  StoryDocument,
  StoryElement,
  StoryKeyframeReference,
  StoryFilmRole,
  MokaFile,
  StoryKeyframe,
  StoryKeyframePatch,
  StorySlot,
  StoryVoiceTake,
} from "../../../shared/domain/types";
import { assetThumbUrl, assetUrl } from "../../../api/assets";
import { findResource } from "../../../shared/domain/validate";
import { i18n } from "../../../shared/i18n";
import { storyKeyframePromptParts } from "../../../shared/prompts";
import { execute } from "../../editor/commands/execute";
import {
  executeCanvasStoryEdit,
  selectStoryboardCards,
} from "../../editor/interactions/canvasStoryCommands";
import { useEditorStore } from "../../editor/stores/editorStore";
import { planAssembly } from "../assembly";
import { fitShotToLines, planDubbing, type DubCue } from "../dubbing";
import {
  actDefaultReferences,
  actVideoCeiling,
  clampSeconds,
  drawnFrames,
  filmRoleOf,
  jobKey,
  keyframeArtCast,
  keyframeCastFor,
  settledRoleFrames,
} from "../jobs/plan";
import {
  actVideoVoiceReference,
  actVoiceReferencesEnabled,
  voiceReferenceFits,
  voiceReferencesFor,
} from "../jobs/voiceReferences";
import { placeText, type PlaceBusy } from "../jobs/places";
import { useProjectStore } from "../../editor/stores/projectStore";
import { planLineVoiceAsks } from "../jobs/plan";
import { elementPlaceholderUrl } from "../elementPlaceholder";
import { useStoryWavesRun } from "../stores/storyJobStore";
import { secondsOf } from "./takes";
import { KeyframeContentField, type MentionKind } from "./KeyframeContentField";
import { storyMentionOptions } from "./storyMentions";
import { frameRatio } from "./ratios";
import { liveStory, removeOldTake, type TakeDrop } from "./removeOldTake";
import { shotClipStale } from "./staleClips";
import { staleReferences } from "./stalePictures";
import { ElementPictureInspector } from "./ElementPictureInspector";
import { filePictureFromComputer } from "./elementPictures";
import { StoryEditDialog } from "./StoryEditDialog";
import { StoryElementPicker } from "./StoryElementPicker";
import { StoryLibraryPicker } from "./StoryLibraryPicker";
import { StoryLightbox } from "./StoryLightbox";
import { StoryPicks } from "./StoryPicks";
import { StorySlotView } from "./StorySlotView";
import { keepTake, removeTake, trimTake, type TakePlace } from "./takePicks";
import { clipChoiceKey, useClipChoiceStore } from "../stores/clipChoiceStore";
import { useField } from "./useField";
import { ImagePromptDialog } from "./ImagePromptDialog";
import { VideoPromptDialog } from "./VideoPromptDialog";
import { MoreMenu } from "../components/MoreMenu";
import { ModelPicker } from "../../settings/ModelPicker";

/** How wide the little references beside a frame's ask are asked for: they are
    drawn 44 px square, and the inspector shows the file itself. */
const REF_THUMB_WIDTH = 128;

/** How wide a shot's clip poster is asked for: its preview is drawn 96 px. */
const CLIP_POSTER_WIDTH = 192;

/** How wide a shot's clip poster is asked for where the clip is watched full-size. */
const CLIP_PREVIEW_WIDTH = 1024;
import { moved, splitAct, writeKeyframes } from "./writeBoard";

/** The longest and shortest a shot may be, in seconds. */
const SHOT_MIN_S = 0.4;
const SHOT_MAX_S = 60;

/**
 * One act's shots, as the table a board is: framing, movement, what is shown,
 * what is said, how long it runs, and the frame drawn for it.
 *
 * The table is the reader's to write in for as long as the telling is being
 * worked on: nothing here is sealed once the pictures have been asked for, so
 * a shot discovered to be framed wrongly is corrected where it stands — and
 * the frames and the clips are made again from what it says now.
 *
 * The table is only how a board is read and edited: what a cell writes goes
 * through the command pipeline like everything else, so a shot that was
 * mis-typed is undone rather than argued with.
 */
export function KeyframeTable({
  story,
  productionCanvasId,
  chapterId,
  act,
  guesses,
  busyKeyframes,
  busyClips,
  busyLines,
  driftedFrames,
}: {
  story: StoryDocument;
  productionCanvasId?: string;
  chapterId: string;
  act: StoryAct;
  /** The cells whose framing the reading chose rather than read. */
  guesses: StoryGuess[];
  /** The shots being drawn just now, by the place's own name. */
  busyKeyframes: Map<string, PlaceBusy>;
  /** The shots being filmed just now, by the place's own name. */
  busyClips: Map<string, PlaceBusy>;
  /** The lines being read just now, by the line's own name. */
  busyLines: Map<string, PlaceBusy>;
  /** The shots whose pictures were drawn from words that have since changed. */
  driftedFrames: Set<string>;
}) {
  const { t } = useTranslation();
  const [dialogueAt, setDialogueAt] = useState<string | null>(null);
  const perShot = actGranularity(act, story.shotGranularity) === "keyframe";
  // The last drawn frame cannot open a pair — nothing is drawn after it — and
  // the act's own closing frame, when the pair before it takes it, is not the
  // reader's to give a role at all.
  const drawn = drawnFrames(act);
  const lastDrawn = drawn.length === 0 ? undefined : drawn[drawn.length - 1].id;
  const settled = settledRoleFrames(act);

  const addShot = () => {
    writeKeyframes(
      story,
      chapterId,
      act,
      [...act.keyframes, createKeyframe(act.keyframes.length)],
      productionCanvasId,
    );
  };

  return (
    <div className="story-table-wrap">
      <table className="story-table" data-testid="story-table">
        <thead>
          <tr>
            <th className="story-col-index">#</th>
            <th>{t("story:storyboard.attributes")}</th>
            <th>{t("story:storyboard.content")}</th>
            <th>{t("story:storyboard.frame")}</th>
            {perShot && <th>{t("story:storyboard.clip")}</th>}
            <th>{t("story:storyboard.rowActions")}</th>
          </tr>
        </thead>
        <tbody>
          {act.keyframes.map((keyframe, index) => (
            <KeyframeRow
              act={act}
              busy={busyKeyframes.get(keyframe.id)}
              busyLines={busyLines}
              clipBusy={busyClips.get(keyframe.id)}
              chapterId={chapterId}
              dialogueOpen={dialogueAt === keyframe.id}
              drifted={driftedFrames.has(keyframe.id)}
              guesses={guesses.filter((guess) => guess.keyframe === index + 1)}
              index={index}
              key={keyframe.id}
              keyframe={keyframe}
              onDialogue={() =>
                setDialogueAt(dialogueAt === keyframe.id ? null : keyframe.id)
              }
              perShot={perShot}
              productionCanvasId={productionCanvasId}
              roleLocked={settled.has(keyframe.id)}
              rolePairable={keyframe.id !== lastDrawn}
              story={story}
            />
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={perShot ? 6 : 5}>
              <button
                className="link"
                data-testid="story-kf-add"
                onClick={addShot}
                type="button"
              >
                {t("story:storyboard.addShot")}
              </button>
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/**
 * How a drawn frame is used when the act is shot.
 *
 * Offered beside the picture it belongs to, and only while the story is
 * boarded an act at a time: a shot made into its own clip is filmed from its
 * own frame whatever any role says, so the pick has nothing to decide there.
 * A role the reader gave before the board moved on — a pair whose frame after
 * it was taken away — is kept on show as a disabled word rather than quietly
 * rewritten, since what the act does with the frame is not what the frame says.
 */
function FilmRoleSelect({
  role,
  index,
  locked,
  pairable,
  onWrite,
}: {
  role: StoryFilmRole;
  index: number;
  /** Whether the act closes on this frame's pair, taking its role away. */
  locked: boolean;
  /** Whether pairing with the frame after it is still on offer. */
  pairable: boolean;
  onWrite: (role: StoryFilmRole) => void;
}) {
  const { t } = useTranslation();
  const cell = t("story:storyboard.cell", {
    at: index + 1,
    name: t("story:storyboard.filmRole"),
  });
  return (
    <select
      aria-label={cell}
      className="story-kf-role"
      data-testid={`story-kf-role-${index}`}
      disabled={locked}
      onChange={(event) => onWrite(event.target.value as StoryFilmRole)}
      title={
        locked
          ? t("story:storyboard.filmRoleSettled")
          : t("story:storyboard.filmRoleHint")
      }
      value={role}
    >
      {STORY_FILM_ROLES.filter(
        (each) => each !== "firstLastFrame" || pairable,
      ).map((each) => (
        <option key={each} value={each}>
          {t(FILM_ROLE_LABELS[each])}
        </option>
      ))}
      {!pairable && role === "firstLastFrame" && (
        <option disabled value="firstLastFrame">
          {t(FILM_ROLE_LABELS.firstLastFrame)}
        </option>
      )}
    </select>
  );
}

/** One shot of the table, and the row the lines of its dialogue are edited in. */
function KeyframeRow({
  story,
  chapterId,
  act,
  keyframe,
  index,
  guesses,
  perShot,
  productionCanvasId,
  roleLocked,
  rolePairable,
  busy,
  busyLines,
  clipBusy,
  dialogueOpen,
  drifted,
  onDialogue,
}: {
  story: StoryDocument;
  chapterId: string;
  act: StoryAct;
  keyframe: StoryKeyframe;
  index: number;
  guesses: StoryGuess[];
  perShot: boolean;
  productionCanvasId?: string;
  /** Whether the act closes on this frame's pair, taking its role away. */
  roleLocked: boolean;
  /** Whether pairing with the frame after it is still on offer. */
  rolePairable: boolean;
  busy: PlaceBusy | undefined;
  /** The lines of this act being read just now, by the line's own name. */
  busyLines: Map<string, PlaceBusy>;
  /** Whether this shot's own clip is being made just now. */
  clipBusy: PlaceBusy | undefined;
  /** Whether this picture was drawn from words that have since changed. */
  drifted: boolean;
  dialogueOpen: boolean;
  onDialogue: () => void;
}) {
  const { t } = useTranslation();
  const canvasSelection = useEditorStore((state) => state.selection.nodeIds);
  const productionCanvas = useProjectStore((state) =>
    productionCanvasId === undefined
      ? undefined
      : state.moka?.canvas.find((canvas) => canvas.id === productionCanvasId),
  );
  const rowSelected =
    productionCanvas?.nodes.some(
      (node) =>
        canvasSelection.includes(node.id) &&
        node.story?.storyId === story.id &&
        "keyframeId" in node.story.target &&
        node.story.target.keyframeId === keyframe.id,
    ) ?? false;
  const [picking, setPicking] = useState(false);
  const [pickingClip, setPickingClip] = useState(false);
  const [editing, setEditing] = useState(false);
  const [askingPrompt, setAskingPrompt] = useState(false);
  const [editingImagePrompt, setEditingImagePrompt] = useState(false);
  const [playing, setPlaying] = useState(false);
  // The file this row files from this computer, named by the menu.
  const uploadFile = useRef<HTMLInputElement>(null);
  // A preview the server could not draw steps back to the shot's drawn frame,
  // rather than leaving a broken picture. The address is held rather than a
  // flag, so a new take is tried even after an older one failed.
  const [failedPoster, setFailedPoster] = useState<string | undefined>();
  const at = index + 1;
  const cell = (name: string) => t("story:storyboard.cell", { at, name });
  const clip = currentTake(keyframe.video);
  const clipPlace: TakePlace = {
    kind: "keyframeVideo",
    chapterId,
    actId: act.id,
    keyframeId: keyframe.id,
  };
  // A bulk press that filmed several takes for this shot has not chosen: the
  // row says so until the reader keeps one of them.
  const clipChoice = clipChoiceKey(story.id, clipPlace);
  const choosingMain = useClipChoiceStore((state) =>
    state.pending.includes(clipChoice),
  );
  // The clip leads with its own first frame, and falls back to the frame the
  // shot was drawn with where the machine cannot take one out of the film.
  const drawnPoster = takeFile(currentTake(keyframe.art));
  const drawnPosterUrl =
    drawnPoster === undefined
      ? undefined
      : assetThumbUrl(drawnPoster, CLIP_POSTER_WIDTH);
  const clipFrame = clip?.assetIds[0];
  const framePoster =
    clipFrame === undefined
      ? undefined
      : assetThumbUrl(clipFrame, CLIP_POSTER_WIDTH);
  const clipPosterUrl =
    framePoster === undefined || failedPoster === framePoster
      ? drawnPosterUrl
      : framePoster;
  // A shot opened for watching is drawn as large as the window takes it, so
  // the still it opens on is asked for at that size rather than the row's.
  const clipPreviewPoster =
    clipFrame === undefined || failedPoster === framePoster
      ? drawnPosterUrl
      : assetThumbUrl(clipFrame, CLIP_PREVIEW_WIDTH);
  const clipStale = shotClipStale(keyframe);
  const promptId = jobKey({
    kind: "keyframeVideo",
    chapterId,
    actId: act.id,
    keyframeId: keyframe.id,
  });
  const promptEdited = story.videoPromptOverrides?.[promptId] !== undefined;
  // Whether this shot's own clip will carry its speaker's recording: the
  // service hears one only over a short clip, and only a model that declares
  // the ability reads one at all. Read once per row rather than on every
  // keystroke.
  const voiceNames = useMemo(() => {
    if (!actVoiceReferencesEnabled(act)) return [];
    if (
      !story.elements.some(
        (element) => element.voice?.referenceAssetId !== undefined,
      )
    ) {
      return [];
    }
    const ability = actVideoVoiceReference(act);
    if (
      !voiceReferenceFits(
        ability,
        clampSeconds(keyframe.durationMs, actVideoCeiling(act)),
      )
    ) {
      return [];
    }
    return [
      ...new Set(
        voiceReferencesFor(story, keyframe.dialogue, ability.speakers).map(
          (voice) => voice.name,
        ),
      ),
    ];
  }, [story, act, keyframe]);
  const imagePromptId = jobKey({
    kind: "keyframeArt",
    chapterId,
    actId: act.id,
    keyframeId: keyframe.id,
  });
  const imagePromptEdited =
    story.imagePromptOverrides?.[imagePromptId] !== undefined;
  const given = (field: StoryGuess["field"]) =>
    guesses.find((guess) => guess.field === field);

  const write = (patch: StoryKeyframePatch) =>
    writeKeyframe(
      story,
      chapterId,
      act,
      keyframe.id,
      patch,
      productionCanvasId,
    );
  const title = useField(keyframe.title, (value) => {
    const next = value.trim();
    if (next !== "" && next !== keyframe.title) write({ title: next });
  });

  // Every drawing is confirmed over the words it is asked with: the dialog
  // stands in front of the press and draws only what the reader has seen.
  const draw = () => setEditingImagePrompt(true);

  // A frame may be taken from the shelf or from this computer as well as
  // drawn: a shot's picture is a place like any other, and the board is where
  // the reader notices the one they already have.
  const upload = async (file: File) => {
    const assetId = await filePictureFromComputer(file);
    if (assetId !== undefined) {
      keepFrame(story, chapterId, act, keyframe, assetId);
    }
  };

  // The shot is filmed over words the reader has seen, whatever the model's
  // contract: the dialog stands in front of every film press and films only
  // what it was sent.
  const film = () => setAskingPrompt(true);

  const remove = () =>
    writeKeyframes(
      story,
      chapterId,
      act,
      act.keyframes.filter((each) => each.id !== keyframe.id),
      productionCanvasId,
    );

  // A shot discovered to be in the wrong place is moved rather than written
  // again: the row keeps everything that makes it this shot — its words, its
  // picture, its clip — and only the place in the list changes.
  const insertAbove = () => {
    const next = [...act.keyframes];
    next.splice(index, 0, createKeyframe(index));
    writeKeyframes(story, chapterId, act, next, productionCanvasId);
  };
  // A copy is a new shot holding what the row says and shows — words, framing,
  // lines, references, the frame drawn and the clip filmed for it. Its lines
  // are new lines, so nothing read aloud is claimed by the copy.
  const duplicate = () => {
    const copy: StoryKeyframe = {
      ...structuredClone(keyframe),
      id: newId(),
      title: `#${index + 2}`,
      dialogue: keyframe.dialogue.map((line) => ({ ...line, id: newId() })),
    };
    delete copy.voices;
    const next = [...act.keyframes];
    next.splice(index + 1, 0, copy);
    writeKeyframes(story, chapterId, act, next, productionCanvasId);
  };
  const move = (by: number) => {
    const to = index + by;
    if (to < 0 || to >= act.keyframes.length) return;
    writeKeyframes(
      story,
      chapterId,
      act,
      moved(act.keyframes, index, to),
      productionCanvasId,
    );
  };
  const first = index === 0;
  const last = index === act.keyframes.length - 1;

  // A shot is filmed from its own picture: what a clip of a shot nobody has
  // drawn would be made from is the words alone, which is not what the board
  // says the shot looks like.
  const filmed = keyframe.art.takes.length > 0;
  // A shot filmed on its own needs its own frame to start from, so a
  // pictureless shot has nothing to film in that mode: the choice is offered
  // only where the act is filmed whole. A shot already marked so keeps the way
  // back, so a board written before this rule can still be repaired.
  const notNeededChange =
    !perShot || keyframe.artNotNeeded === true
      ? (notNeeded: boolean) => write({ artNotNeeded: notNeeded })
      : undefined;
  // The references this frame was drawn with that have been redrawn since.
  const stale = staleReferences(story, act, keyframe);

  return (
    <>
      <tr
        className={`story-kf-row${rowSelected ? " is-story-selected" : ""}`}
        data-shot-size={keyframe.shotSize}
        data-testid={`story-kf-${index}`}
      >
        <td className="story-col-index">
          <span className="story-kf-number">{at}</span>
          {productionCanvasId !== undefined && (
            <button
              className="link story-card-select"
              data-testid={`story-kf-select-${index}`}
              onClick={() =>
                selectStoryboardCards(productionCanvasId, act.id, keyframe.id)
              }
              type="button"
            >
              {t("editor:production.selectShotCards")}
            </button>
          )}
          {/*
            A shot is inserted where the reader is looking rather than only at
            the end of the list: the button stands in the row it would go above,
            so a board being reworked grows where the work is.
          */}
          <button
            aria-label={cell(t("story:storyboard.insertShot"))}
            className="story-kf-insert"
            data-testid={`story-kf-insert-${index}`}
            onClick={insertAbove}
            title={t("story:storyboard.insertShotHere")}
            type="button"
          >
            ＋
          </button>
        </td>
        <td className="story-col-attributes">
          <div className="story-kf-attributes">
            <input
              aria-label={cell(t("story:storyboard.shotTitle"))}
              className="story-kf-title"
              data-testid={`story-kf-title-${index}`}
              maxLength={200}
              onBlur={title.commit}
              onChange={(event) => title.set(event.target.value)}
              placeholder={t("story:storyboard.shotTitle")}
              value={title.value}
            />
            <span className="story-kf-attr-label">
              {t("story:storyboard.shotSize")}
            </span>
            <span className="story-kf-attr-control">
              <select
                aria-label={cell(t("story:storyboard.shotSize"))}
                data-testid={`story-kf-size-${index}`}
                onChange={(event) =>
                  write({
                    shotSize: event.target.value as StoryKeyframe["shotSize"],
                  })
                }
                value={keyframe.shotSize}
              >
                {STORY_SHOT_SIZES.map((each) => (
                  <option key={each} value={each}>
                    {t(SHOT_SIZE_LABELS[each])}
                  </option>
                ))}
              </select>
              <GuessMark
                guessed={given("shotSize")}
                index={index}
                testId="size"
              />
            </span>
            <span className="story-kf-attr-label">
              {t("story:storyboard.cameraMove")}
            </span>
            <span className="story-kf-attr-control">
              <select
                aria-label={cell(t("story:storyboard.cameraMove"))}
                data-testid={`story-kf-move-${index}`}
                onChange={(event) =>
                  write({
                    cameraMove: event.target
                      .value as StoryKeyframe["cameraMove"],
                  })
                }
                value={keyframe.cameraMove}
              >
                {STORY_CAMERA_MOVES.map((each) => (
                  <option key={each} value={each}>
                    {t(CAMERA_MOVE_LABELS[each])}
                  </option>
                ))}
              </select>
              <GuessMark
                guessed={given("cameraMove")}
                index={index}
                testId="move"
              />
            </span>
            <span className="story-kf-attr-label">
              {t("story:storyboard.angle")}
            </span>
            <span className="story-kf-attr-control">
              <select
                aria-label={cell(t("story:storyboard.angle"))}
                data-testid={`story-kf-angle-${index}`}
                onChange={(event) =>
                  write({
                    angle: event.target.value as StoryKeyframe["angle"],
                  })
                }
                value={keyframe.angle}
              >
                {STORY_CAMERA_ANGLES.map((each) => (
                  <option key={each} value={each}>
                    {t(CAMERA_ANGLE_LABELS[each])}
                  </option>
                ))}
              </select>
              <GuessMark
                guessed={given("angle")}
                index={index}
                testId="angle"
              />
            </span>
            <span className="story-kf-attr-label">
              {t("story:storyboard.dialogue")}
            </span>
            <span className="story-kf-attr-control">
              <button
                aria-expanded={dialogueOpen}
                aria-label={cell(t("story:storyboard.dialogue"))}
                className="story-dialogue-toggle"
                data-testid={`story-kf-dialogue-${index}`}
                onClick={onDialogue}
                type="button"
              >
                {keyframe.dialogue.length === 0
                  ? t("story:storyboard.noLines")
                  : t("story:storyboard.lines", {
                      count: keyframe.dialogue.length,
                    })}
              </button>
            </span>
            <span className="story-kf-attr-label">
              {t("story:storyboard.duration")}
            </span>
            <span className="story-kf-attr-control">
              <input
                aria-label={cell(t("story:storyboard.duration"))}
                className="story-kf-seconds"
                data-testid={`story-kf-seconds-${index}`}
                max={SHOT_MAX_S}
                min={SHOT_MIN_S}
                onChange={(event) => {
                  const seconds = Number(event.target.value);
                  if (!Number.isFinite(seconds)) return;
                  const ms = Math.round(
                    Math.min(SHOT_MAX_S, Math.max(SHOT_MIN_S, seconds)) * 1000,
                  );
                  write({ durationMs: ms });
                }}
                step={0.1}
                type="number"
                value={Math.round((keyframe.durationMs / 1000) * 10) / 10}
              />
            </span>
            <span className="story-kf-attr-label">
              {t("story:storyboard.imageModel")}
            </span>
            <span className="story-kf-attr-control story-kf-model">
              <ModelPicker
                ariaLabel={cell(t("story:storyboard.imageModel"))}
                capability="image"
                label={null}
                noneLabel={t("story:storyboard.modelGlobal")}
                onChange={(reference) => write({ imageModel: reference })}
                testId={`story-kf-image-model-${index}`}
                value={keyframe.imageModel ?? null}
              />
            </span>
          </div>
        </td>
        <td className="story-col-content">
          {drifted && (
            <span
              className="story-prompt-drift"
              data-testid={`story-frame-prompt-drift-${keyframe.id}`}
              title={t("story:storyboard.promptDriftHint")}
            >
              {t("story:storyboard.promptDrift")}
            </span>
          )}
          <KeyframePromptCell
            act={act}
            chapterId={chapterId}
            index={index}
            keyframe={keyframe}
            story={story}
            write={write}
          />
        </td>
        <td className="story-col-frame">
          <StorySlotView
            actions={
              <>
                <MoreMenu testId={`story-kf-more-${index}`}>
                  {(close) => (
                    <>
                      <button
                        className="link"
                        data-testid={`story-kf-slot-${index}-library`}
                        onClick={() => {
                          close();
                          setPicking(true);
                        }}
                        type="button"
                      >
                        {t("story:panels.fromLibrary")}
                      </button>
                      <button
                        className="link"
                        data-testid={`story-kf-slot-${index}-upload`}
                        onClick={() => {
                          uploadFile.current?.click();
                          close();
                        }}
                        type="button"
                      >
                        {t("story:panels.fromFile")}
                      </button>
                      {notNeededChange !== undefined && (
                        <button
                          className="link"
                          data-testid={
                            keyframe.artNotNeeded === true
                              ? `story-kf-slot-${index}-need`
                              : `story-kf-slot-${index}-not-needed`
                          }
                          onClick={() => {
                            close();
                            notNeededChange(keyframe.artNotNeeded !== true);
                          }}
                          type="button"
                        >
                          {keyframe.artNotNeeded === true
                            ? t("story:panels.needPicture")
                            : t("story:panels.notNeeded")}
                        </button>
                      )}
                      <button
                        className="link"
                        data-testid={`story-kf-edit-${index}`}
                        onClick={() => {
                          close();
                          setEditing(true);
                        }}
                        type="button"
                      >
                        {t("story:panels.fineTune")}
                      </button>
                    </>
                  )}
                </MoreMenu>
                <input
                  accept="image/*"
                  data-testid={`story-kf-slot-${index}-upload-input`}
                  hidden
                  onChange={(event) => {
                    const chosen = event.target.files?.[0];
                    event.target.value = "";
                    if (chosen !== undefined) void upload(chosen);
                  }}
                  ref={uploadFile}
                  type="file"
                />
              </>
            }
            busy={busy}
            canGenerate
            label={t("story:storyboard.frame")}
            onChoose={(assetId) =>
              keepFrame(story, chapterId, act, keyframe, assetId)
            }
            onChoosePending={(assetId) =>
              chooseFramePending(story, chapterId, act, keyframe, assetId)
            }
            onGenerate={draw}
            onNotNeededChange={notNeededChange}
            notNeeded={keyframe.artNotNeeded === true}
            sourcesInMenu
            onRemove={(assetId) =>
              removeOldTake(assetId, () =>
                dropFrame(story, chapterId, act, keyframe, assetId),
              )
            }
            ratio={frameRatio(story)}
            slot={keyframe.art}
            testId={`story-kf-slot-${index}`}
          />
          {imagePromptEdited && (
            <span
              className="story-hint"
              data-testid={`story-kf-image-prompt-edited-${index}`}
            >
              {t("story:storyboard.promptHandEdited")}
            </span>
          )}
          {stale.length > 0 && (
            <span
              className="story-kf-stale"
              data-testid={`story-kf-stale-ref-${index}`}
              title={t("story:storyboard.staleRefHint", {
                names: stale.map((element) => element.name).join("、"),
              })}
            >
              {t("story:storyboard.staleRef")}
            </span>
          )}
        </td>
        {perShot && (
          <td>
            {clip === undefined ? (
              <>
                <button
                  className="link"
                  data-testid={`story-kf-video-${index}`}
                  disabled={!filmed || clipBusy !== undefined}
                  onClick={film}
                  title={
                    filmed ? undefined : t("story:storyboard.drawFrameFirst")
                  }
                  type="button"
                >
                  {clipBusy !== undefined
                    ? placeText(t, clipBusy)
                    : t("story:storyboard.film")}
                </button>
              </>
            ) : (
              <span className="story-kf-clip">
                <button
                  aria-label={
                    choosingMain && keyframe.video.takes.length > 1
                      ? t("story:storyboard.chooseMainClip", {
                          count: keyframe.video.takes.length,
                        })
                      : t("story:storyboard.playClip")
                  }
                  className="story-act-play"
                  data-testid={`story-kf-video-${index}`}
                  onClick={() => {
                    if (choosingMain && keyframe.video.takes.length > 1) {
                      setPickingClip(true);
                    } else {
                      setPlaying(true);
                    }
                  }}
                  type="button"
                >
                  <img
                    alt=""
                    decoding="async"
                    onError={() => setFailedPoster(framePoster)}
                    src={clipPosterUrl}
                    style={{ aspectRatio: frameRatio(story) }}
                  />
                </button>
                {/*
                  The shot is filmed once, but not only once: a take the reader
                  does not like is asked over from the row that holds it.
                */}
                <button
                  className="link"
                  data-testid={`story-kf-video-again-${index}`}
                  disabled={clipBusy !== undefined}
                  onClick={film}
                  type="button"
                >
                  {clipBusy !== undefined
                    ? placeText(t, clipBusy)
                    : t("story:voice.again")}
                </button>
                {!choosingMain && keyframe.video.takes.length > 1 && (
                  <button
                    className="link"
                    data-testid={`story-kf-video-pick-${index}`}
                    onClick={() => setPickingClip(true)}
                    type="button"
                  >
                    {t("story:panels.pickClip")}
                  </button>
                )}
                {clipStale && (
                  <span
                    className="story-clip-stale"
                    data-testid={`story-kf-video-stale-${index}`}
                    title={t("story:storyboard.clipStaleHint")}
                  >
                    {t("story:storyboard.clipStale")}
                  </span>
                )}
              </span>
            )}
            {promptEdited && (
              <span
                className="story-hint"
                data-testid={`story-kf-video-prompt-edited-${index}`}
              >
                {t("story:storyboard.promptHandEdited")}
              </span>
            )}
            {voiceNames.length > 0 && (
              <span
                className="story-hint"
                data-testid={`story-kf-voice-refs-${index}`}
                title={t("story:storyboard.voiceRefsHint")}
              >
                {t("story:storyboard.voiceRefsShort", {
                  names: voiceNames.join("、"),
                })}
              </span>
            )}
          </td>
        )}
        <td>
          {/*
            The row's own tools stand in three lines of one kind each: where an
            act is cut, where the shot goes and how it leaves, and how its drawn
            frame is used when the act is shot.
          */}
          <span className="story-kf-tools">
            {/*
              A seam inside an act is where the act is cut in two: the row
              above the gap says so, and the shots keep the acts they were
              written into.
            */}
            {index > 0 && (
              <span className="story-kf-tools-row">
                <button
                  aria-label={cell(t("story:storyboard.splitAct"))}
                  className="story-kf-remove"
                  data-testid={`story-kf-split-${index}`}
                  onClick={() =>
                    splitAct(story, chapterId, act, index, productionCanvasId)
                  }
                  title={t("story:storyboard.splitActHint")}
                  type="button"
                >
                  ✂
                </button>
              </span>
            )}
            <span className="story-kf-tools-row">
              <button
                aria-label={cell(t("story:storyboard.removeShot"))}
                className="story-kf-remove"
                data-testid={`story-kf-remove-${index}`}
                onClick={remove}
                type="button"
              >
                ✕
              </button>
              <button
                aria-label={cell(t("story:storyboard.moveShotUp"))}
                className="story-kf-move"
                data-testid={`story-kf-up-${index}`}
                disabled={first}
                onClick={() => move(-1)}
                title={t("story:storyboard.moveShotUp")}
                type="button"
              >
                ↑
              </button>
              <button
                aria-label={cell(t("story:storyboard.moveShotDown"))}
                className="story-kf-move"
                data-testid={`story-kf-down-${index}`}
                disabled={last}
                onClick={() => move(1)}
                title={t("story:storyboard.moveShotDown")}
                type="button"
              >
                ↓
              </button>
              <button
                aria-label={cell(t("story:storyboard.duplicateShot"))}
                className="story-kf-move"
                data-testid={`story-kf-copy-${index}`}
                onClick={duplicate}
                title={t("story:storyboard.duplicateShot")}
                type="button"
              >
                ⧉
              </button>
            </span>
            {/*
              How a drawn frame is used when the act is shot stands among the
              row's own tools rather than under its picture, so the picture's
              cell keeps one line of actions whatever the role says.
            */}
            {!perShot && (
              <span className="story-kf-tools-row">
                <FilmRoleSelect
                  index={index}
                  locked={roleLocked}
                  onWrite={(role) => write({ filmRole: role })}
                  pairable={rolePairable}
                  role={filmRoleOf(keyframe)}
                />
              </span>
            )}
          </span>
        </td>
      </tr>
      {dialogueOpen && (
        <tr className="story-dialogue-row">
          <td colSpan={perShot ? 6 : 5}>
            <DialogueEditor
              act={act}
              busyLines={busyLines}
              chapterId={chapterId}
              characters={actCast(story, act).characters}
              keyframe={keyframe}
              lines={keyframe.dialogue}
              onDone={(dialogue) => {
                onDialogue();
                write({ dialogue });
              }}
              productionCanvasId={productionCanvasId}
              story={story}
            />
          </td>
        </tr>
      )}
      {playing && clip !== undefined && (
        <StoryLightbox
          assetIds={clip.assetIds}
          inMs={clip.inMs}
          label={t("story:storyboard.playClip")}
          onClose={() => setPlaying(false)}
          onTrim={(inMs, outMs) =>
            trimTake(story.id, clipPlace, { inMs, outMs })
          }
          outMs={clip.outMs}
          poster={clipPreviewPoster}
          video
        />
      )}
      {picking && (
        <StoryLibraryPicker
          current={takeFile(currentTake(keyframe.art))}
          label={t("story:storyboard.frame")}
          onChoose={(assetId) => {
            keepFrame(story, chapterId, act, keyframe, assetId);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      )}
      {pickingClip && clip !== undefined && (
        <StoryPicks
          current={takeFile(clip)}
          kind="clip"
          label={t("story:import.clip")}
          onChoose={(assetId) => {
            keepTake(story.id, clipPlace, assetId);
            useClipChoiceStore.getState().clear(clipChoice);
            setPickingClip(false);
          }}
          onClose={() => setPickingClip(false)}
          onRemove={(assetId) => removeTake(story.id, clipPlace, assetId)}
          takes={keyframe.video.takes}
        />
      )}
      {editing && (
        <StoryEditDialog
          onClose={() => setEditing(false)}
          place={{ kind: "keyframe", chapterId, act, keyframe }}
          story={story}
        />
      )}
      {editingImagePrompt && (
        <ImagePromptDialog
          onClose={() => setEditingImagePrompt(false)}
          place={{
            kind: "keyframe",
            chapterId,
            actId: act.id,
            keyframeId: keyframe.id,
            name: t("story:storyboard.imagePromptFrame", { index: at }),
          }}
          story={story}
        />
      )}
      {askingPrompt && (
        <VideoPromptDialog
          onClose={() => setAskingPrompt(false)}
          place={{
            kind: "shot",
            chapterId,
            actId: act.id,
            keyframeId: keyframe.id,
            name: t("story:storyboard.videoPromptShot", { index: at }),
          }}
          story={story}
        />
      )}
    </>
  );
}

/**
 * The 画面内容 cell: the ask exactly as it will be made, with the shot's own
 * words edited in place and the pictures they name beneath them.
 *
 * The template's sentences stand around the words as the muted scaffolding
 * they are, and the words between them are the only part a reader owns. Every
 * `name` mention in them is a picture the ask travels with, in the order the
 * names first appear, so what is read here is what the model is sent — and the
 * list under it is the shot's references: the pictures that ride along, the
 * ones the story's limit left behind dimmed among them, and the ones the words
 * never name kept beside them but not sent.
 */
function KeyframePromptCell({
  story,
  chapterId,
  act,
  keyframe,
  index,
  write,
}: {
  story: StoryDocument;
  chapterId: string;
  act: StoryAct;
  keyframe: StoryKeyframe;
  index: number;
  write: (patch: StoryKeyframePatch) => void;
}) {
  const { t } = useTranslation();
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [zoomed, setZoomed] = useState<string | null>(null);
  const [pickingLibrary, setPickingLibrary] = useState(false);
  const [pickingElement, setPickingElement] = useState(false);
  const [addingReference, setAddingReference] = useState(false);
  const referenceFile = useRef<HTMLInputElement>(null);
  const images = useProjectStore((state) => state.moka?.resources.images) ?? [];
  const inspecting =
    inspectingId === null
      ? undefined
      : story.elements.find((held) => held.id === inspectingId);
  // A shot that never kept a reference list of its own is drawn with the act's
  // cast while its words name no picture: the row at the act's top is the
  // default, and it is shown here as the shot's own so it can be taken away.
  const heldReferences = keyframe.references;
  const fallbackReferences = actDefaultReferences(act);
  const usesCast =
    heldReferences === undefined &&
    storyMentions(keyframe.content).length === 0 &&
    fallbackReferences.length > 0;
  const references = heldReferences ?? (usesCast ? fallbackReferences : []);
  const content = useField(keyframe.content, (value) => {
    if (value === keyframe.content) return;
    // The words may name a cast member the list has not recognized yet; the
    // shot keeps its references in one list, so the name is taken in with them.
    // A shot standing on the act's cast keeps it as its own from the moment its
    // words name a picture, so the list and the ask go on saying one thing.
    const recognized = recognizeReferences(story.elements, value, references);
    const standsIn =
      keyframe.references === undefined &&
      references.length > 0 &&
      storyMentions(value).length > 0;
    write(
      recognized === references && !standsIn
        ? { content: value }
        : { content: value, references: recognized },
    );
  });
  // What moves belongs to the clip's ask and never to the picture's: the still
  // frame is drawn from the content alone, and this field is read only where a
  // clip is planned.
  const motion = useField(keyframe.motion ?? "", (value) => {
    if (value !== (keyframe.motion ?? "")) write({ motion: value });
  });
  const chapterTitle =
    story.chapters.find((held) => held.id === chapterId)?.title ?? "";
  const variantChoices = keyframe.variantChoices ?? {};
  const cast = keyframeCastFor(story, act, keyframe, content.value);
  // The names the words may mention: the shot's own references, and the
  // elements the act keeps at its top — mentioning one takes it into the shot.
  const actElements = actCast(story, act);
  const mentionOptions = storyMentionOptions(story, references, [
    ...actElements.characters,
    ...actElements.scenes,
    ...actElements.props,
  ]);

  /** The picture a kept reference stands on right now, where it has one. */
  const referenceAsset = (
    reference: StoryKeyframeReference,
  ): string | undefined => {
    if (reference.assetId !== undefined) return reference.assetId;
    if (reference.elementId === undefined) return undefined;
    const element = elementOf(story, reference.elementId);
    if (element === undefined) return undefined;
    const form = elementForm(
      element,
      reference.variantId ?? variantChoices[element.id],
    );
    return referenceTake(element, form)?.assetIds[0];
  };

  /** What the list calls one reference: its name, or the file's own. */
  const referenceLabel = (reference: StoryKeyframeReference): string => {
    const name = referenceName(story, reference);
    if (name !== "") return name;
    const asset =
      reference.assetId === undefined
        ? undefined
        : images.find((held) => held.id === reference.assetId);
    return asset?.name ?? t("story:storyboard.reference");
  };

  /** Adds a picture to the shot's references, once. */
  const addReference = (reference: StoryKeyframeReference) => {
    if (
      reference.assetId !== undefined &&
      references.some((held) => held.assetId === reference.assetId)
    )
      return;
    if (
      reference.elementId !== undefined &&
      references.some(
        (held) =>
          held.elementId === reference.elementId &&
          held.variantId === reference.variantId,
      )
    )
      return;
    write({ references: [...references, reference] });
  };

  /** Takes one picture off the shot, and its name out of the words with it. */
  const removeReference = (at: number) => {
    const reference = references[at];
    if (reference === undefined) return;
    const name = referenceName(story, reference);
    const words =
      name === "" ? content.value : stripMentionNamed(content.value, name);
    write({
      references: references.filter((_held, position) => position !== at),
      ...(words === content.value ? {} : { content: words }),
    });
  };

  /** The form this shot draws one cast member in; default clears the choice. */
  const chooseVariant = (elementId: string, variantId: string | undefined) => {
    const next = { ...variantChoices };
    if (variantId === undefined) delete next[elementId];
    else next[elementId] = variantId;
    write({ variantChoices: next });
  };

  // The same words the plan will send, read apart: the fixed scaffolding is
  // the muted part, and the hole it was written around is the field below.
  const artCast = keyframeArtCast(story, act, keyframe, content.value);
  const parts = storyKeyframePromptParts({
    aspect: story.brief.aspect,
    style: story.brief.style,
    chapter: { title: chapterTitle },
    act: { summary: act.summary },
    keyframe: {
      content: content.value,
      shotSize: keyframe.shotSize,
      angle: keyframe.angle,
    },
    cast: artCast.cast.map(({ name, description }) => ({
      name,
      description,
    })),
    place: artCast.place,
  });

  return (
    <>
      <div className="story-prompt" data-testid={`story-kf-prompt-${index}`}>
        <span className="story-prompt-scaffold">{parts.before}</span>
        <KeyframeContentField
          kinds={mentionKinds(story, cast, content.value, references)}
          label={t("story:storyboard.content")}
          mentionOptions={mentionOptions}
          onChange={content.set}
          onCommit={content.commit}
          testId={`story-kf-content-${index}`}
          value={content.value}
        />
        <span className="story-prompt-scaffold">{parts.after}</span>
      </div>
      {/*
        What moves during the shot: the clip's own material, shown beside the
        still frame rather than among the picture's words, so the two asks are
        read as the two things they are.
      */}
      <div
        className="story-motion"
        data-testid={`story-kf-motion-block-${index}`}
      >
        <label
          className="story-field-label"
          htmlFor={`story-kf-motion-${index}`}
        >
          {t("story:storyboard.motion")}
        </label>
        <textarea
          aria-label={t("story:storyboard.motion")}
          className="story-motion-field"
          data-testid={`story-kf-motion-${index}`}
          id={`story-kf-motion-${index}`}
          maxLength={MAX_KEYFRAME_MOTION}
          onBlur={motion.commit}
          onChange={(event) => motion.set(event.target.value)}
          placeholder={t("story:storyboard.motionPlaceholder")}
          rows={2}
          value={motion.value}
        />
        <span className="story-hint">{t("story:storyboard.motionHint")}</span>
      </div>
      {/*
        The shot's reference list: every picture it keeps, in the order it was
        kept, whether the board read it out of the words or the reader added it.
        A reference is a picture and a name; the words decide which of them the
        ask sends.
      */}
      <div className="story-ref-list" data-testid={`story-kf-refs-${index}`}>
        {references.map((reference, at) => {
          const assetId = referenceAsset(reference);
          const label = referenceLabel(reference);
          const element =
            reference.elementId === undefined
              ? undefined
              : elementOf(story, reference.elementId);
          // An element whose own drawing is still to come stays pressable: the
          // inspector it opens is where that drawing gets made.
          const opens = assetId !== undefined || element !== undefined;
          return (
            <span
              className="story-ref-item"
              key={`${reference.elementId ?? reference.assetId ?? at}:${at}`}
            >
              <button
                aria-label={t(
                  element === undefined
                    ? "story:storyboard.enlargeRef"
                    : "story:storyboard.inspectRef",
                  { name: label },
                )}
                className="story-ref-thumb"
                data-testid={`story-kf-ref-${index}-${at}`}
                disabled={!opens}
                onClick={() => {
                  if (element !== undefined) setInspectingId(element.id);
                  else if (assetId !== undefined) setZoomed(assetId);
                }}
                title={label}
                type="button"
              >
                {assetId !== undefined ? (
                  <img
                    alt={label}
                    src={assetThumbUrl(assetId, REF_THUMB_WIDTH)}
                  />
                ) : element !== undefined ? (
                  <img
                    alt={label}
                    className="story-placeholder"
                    decoding="async"
                    loading="lazy"
                    src={elementPlaceholderUrl(element.kind)}
                  />
                ) : (
                  <span className="story-ref-missing">{label}</span>
                )}
              </button>
              <button
                aria-label={t("story:storyboard.removeReference")}
                className="story-ref-off"
                data-testid={`story-kf-ref-remove-${index}-${at}`}
                onClick={() => removeReference(at)}
                type="button"
              >
                ✕
              </button>
            </span>
          );
        })}
        {keyframe.references !== undefined && (
          <button
            className="link"
            data-testid={`story-kf-refs-default-${index}`}
            onClick={() => write({ references: null })}
            type="button"
          >
            {t("story:storyboard.useActReferences")}
          </button>
        )}
        <button
          className="link"
          data-testid={`story-kf-ref-add-${index}`}
          onClick={() => setAddingReference(!addingReference)}
          type="button"
        >
          {t("story:storyboard.addReference")}
        </button>
        {addingReference && (
          <span className="story-ref-add-menu">
            <button
              className="link"
              data-testid={`story-kf-ref-library-${index}`}
              onClick={() => {
                setAddingReference(false);
                setPickingLibrary(true);
              }}
              type="button"
            >
              {t("story:panels.fromLibrary")}
            </button>
            <button
              className="link"
              data-testid={`story-kf-ref-file-${index}`}
              onClick={() => referenceFile.current?.click()}
              type="button"
            >
              {t("story:panels.fromFile")}
            </button>
            <button
              className="link"
              data-testid={`story-kf-ref-element-${index}`}
              onClick={() => {
                setAddingReference(false);
                setPickingElement(true);
              }}
              type="button"
            >
              {t("story:storyboard.fromElements")}
            </button>
            <input
              accept="image/*"
              hidden
              onChange={async (event) => {
                const chosen = event.target.files?.[0];
                event.target.value = "";
                if (chosen === undefined) return;
                const assetId = await filePictureFromComputer(chosen);
                if (assetId !== undefined)
                  addReference({ assetId, name: chosen.name });
              }}
              ref={referenceFile}
              type="file"
            />
          </span>
        )}
      </div>

      {inspecting !== undefined && (
        <ElementPictureInspector
          element={inspecting}
          onClose={() => setInspectingId(null)}
          onVariant={(variantId) => chooseVariant(inspecting.id, variantId)}
          story={story}
          variantId={variantChoices[inspecting.id]}
        />
      )}
      {pickingLibrary && (
        <StoryLibraryPicker
          current={undefined}
          label={t("story:storyboard.reference")}
          onChoose={(assetId) => {
            const entry = images.find((held) => held.id === assetId);
            addReference({
              assetId,
              name: entry?.name ?? t("story:storyboard.reference"),
            });
            setPickingLibrary(false);
          }}
          onClose={() => setPickingLibrary(false)}
        />
      )}
      {pickingElement && (
        <StoryElementPicker
          onChoose={(elementId, variantId, name) => {
            addReference({
              elementId,
              ...(variantId === undefined ? {} : { variantId }),
              name,
            });
            setPickingElement(false);
          }}
          onClose={() => setPickingElement(false)}
          story={story}
        />
      )}
      {zoomed !== null && (
        <StoryLightbox
          assetIds={[zoomed]}
          label={t("story:storyboard.reference")}
          onClose={() => setZoomed(null)}
        />
      )}
    </>
  );
}

/** How each name the words mention stands in this frame's ask. */
function mentionKinds(
  story: StoryDocument,
  cast: ReturnType<typeof keyframeCastFor>,
  content: string,
  references: StoryKeyframeReference[],
): Record<string, MentionKind> {
  const carried = new Set(cast.carried.map((reference) => reference.name));
  const beyond = new Set(cast.beyond.map((reference) => reference.name));
  const known = new Set(story.elements.map((element) => element.name));
  for (const reference of references) {
    const name = referenceName(story, reference);
    if (name !== "") known.add(name);
  }
  const kinds: Record<string, MentionKind> = {};
  for (const { name } of storyMentions(content)) {
    if (kinds[name] !== undefined) continue;
    if (carried.has(name)) kinds[name] = "carried";
    else if (beyond.has(name)) kinds[name] = "beyond";
    else if (known.has(name)) kinds[name] = "undrawn";
    else kinds[name] = "unknown";
  }
  return kinds;
}

/**
 * The mark that says the parser chose a value rather than read it.
 *
 * A shot framed as something nobody offered is a shot whose framing is the
 * parser's word rather than the telling's, and the reader can only see that if
 * the cell says so — the answer's own words are in the mark's title.
 */
function GuessMark({
  guessed,
  index,
  testId,
}: {
  guessed: StoryGuess | undefined;
  index: number;
  testId: string;
}) {
  const { t } = useTranslation();
  if (guessed === undefined) return null;
  return (
    <span
      aria-label={t("story:storyboard.guessed", { from: guessed.from })}
      className="story-guessed"
      data-testid={`story-guessed-${testId}-${index}`}
      title={t("story:storyboard.guessed", { from: guessed.from })}
    >
      ●
    </span>
  );
}

/**
 * Who says a line: a character of this act, or nobody the cast has got.
 *
 * A line's picture and its voice are both found by the character, so the act's
 * cast is the list to pick from. Off screen is a line nobody in the cast says:
 * it keeps no name of its own and is read in the telling's own voice.
 */
function SpeakerField({
  characters,
  index,
  line,
  onWrite,
}: {
  /** The act's characters, still in the story. */
  characters: StoryElement[];
  index: number;
  line: StoryDialogueLine;
  onWrite: (patch: Partial<StoryDialogueLine>) => void;
}) {
  const { t } = useTranslation();
  const chosen = characters.find((element) => element.id === line.characterId);

  return (
    <select
      aria-label={t("story:storyboard.speakerRole")}
      className="story-line-role"
      data-testid={`story-line-role-${index}`}
      onChange={(event) => {
        const element = characters.find(
          (held) => held.id === event.target.value,
        );
        onWrite(
          element === undefined
            ? { characterId: undefined, speaker: "" }
            : { characterId: element.id, speaker: element.name },
        );
      }}
      value={chosen?.id ?? ""}
    >
      <option value="">{t("story:storyboard.offScreen")}</option>
      {characters.map((element) => (
        <option key={element.id} value={element.id}>
          {element.name}
        </option>
      ))}
    </select>
  );
}

/**
 * What has become of one line's reading.
 *
 * A line read before it was rewritten says so rather than passing the older
 * words off as the ones standing here, and a line with a take is playable
 * where it lies: what was said is worth hearing before asking again.
 */
function LineVoiceRow({
  index,
  storyId,
  place,
  take,
  sentence,
  cue,
  moka,
  onFit,
  fitDisabled,
  fitTitle,
}: {
  index: number;
  storyId: string;
  /** Where this line's readings live, for keeping one or letting one go. */
  place: TakePlace;
  take: StoryVoiceTake;
  /** The line as the document holds it, which the take is read against. */
  sentence: StoryDialogueLine;
  /** How this line's reading will lie under its shot, where it is planned. */
  cue: DubCue | undefined;
  moka: MokaFile | null;
  /** Lengthens the shot for this line's reading, where it can be lengthened. */
  onFit?: () => void;
  fitDisabled?: boolean;
  fitTitle?: string;
}) {
  const { t } = useTranslation();
  const [picking, setPicking] = useState(false);
  const assetId = take.slot.takes.at(-1)?.assetIds[0];
  const stale = take.text !== sentence.text.trim();
  return (
    <div className="story-line-voice" data-testid={`story-line-voice-${index}`}>
      <span
        className="story-hint"
        data-testid={`story-line-voice-state-${index}`}
      >
        {stale
          ? t("story:voice.stale")
          : take.voice === ""
            ? t("story:voice.spent", {
                seconds: assetId === undefined ? "—" : secondsOf(moka, assetId),
              })
            : t("story:voice.spentIn", {
                seconds: assetId === undefined ? "—" : secondsOf(moka, assetId),
                voice: take.voice,
              })}
      </span>
      {assetId !== undefined && (
        <audio
          controls
          data-testid={`story-line-voice-take-${index}`}
          preload="metadata"
          src={assetUrl(assetId)}
        />
      )}
      {/* What the reading costs where it will lie, so that the reader can
          shorten the words or lengthen the shot before paying for a cut. */}
      {cue !== undefined && cue.fit !== "natural" && (
        <span
          className="story-hint"
          data-testid={`story-line-voice-fit-${index}`}
        >
          {fitsLine(cue)}
        </span>
      )}
      {onFit !== undefined && (
        <button
          className="link"
          data-testid={`story-line-voice-fit-go-${index}`}
          disabled={fitDisabled === true}
          onClick={onFit}
          title={fitTitle}
          type="button"
        >
          {t("story:voice.fitGo")}
        </button>
      )}
      {take.slot.takes.length > 1 && (
        <button
          className="link"
          data-testid={`story-line-voice-pick-${index}`}
          onClick={() => setPicking(true)}
          type="button"
        >
          {t("story:panels.pickClip")}
        </button>
      )}
      {picking && (
        <StoryPicks
          current={takeFile(currentTake(take.slot))}
          kind="audio"
          label={t("story:import.voiceLine", { at: index + 1 })}
          onChoose={(assetId) => {
            keepTake(storyId, place, assetId);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
          onRemove={(assetId) => removeTake(storyId, place, assetId)}
          takes={take.slot.takes}
        />
      )}
    </div>
  );
}

/** How a reading lies in its shot, in the reader's language. */
function fitsLine(cue: DubCue): string {
  if (cue.fit === "unmeasured") return i18n.t("story:voice.fitsUnmeasured");
  const over = (((cue.materialMs ?? 0) - cue.windowMs) / 1000).toFixed(1);
  if (cue.fit === "sped") {
    return i18n.t("story:voice.fitsSped", {
      over,
      speed: cue.speed.toFixed(2),
    });
  }
  return i18n.t("story:voice.fitsOverrun", {
    over,
    spill: ((cue.durationMs - cue.windowMs) / 1000).toFixed(1),
  });
}

/**
 * One line as an edit leaves it.
 *
 * A field the edit clears is taken off the line rather than left holding
 * nothing: a line with no character is a line nobody in the cast says, which
 * is what the document should say about it.
 */
function editedLine(
  line: StoryDialogueLine,
  patch: Partial<StoryDialogueLine>,
): StoryDialogueLine {
  const next = { ...line, ...patch };
  return {
    id: next.id,
    speaker: next.speaker,
    text: next.text,
    ...(next.characterId !== undefined
      ? { characterId: next.characterId }
      : {}),
    ...(next.tone !== undefined ? { tone: next.tone } : {}),
  };
}

/**
 * The lines a shot is said in, as a list the reader edits.
 *
 * The lines are held here while the editor is open and written when it is
 * closed, so editing four lines of a shot is one step of the history rather
 * than one per keystroke.
 */
function DialogueEditor({
  story,
  chapterId,
  act,
  keyframe,
  busyLines,
  lines,
  characters,
  productionCanvasId,
  onDone,
}: {
  story: StoryDocument;
  chapterId: string;
  act: StoryAct;
  keyframe: StoryKeyframe;
  /** The lines of this act being read just now, by the line's own name. */
  busyLines: Map<string, PlaceBusy>;
  lines: StoryDialogueLine[];
  /** The act's characters, still in the story: who a line may be given to. */
  characters: StoryElement[];
  productionCanvasId?: string;
  onDone: (lines: StoryDialogueLine[]) => void;
}) {
  const { t } = useTranslation();
  const runWaves = useStoryWavesRun();
  const moka = useProjectStore((state) => state.moka);
  const [draft, setDraft] = useState(lines);
  // Where the readings that exist will lie under their shots, planned from the
  // telling as it stands: a line about to be read is told what it will cost.
  const measure = (assetId: AssetId) =>
    moka === null ? undefined : findResource(moka, assetId)?.probe?.durationMs;
  const cues =
    moka === null
      ? undefined
      : new Map(
          planDubbing(story, planAssembly(story, moka).units, measure).cues.map(
            (cue) => [cue.lineId, cue],
          ),
        );
  // What the shot would need to run for its longest line to be read at its
  // own pace, where a reading was measured at all.
  const fit = moka === null ? undefined : fitShotToLines(keyframe, measure);
  const perShot = actGranularity(act, story.shotGranularity) === "keyframe";
  const fitTargetMs =
    fit === undefined
      ? undefined
      : Math.max(
          MIN_KEYFRAME_MS,
          Math.min(MAX_KEYFRAME_MS, actVideoCeiling(act) * 1000, fit.needMs),
        );
  const filmed = keyframe.video.takes.length > 0;
  const write = (at: number, patch: Partial<StoryDialogueLine>) =>
    setDraft(
      draft.map((held, index) =>
        index === at ? editedLine(held, patch) : held,
      ),
    );
  /** Reads one line on its own, in the voice its speaker is given. */
  const ask = (lineId: string) =>
    void runWaves(
      story.id,
      "voice",
      planLineVoiceAsks(story, chapterId, act.id, [lineId]),
    );

  return (
    <div className="story-dialogue" data-testid="story-dialogue">
      {draft.length === 0 && (
        <p className="story-hint">{t("story:storyboard.noDialogue")}</p>
      )}
      {draft.map((line, index) => {
        // What the document holds of this line, which is what a take belongs
        // to: a line added in the open editor is not in the story yet, and has
        // nothing read for it to show.
        const saved = keyframe.dialogue.find((held) => held.id === line.id);
        const take = voiceTakeOf(keyframe, line.id);
        const busy = busyLines.get(line.id);
        const dirty =
          saved !== undefined && line.text.trim() !== saved.text.trim();
        const fitHere =
          fit !== undefined &&
          fit.lineId === line.id &&
          fitTargetMs !== undefined &&
          fitTargetMs > keyframe.durationMs;
        const fitTarget = fitHere ? fitTargetMs : undefined;
        const fitTitle =
          fitTarget === undefined
            ? undefined
            : perShot && filmed
              ? t("story:voice.fitNeedsRefilm")
              : fit !== undefined && fit.needMs > fitTarget
                ? t("story:voice.fitCapped", {
                    seconds: (fitTarget / 1000).toFixed(1),
                  })
                : !perShot && act.video.takes.length > 0
                  ? t("story:voice.fitPlanOnly")
                  : t("story:voice.fitGoHint", {
                      seconds: (fitTarget / 1000).toFixed(1),
                    });
        return (
          <div className="story-dialogue-line" key={line.id}>
            <SpeakerField
              characters={characters}
              index={index}
              line={line}
              onWrite={(patch) => write(index, patch)}
            />
            <input
              aria-label={t("story:storyboard.line")}
              className="story-dialogue-text"
              data-testid={`story-line-text-${index}`}
              maxLength={500}
              onChange={(event) => write(index, { text: event.target.value })}
              value={line.text}
            />
            <input
              aria-label={t("story:storyboard.tone")}
              className="story-dialogue-tone"
              data-testid={`story-line-tone-${index}`}
              maxLength={60}
              onChange={(event) => write(index, { tone: event.target.value })}
              placeholder={t("story:storyboard.tone")}
              title={line.tone}
              value={line.tone ?? ""}
            />
            {saved !== undefined && (
              <button
                className="story-dialogue-ask"
                data-testid={`story-line-voice-go-${index}`}
                disabled={busy !== undefined || dirty}
                onClick={() => ask(line.id)}
                title={dirty ? t("story:voice.saveFirst") : undefined}
                type="button"
              >
                {busy !== undefined
                  ? placeText(t, busy)
                  : take === undefined
                    ? t("story:voice.lineAsk")
                    : t("story:voice.again")}
              </button>
            )}
            <button
              aria-label={t("story:storyboard.removeLine")}
              className="story-dialogue-remove"
              data-testid={`story-line-remove-${index}`}
              onClick={() =>
                setDraft(draft.filter((_held, at) => at !== index))
              }
              type="button"
            >
              ✕
            </button>
            {saved !== undefined && take !== undefined && (
              <LineVoiceRow
                cue={cues?.get(line.id)}
                fitDisabled={perShot && filmed}
                fitTitle={fitTitle}
                index={index}
                moka={moka}
                onFit={
                  fitTarget === undefined
                    ? undefined
                    : () =>
                        writeKeyframe(
                          story,
                          chapterId,
                          act,
                          keyframe.id,
                          { durationMs: fitTarget },
                          productionCanvasId,
                        )
                }
                place={{
                  kind: "lineVoice",
                  chapterId,
                  actId: act.id,
                  keyframeId: keyframe.id,
                  lineId: line.id,
                }}
                sentence={saved}
                storyId={story.id}
                take={take}
              />
            )}
          </div>
        );
      })}
      <div className="story-step-actions">
        <button
          className="link"
          data-testid="story-line-add"
          onClick={() =>
            setDraft([...draft, { id: newId(), speaker: "", text: "" }])
          }
          type="button"
        >
          {t("story:storyboard.addLine")}
        </button>
        <button
          className="story-confirm-button"
          data-testid="story-line-done"
          onClick={() => onDone(draft)}
          type="button"
        >
          {t("story:storyboard.linesDone")}
        </button>
      </div>
    </div>
  );
}

/** A shot's words, written as one step of the history. */
function writeKeyframe(
  story: StoryDocument,
  chapterId: string,
  act: StoryAct,
  keyframeId: string,
  patch: StoryKeyframePatch,
  canvasId?: string,
): void {
  executeCanvasStoryEdit(canvasId, i18n.t("story:history.storyboard"), [
    {
      type: "updateStoryKeyframe",
      storyId: story.id,
      chapterId,
      actId: act.id,
      keyframeId,
      patch,
    },
  ]);
}

/** One shot's frame, whole, as the reader leaves it. */
function writeFrame(
  story: StoryDocument,
  chapterId: string,
  act: StoryAct,
  keyframe: StoryKeyframe,
  slot: StorySlot,
) {
  return execute(i18n.t("story:history.storyboard"), [
    {
      type: "setStorySlot",
      storyId: story.id,
      target: {
        kind: "keyframe",
        chapterId,
        actId: act.id,
        keyframeId: keyframe.id,
      },
      slot,
    },
  ]);
}

/**
 * One shot's old drawing dropped from its place, as the live document holds
 * that place: a slot is written whole, so a slot read off the table's render
 * would put back whatever a job landed while the picks dialog stood open.
 */
function dropFrame(
  story: StoryDocument,
  chapterId: string,
  act: StoryAct,
  keyframe: StoryKeyframe,
  assetId: string,
): TakeDrop {
  const live = liveStory(story.id);
  const frame =
    live === undefined
      ? undefined
      : keyframeAt(live, {
          chapterId,
          actId: act.id,
          keyframeId: keyframe.id,
        });
  if (live === undefined || frame === undefined) return "gone";
  const without = slotWithoutTake(frame.art, assetId);
  if (without === frame.art) return "gone";
  return writeFrame(live, chapterId, act, frame, without) === null
    ? "refused"
    : "dropped";
}

/**
 * Keeps one of the drawings an ask made together, and every other with it.
 *
 * Read off the live document for the same reason a chosen frame is: the set
 * arrived in the background, and a slot computed before it would put back the
 * place as it stood then.
 */
function chooseFramePending(
  story: StoryDocument,
  chapterId: string,
  act: StoryAct,
  keyframe: StoryKeyframe,
  assetId: string,
): void {
  const live = liveStory(story.id);
  const frame =
    live === undefined
      ? undefined
      : keyframeAt(live, {
          chapterId,
          actId: act.id,
          keyframeId: keyframe.id,
        });
  if (live === undefined || frame === undefined) return;
  const next = choosePendingTake(frame.art, assetId);
  if (next !== frame.art) writeFrame(live, chapterId, act, frame, next);
}

/**
 * Keeps the frame a reader picked, letting the older ones go on being there.
 *
 * A picture from the shelf or this computer may be one the place has never
 * held, so it is first kept as the newest take — `slotWithCurrent` alone only
 * walks takes already kept, and would leave a new file unbound.
 */
function keepFrame(
  story: StoryDocument,
  chapterId: string,
  act: StoryAct,
  keyframe: StoryKeyframe,
  assetId: string,
): void {
  const live = liveStory(story.id);
  const frame =
    live === undefined
      ? undefined
      : keyframeAt(live, {
          chapterId,
          actId: act.id,
          keyframeId: keyframe.id,
        });
  if (live === undefined || frame === undefined) return;
  const kept = withTake(frame.art, {
    assetIds: [assetId],
    createdAt: new Date().toISOString(),
  });
  writeFrame(live, chapterId, act, frame, slotWithCurrent(kept, assetId));
}
