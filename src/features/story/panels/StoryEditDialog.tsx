import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { assetUrl } from "../../../api/assets";
import type { Point } from "../../../shared/domain";
import type { StoryDocument } from "../../../shared/domain/types";
import {
  BRUSH_NARROWEST,
  BRUSH_WIDEST,
  closesOutline,
  drawMarks,
  drawn,
  MARK_HINTS,
  MARK_LABELS,
  MARK_TOOLS,
  maskName,
  marksAnything,
  newMark,
  traceMask,
  type Mark,
  type MarkTool,
  type Size,
} from "../../editor/canvas/repaint";
import {
  effectiveDefaultId,
  modelOptionsFor,
  protocolFeatures,
  useModelStore,
} from "../../settings/modelStore";
import {
  editSource,
  editTarget,
  planPictureEdit,
  type EditPlace,
} from "../jobs/editPlan";
import { jobKey } from "../jobs/plan";
import { filePictureFromComputer } from "../panels/elementPictures";
import {
  targetRunning,
  useStoryJobStore,
  useStoryJobs,
} from "../stores/storyJobStore";
import { elementArtModel, keyframeArtModel } from "../jobs/plan";
import { useEditStarts } from "./editStarts";

const START_RADIUS = 24;
const START_SOFTNESS = 40;

/** The model a place is edited with, before the reader says otherwise. */
function defaultEditModel(
  story: StoryDocument,
  place: EditPlace,
  view: ReturnType<typeof useModelStore.getState>["view"],
): string | null {
  const asked =
    place.kind === "element"
      ? elementArtModel(place.element, place.variant?.id)
      : keyframeArtModel(story, {
          chapterId: place.chapterId,
          actId: place.act.id,
          keyframeId: place.keyframe.id,
        });
  if (asked !== null) return asked;
  return view === null ? null : (effectiveDefaultId(view, "image") ?? null);
}

/**
 * One picture changed, rather than drawn again.
 *
 * The kept picture is handed back to the model with what should change: the
 * whole of it by an instruction, or a marked region by an instruction too. The
 * result is kept as another take of the same place, so nothing is overwritten
 * and the board reads the newest — and the old drawing is a version away if
 * the edit went the wrong way.
 *
 * Only models that say they take a picture as input are offered. A model that
 * quietly ignores the picture would answer with a redraw, which is a different
 * thing from an edit and must not be passed off as one.
 *
 * Closing the dialog does not take the ask back: a hand-over still on its way
 * goes on, and the batch it becomes is the room's. Taking it back is the cancel
 * button's own work — offered while the hand-over is on its way, or while the
 * batch this dialog asked for is making the place; the corner's ✕ only closes.
 */
