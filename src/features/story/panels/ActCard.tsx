import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  actCast,
  actGranularity,
  actHasPicturelessShot,
  actPlannedMs,
  currentTake,
  frameSettled,
  neighbourVideos,
  referenceTake,
  takeFile,
  type StoryGuess,
  voiceHoldsLine,
} from "../../../shared/domain";
import type {
  StoryAct,
  StoryActPatch,
  StoryActSound,
  StoryDocument,
  StoryShotGranularity,
} from "../../../shared/domain/types";
import { assetThumbUrl, assetUrl } from "../../../api/assets";
import {
  ACT_PLAN_MAX,
  MAX_ELEMENTS_PER_STORY,
  SHOT_SIZE_LABELS,
} from "../../../shared/domain/constants";
import { i18n } from "../../../shared/i18n";
import {
  executeCanvasStoryEdit,
  selectStoryboardCards,
} from "../../editor/interactions/canvasStoryCommands";
import { useEditorStore } from "../../editor/stores/editorStore";
import { useProjectStore } from "../../editor/stores/projectStore";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { MoreMenu } from "../components/MoreMenu";
import { RunningBar, RunningModels } from "../components/RunningBar";
import { FoldChevron } from "../components/StoryIcons";
import { ModelPicker } from "../../settings/ModelPicker";
import { modelNameOf, useModelStore } from "../../settings/modelStore";
import { askPlaceOfKind, type StoryAskPlace } from "../stores/storyModels";
import {
  actClipPieces,
  actVideoCeiling,
  clampSeconds,
  drawnFrames,
  jobKey,
  planActMusic,
  planElementArtWaves,
  planKeyframeArtWaves,
  planLineVoiceAsks,
} from "../jobs/plan";
import {
  actVideoVoiceReference,
  voiceReferenceFits,
  voiceReferencesFor,
} from "../jobs/voiceReferences";
import { placeText, type PlaceBusy } from "../jobs/places";
import {
  useStoryRun,
  useStoryWavesAsk,
  useStoryWavesRun,
  type ActRun,
} from "../stores/storyJobStore";
import { actFoldAt, rememberActFold } from "../stores/storyStore";
import { KeyframeTable } from "./KeyframeTable";
import {
  addTake,
  keepTake,
  removeTake,
  trimTake,
  type TakePlace,
} from "./takePicks";
import { StoryPicks } from "./StoryPicks";
import { StoryLibraryPicker } from "./StoryLibraryPicker";
import { clipChoiceKey, useClipChoiceStore } from "../stores/clipChoiceStore";
import { ElementDraftDialog } from "./ElementDraftDialog";
import { ElementPictureInspector } from "./ElementPictureInspector";
import { elementFromDraft, type ElementDraft } from "./elementDraft";
import { fileVideoFromComputer } from "./elementPictures";
import { liveStory } from "./removeOldTake";
import { RefPicker } from "./RefPicker";
import { frameRatio } from "./ratios";
import { actClipStale } from "./staleClips";
import { staleFrames } from "./stalePictures";
import { StoryLightbox } from "./StoryLightbox";
import { secondsOf } from "./takes";
import { useField } from "./useField";
import { VideoPromptDialog } from "./VideoPromptDialog";
import { moved, writeActs } from "./writeBoard";

/** The longest an act and a shot may be edited to, in seconds. */
const ACT_TITLE_MAX = 40;

/** How wide a clip's poster is asked for: its preview is drawn 160 px wide. */
const CLIP_POSTER_WIDTH = 320;

/** How wide a clip's poster is asked for where the clip is watched full-size. */
const CLIP_PREVIEW_WIDTH = 1024;

/** The two ways an act's clip may be made, in the order the room shows them. */
const GRANULARITY_OPTIONS: StoryShotGranularity[] = ["act", "keyframe"];

/** What a batch's work is called where its clock stands. */
const ASK_PLACE_LABELS: Record<StoryAskPlace, string> = {
  text: "story:jobs.kindText",
  image: "story:jobs.kindImage",
  video: "story:jobs.kindVideo",
  audio: "story:jobs.kindVoice",
  music: "story:jobs.kindMusic",
};

/**
 * One act of a board: who is in it, what happens, how it sounds, and the shots
 * it is made of, one row each.
 *
 * The card is where a board is edited and where its pictures and clip are
 * asked for: everything under the table — the frames and the clip — is made
 * from what is written above it, and what is written above it stays editable
 * afterwards, since a board is argued with rather than sealed. A picture is
 * only asked for once its own shot is written, and a clip once every shot has
 * its picture, because those are what the ask is made of.
 *
 * Every picture is an ask of its own: what this card's own painter is working
 * on is asked for once and says so, while the rest of the card — and the acts
 * beside it — go on being askable. Everything out for the act stands at its
 * head, a bar per batch: two things being made at once are two bars, each
 * counting its own time.
 */