export function StoryEditDialog({
  story,
  place,
  onClose,
}: {
  story: StoryDocument;
  place: EditPlace;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const view = useModelStore((state) => state.view);
  const protocols = useModelStore((state) => state.protocols);
  const loadProtocols = useModelStore((state) => state.loadProtocols);
  const source = editSource(place);
  const label =
    place.kind === "element"
      ? place.variant === undefined
        ? place.element.name
        : `${place.element.name} · ${place.variant.name}`
      : t("story:storyboard.frame");
  const [model, setModel] = useState<string | null>(() =>
    defaultEditModel(story, place, view),
  );
  const [mode, setMode] = useState<"whole" | "mask">("whole");
  const [words, setWords] = useState("");
  const [size, setSize] = useState<Size | null>(null);
  const [unread, setUnread] = useState(false);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [draft, setDraft] = useState<Mark | null>(null);
  const [tool, setTool] = useState<MarkTool>("brush");
  const [radius, setRadius] = useState(START_RADIUS);
  const [softness, setSoftness] = useState(START_SOFTNESS);
  const [failed, setFailed] = useState<string | null>(null);
  const surface = useRef<HTMLCanvasElement | null>(null);
  const open = useRef<Mark | null>(null);
  open.current = draft;

  // The place this edit is for, named the way the room's records name it: what
  // says whether the edit is still being handed over, and whether the place is
  // already being made by the batch a hand-over before it started.
  const placeKey = jobKey(editTarget(place));
  const startKey = `${story.id}:${placeKey}`;
  const starting = useEditStarts((state) => state.starting[startKey] === true);
  const refused = useEditStarts((state) => state.refused[startKey] ?? null);
  const beginStart = useEditStarts((state) => state.begin);
  const settleStart = useEditStarts((state) => state.settle);
  const refuseStart = useEditStarts((state) => state.refuse);
  const clearRefusal = useEditStarts((state) => state.clear);
  const jobs = useStoryJobs(story.id);
  // A batch already making this place stops the dialog offering to ask again:
  // the dialog may have been closed and opened while it was on its way.
  const making = targetRunning(jobs, story.id, placeKey);
  const busy = starting || making;
  // The edit this dialog asked for, once the batch exists: a batch of this one
  // place and no other. A batch making the place among others is the room's,
  // and taking it back lives with the room's own records rather than here.
  const ownJob = jobs.find(
    (job) =>
      job.storyId === story.id &&
      (job.status === "queued" || job.status === "running") &&
      job.items.length === 1 &&
      jobKey(job.items[0]!.target) === placeKey &&
      (job.items[0]!.status === "queued" || job.items[0]!.status === "running"),
  );

  useEffect(() => {
    void loadProtocols();
  }, [loadProtocols]);

  const chosen = view?.models.find((each) => each.id === model);
  const features =
    chosen === undefined ? {} : protocolFeatures(protocols, chosen.protocol);
  // A registry still being read, or one that could not be, says nothing about
  // what a model takes. An edit is still worth offering there — most image
  // protocols take a picture — but the marker is not guessed at.
  const unknown = protocols === null;
  const canInput = unknown || features.imageInput === true;
  const canMask = !unknown && canInput && features.mask === true;
  const painting = mode === "mask" && canMask;
  // The image models that say they take a picture as input. Nothing is
  // filtered while the registry has not been read: the note says a
  // whole-picture edit can still be tried there, and a list with nothing in it
  // would take that away. A model whose protocol left the tree is left out
  // with the ones that take no picture.
  const inputModels = modelOptionsFor(view, "image").filter((option) => {
    if (unknown) return true;
    const found = view?.models.find((each) => each.id === option.reference);
    return (
      found !== undefined &&
      protocolFeatures(protocols, found.protocol).imageInput === true
    );
  });
  // One picture, fitted into the dialog; the mask is written at the picture's
  // own size so that what is filed is the shape of the thing it covers.
  const shown = useMemo(
    () => (draft === null ? marks : [...marks, draft]),
    [draft, marks],
  );
  useEffect(() => {
    const sheet = surface.current;
    const context = sheet?.getContext("2d") ?? null;
    if (!sheet || !context || !size || !painting) return;
    if (sheet.width !== size.width || sheet.height !== size.height) {
      sheet.width = size.width;
      sheet.height = size.height;
    }
    context.clearRect(0, 0, size.width, size.height);
    drawMarks(context, shown);
  }, [shown, size, painting]);

  const closeOutline = () => {
    const outline = open.current;
    if (!outline || outline.tool !== "outline" || outline.points.length < 3) {
      return;
    }
    setMarks((state) => [...state, { ...outline, closed: true }]);
    setDraft(null);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const outline = open.current?.tool === "outline";
      if (event.key === "Enter" && outline) {
        event.preventDefault();
        closeOutline();
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (outline) {
        setDraft(null);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const pointOf = (
    event: React.PointerEvent<HTMLCanvasElement>,
  ): Point | null => {
    if (!size) return null;
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return null;
    return {
      x: ((event.clientX - box.left) / box.width) * size.width,
      y: ((event.clientY - box.top) / box.height) * size.height,
    };
  };

  const press = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const at = pointOf(event);
    if (!at) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (draft?.tool === "outline") {
      if (closesOutline(draft, at)) closeOutline();
      else setDraft({ ...draft, points: [...draft.points, at] });
      return;
    }
    setDraft({
      ...newMark(tool, radius, softness),
      points: tool === "box" ? [at, at] : [at],
    });
  };

  const drag = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!draft || draft.tool === "outline") return;
    const at = pointOf(event);
    if (!at) return;
    setDraft((state) => {
      if (!state || state.tool === "outline") return state;
      const points = [...state.points];
      if (state.tool === "box") {
        points[1] = at;
      } else {
        const last = points[points.length - 1];
        if (Math.abs(last.x - at.x) < 1 && Math.abs(last.y - at.y) < 1) {
          return state;
        }
        points.push(at);
      }
      return { ...state, points };
    });
  };

  const letGo = () => {
    if (!draft || draft.tool === "outline") return;
    if (drawn(draft)) setMarks((state) => [...state, draft]);
    setDraft(null);
  };

  const marked = marks.some(drawn);
  const refusal = !canInput
    ? t("story:pictureEdit.noInput")
    : painting && !marked
      ? t("story:pictureEdit.maskPrompt")
      : words.trim() === ""
        ? t("story:pictureEdit.sayWhatChanges")
        : null;

  const submit = async () => {
    if (busy || refusal !== null || source === undefined) return;
    setFailed(null);
    clearRefusal(startKey);
    const handover = beginStart(startKey);
    try {
      let maskAssetId: string | undefined;
      if (painting) {
        if (!size) return;
        const sheet = document.createElement("canvas");
        sheet.width = size.width;
        sheet.height = size.height;
        const context = sheet.getContext("2d");
        if (!context) {
          setFailed(t("editor:repaint.cannotDraw"));
          return;
        }
        traceMask(context, marks, size);
        if (
          !marksAnything(context.getImageData(0, 0, size.width, size.height))
        ) {
          setFailed(t("editor:repaint.nothingMarked"));
          return;
        }
        const blob = await new Promise<Blob | null>((resolve) =>
          sheet.toBlob(resolve, "image/png"),
        );
        if (handover.signal.aborted) return;
        if (!blob) {
          setFailed(t("editor:repaint.maskNotWritten"));
          return;
        }
        // The mask is the project's before the ask can name it.
        maskAssetId = await filePictureFromComputer(
          new File([blob], maskName("reference.png"), { type: "image/png" }),
        );
        if (handover.signal.aborted) return;
        if (maskAssetId === undefined) return;
      }
      const item = planPictureEdit(story, place, {
        instruction: words,
        ...(maskAssetId === undefined ? {} : { maskAssetId }),
      });
      if (item === undefined) {
        setFailed(t("story:pictureEdit.noSource"));
        return;
      }
      if (handover.signal.aborted) return;
      const record = await useStoryJobStore
        .getState()
        .start(
          story.id,
          item.target.kind as "elementArt" | "keyframeArt",
          [item],
          model,
        );
      if (handover.signal.aborted) {
        // The cancel came while the batch was being handed over: one that made
        // it to the server all the same is taken back there.
        if (record !== null) {
          void useStoryJobStore.getState().cancel(record.id);
        }
        return;
      }
      if (record === null) {
        // Kept beside the dialog rather than in it: the reason a place's edit
        // did not go out outlives the dialog being closed on it.
        refuseStart(
          startKey,
          useStoryJobStore.getState().error ?? t("story:pictureEdit.failed"),
        );
        return;
      }
      onClose();
    } finally {
      settleStart(startKey, handover);
    }
  };

  /** Taking the ask back: the hand-over before the batch exists, the batch
      this dialog asked for once it does. Closing is not this. */
  const cancel = () => {
    if (starting) {
      useEditStarts.getState().cancel(startKey);
      return;
    }
    if (ownJob !== undefined) {
      void useStoryJobStore.getState().cancel(ownJob.id);
    }
  };

  if (source === undefined) {
    return createPortal(
      <div className="dialog-backdrop" role="presentation">
        <div className="dialog" role="dialog">
          <header className="dialog-head">
            <h2>{t("story:pictureEdit.title", { name: label })}</h2>
            <button
              aria-label={t("editor:action.close")}
              className="dialog-close"
              onClick={onClose}
              type="button"
            >
              ✕
            </button>
          </header>
          <p className="dialog-error">{t("story:pictureEdit.noSource")}</p>
          <div className="dialog-actions">
            <button onClick={onClose} type="button">
              {t("story:panels.close")}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="presentation"
    >
      <form
        aria-labelledby="story-edit-title"
        aria-modal="true"
        className="dialog tool-dialog"
        data-testid="story-edit-dialog"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        role="dialog"
      >
        <header className="dialog-head">
          <h2 id="story-edit-title">
            {t("story:pictureEdit.title", { name: label })}
          </h2>
          <button
            aria-label={t("editor:action.close")}
            className="dialog-close"
            data-testid="story-edit-close"
            onClick={onClose}
            type="button"
          >
            ✕
          </button>
        </header>
        <p className="dialog-note">{t("story:pictureEdit.note")}</p>

        <div className="story-edit-models">
          <label className="dialog-field">
            <span>{t("story:pictureEdit.model")}</span>
            <select
              data-testid="story-edit-model"
              onChange={(event) =>
                setModel(event.target.value === "" ? null : event.target.value)
              }
              value={model ?? ""}
            >
              <option value="">{t("story:pictureEdit.pickModel")}</option>
              {inputModels.map((option) => (
                <option key={option.reference} value={option.reference}>
                  {option.label}
                </option>
              ))}
              {model !== null &&
                !inputModels.some((option) => option.reference === model) && (
                  <option value={model}>
                    {t("story:pictureEdit.unsupportedModel", { model })}
                  </option>
                )}
            </select>
          </label>
          <span
            className={canInput ? "dialog-note" : "dialog-error"}
            data-testid="story-edit-capability"
          >
            {unknown
              ? t("story:pictureEdit.capabilitiesUnknown")
              : canInput
                ? t("story:pictureEdit.modelReady")
                : t("story:pictureEdit.noInput")}
          </span>
        </div>

        <div
          aria-label={t("story:pictureEdit.mode")}
          className="tool-choices"
          role="group"
        >
          <button
            aria-pressed={mode === "whole"}
            onClick={() => setMode("whole")}
            type="button"
          >
            {t("story:pictureEdit.modeWhole")}
          </button>
          <button
            aria-pressed={painting}
            disabled={!canMask}
            onClick={() => setMode("mask")}
            title={canMask ? undefined : t("story:pictureEdit.noMask")}
            type="button"
          >
            {t("story:pictureEdit.modeMask")}
          </button>
        </div>

        <div className="tool-stage">
          <div className="tool-frame">
            <img
              alt={label}
              onError={() => setUnread(true)}
              onLoad={(event) =>
                setSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })
              }
              src={assetUrl(source)}
            />
            {painting && (
              <canvas
                aria-label={t("editor:repaint.regionAria")}
                className="repaint-sheet"
                onPointerCancel={letGo}
                onPointerDown={press}
                onPointerMove={drag}
                onPointerUp={letGo}
                ref={surface}
              />
            )}
          </div>
        </div>

        <p className="dialog-note">
          {unread
            ? t("editor:repaint.cannotShow")
            : size === null
              ? t("editor:repaint.reading")
              : t("story:pictureEdit.sourceSize", {
                  width: size.width.toLocaleString(),
                  height: size.height.toLocaleString(),
                })}
        </p>

        {painting && (
          <div className="tool-params">
            <div className="tool-choices-line">
              <div
                aria-label={t("editor:repaint.howMarked")}
                className="tool-choices"
                role="group"
              >
                {MARK_TOOLS.map((offered) => (
                  <button
                    aria-pressed={tool === offered}
                    key={offered}
                    onClick={() => setTool(offered)}
                    title={t(MARK_HINTS[offered])}
                    type="button"
                  >
                    {t(MARK_LABELS[offered])}
                  </button>
                ))}
              </div>
              <div
                aria-label={t("editor:repaint.takingBack")}
                className="tool-choices tool-choices-end"
                role="group"
              >
                <button
                  disabled={draft === null && marks.length === 0}
                  onClick={() => {
                    setDraft(null);
                    setMarks((state) => state.slice(0, -1));
                  }}
                  type="button"
                >
                  {t("editor:action.undoLastMark")}
                </button>
                <button
                  disabled={draft === null && marks.length === 0}
                  onClick={() => {
                    setDraft(null);
                    setMarks([]);
                  }}
                  type="button"
                >
                  {t("editor:action.clearMarking")}
                </button>
              </div>
            </div>
            <p className="dialog-note">{t(MARK_HINTS[tool])}</p>
            <div className="settings-columns">
              <label className="dialog-field">
                <span>{t("editor:repaint.brush", { radius })}</span>
                <input
                  aria-label={t("editor:field.brushWidth")}
                  max={BRUSH_WIDEST}
                  min={BRUSH_NARROWEST}
                  onChange={(event) => setRadius(Number(event.target.value))}
                  step={1}
                  type="range"
                  value={radius}
                />
              </label>
              <label className="dialog-field">
                <span>{t("editor:repaint.softEdge", { softness })}</span>
                <input
                  aria-label={t("editor:field.softEdge")}
                  max={100}
                  min={0}
                  onChange={(event) => setSoftness(Number(event.target.value))}
                  step={1}
                  type="range"
                  value={softness}
                />
              </label>
            </div>
          </div>
        )}

        <label className="dialog-field">
          <span>{t("story:pictureEdit.instruction")}</span>
          <textarea
            data-testid="story-edit-instruction"
            onChange={(event) => setWords(event.target.value)}
            placeholder={t("story:pictureEdit.placeholder")}
            rows={3}
            value={words}
          />
        </label>

        {(failed ?? refused) !== null && (
          <p className="dialog-error">{failed ?? refused}</p>
        )}
        {refusal !== null && <p className="dialog-error">{refusal}</p>}

        <div className="dialog-actions">
          {/* Taking the ask back, not closing over it: offered while the
              hand-over is on its way, or while the batch this dialog asked
              for is making the place. */}
          {(starting || ownJob !== undefined) && (
            <button
              data-testid="story-edit-cancel"
              onClick={cancel}
              type="button"
            >
              {t("editor:action.cancel")}
            </button>
          )}
          <button
            className="primary"
            data-testid="story-edit-submit"
            disabled={busy || refusal !== null}
            title={refusal ?? undefined}
            type="submit"
          >
            {busy
              ? making
                ? t("story:pictureEdit.generating")
                : t("story:pictureEdit.filing")
              : t("story:pictureEdit.submit")}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