export function ActCard({
  story,
  productionCanvasId,
  chapterId,
  act,
  index,
  last,
  guesses,
  busyKeyframes,
  busyClips,
  busyLines,
  clipPromptDrifted,
  driftedFrames,
  videoBusy,
  voiceBusy,
  musicBusy,
  runs,
  onPlan,
  planScope,
  planDisabled = false,
}: {
  story: StoryDocument;
  /** Set only by the native canvas board; StoryPage leaves external diffs alone. */
  productionCanvasId?: string;
  chapterId: string;
  act: StoryAct;
  /** Which act of the chapter this is, counted from zero as the room counts. */
  index: number;
  /** Whether this is the chapter's last act, which has nowhere to move down. */
  last: boolean;
  /** The cells of this act's board the reading chose rather than read. */
  guesses: StoryGuess[];
  /** The shots of this act being drawn just now, by the shot's own name. */
  busyKeyframes: Map<string, PlaceBusy>;
  /** The shots of this act being filmed just now. */
  busyClips: Map<string, PlaceBusy>;
  /** What this act's own clip is doing just now, if anything. */
  videoBusy: PlaceBusy | undefined;
  /** What the act's lines and score are doing just now, if anything. */
  voiceBusy: PlaceBusy | undefined;
  musicBusy: PlaceBusy | undefined;
  /** The lines of this act being read just now, by the line's own name. */
  busyLines: Map<string, PlaceBusy>;
  /** Asks the step to plan this act before, or again after, its shots. */
  onPlan: () => void;
  /** The canvas's exact scope and model-call count for this one-act ask. */
  planScope?: string;
  /** Whether another board proposal or job currently owns the write. */
  planDisabled?: boolean;
  /** Whether the act's clip was filmed from words that have since changed. */
  clipPromptDrifted: boolean;
  /** The shots whose pictures were drawn from words that have since changed. */
  driftedFrames: Set<string>;
  /** The batches working in this act just now, each with its own clock. */
  runs: ActRun[];
}) {
  const { t } = useTranslation();
  const canvasSelection = useEditorStore((state) => state.selection.nodeIds);
  const run = useStoryRun();
  const runWaves = useStoryWavesRun();
  const runArt = useStoryWavesAsk();
  const moka = useProjectStore((state) => state.moka);
  const actSelected =
    productionCanvasId !== undefined &&
    (moka?.canvas
      .find((canvas) => canvas.id === productionCanvasId)
      ?.nodes.some(
        (node) =>
          canvasSelection.includes(node.id) &&
          node.story?.storyId === story.id &&
          "actId" in node.story.target &&
          node.story.target.actId === act.id,
      ) ??
      false);
  const models = useModelStore((state) => state.view);
  // Whether this act is folded down to its head, which is how a long board is
  // read act by act without the height of every table. A place on the page,
  // not a thing the document keeps — kept past the card so a step or a page
  // away and back finds the board as it was left.
  const foldKey = `${story.id}:${chapterId}:${act.id}`;
  const [folded, setFolded] = useState(() => actFoldAt(foldKey));
  const [playing, setPlaying] = useState(false);
  const [pickingClip, setPickingClip] = useState(false);
  const [pickingClipLibrary, setPickingClipLibrary] = useState(false);
  const clipFile = useRef<HTMLInputElement>(null);
  const [pickingVoice, setPickingVoice] = useState(false);
  const [pickingMusic, setPickingMusic] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [askingPrompt, setAskingPrompt] = useState(false);
  // The element whose picture the reader asked to look at, if any. Held by
  // name rather than by the object: a drawing that lands while the inspector
  // stands is the same element with one more take.
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  // The question a new reference picture is asked with.
  const [addingReference, setAddingReference] = useState(false);
  const inspecting =
    inspectingId === null
      ? null
      : (story.elements.find((held) => held.id === inspectingId) ?? null);
  const [sound, setSound] = useState<StoryActSound>(act.sound);
  // A preview the server could not draw steps back to the frame the act was
  // drawn with, rather than leaving a broken picture. The address is held
  // rather than a flag, so a new take is tried even after an older one failed.
  const [failedPoster, setFailedPoster] = useState<string | undefined>();
  /** The granularity a switch is waiting on, where the act has clips to keep. */
  const [granularityTo, setGranularityTo] =
    useState<StoryShotGranularity | null>(null);
  const granularity = actGranularity(act, story.shotGranularity);
  const perShot = granularity === "keyframe";
  // A shot said to need no picture has no frame for a shot-at-a-time clip to
  // open on, so such an act is filmed whole and cannot be switched to shots.
  const pictureless = actHasPicturelessShot(act);
  const clip = currentTake(act.video);
  const clipPlace: TakePlace = {
    kind: "actVideo",
    chapterId,
    actId: act.id,
  };
  // A bulk press that filmed several takes for this act has not chosen: the
  // card says so until one of them is kept.
  const clipChoice = clipChoiceKey(story.id, clipPlace);
  const choosingMain = useClipChoiceStore((state) =>
    state.pending.includes(clipChoice),
  );
  const voicePlace: TakePlace = {
    kind: "actVoice",
    chapterId,
    actId: act.id,
  };
  const musicPlace: TakePlace = {
    kind: "actMusic",
    chapterId,
    actId: act.id,
  };
  // The clip leads with its own first frame, and falls back to the act's
  // first drawn frame where the machine cannot take one out of the film.
  const opening = drawnFrames(act)[0];
  const openingFrame =
    opening === undefined ? undefined : takeFile(currentTake(opening.art));
  const drawnPoster =
    openingFrame === undefined
      ? undefined
      : assetThumbUrl(openingFrame, CLIP_POSTER_WIDTH);
  const clipFrame = clip?.assetIds[0];
  const framePoster =
    clipFrame === undefined
      ? undefined
      : assetThumbUrl(clipFrame, CLIP_POSTER_WIDTH);
  const clipPoster =
    framePoster === undefined || failedPoster === framePoster
      ? drawnPoster
      : framePoster;
  // A clip opened for watching is drawn as large as the window takes it, so
  // the still it opens on is asked for at that size rather than the card's.
  const previewPoster =
    clipFrame === undefined || failedPoster === framePoster
      ? drawnPoster
      : assetThumbUrl(clipFrame, CLIP_PREVIEW_WIDTH);
  const clipStale = actClipStale(act);
  const voice = act.voice === undefined ? undefined : currentTake(act.voice);
  const music = act.music === undefined ? undefined : currentTake(act.music);

  const plannedMs = actPlannedMs(act);
  // How the clip will be asked for: one piece while the act fits in one of
  // the video model's clips, and otherwise several, cut where its shots end.
  // What the ask comes to is worth saying out loud when it is not the length
  // the board planned: a shot that outran one clip is made as long as it can
  // be, and an act filmed in pieces is made in pieces.
  const ceiling = actVideoCeiling(act);
  const pieces = actClipPieces(act, ceiling);
  const askedSeconds = pieces.reduce((sum, piece) => sum + piece.seconds, 0);
  const split = pieces.length > 1;
  const adjusted = pieces.length > 0 && askedSeconds * 1000 !== plannedMs;
  // The speakers whose own recordings ride with this act's clips — its whole
  // film cut into pieces, or each shot filmed on its own: a recording only
  // travels over a short clip, and only on a model that reads one. Read once
  // per board rather than on every keystroke.
  const voiceNames = useMemo(() => {
    if (
      !story.elements.some(
        (element) => element.voice?.referenceAssetId !== undefined,
      )
    ) {
      return [];
    }
    const ability = actVideoVoiceReference(act);
    if (!ability.supported) return [];
    const ceiling = actVideoCeiling(act);
    const carried = perShot
      ? act.keyframes
          .filter((keyframe) =>
            voiceReferenceFits(
              ability,
              clampSeconds(keyframe.durationMs, ceiling),
            ),
          )
          .flatMap((keyframe) =>
            voiceReferencesFor(story, keyframe.dialogue, ability.speakers),
          )
      : actClipPieces(act, ceiling)
          .filter((piece) => voiceReferenceFits(ability, piece.seconds))
          .flatMap((piece) =>
            voiceReferencesFor(
              story,
              piece.keyframes.flatMap((keyframe) => keyframe.dialogue),
              ability.speakers,
            ),
          );
    return [...new Set(carried.map((voice) => voice.name))];
  }, [story, act, perShot]);
  // A reader may send the act without its speakers' recordings: the model
  // reads the words alone. Only an act with speakers to send carries the
  // switch; one whose model reads no recording has nothing to turn off.
  const voiceRefsOff = act.voiceReferences === false;
  // The asks this act's clip is made of, which is also where hand-written
  // words are kept: a piece that is no longer planned simply has none.
  const promptBase = jobKey({
    kind: "actVideo",
    chapterId,
    actId: act.id,
  });
  const promptIds =
    pieces.length <= 1
      ? [promptBase]
      : pieces.map((_, at) => `${promptBase}:${at + 1}`);
  const promptEdited = promptIds.some(
    (askId) => story.videoPromptOverrides?.[askId] !== undefined,
  );

  const write = (patch: StoryActPatch) =>
    writeAct(story, chapterId, act, patch, productionCanvasId);
  // An act found to be in the wrong place is moved, and everything it is made
  // of — its shots, its frames, its clip — travels with it, since the write
  // says where the acts stand rather than what they hold.
  const move = (by: number) => {
    const chapter = story.chapters.find((held) => held.id === chapterId);
    const acts = chapter?.acts ?? [];
    const to = index + by;
    if (to < 0 || to >= acts.length) return;
    writeActs(story, chapterId, moved(acts, index, to), productionCanvasId);
  };
  const removeAct = () => {
    const chapter = story.chapters.find((held) => held.id === chapterId);
    writeActs(
      story,
      chapterId,
      (chapter?.acts ?? []).filter((held) => held.id !== act.id),
      productionCanvasId,
    );
  };

  const title = useField(act.title, (value) => {
    const name = value.trim();
    if (name !== "" && name !== act.title) write({ title: name });
  });
  const summary = useField(act.summary, (value) => {
    if (value !== act.summary) write({ summary: value });
  });
  const plan = useField(act.plan ?? "", (value) => {
    const trimmed = value.trim();
    if (trimmed !== (act.plan ?? "")) {
      write({ plan: trimmed === "" ? null : trimmed });
    }
  });

  // A reference nobody has drawn cannot travel with the prompt, which is worth
  // saying before the frames are asked for rather than after: what comes back
  // is a picture of a stranger.
  const cast = actCast(story, act);
  const references = [...cast.characters, ...cast.scenes, ...cast.props];
  const undrawn = references.filter(
    (element) => currentTake(element.main) === undefined,
  );

  const missing = act.keyframes.filter((keyframe) => !frameSettled(keyframe));
  // What this card's own draw button hands over: the shots still missing a
  // picture that are not already being drawn, since asking for a shot twice
  // pays for it twice. It is also what the button counts, so its number is the
  // work it would ask for — while a shot waits on its painter, the rest of the
  // missing ones go on being askable.
  const drawable = missing.filter(
    (keyframe) => !busyKeyframes.has(keyframe.id),
  );
  // The shots drawn before one of their references changed: not missing, so
  // the draw button does not count them, but worth drawing again from the
  // pictures the story uses now.
  const stale = staleFrames(story, act, (id) => busyKeyframes.has(id));
  const drawn = act.keyframes.filter(
    (keyframe) => keyframe.art.takes.length > 0,
  ).length;
  // A clip is made of what the act holds: every shot is either drawn or said
  // to need no picture, and a pictureless shot travels as a moment of the clip
  // for the frames around it to fill. Nothing is left waiting when it is
  // filmed, and whether the pictures are liked is not for the room to ask.
  const everyFrameDrawn = act.keyframes.length > 0 && missing.length === 0;
  const chapter = story.chapters.find((held) => held.id === chapterId);
  const previousClip =
    index === 0 || chapter === undefined
      ? undefined
      : neighbourVideos(story, chapter, index).from;
  const openingKind = pieces[0]?.kind;
  const continueProblem =
    index === 0
      ? t("story:storyboard.continueFirst")
      : perShot
        ? t("story:storyboard.continuePerShot")
        : previousClip === undefined
          ? t("story:storyboard.continueNoPrevious")
          : !everyFrameDrawn
            ? t("story:storyboard.continueUndrawn")
            : openingKind !== "frame" && openingKind !== "pair"
              ? t("story:storyboard.continueNoOpeningFrame")
              : undefined;
  const continueOn = act.continueFromPrevious === true;
  const filmed = act.keyframes.filter(
    (keyframe) => keyframe.video.takes.length > 0,
  ).length;

  const drawMissing = () => {
    const waves = planKeyframeArtWaves(
      story,
      drawable.map((keyframe) => ({
        chapterId,
        actId: act.id,
        keyframeId: keyframe.id,
      })),
    );
    void runArt(story.id, "keyframeArt", waves);
  };

  // The act is filmed over words the reader has seen, whatever the model's
  // contract: the dialog stands in front of every film press and films only
  // what it was sent.
  const filmAct = () => setAskingPrompt(true);

  // A clip the reader already has is kept without asking for one: nothing is
  // filmed, so the frames inside the act are not a condition of taking it.
  const keepClip = (assetId: string) => {
    addTake(story.id, clipPlace, assetId);
    useClipChoiceStore.getState().clear(clipChoice);
    setPickingClipLibrary(false);
  };

  const uploadClip = async (file: File) => {
    const assetId = await fileVideoFromComputer(file);
    if (assetId !== undefined) keepClip(assetId);
  };

  // What a switch would leave behind: every clip this act has, of either kind,
  // which is what the dialog counts before the reader decides.
  const actVideos =
    act.video.takes.length +
    act.keyframes.reduce(
      (sum, keyframe) => sum + keyframe.video.takes.length,
      0,
    );

  /** Records this act's own way of filming, which the other acts do not share. */
  const writeGranularity = (next: StoryShotGranularity) => {
    executeCanvasStoryEdit(
      productionCanvasId,
      i18n.t("story:history.storyboard"),
      [
        {
          type: "updateActGranularity",
          storyId: story.id,
          chapterId,
          actId: act.id,
          shotGranularity: next,
        },
      ],
    );
  };

  const chooseGranularity = (next: StoryShotGranularity) => {
    if (next === granularity) return;
    if (next === "keyframe" && pictureless) return;
    if (actVideos > 0) {
      setGranularityTo(next);
      return;
    }
    writeGranularity(next);
  };

  /**
   * A reference drawn for this act rather than found in the cast.
   *
   * The element is made first, because an ask needs a place to land, and it is
   * put into the act's own cast in the same step: a picture drawn here is one
   * the act is meant to use. The inspector then stands over the new place, so
   * the drawing is watched where it will be kept.
   */
  const addReference = (draft: ElementDraft) => {
    const element = elementFromDraft(story, {
      ...draft,
      chapterIds: [chapterId],
    });
    const cast: StoryActPatch =
      element.kind === "character"
        ? { characterIds: [...act.characterIds, element.id] }
        : element.kind === "scene"
          ? { sceneId: element.id }
          : { propIds: [...act.propIds, element.id] };
    const done = executeCanvasStoryEdit(
      productionCanvasId,
      i18n.t("story:history.newReference"),
      [
        {
          type: "setStoryElements",
          storyId: story.id,
          elements: [...story.elements, element],
        },
        {
          type: "updateStoryAct",
          storyId: story.id,
          chapterId,
          actId: act.id,
          patch: cast,
        },
      ],
    );
    if (done === null) return;
    setInspectingId(element.id);
    // The ask is planned from the document the element was just written into.
    const live = liveStory(story.id);
    if (live === undefined) return;
    void runArt(
      story.id,
      "elementArt",
      planElementArtWaves(live, [{ elementId: element.id, view: "main" }]),
    );
  };

  // The lines the act's button would ask for: the ones with nothing read for
  // them yet, and the ones whose words have changed since they were read. A
  // line being read just now is not one of them, since asking again would pay
  // for it twice; the old act-wide reading is not one either, and stays where
  // it is until the lines beside it are read one by one.
  const needing = act.keyframes.flatMap((keyframe) =>
    keyframe.dialogue.filter(
      (line) =>
        line.text.trim() !== "" &&
        !voiceHoldsLine(keyframe, line) &&
        !busyLines.has(line.id),
    ),
  );
  const spoken = act.keyframes
    .flatMap((keyframe) => keyframe.dialogue)
    .filter((line) => line.text.trim() !== "").length;
  const hasSound =
    act.sound.music.trim() !== "" ||
    act.sound.sfx.trim() !== "" ||
    (act.sound.ambience ?? "").trim() !== "";

  const speakAct = () => {
    // Only the lines short of a reading are asked for, so what is sent is
    // what the button counted.
    const waves = planLineVoiceAsks(
      story,
      chapterId,
      act.id,
      needing.map((line) => line.id),
    );
    void runWaves(story.id, "voice", waves);
  };

  const scoreAct = () => {
    const items = planActMusic(story, chapterId, act.id);
    void run(story.id, "music", items);
  };

  return (
    <li
      className={`story-act${actSelected ? " is-story-selected" : ""}`}
      data-testid={`story-act-${index}`}
    >
      <div className="story-act-head">
        <button
          aria-expanded={!folded}
          aria-label={t(
            folded ? "story:storyboard.unfoldAct" : "story:storyboard.foldAct",
            { index: index + 1 },
          )}
          className="story-act-fold"
          data-testid={`story-act-fold-${index}`}
          onClick={() => {
            rememberActFold(foldKey, !folded);
            setFolded(!folded);
          }}
          title={t(
            folded ? "story:storyboard.unfoldAct" : "story:storyboard.foldAct",
            { index: index + 1 },
          )}
          type="button"
        >
          <FoldChevron open={!folded} />
        </button>
        <span className="story-act-index">
          {t("story:storyboard.actIndex", { index: index + 1 })}
        </span>
        {productionCanvasId !== undefined && (
          <button
            className="link story-card-select"
            data-testid={`story-act-select-${index}`}
            onClick={() => selectStoryboardCards(productionCanvasId, act.id)}
            type="button"
          >
            {t("editor:production.selectActCards")}
          </button>
        )}
        <input
          aria-label={t("story:storyboard.actTitle")}
          className="story-act-title"
          data-testid={`story-act-title-${index}`}
          maxLength={ACT_TITLE_MAX}
          onBlur={title.commit}
          onChange={(event) => title.set(event.target.value)}
          value={title.value}
        />
        <span className="story-count" data-testid={`story-act-plan-${index}`}>
          {t("story:storyboard.plan", {
            seconds: Math.round((plannedMs / 1000) * 10) / 10,
          })}
        </span>
        {!perShot && split && (
          <span
            className="story-clamp"
            data-testid={`story-act-split-${index}`}
            title={t("story:storyboard.splitHint", { max: ceiling })}
          >
            {t("story:storyboard.split", {
              count: pieces.length,
              max: ceiling,
            })}
          </span>
        )}
        {!perShot && adjusted && (
          <span
            className="story-clamp"
            data-testid={`story-act-clamp-${index}`}
            title={t("story:storyboard.clampHint", { max: ceiling })}
          >
            {t("story:storyboard.clamped", { seconds: askedSeconds })}
          </span>
        )}
        {/* What the act is waiting on, named by the models its batches were
            actually handed: several models may be on offer, and the head says
            which one this work really went to. */}
        <RunningModels runs={runs} testId={`story-act-asking-${index}`} />
        {/* How this act is filmed, where it parts from the telling's default:
            one act's card is where one act's way of filming belongs. */}
        <span
          aria-label={t("story:storyboard.actGranularity")}
          className="story-granularity story-act-granularity"
          role="radiogroup"
        >
          {GRANULARITY_OPTIONS.map((option) => {
            const blocked =
              option === "keyframe" &&
              pictureless &&
              granularity !== "keyframe";
            return (
              <button
                aria-checked={granularity === option}
                className={`story-choice${granularity === option ? " is-on" : ""}`}
                data-testid={`story-act-granularity-${option}-${index}`}
                disabled={blocked}
                key={option}
                onClick={() => chooseGranularity(option)}
                role="radio"
                title={
                  blocked ? t("story:storyboard.granularityPinned") : undefined
                }
                type="button"
              >
                {t(`story:storyboard.granularity_${option}`)}
              </button>
            );
          })}
        </span>
        {/* Where the act stands in the episode, and how it leaves: the board
            is the reader's to reorder and to cut down, not only to fill in. */}
        <span className="story-act-tools">
          <button
            aria-label={t("story:storyboard.moveActUp", { name: act.title })}
            className="story-act-tool"
            data-testid={`story-act-up-${index}`}
            disabled={index === 0}
            onClick={() => move(-1)}
            title={t("story:storyboard.moveActUp", { name: act.title })}
            type="button"
          >
            ↑
          </button>
          <button
            aria-label={t("story:storyboard.moveActDown", { name: act.title })}
            className="story-act-tool"
            data-testid={`story-act-down-${index}`}
            disabled={last}
            onClick={() => move(1)}
            title={t("story:storyboard.moveActDown", { name: act.title })}
            type="button"
          >
            ↓
          </button>
          <button
            aria-label={t("story:storyboard.removeAct", { name: act.title })}
            className="story-act-tool is-remove"
            data-testid={`story-act-remove-${index}`}
            onClick={() => setRemoving(true)}
            title={t("story:storyboard.removeAct", { name: act.title })}
            type="button"
          >
            ✕
          </button>
        </span>
      </div>

      {!folded && (
        <>
          {/*
            What the act is waiting on, one bar per batch: a batch drawing its
            shots and one making its clip are two waits, and neither bar stands
            for the other.
          */}
          {runs.length > 0 && (
            <div className="story-runs">
              {runs.map(({ job, items }) => (
                <RunningBar
                  job={job}
                  key={job.id}
                  label={t("story:jobs.generatingKind", {
                    kind: t(ASK_PLACE_LABELS[askPlaceOfKind(job.kind)]),
                    model: modelNameOf(models, job.model),
                  })}
                  pieces={items}
                  testId="story-act-running"
                />
              ))}
            </div>
          )}

          <div className="story-refs-row">
            <RefPicker
              chosen={act.characterIds}
              elements={story.elements}
              kind="character"
              label={t("story:storyboard.characters")}
              many
              onInspect={(element) => setInspectingId(element.id)}
              onPick={(characterIds) => write({ characterIds })}
              pictureOf={(element) =>
                takeFile(referenceTake(element, undefined))
              }
            />
            <RefPicker
              chosen={act.sceneId === undefined ? [] : [act.sceneId]}
              elements={story.elements}
              kind="scene"
              label={t("story:storyboard.scene")}
              many={false}
              onInspect={(element) => setInspectingId(element.id)}
              onPick={(ids) => write({ sceneId: ids[0] ?? null })}
              pictureOf={(element) =>
                takeFile(referenceTake(element, undefined))
              }
            />
            <RefPicker
              chosen={act.propIds}
              elements={story.elements}
              kind="prop"
              label={t("story:storyboard.props")}
              many
              onInspect={(element) => setInspectingId(element.id)}
              onPick={(propIds) => write({ propIds })}
              pictureOf={(element) =>
                takeFile(referenceTake(element, undefined))
              }
            />
            <button
              className="link"
              data-testid={`story-act-new-ref-${index}`}
              disabled={story.elements.length >= MAX_ELEMENTS_PER_STORY}
              onClick={() => setAddingReference(true)}
              title={
                story.elements.length >= MAX_ELEMENTS_PER_STORY
                  ? t("story:storyboard.elementLimit", {
                      max: MAX_ELEMENTS_PER_STORY,
                    })
                  : t("story:storyboard.newReferenceHint")
              }
              type="button"
            >
              {t("story:storyboard.newReference")}
            </button>
          </div>

          <label className="story-field-label" htmlFor={`act-summary-${index}`}>
            {t("story:storyboard.summary")}
          </label>
          <textarea
            aria-label={t("story:storyboard.summary")}
            className="story-act-summary"
            data-testid={`story-act-summary-${index}`}
            id={`act-summary-${index}`}
            maxLength={2000}
            onBlur={summary.commit}
            onChange={(event) => summary.set(event.target.value)}
            rows={3}
            value={summary.value}
          />

          <div className="story-act-plan-bar">
            <label className="story-field-label" htmlFor={`act-plan-${index}`}>
              {t("story:storyboard.actPlan")}
            </label>
            <button
              data-testid={`story-act-plan-go-${index}`}
              disabled={planDisabled}
              onClick={onPlan}
              title={planScope ?? t("story:storyboard.actPlanHint")}
              type="button"
            >
              {t(
                act.plan === undefined
                  ? "story:storyboard.actPlanGo"
                  : "story:storyboard.actPlanAgain",
              )}
            </button>
            {planScope !== undefined && (
              <span
                className="story-hint"
                data-testid={`story-act-plan-scope-${index}`}
              >
                {planScope}
              </span>
            )}
          </div>
          <textarea
            aria-label={t("story:storyboard.actPlan")}
            className="story-act-plan"
            data-testid={`story-act-plan-text-${index}`}
            id={`act-plan-${index}`}
            maxLength={ACT_PLAN_MAX}
            onBlur={plan.commit}
            onChange={(event) => plan.set(event.target.value)}
            placeholder={t("story:storyboard.actPlanPlaceholder")}
            rows={3}
            value={plan.value}
          />

          <div className="story-act-sound">
            {SOUND_FIELDS.map((field) => (
              <label key={field.key}>
                <span className="story-field-label">
                  {t(`story:storyboard.sound_${field.key}`)}
                </span>
                <input
                  aria-label={t(`story:storyboard.sound_${field.key}`)}
                  data-testid={`story-act-sound-${field.key}-${index}`}
                  maxLength={200}
                  onBlur={() => {
                    if (sound[field.key] !== act.sound[field.key]) {
                      write({ sound });
                    }
                  }}
                  onChange={(event) =>
                    setSound({ ...sound, [field.key]: event.target.value })
                  }
                  value={sound[field.key]}
                />
              </label>
            ))}
          </div>

          {act.keyframes.length > 0 && (
            <div
              aria-label={t("story:storyboard.rhythm", {
                count: act.keyframes.length,
                seconds: Math.round((plannedMs / 1000) * 10) / 10,
              })}
              className="story-act-rhythm"
              data-testid={`story-act-rhythm-${index}`}
              role="img"
            >
              {act.keyframes.map((keyframe, at) => (
                <span
                  className="story-act-rhythm-seat"
                  data-shot-size={keyframe.shotSize}
                  data-testid={`story-act-rhythm-seat-${index}-${at}`}
                  key={keyframe.id}
                  style={{ flexGrow: keyframe.durationMs }}
                  title={t("story:storyboard.rhythmSeat", {
                    at: at + 1,
                    size: t(SHOT_SIZE_LABELS[keyframe.shotSize]),
                    seconds: Math.round((keyframe.durationMs / 1000) * 10) / 10,
                  })}
                />
              ))}
            </div>
          )}

          <KeyframeTable
            act={act}
            busyClips={busyClips}
            busyKeyframes={busyKeyframes}
            busyLines={busyLines}
            chapterId={chapterId}
            driftedFrames={driftedFrames}
            guesses={guesses}
            productionCanvasId={productionCanvasId}
            story={story}
          />

          <div className="story-act-foot">
            <span
              className="story-hint"
              data-testid={`story-act-state-${index}`}
            >
              {t("story:storyboard.frames", {
                drawn,
                total: act.keyframes.length,
              })}
              {" · "}
              {perShot
                ? t("story:storyboard.shotsFilmed", {
                    filmed,
                    total: act.keyframes.length,
                  })
                : clip === undefined
                  ? t("story:storyboard.noClip")
                  : t("story:storyboard.clipReady")}
            </span>

            {voiceNames.length > 0 && (
              <button
                aria-pressed={!voiceRefsOff}
                className="story-hint story-voice-toggle"
                data-testid={`story-act-voice-refs-${index}`}
                onClick={() =>
                  write({ voiceReferences: voiceRefsOff ? null : false })
                }
                title={
                  voiceRefsOff
                    ? t("story:storyboard.voiceRefsOffHint")
                    : t("story:storyboard.voiceRefsHint")
                }
                type="button"
              >
                {voiceRefsOff
                  ? t("story:storyboard.voiceRefsOff")
                  : t("story:storyboard.voiceRefsShort", {
                      names: voiceNames.join("、"),
                    })}
              </button>
            )}

            {clipPromptDrifted && (
              <span
                className="story-hint story-prompt-drift"
                data-testid={`story-act-prompt-drift-${index}`}
                title={t("story:storyboard.promptDriftHint")}
              >
                {t("story:storyboard.promptDrift")}
              </span>
            )}

            {undrawn.length > 0 && (
              <span
                className="story-hint"
                data-testid={`story-act-missing-ref-${index}`}
                title={t("story:storyboard.undrawnHint")}
              >
                {undrawn.length < references.length
                  ? t("story:storyboard.missingRef", {
                      names: undrawn.map((element) => element.name).join("、"),
                    })
                  : t("story:storyboard.noRefs")}
              </span>
            )}

            {stale.length > 0 && (
              <button
                data-testid={`story-act-redraw-stale-${index}`}
                onClick={() =>
                  void runArt(
                    story.id,
                    "keyframeArt",
                    planKeyframeArtWaves(
                      story,
                      stale.map((keyframe) => ({
                        chapterId,
                        actId: act.id,
                        keyframeId: keyframe.id,
                      })),
                    ),
                  )
                }
                title={t("story:storyboard.redrawStaleHint")}
                type="button"
              >
                {t("story:storyboard.redrawStale", { count: stale.length })}
              </button>
            )}

            {drawable.length > 0 && (
              <button
                className="primary"
                data-testid={`story-act-draw-${index}`}
                disabled={act.keyframes.length === 0}
                onClick={drawMissing}
                title={
                  act.keyframes.length === 0
                    ? t("story:storyboard.noShots")
                    : undefined
                }
                type="button"
              >
                {t("story:storyboard.drawMissing", { count: drawable.length })}
              </button>
            )}

            {/*
          The clip's ask gathers into one column beside the clip itself: the
          words, the ask that made the take, the takes to choose from, and the
          model that films it stand together in one place to the clip's left,
          so what is asked for and what replies are read as one block.
        */}
            <span
              className="story-act-film"
              data-testid={`story-act-film-${index}`}
            >
              <span className="story-act-film-side">
                <label
                  className="story-act-continue"
                  title={continueProblem ?? t("story:storyboard.continueHint")}
                >
                  <input
                    checked={continueOn}
                    data-testid={`story-act-continue-${index}`}
                    disabled={continueProblem !== undefined && !continueOn}
                    onChange={(event) =>
                      write({
                        continueFromPrevious: event.target.checked,
                      })
                    }
                    type="checkbox"
                  />
                  {t("story:storyboard.continuePrevious")}
                </label>
                {continueOn && continueProblem !== undefined && (
                  <span
                    className="story-hint"
                    data-testid={`story-act-continue-idle-${index}`}
                  >
                    {t("story:storyboard.continueIdle", {
                      reason: continueProblem,
                    })}
                  </span>
                )}
                {!perShot && (
                  <span className="story-act-clip-actions">
                    {clip === undefined ? (
                      <button
                        data-testid={`story-act-video-go-${index}`}
                        disabled={!everyFrameDrawn || videoBusy !== undefined}
                        onClick={filmAct}
                        title={
                          everyFrameDrawn
                            ? undefined
                            : t("story:storyboard.drawEveryFrame")
                        }
                        type="button"
                      >
                        {videoBusy !== undefined
                          ? placeText(t, videoBusy)
                          : t("story:storyboard.filmAct")}
                      </button>
                    ) : (
                      /*
                      A clip already made is not the end of the ask that made
                      it: the ask that made it keeps its button beside the
                      take, so a take the reader does not like is asked over
                      from where it stands. The rest of the ask — the words,
                      the takes to choose from, and the sources a clip may
                      come from without being filmed — waits behind More, so
                      the column beside the picture stays two lines.
                    */
                      <button
                        className="link"
                        data-testid={`story-act-video-again-${index}`}
                        disabled={videoBusy !== undefined}
                        onClick={filmAct}
                        type="button"
                      >
                        {videoBusy !== undefined
                          ? placeText(t, videoBusy)
                          : t("story:voice.again")}
                      </button>
                    )}
                    <MoreMenu testId={`story-act-more-${index}`}>
                      {(close) => (
                        <>
                          {clip !== undefined &&
                            act.video.takes.length > 1 &&
                            !choosingMain && (
                              /*
                            Every ask made another take and none of them was
                            thrown away, so the menu that plays one is also
                            where the reader says which one the act is filmed
                            by — and where an unwanted one leaves.
                          */
                              <button
                                className="link"
                                data-testid={`story-act-video-pick-${index}`}
                                onClick={() => {
                                  close();
                                  setPickingClip(true);
                                }}
                                type="button"
                              >
                                {t("story:panels.pickClip")}
                              </button>
                            )}
                          {/*
                          A clip the reader already has is taken as it is:
                          neither source films anything, so neither waits for
                          the act's frames to be drawn.
                        */}
                          <button
                            className="link"
                            data-testid={`story-act-video-library-${index}`}
                            disabled={videoBusy !== undefined}
                            onClick={() => {
                              close();
                              setPickingClipLibrary(true);
                            }}
                            type="button"
                          >
                            {t("story:panels.fromLibrary")}
                          </button>
                          <button
                            className="link"
                            data-testid={`story-act-video-upload-${index}`}
                            disabled={videoBusy !== undefined}
                            onClick={() => {
                              clipFile.current?.click();
                              close();
                            }}
                            type="button"
                          >
                            {t("story:panels.fromFile")}
                          </button>
                        </>
                      )}
                    </MoreMenu>
                    <input
                      accept="video/*"
                      data-testid={`story-act-video-upload-input-${index}`}
                      hidden
                      onChange={(event) => {
                        const chosen = event.target.files?.[0];
                        event.target.value = "";
                        if (chosen !== undefined) void uploadClip(chosen);
                      }}
                      ref={clipFile}
                      type="file"
                    />
                  </span>
                )}
                {promptEdited && (
                  <span
                    className="story-hint"
                    data-testid={`story-act-video-prompt-edited-${index}`}
                  >
                    {t("story:storyboard.promptHandEdited")}
                  </span>
                )}
                {/* Which model films this act stands where the act is filmed from:
                an act may want a model of its own whatever the step is set to. */}
                <span
                  className="story-model story-act-model"
                  data-testid={`story-act-model-${index}`}
                >
                  <ModelPicker
                    capability="video"
                    label={t("story:storyboard.videoModel")}
                    noneLabel={t("story:storyboard.modelGlobal")}
                    onChange={(reference) => write({ videoModel: reference })}
                    testId={`story-act-video-model-${index}`}
                    value={act.videoModel ?? null}
                  />
                </span>
              </span>
              {clip !== undefined && (
                <span className="story-act-clip">
                  <button
                    aria-label={
                      choosingMain && act.video.takes.length > 1
                        ? t("story:storyboard.chooseMainClip", {
                            count: act.video.takes.length,
                          })
                        : t("story:storyboard.playClip")
                    }
                    className="story-act-play"
                    data-testid={`story-act-video-${index}`}
                    onClick={() => {
                      if (choosingMain && act.video.takes.length > 1) {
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
                      src={clipPoster}
                      style={{ aspectRatio: frameRatio(story) }}
                    />
                  </button>
                  {clipStale && (
                    <span
                      className="story-clip-stale"
                      data-testid={`story-act-video-stale-${index}`}
                      title={t("story:storyboard.clipStaleHint")}
                    >
                      {t("story:storyboard.clipStale")}
                    </span>
                  )}
                </span>
              )}
            </span>
          </div>

          {/*
            The sound of the act, under the pictures it belongs to: the lines
            read aloud in one voice, and the music they are spoken over. Both
            slots are optional, so the row says what a reader has not asked for
            yet and makes it one press away.
          */}
          <div
            className="story-sound-row"
            data-testid={`story-act-sound-${index}`}
          >
            <span className="story-field-label">
              {t("story:voice.rowLabel")}
            </span>
            <span className="story-sound-slot">
              {needing.length > 0 && (
                <button
                  data-testid={`story-act-voice-go-${index}`}
                  disabled={voiceBusy !== undefined}
                  onClick={speakAct}
                  type="button"
                >
                  {voiceBusy !== undefined
                    ? placeText(t, voiceBusy)
                    : t("story:voice.speak", { count: needing.length })}
                </button>
              )}
              {needing.length === 0 && spoken > 0 && (
                <span
                  className="story-hint"
                  data-testid={`story-act-voice-count-${index}`}
                >
                  {t("story:voice.allRead", { count: spoken })}
                </span>
              )}
              {spoken === 0 && (
                <span className="story-hint">{t("story:voice.noLines")}</span>
              )}
              {/*
            A reading of the whole act, made before every line had a voice of
            its own. Kept and playable — it is what the act sounds like until
            its lines are read one by one — and said to be what it is.
          */}
              {voice !== undefined && (
                <>
                  <audio
                    controls
                    data-testid={`story-act-voice-${index}`}
                    preload="metadata"
                    src={assetUrl(voice.assetIds[0])}
                  />
                  <span className="story-hint">
                    {t("story:voice.take", {
                      seconds: secondsOf(moka, voice.assetIds[0]),
                    })}
                    {" · "}
                    {t("story:voice.legacyNote")}
                  </span>
                  {act.voice !== undefined && act.voice.takes.length > 1 && (
                    <button
                      className="link"
                      data-testid={`story-act-voice-pick-${index}`}
                      onClick={() => setPickingVoice(true)}
                      type="button"
                    >
                      {t("story:panels.pickClip")}
                    </button>
                  )}
                </>
              )}
            </span>
            <span className="story-sound-slot">
              {music === undefined ? (
                <button
                  data-testid={`story-act-music-go-${index}`}
                  disabled={!hasSound || musicBusy !== undefined}
                  onClick={scoreAct}
                  title={hasSound ? undefined : t("story:voice.noSound")}
                  type="button"
                >
                  {musicBusy !== undefined
                    ? placeText(t, musicBusy)
                    : t("story:voice.score")}
                </button>
              ) : (
                <>
                  <audio
                    controls
                    data-testid={`story-act-music-${index}`}
                    preload="metadata"
                    src={assetUrl(music.assetIds[0])}
                  />
                  <span className="story-hint">
                    {t("story:voice.take", {
                      seconds: secondsOf(moka, music.assetIds[0]),
                    })}
                  </span>
                  <button
                    className="link"
                    data-testid={`story-act-music-again-${index}`}
                    disabled={musicBusy !== undefined}
                    onClick={scoreAct}
                    type="button"
                  >
                    {musicBusy !== undefined
                      ? placeText(t, musicBusy)
                      : t("story:voice.again")}
                  </button>
                  {act.music !== undefined && act.music.takes.length > 1 && (
                    <button
                      className="link"
                      data-testid={`story-act-music-pick-${index}`}
                      onClick={() => setPickingMusic(true)}
                      type="button"
                    >
                      {t("story:panels.pickClip")}
                    </button>
                  )}
                </>
              )}
            </span>
          </div>
        </>
      )}

      {addingReference && (
        <ElementDraftDialog
          confirm={t("story:elements.newReferenceConfirm")}
          note={t("story:elements.newReferenceNote")}
          onAdd={(draft) => {
            setAddingReference(false);
            addReference(draft);
          }}
          onCancel={() => setAddingReference(false)}
          title={t("story:elements.newReferenceTitle")}
        />
      )}

      {inspecting !== null && (
        <ElementPictureInspector
          element={inspecting}
          onClose={() => setInspectingId(null)}
          story={story}
        />
      )}

      {askingPrompt && (
        <VideoPromptDialog
          onClose={() => setAskingPrompt(false)}
          place={{
            kind: "act",
            chapterId,
            actId: act.id,
            name: act.title,
          }}
          story={story}
        />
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
          poster={previewPoster}
          video
        />
      )}

      {pickingClipLibrary && (
        <StoryLibraryPicker
          current={takeFile(clip)}
          kind="video"
          label={t("story:storyboard.clip")}
          onChoose={keepClip}
          onClose={() => setPickingClipLibrary(false)}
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
          takes={act.video.takes}
        />
      )}

      {pickingVoice && voice !== undefined && (
        <StoryPicks
          current={takeFile(voice)}
          kind="audio"
          label={t("story:voice.rowLabel")}
          onChoose={(assetId) => {
            keepTake(story.id, voicePlace, assetId);
            setPickingVoice(false);
          }}
          onClose={() => setPickingVoice(false)}
          onRemove={(assetId) => removeTake(story.id, voicePlace, assetId)}
          takes={act.voice === undefined ? [] : act.voice.takes}
        />
      )}

      {pickingMusic && music !== undefined && (
        <StoryPicks
          current={takeFile(music)}
          kind="audio"
          label={t("story:storyboard.sound_music")}
          onChoose={(assetId) => {
            keepTake(story.id, musicPlace, assetId);
            setPickingMusic(false);
          }}
          onClose={() => setPickingMusic(false)}
          onRemove={(assetId) => removeTake(story.id, musicPlace, assetId)}
          takes={act.music === undefined ? [] : act.music.takes}
        />
      )}

      {granularityTo !== null && (
        <ConfirmDialog
          body={t("story:storyboard.granularityBody", {
            count: actVideos,
            to: t(`story:storyboard.granularity_by_${granularityTo}`),
          })}
          confirm={t("story:storyboard.granularityConfirm", {
            to: t(`story:storyboard.granularity_by_${granularityTo}`),
          })}
          note={t("story:storyboard.granularityNote")}
          onCancel={() => setGranularityTo(null)}
          onConfirm={() => {
            writeGranularity(granularityTo);
            setGranularityTo(null);
          }}
          testId={`change-act-granularity-${index}`}
          title={t("story:storyboard.granularityTitle", {
            to: t(`story:storyboard.granularity_by_${granularityTo}`),
          })}
        />
      )}

      {removing && (
        <ConfirmDialog
          body={t("story:storyboard.removeActBody", {
            name: act.title,
            count: act.keyframes.length,
          })}
          confirm={t("story:storyboard.removeActConfirm")}
          note={t("story:storyboard.removeActNote")}
          onCancel={() => setRemoving(false)}
          onConfirm={() => {
            setRemoving(false);
            removeAct();
          }}
          testId="remove-act"
          title={t("story:storyboard.removeActTitle", { name: act.title })}
        />
      )}
    </li>
  );
}

/** The three parts of an act's sound, in the order they are written. */
const SOUND_FIELDS: Array<{ key: keyof StoryActSound }> = [
  { key: "music" },
  { key: "sfx" },
  { key: "ambience" },
];

/**
 * One act's field, as the reader leaves it.
 */
function writeAct(
  story: StoryDocument,
  chapterId: string,
  act: StoryAct,
  patch: StoryActPatch,
  canvasId?: string,
): void {
  executeCanvasStoryEdit(canvasId, i18n.t("story:history.storyboard"), [
    {
      type: "updateStoryAct",
      storyId: story.id,
      chapterId,
      actId: act.id,
      patch,
    },
  ]);
}
