import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { assetThumbUrl } from "../../../api/assets";
import { errorText } from "../../../api/client";

import {
  chapterReadingWaves,
  currentTake,
  elementCount,
  elementDescribed,
  elementForms,
  targetKey,
  voiceNamed,
  type StoryDocument,
  type StoryElement,
  type StoryElementKind,
  type StoryElementVariant,
  type StoryReadingPiece,
} from "../../../shared/domain";
import { MAX_ELEMENTS_PER_STORY } from "../../../shared/domain/constants";
import { newId } from "../../../shared/domain/ids";
import { i18n } from "../../../shared/i18n";
import { execute } from "../../editor/commands/execute";
import { askSavePath, fileSafeName } from "../../editor/launcher/savePath";
import { useAppStore } from "../../editor/stores/appStore";
import {
  modelNameOf,
  modelOptionsFor,
  useModelStore,
} from "../../settings/modelStore";
import { BulkDrawDialog } from "../components/BulkDrawDialog";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DrawCountButton } from "../components/DrawCountButton";
import { StoryModelPicks } from "../components/StoryModelPicks";
import { StoryImportButton } from "../components/StoryImportButton";
import { StepConfirm } from "../components/StepConfirm";
import { elementPlaceholderUrl } from "../elementPlaceholder";
import { ElementCard } from "../panels/ElementCard";
import { ElementDraftDialog } from "../panels/ElementDraftDialog";
import { addElementToStory } from "../panels/elementDraft";
import { ElementPackageError } from "../panels/elementPackage";
import {
  exportElementPackage,
  importElementPackage,
} from "../panels/elementTransfer";
import { liveStory } from "../panels/removeOldTake";
import { VoiceFields } from "../panels/VoiceFields";
import { collectElementRepeats, readElementsAnswer } from "../jobs/apply";
import {
  ELEMENT_MERGE_ID,
  planElementArtWaves,
  planElementMergeWaves,
  planElements,
  resolveVoice,
  storySplitChars,
} from "../jobs/plan";
import { busyPlaces } from "../jobs/places";
import { chapterText } from "../readText";
import {
  jobProgress,
  kindRunning,
  useRunningJob,
  useStoryJobs,
  useStoryWavesAsk,
  useStoryJobStore,
} from "../stores/storyJobStore";
import { useStoryStore } from "../stores/storyStore";
import { usePromptRewrite } from "./usePromptRewrite";

/** The kinds of element, in the order the room shows them. */
const KINDS: StoryElementKind[] = ["character", "scene", "prop"];

/** The sub-menu's way of saying "draw these with the room's own model". */
const BULK_DEFAULT_MODEL = "__default__";

/**
 * How many cards one page holds, and the other sizes a reader may pick.
 *
 * A card is a form with one or two pictures, so a hundred of them is a
 * hundred forms and a hundred thumbnails the page pays for before it shows
 * anything. One page's worth is built at a time, and the reader turns to the
 * rest. Every size is a multiple of three so a page fills its rows exactly.
 */
export const ELEMENTS_PAGE = 9;
export const ELEMENTS_PAGE_SIZES = [9, 12, 15, 18, 21, 24] as const;

/** The kinds of element as the page lists them, the whole cast included. */
type ElementKindTab = StoryElementKind | "all";

const FIRST_PAGES: Record<ElementKindTab, number> = {
  all: 1,
  character: 1,
  scene: 1,
  prop: 1,
};

/**
 * One element moved within the kind it is listed under.
 *
 * The places a kind holds in the document stay its own: a character moved
 * among characters takes another character's place rather than stepping over
 * the places and props between them, so arranging one kind leaves the others
 * where they were. The whole cast is a list of its own and moves freely.
 */
function moveElement(
  elements: StoryElement[],
  kind: ElementKindTab,
  id: string,
  targetId: string,
  after: boolean,
): StoryElement[] {
  if (id === targetId) return elements;
  const places: number[] = [];
  elements.forEach((element, at) => {
    if (kind === "all" || element.kind === kind) places.push(at);
  });
  const held = places.map((at) => elements[at]!);
  const from = held.findIndex((element) => element.id === id);
  if (from === -1 || !held.some((element) => element.id === targetId)) {
    return elements;
  }
  const [moved] = held.splice(from, 1);
  if (moved === undefined) return elements;
  const at = held.findIndex((element) => element.id === targetId);
  held.splice(at + (after ? 1 : 0), 0, moved);
  const next = [...elements];
  places.forEach((place, index) => {
    next[place] = held[index]!;
  });
  return next;
}

const EMPTY = { takes: [] };

/** Whether an item of an elements batch is one whose answer the step reads. */
function answerItem(item: { id: string; text?: string }): boolean {
  return item.text !== undefined && !item.id.startsWith(ELEMENT_MERGE_ID);
}

/**
 * The third step: who and what the telling is made of.
 *
 * The chapters are read once for the characters, places and things they hold;
 * each of them is then described and drawn, and the descriptions stay the
 * reader's to rewrite for as long as the telling is being worked on. Nothing is
 * asked for in bulk without saying how many pieces it is — a shelf of drawings
 * is minutes of a provider's time.
 *
 * Every picture is an ask of its own: a card whose painter is working says so
 * and is not asked for twice, while the cards beside it go on being drawable.
 * The one thing that waits on the whole story is a reading, which writes the
 * cast every card stands in.
 *
 * A telling too long to read in one ask is read a part at a time, and what a
 * part finds is added to what the parts before it found.
 */
export function ElementsStep({ story }: { story: StoryDocument }) {
  const { t } = useTranslation();
  const jobs = useStoryJobs(story.id);
  const running = useRunningJob(story.id);
  const failure = useStoryJobStore((state) => state.error);
  const run = useStoryWavesAsk();
  const [kind, setKind] = useState<ElementKindTab>("all");
  // The words a reader narrows the cast by, within whichever kind is shown.
  const [query, setQuery] = useState("");
  const [asking, setAsking] = useState(false);
  const [adding, setAdding] = useState(false);
  // Whether the cast is being packed out or unpacked in, which the two links
  // say while their own work is running.
  const [packaging, setPackaging] = useState<"export" | "import" | null>(null);
  const packageInput = useRef<HTMLInputElement>(null);
  // The cards a bulk action is about, chosen one checkbox at a time.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // The card a jump from another step asked to be brought into view.
  const [focused, setFocused] = useState<string | null>(null);
  // The card a jump asked to open at its voice form, which is where a voice or
  // a recording that a batch fell short of is written.
  const [voiceOpen, setVoiceOpen] = useState<string | null>(null);
  const focusElementId = useStoryStore((state) => state.focusElementId);
  const focusVoiceId = useStoryStore((state) => state.focusVoiceId);
  const [bulkAction, setBulkAction] = useState<"" | "delete" | "model">("");
  // How many pictures one bulk press draws for each place, and whether the
  // press asks a text model to put each place's words in its model's contract
  // first. The words are rewritten once per place, however many pictures a
  // set holds.
  const [imageCount, setImageCount] = useState(1);
  const [rewritePrompts, setRewritePrompts] = useState(false);
  const {
    state: rewriting,
    prepare: preparePrompts,
    cancel: stopRewriting,
  } = usePromptRewrite();
  const [removingPicked, setRemovingPicked] = useState(false);
  // The bulk press whose list of pictures is being read before it is made.
  const [bulkPlan, setBulkPlan] = useState<"main" | "turnaround" | null>(null);
  // The page each kind was last standing on, so going back to a kind goes
  // back to what the reader was looking at rather than to its first page.
  const [pageOf, setPageOf] = useState(FIRST_PAGES);
  const [perPage, setPerPage] = useState<number>(ELEMENTS_PAGE);
  // The list as one ordered set rather than pages of cards: arranging a cast
  // is a different task than writing on a card, and no page turns under a drag.
  const [sorting, setSorting] = useState(false);
  const [waves, setWaves] = useState<StoryReadingPiece[][]>([]);
  const [totalWaves, setTotalWaves] = useState(0);
  // A batch is being handed over, whether for the first part or a later one.
  const sending = useStoryJobStore((state) => state.starting);
  const applying = useStoryJobStore((state) => state.applying);
  const starting = useRef(false);
  // The recognition this window is reading, the parts it has sent, and the
  // merge that follows them.
  const runId = useRef("");
  const partIds = useRef<string[]>([]);
  const finalPartId = useRef<string | null>(null);
  const mergeAsked = useRef(false);
  // The same as `finalPartId`, in state: whether the merge is still owed is a
  // fact the room must be able to show before a reader walks away from it.
  const [mergePending, setMergePending] = useState(false);
  const setElementsBusy = useStoryStore((state) => state.setElementsBusy);
  const models = useModelStore((state) => state.view);
  const imageOptions = modelOptionsFor(models, "image");

  const groups = KINDS.map((each) => ({
    kind: each,
    elements: story.elements.filter((element) => element.kind === each),
  }));
  const search = query.trim().toLowerCase();
  const matches = (element: StoryElement) =>
    search === "" ||
    element.name.toLowerCase().includes(search) ||
    element.description.toLowerCase().includes(search);
  const shown = (
    kind === "all"
      ? story.elements
      : story.elements.filter((element) => element.kind === kind)
  ).filter(matches);
  // A telling may hold two hundred of these, and every card is a form: one
  // page's worth is built at a time, and the kind's remembered page is read
  // against the list as it stands — an element taken out of the list takes a
  // page with it rather than leaving the reader past the end.
  const pageCount = Math.max(1, Math.ceil(shown.length / perPage));
  const page = Math.min(pageOf[kind], pageCount);
  const first = (page - 1) * perPage;
  const visible = shown.slice(first, first + perPage);

  // A picture looked at from the board, or a card opened from a reference row,
  // lands on its own card rather than on the first page of the cast: the kind
  // is widened to the whole cast, the page that holds it is turned to, and the
  // card is marked so that the reader sees where they were put. The same walk
  // is what a row of a bulk press's list does when it is picked.
  const showCard = useCallback(
    (elementId: string): boolean => {
      const index = story.elements.findIndex(
        (element) => element.id === elementId,
      );
      if (index === -1) return false;
      setKind("all");
      setQuery("");
      setSorting(false);
      setPicked(new Set());
      setBulkAction("");
      setPageOf((held) => ({
        ...held,
        all: Math.floor(index / perPage) + 1,
      }));
      setFocused(elementId);
      return true;
    },
    [story.elements, perPage],
  );

  useEffect(() => {
    if (focusElementId === null) return;
    // Read before the place is cleared: clearing it takes the voice form's
    // request with it.
    const wantedVoice = focusVoiceId === focusElementId;
    useStoryStore.getState().focusElement(null);
    if (!showCard(focusElementId)) return;
    if (wantedVoice) setVoiceOpen(focusElementId);
  }, [focusElementId, focusVoiceId, showCard]);

  // The card is drawn on the page the effect above turned to, so the scroll
  // waits for that paint: what a jump promises is the card in the middle of
  // the window rather than the page it stands on.
  useEffect(() => {
    if (focused === null) return;
    const frame = requestAnimationFrame(() => {
      const card = document.querySelector(`[data-element-id="${focused}"]`);
      if (typeof card?.scrollIntoView === "function") {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
    const timer = setTimeout(() => setFocused(null), 2600);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [focused]);

  // The voice form stays open — it is where the reader was sent — while the
  // request itself is let go, so the same card can be sent to again later.
  useEffect(() => {
    if (voiceOpen === null) return;
    const timer = setTimeout(() => setVoiceOpen(null), 2600);
    return () => clearTimeout(timer);
  }, [voiceOpen]);

  /** Turns to a page of the kind being looked at, kept for that kind. */
  const goToPage = (wanted: number) => {
    const next = Math.min(Math.max(1, Math.round(wanted)), pageCount);
    setPageOf((held) => ({ ...held, [kind]: next }));
  };

  /** Another kind of thing is another list, standing where it stood before. */
  const chooseKind = (next: ElementKindTab) => {
    setKind(next);
    setPicked(new Set());
    setBulkAction("");
  };

  /**
   * Another page size, keeping the card at the top of the page in view: the
   * reader is looking at this part of the cast, not at a page number.
   */
  const choosePerPage = (next: number) => {
    setPerPage(next);
    const pages = Math.max(1, Math.ceil(shown.length / next));
    setPageOf((held) => ({
      ...held,
      [kind]: Math.min(Math.floor(first / next) + 1, pages),
    }));
  };

  /** Enters the ordered list, letting go of any cards a bulk action had. */
  const toggleSorting = () => {
    setSorting(!sorting);
    // Arranging is done over the whole kind rather than over a search's few.
    setQuery("");
    setPicked(new Set());
    setBulkAction("");
  };

  /** Puts one element before or after another, as one step of the history. */
  const reorder = (id: string, targetId: string, after: boolean) => {
    const live = liveStory(story.id) ?? story;
    const elements = moveElement(live.elements, kind, id, targetId, after);
    if (elements === live.elements) return;
    execute(i18n.t("story:history.reorderElements"), [
      { type: "setStoryElements", storyId: story.id, elements },
    ]);
  };
  // The places the story's batches are working on just now, read once per
  // poll: every card and every bulk count asks whether its own place is in
  // here, rather than walking every batch's pieces for each of them.
  const busyTargets = useMemo(() => busyPlaces(jobs), [jobs]);
  /** Checks a card for a bulk action, whatever page either of them is on. */
  const select = useCallback((elementId: string, selected: boolean) => {
    setPicked((held) => {
      const next = new Set(held);
      if (selected) next.add(elementId);
      else next.delete(elementId);
      return next;
    });
  }, []);
  /** Whether one form of a card's picture is being made just now. */
  const drawing = (
    element: StoryElement,
    view: "main" | "turnaround",
    variant?: StoryElementVariant,
  ): boolean =>
    busyTargets.has(
      targetKey({
        kind: "element",
        elementId: element.id,
        view,
        ...(variant === undefined ? {} : { variantId: variant.id }),
      }),
    );
  /** Every form of the cards on this page, its default form first. */
  const forms = shown.flatMap((element) =>
    elementForms(element).map((form) => ({ element, form })),
  );
  const mainSlot = (element: StoryElement, form?: StoryElementVariant) =>
    form === undefined ? element.main : form.main;
  const turnaroundSlot = (element: StoryElement, form?: StoryElementVariant) =>
    form === undefined ? element.turnaround : form.turnaround;
  const undrawn = forms.filter(
    ({ element, form }) => currentTake(mainSlot(element, form)) === undefined,
  );
  const viewsMissing = forms.filter(
    ({ element, form }) =>
      element.kind === "character" &&
      currentTake(mainSlot(element, form)) !== undefined &&
      currentTake(turnaroundSlot(element, form) ?? EMPTY) === undefined,
  );
  // What a bulk button hands over: the places of the kind being looked at
  // still missing that picture and not already being drawn, since asking for
  // a place twice pays for it twice. The button counts the same set, so its
  // number is the work of the press and follows the group chosen above it.
  const drawable = undrawn.filter(
    ({ element, form }) => !drawing(element, "main", form),
  );
  const allPicked =
    shown.length > 0 && shown.every((element) => picked.has(element.id));
  const viewable = viewsMissing.filter(
    ({ element, form }) => !drawing(element, "turnaround", form),
  );
  // The pictures the bulk press being read is about, one row each. A row shows
  // the drawing the element already has, or the stand-in of its kind, so the
  // reader can tell the cards apart before paying for any of them.
  const bulkPlaces =
    bulkPlan === "main" ? drawable : bulkPlan === "turnaround" ? viewable : [];
  const bulkItems = bulkPlaces.map(({ element, form }) => {
    const take =
      currentTake(mainSlot(element, form)) ?? currentTake(element.main);
    return {
      elementId: element.id,
      name: element.name,
      kind: element.kind,
      ...(form === undefined ? {} : { form: form.name }),
      thumbnail:
        take === undefined
          ? elementPlaceholderUrl(element.kind)
          : assetThumbUrl(take.assetIds[0], 96),
    };
  });
  const spoken = story.elements.some(elementDescribed);
  // The reading itself, rather than one of the drawings that follow it: a
  // chapter's worth of words takes a while, and the button that asked for it
  // is where a reader looks to see that it is still going.
  const reading = kindRunning(jobs, "elements");
  // The merge is part of the reading, but it is saying something else: the
  // names the parts repeated are being put together rather than read again.
  const merging = jobs.some(
    (job) =>
      job.kind === "elements" &&
      (job.status === "queued" || job.status === "running") &&
      job.items.some((item) => item.id.startsWith(ELEMENT_MERGE_ID)),
  );
  // What the newest reading had to say about what it could not read. Shown
  // rather than only logged, because a group of an answer that was not read is
  // a loss the document shows as simply not being there.
  const answerJob = jobs.find(
    (job) => job.kind === "elements" && job.items.some(answerItem),
  );
  // Read once per answer rather than once per render: the batch's record keeps
  // its identity between polls, while a page turned, a card checked or a dialog
  // opened renders the step without any new answer to read.
  const warnings = useMemo(
    () =>
      (answerJob?.items ?? [])
        .filter(answerItem)
        .flatMap((item) =>
          readElementsAnswer(item.text ?? "").warnings.map(
            (warning) => `${item.id}: ${warning}`,
          ),
        ),
    [answerJob],
  );

  // Leaving the step would drop what only the step can send: the waves it has
  // not handed over yet, and the merge owed after the last of them. Said to the
  // room so that a reader walking away is asked first.
  const busy = reading || waves.length > 0 || mergePending;
  useEffect(() => {
    setElementsBusy(busy);
  }, [busy, setElementsBusy]);
  useEffect(
    () => () => {
      setElementsBusy(false);
    },
    [setElementsBusy],
  );

  // The parts of a long telling are read one after another, the next one
  // beginning when the one before it is over rather than when the reader
  // presses again — and not while a part is still being handed over, since two
  // readings out for one story are both written into the same cast and the last
  // one home is the only one left standing. A drawing batch is not a reading:
  // it is its own work on its own cards, and it does not hold the rest back.
  useEffect(() => {
    if (starting.current || sending || reading || waves.length === 0) return;
    const next = waves[0];
    if (next === undefined) return;
    const part = totalWaves - waves.length + 1;
    starting.current = true;
    void useStoryJobStore
      .getState()
      .start(
        story.id,
        "elements",
        planElements(story, {
          pieces: next,
          part,
          total: totalWaves,
        }),
        undefined,
        runId.current,
      )
      .then((record) => {
        if (record !== null) {
          partIds.current.push(record.id);
          // The last part is the one whose reading is followed by the merge:
          // every name the parts before it also returned to is waiting there.
          if (waves.length === 1) {
            finalPartId.current = record.id;
            setMergePending(true);
          }
        }
        setWaves((held) => (record === null ? [] : held.slice(1)));
      })
      .finally(() => {
        starting.current = false;
      });
  }, [reading, waves, totalWaves, story, sending]);

  // Every part is home. The names more than one part returned to were held
  // rather than written over, so their descriptions are asked to be put
  // together once — after the last part is written and saved, since the merge
  // is written onto the cast that part made.
  useEffect(() => {
    if (starting.current || sending || reading || applying.length > 0) return;
    if (waves.length > 0 || mergeAsked.current) return;
    const id = finalPartId.current;
    if (id === null) return;
    const record = jobs.find((job) => job.id === id);
    if (record === undefined || record.readAt === undefined) return;
    const last = record.items.find((item) => /^elements:\d+$/.test(item.id));
    if (
      last === undefined ||
      last.status !== "succeeded" ||
      (last.text ?? "").trim() === ""
    ) {
      // The part that was to close the reading did not come back: there is no
      // whole telling to merge, and the step's badge holds the asking again.
      finalPartId.current = null;
      setMergePending(false);
      return;
    }
    const reads = partIds.current.flatMap((jobId) => {
      const job = jobs.find((held) => held.id === jobId);
      return job === undefined ? [] : [job];
    });
    const repeats = collectElementRepeats(reads);
    mergeAsked.current = true;
    finalPartId.current = null;
    setMergePending(false);
    if (repeats.length === 0) return;
    const merges = planElementMergeWaves(story, repeats);
    if (merges.length === 0) return;
    void useStoryJobStore.getState().startWaves(story.id, "elements", merges);
  }, [applying, jobs, reading, sending, story, waves]);

  /** What a failed packing or unpacking is called, and what went wrong. */
  const packageTrouble = (
    problem: unknown,
    action: "export" | "import",
  ): { message: string; detail?: string } => {
    if (problem instanceof ElementPackageError) {
      switch (problem.code) {
        case "LIMIT":
          return {
            message: t("story:elements.importLimit", {
              max: MAX_ELEMENTS_PER_STORY,
            }),
            detail: t("story:elements.importLimitDetail", {
              adding: problem.meta?.adding ?? 0,
              capacity: problem.meta?.capacity ?? 0,
            }),
          };
        case "VERSION":
          return {
            message: t("story:elements.importNewer"),
            detail: t("story:elements.importVersion", {
              version: problem.meta?.version ?? 0,
            }),
          };
        case "EMPTY":
          return { message: t("story:elements.importEmpty") };
        case "INVALID":
          return { message: t("story:elements.importUnknown") };
        case "ASSETS_MISSING":
          return {
            message: t(
              action === "export"
                ? "story:elements.exportMissing"
                : "story:elements.importMissing",
              { count: problem.meta?.count ?? 1 },
            ),
            detail: problem.detail,
          };
        case "SAVE_BLOCKED":
          return {
            message: t("story:elements.importSaveBlocked"),
            detail: problem.detail,
          };
        case "UPLOAD":
          return {
            message: t("story:elements.importFailed"),
            detail: problem.detail,
          };
        case "WRITE":
          // The command itself has already said why it was refused.
          return { message: t("story:elements.importFailed") };
      }
    }
    const trouble = errorText(problem);
    return {
      message: t(
        action === "export"
          ? "story:elements.exportFailed"
          : "story:elements.importFailed",
      ),
      detail: trouble.detail ?? trouble.message,
    };
  };

  /** The whole cast, packed out to a file the reader names. */
  const exportCast = async (): Promise<void> => {
    const destination = await askSavePath({
      title: t("story:elements.exportTitle"),
      defaultName: `${fileSafeName(story.name)}-elements.zip`,
      extensions: ["zip"],
    });
    if (destination === null) return;
    setPackaging("export");
    try {
      const report = await exportElementPackage(story, destination);
      useAppStore.getState().pushToast(
        "success",
        t("story:elements.exportDone", {
          count: report.elements,
          files: report.assets,
        }),
        undefined,
        destination,
      );
    } catch (problem) {
      const said = packageTrouble(problem, "export");
      useAppStore
        .getState()
        .pushToast("error", said.message, undefined, said.detail);
    } finally {
      setPackaging(null);
    }
  };

  /** A package unpacked into this telling: files first, then the cards. */
  const importCast = async (file: File): Promise<void> => {
    setPackaging("import");
    try {
      const report = await importElementPackage(story, file);
      const notes: string[] = [];
      if (report.skipped.length > 0) {
        notes.push(
          t("story:elements.importSkippedDetail", {
            names: report.skipped.join("、"),
          }),
        );
      }
      if (report.missingAssets.length > 0) {
        notes.push(
          t("story:elements.importMissingDetail", {
            names: report.missingAssets.join("、"),
          }),
        );
      }
      useAppStore
        .getState()
        .pushToast(
          "success",
          report.imported === 0
            ? t("story:elements.importNone")
            : t("story:elements.importDone", { count: report.imported }),
          undefined,
          notes.length === 0 ? undefined : notes.join("\n"),
        );
    } catch (problem) {
      const said = packageTrouble(problem, "import");
      useAppStore
        .getState()
        .pushToast("error", said.message, undefined, said.detail);
    } finally {
      setPackaging(null);
    }
  };

  /** Reads the telling, whole or a part at a time. */
  const begin = async () => {
    // A reading already out is the one that will be merged: a second ask beside
    // it would write into the same cast and be merged against half a telling.
    if (reading) return;
    setAsking(false);
    runId.current = newId();
    partIds.current = [];
    finalPartId.current = null;
    mergeAsked.current = false;
    setMergePending(false);
    const cut = chapterReadingWaves(
      story.chapters,
      storySplitChars(),
      chapterText,
    );
    setTotalWaves(Math.max(1, cut.length));
    setWaves(cut.slice(1));
    const first = cut[0] ?? [];
    const record = await useStoryJobStore
      .getState()
      .start(
        story.id,
        "elements",
        planElements(
          story,
          cut.length <= 1
            ? { pieces: first }
            : { pieces: first, part: 1, total: cut.length },
        ),
        undefined,
        runId.current,
      );
    // A first part that never went out leaves nothing for the rest to be read
    // beside, so the parts that were still to come are dropped with it.
    if (record === null) {
      setWaves([]);
      return;
    }
    // One ask is the whole telling: there are no parts for a merge to put
    // together, and the one answer is read exactly as it always was.
    if (cut.length > 1) partIds.current.push(record.id);
  };

  /**
   * One bulk press's drawings, their places rewritten first where the reader
   * asked for it. A place whose words could not be rewritten is not drawn;
   * the press says why in the toast that carries the failure.
   */
  const drawPlaces = async (
    targets: Array<{
      elementId: string;
      view: "main" | "turnaround";
      variantId?: string;
      count?: number;
    }>,
  ) => {
    const waves = planElementArtWaves(story, targets);
    const prepared = rewritePrompts
      ? await preparePrompts(story, "elementArt", waves)
      : waves;
    if (prepared.length === 0) return;
    await run(story.id, "elementArt", prepared);
  };

  return (
    <div className="story-step-scroll" data-testid="story-step-elements-body">
      <div className="story-step-wide">
        <div className="story-step-bar">
          <p className="story-step-lead">{t("story:elements.lead")}</p>
          <StoryImportButton story={story} target="canvas" />
        </div>
        <div className="story-config-bar">
          <StoryModelPicks places={["text", "image"]} withParallel />
        </div>

        <div className="story-voice-narrator">
          <span className="story-hint" data-testid="story-voice-narrator-tip">
            {t("story:elements.narratorTip")}
          </span>
          <VoiceFields
            fallbackVoice={resolveVoice(story, undefined)}
            onWrite={(narrator) =>
              execute(i18n.t("story:history.elements"), [
                { type: "updateStoryNarrator", storyId: story.id, narrator },
              ])
            }
            story={story}
            testId="story-voice-narrator"
            voice={story.narrator}
          />
        </div>
        <VoiceSummary story={story} />

        {warnings.length > 0 && (
          <div
            className="story-warnings"
            data-testid="story-elements-warnings"
            role="status"
          >
            <ul>
              {warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="story-step-bar story-elements-filterbar">
          <div
            aria-label={t("story:elements.group")}
            className="story-chips"
            role="tablist"
          >
            <button
              aria-selected={kind === "all"}
              className={`story-choice${kind === "all" ? " is-on" : ""}`}
              data-testid="story-elements-group-all"
              onClick={() => chooseKind("all")}
              role="tab"
              type="button"
            >
              {t("story:elements.all", {
                count: elementCount(story.elements),
              })}
            </button>
            {groups.map((group) => (
              <button
                aria-selected={kind === group.kind}
                className={`story-choice${kind === group.kind ? " is-on" : ""}`}
                data-testid={`story-elements-group-${group.kind}`}
                key={group.kind}
                onClick={() => chooseKind(group.kind)}
                role="tab"
                type="button"
              >
                {t(`story:elements.group_${group.kind}`, {
                  count: elementCount(group.elements),
                })}
              </button>
            ))}
          </div>
          {story.elements.length > 0 && !sorting && (
            <input
              aria-label={t("story:elements.search")}
              className="story-search"
              data-testid="story-elements-search"
              onChange={(event) => {
                setQuery(event.target.value);
                // A search is a new list: it is read from its top rather than
                // from the page the kind happened to be on.
                setPageOf((held) => ({ ...held, [kind]: 1 }));
              }}
              placeholder={t("story:elements.searchPlaceholder")}
              type="search"
              value={query}
            />
          )}
        </div>
        <div className="story-step-bar story-elements-actions">
          <div className="story-step-actions">
            {!sorting && shown.length > 0 && (
              <button
                className="link"
                data-testid="story-elements-select-all"
                onClick={() =>
                  setPicked(
                    allPicked
                      ? new Set()
                      : new Set(shown.map((element) => element.id)),
                  )
                }
                type="button"
              >
                {allPicked
                  ? t("story:elements.bulkClear")
                  : t("story:elements.selectAll", { count: shown.length })}
              </button>
            )}
            {(sorting || shown.length > 1) && (
              <button
                className="link"
                data-testid="story-elements-reorder"
                onClick={toggleSorting}
                type="button"
              >
                {sorting
                  ? t("story:elements.reorderDone")
                  : t("story:elements.reorder")}
              </button>
            )}
            {drawable.length > 0 && (
              <DrawCountButton
                count={imageCount}
                disabled={rewriting !== null}
                label={t("story:elements.drawAll", { count: drawable.length })}
                onCount={setImageCount}
                onRewrite={setRewritePrompts}
                onRun={() => setBulkPlan("main")}
                rewrite={rewritePrompts}
                testId="story-elements-draw-all"
              />
            )}
            {viewable.length > 0 && (
              <DrawCountButton
                count={imageCount}
                disabled={rewriting !== null}
                label={t("story:elements.viewsAll", { count: viewable.length })}
                onCount={setImageCount}
                onRewrite={setRewritePrompts}
                onRun={() => setBulkPlan("turnaround")}
                rewrite={rewritePrompts}
                testId="story-elements-views-all"
              />
            )}
            {rewriting !== null && (
              <span
                className="story-hint"
                data-testid="story-elements-rewriting"
              >
                <span className="story-spin" />
                {t("story:panels.rewriteProgress", { ...rewriting })}
                <button
                  className="link"
                  data-testid="story-elements-rewriting-stop"
                  onClick={stopRewriting}
                  type="button"
                >
                  {t("story:panels.rewriteStop")}
                </button>
              </span>
            )}
            <button
              className="link"
              data-testid="story-elements-add"
              disabled={elementCount(story.elements) >= MAX_ELEMENTS_PER_STORY}
              onClick={() => setAdding(true)}
              type="button"
            >
              {t("story:elements.add")}
            </button>
            <button
              className="link"
              data-testid="story-elements-export"
              disabled={packaging !== null || story.elements.length === 0}
              onClick={() => void exportCast()}
              title={
                story.elements.length === 0
                  ? t("story:elements.exportEmpty")
                  : undefined
              }
              type="button"
            >
              {packaging === "export"
                ? t("story:elements.exporting")
                : t("story:elements.export")}
            </button>
            <button
              className="link"
              data-testid="story-elements-import"
              disabled={packaging !== null}
              onClick={() => packageInput.current?.click()}
              type="button"
            >
              {packaging === "import"
                ? t("story:elements.importing")
                : t("story:elements.import")}
            </button>
            <input
              accept=".zip,application/zip"
              data-testid="story-elements-import-file"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file !== undefined) void importCast(file);
              }}
              ref={packageInput}
              type="file"
            />
            <button
              className="link"
              data-testid="story-elements-recognise"
              disabled={reading}
              onClick={() =>
                story.elements.length === 0 || !spoken
                  ? void begin()
                  : setAsking(true)
              }
              type="button"
            >
              {reading && <span className="story-spin" />}
              {merging
                ? t("story:elements.merging")
                : reading
                  ? t("story:elements.reading")
                  : story.elements.length === 0
                    ? t("story:elements.recognise")
                    : t("story:elements.recogniseAgain")}
            </button>
            <StepConfirm step="elements" story={story} />
          </div>
        </div>

        {picked.size > 0 && (
          <div className="story-bulk" data-testid="story-bulk">
            <span className="story-hint">
              {t("story:elements.picked", { count: picked.size })}
            </span>
            <select
              data-testid="story-bulk-action"
              onChange={(event) => {
                const action = event.target.value as "" | "delete" | "model";
                setBulkAction(action);
                if (action === "delete") setRemovingPicked(true);
              }}
              value={bulkAction}
            >
              <option value="">{t("story:elements.bulkAction")}</option>
              <option value="delete">{t("story:elements.bulkDelete")}</option>
              <option value="model">{t("story:elements.bulkModel")}</option>
            </select>
            {bulkAction === "model" && (
              <select
                data-testid="story-bulk-model"
                onChange={(event) => {
                  if (event.target.value === "") return;
                  setElementsModel(
                    story,
                    picked,
                    event.target.value === BULK_DEFAULT_MODEL
                      ? null
                      : event.target.value,
                  );
                  setPicked(new Set());
                  setBulkAction("");
                }}
                value=""
              >
                <option value="">{t("story:elements.bulkModelPick")}</option>
                <option value={BULK_DEFAULT_MODEL}>
                  {t("story:elements.imageModelNone")}
                </option>
                {imageOptions.map((option) => (
                  <option key={option.reference} value={option.reference}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
            <button
              className="link"
              data-testid="story-bulk-clear"
              onClick={() => {
                setPicked(new Set());
                setBulkAction("");
              }}
              type="button"
            >
              {t("story:elements.bulkClear")}
            </button>
          </div>
        )}

        <div className="story-step-actions">
          <span className="story-hint" data-testid="story-elements-counts">
            {t("story:elements.counts", {
              characters: elementCount(groups[0]?.elements ?? []),
              scenes: elementCount(groups[1]?.elements ?? []),
              props: elementCount(groups[2]?.elements ?? []),
            })}
          </span>
          {totalWaves > 1 && (running !== null || waves.length > 0) && (
            <span className="story-hint" data-testid="story-elements-wave">
              {t("story:outline.wave", {
                at: Math.max(1, totalWaves - waves.length),
                of: totalWaves,
              })}
            </span>
          )}
          {running !== null && (
            <span className="story-hint" data-testid="story-elements-running">
              {t("story:jobs.busy", jobProgress(running))}
              {" · "}
              {modelNameOf(models, running.model)}
            </span>
          )}
        </div>

        {failure !== null && (
          <p className="story-error" data-testid="story-elements-error">
            {failure}
          </p>
        )}

        {story.elements.length === 0 ? (
          <div
            className="clip-empty clip-empty-first"
            data-testid="story-elements-empty"
          >
            <p>{t("story:elements.empty")}</p>
            <div className="story-step-actions">
              <button
                className="primary"
                data-testid="story-elements-empty-recognise"
                disabled={reading}
                onClick={() => void begin()}
                type="button"
              >
                {reading && <span className="story-spin" />}
                {merging
                  ? t("story:elements.merging")
                  : reading
                    ? t("story:elements.reading")
                    : t("story:elements.recognise")}
              </button>
            </div>
          </div>
        ) : sorting ? (
          <>
            <p className="story-hint" data-testid="story-elements-reorder-hint">
              {t("story:elements.reorderHint")}
            </p>
            <OrderList elements={shown} onMove={reorder} />
          </>
        ) : shown.length === 0 ? (
          <p className="story-hint" data-testid="story-elements-search-empty">
            {t("story:elements.searchEmpty", { query: query.trim() })}
          </p>
        ) : (
          <>
            <ul className="story-elements">
              {visible.map((element) => (
                <ElementCard
                  busyTargets={busyTargets}
                  element={element}
                  focused={focused === element.id}
                  key={element.id}
                  onSelect={select}
                  selected={picked.has(element.id)}
                  story={story}
                  voiceOpen={voiceOpen === element.id}
                />
              ))}
            </ul>
            {(pageCount > 1 || shown.length > ELEMENTS_PAGE) && (
              <div className="story-paging" data-testid="story-elements-paging">
                <span data-testid="story-elements-shown">
                  {t("story:elements.shown", {
                    from: first + 1,
                    to: Math.min(first + perPage, shown.length),
                    total: shown.length,
                  })}
                </span>
                <div className="story-pages">
                  <button
                    aria-label={t("story:elements.prevPage")}
                    className="story-page-step"
                    data-testid="story-elements-prev"
                    disabled={page <= 1}
                    onClick={() => goToPage(page - 1)}
                    type="button"
                  >
                    ‹
                  </button>
                  {pageCount > 1 && (
                    <span className="story-page-numbers">
                      {pageStrip(page, pageCount).map((each, at) =>
                        each === null ? (
                          <span
                            aria-hidden="true"
                            className="story-page-gap"
                            key={`gap-${at}`}
                          >
                            …
                          </span>
                        ) : (
                          <button
                            aria-current={each === page ? "page" : undefined}
                            aria-label={t("story:elements.goToPage", {
                              page: each,
                            })}
                            className={`story-page-step story-page-number${each === page ? " is-on" : ""}`}
                            data-testid={`story-elements-page-${each}`}
                            key={each}
                            onClick={() => goToPage(each)}
                            type="button"
                          >
                            {each}
                          </button>
                        ),
                      )}
                    </span>
                  )}
                  <PageJump onGo={goToPage} pageCount={pageCount} />
                  <button
                    aria-label={t("story:elements.nextPage")}
                    className="story-page-step"
                    data-testid="story-elements-next"
                    disabled={page >= pageCount}
                    onClick={() => goToPage(page + 1)}
                    type="button"
                  >
                    ›
                  </button>
                </div>
                <label className="story-page-size">
                  {t("story:elements.perPage")}
                  <select
                    data-testid="story-elements-per-page"
                    onChange={(event) =>
                      choosePerPage(Number(event.target.value))
                    }
                    value={perPage}
                  >
                    {ELEMENTS_PAGE_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </>
        )}
      </div>

      {bulkPlan !== null && (
        <BulkDrawDialog
          confirm={t("story:elements.bulkDrawConfirm")}
          items={bulkItems}
          lead={t(
            bulkPlan === "main"
              ? "story:elements.bulkDrawLead"
              : "story:elements.bulkViewsLead",
            { count: bulkItems.length },
          )}
          onCancel={() => setBulkPlan(null)}
          onConfirm={() => {
            const view = bulkPlan;
            const places = view === "main" ? drawable : viewable;
            setBulkPlan(null);
            void drawPlaces(
              places.map(({ element, form }) => ({
                elementId: element.id,
                view,
                count: imageCount,
                ...(form === undefined ? {} : { variantId: form.id }),
              })),
            );
          }}
          onPick={(elementId) => {
            setBulkPlan(null);
            showCard(elementId);
          }}
          testId={bulkPlan === "main" ? "story-bulk-draw" : "story-bulk-views"}
          title={t(
            bulkPlan === "main"
              ? "story:elements.bulkDrawTitle"
              : "story:elements.bulkViewsTitle",
          )}
        />
      )}
      {asking && (
        <ConfirmDialog
          body={t("story:elements.recogniseBody", {
            count: story.elements.length,
          })}
          confirm={t("story:elements.recogniseConfirm")}
          note={t("story:elements.recogniseNote")}
          onCancel={() => setAsking(false)}
          onConfirm={() => void begin()}
          testId="recognise-elements"
          title={t("story:elements.recogniseTitle")}
        />
      )}
      {removingPicked && (
        <ConfirmDialog
          body={t("story:elements.bulkDeleteBody", { count: picked.size })}
          confirm={t("story:elements.removeConfirm")}
          note={t("story:elements.removeNote")}
          onCancel={() => {
            setRemovingPicked(false);
            setBulkAction("");
          }}
          onConfirm={() => {
            setRemovingPicked(false);
            removeElements(story, picked);
            setPicked(new Set());
            setBulkAction("");
          }}
          testId="remove-elements"
          title={t("story:elements.bulkDeleteTitle", { count: picked.size })}
        />
      )}
      {adding && (
        <ElementDraftDialog
          onAdd={(draft) => {
            setAdding(false);
            addElementToStory(story, draft);
          }}
          onCancel={() => setAdding(false)}
        />
      )}
    </div>
  );
}

/**
 * The pages the strip beside the arrows offers.
 *
 * A short cast shows every page. A long one shows the two ends and the page
 * being read with its neighbours, and a gap stands for the rest, so the strip
 * stays one row however many pages a kind's cast fills. The typed jump is what
 * reaches a page far from the one in view.
 */
function pageStrip(page: number, pageCount: number): Array<number | null> {
  const held =
    pageCount <= 7
      ? Array.from({ length: pageCount }, (_, at) => at + 1)
      : [...new Set([1, pageCount, page - 1, page, page + 1])]
          .filter((each) => each >= 1 && each <= pageCount)
          .sort((a, b) => a - b);
  const strip: Array<number | null> = [];
  held.forEach((each, at) => {
    const before = held[at - 1];
    if (before !== undefined && each - before > 1) strip.push(null);
    strip.push(each);
  });
  return strip;
}

/**
 * A page named outright rather than turned to.
 *
 * The strip beside it reaches the pages around the one being read; this is the
 * way to any of the rest without stepping through them. It stands empty — the
 * strip already says which page is being read — and is cleared once its page
 * is turned to, so the next jump starts from nothing.
 */
function PageJump({
  pageCount,
  onGo,
}: {
  pageCount: number;
  onGo: (page: number) => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");

  const go = () => {
    const typed = Number.parseInt(text, 10);
    setText("");
    if (!Number.isFinite(typed)) return;
    onGo(Math.min(Math.max(1, typed), pageCount));
  };

  return (
    <label className="story-page-jump">
      {t("story:elements.pageJump")}
      <input
        aria-label={t("story:elements.pageJump")}
        data-testid="story-elements-page"
        inputMode="numeric"
        max={pageCount}
        min={1}
        onBlur={go}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          go();
        }}
        type="number"
        value={text}
      />
    </label>
  );
}

/**
 * The cast as one ordered list, for the reader arranging it.
 *
 * A card is a form and a form is not a thing to drag: here every element is a
 * short row — its picture, its kind and its name — and the whole kind is
 * listed at once. Nothing turns a page under a drag, so a row can be taken
 * from one end of a long cast to the other in one movement.
 */
function OrderList({
  elements,
  onMove,
}: {
  elements: StoryElement[];
  onMove: (id: string, targetId: string, after: boolean) => void;
}) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);

  /** Whether the pointer is past the middle of the row it is over. */
  const dropsAfter = (event: DragEvent<HTMLElement>): boolean => {
    const box = event.currentTarget.getBoundingClientRect();
    return event.clientY > box.top + box.height / 2;
  };
  const finish = () => {
    setDragging(null);
    setOver(null);
  };

  if (elements.length === 0) {
    return (
      <p className="story-hint" data-testid="story-elements-order-empty">
        {t("story:elements.emptyGroup")}
      </p>
    );
  }

  return (
    <ol
      aria-label={t("story:elements.orderList")}
      className="story-sort-list"
      data-testid="story-elements-order"
    >
      {elements.map((element, at) => {
        const take = currentTake(element.main);
        const up = elements[at - 1];
        const down = elements[at + 1];
        const side =
          over?.id === element.id ? (over.after ? "after" : "before") : "";
        return (
          <li
            className={`story-sort-row${dragging === element.id ? " is-dragging" : ""}${side === "" ? "" : ` is-over-${side}`}`}
            data-testid={`story-sort-${element.kind}-${element.name}`}
            key={element.id}
            onDragEnd={finish}
            onDragOver={(event) => {
              if (dragging === null || dragging === element.id) return;
              event.preventDefault();
              setOver({ id: element.id, after: dropsAfter(event) });
            }}
            onDragStart={(event) => {
              setDragging(element.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", element.id);
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (dragging !== null && dragging !== element.id) {
                onMove(dragging, element.id, dropsAfter(event));
              }
              finish();
            }}
          >
            <span
              aria-hidden="true"
              className="story-sort-handle"
              data-testid={`story-sort-handle-${element.name}`}
              draggable
              title={t("story:elements.reorderHandle")}
            >
              ⠿
            </span>
            <span className="story-sort-index">{at + 1}</span>
            <span className="story-sort-thumb">
              {take === undefined ? (
                <img
                  alt=""
                  className="story-placeholder"
                  decoding="async"
                  loading="lazy"
                  src={elementPlaceholderUrl(element.kind)}
                />
              ) : (
                <img
                  alt=""
                  decoding="async"
                  loading="lazy"
                  src={assetThumbUrl(take.assetIds[0], 96)}
                />
              )}
            </span>
            <span className="story-sort-kind">
              {t(`story:element.${element.kind}`)}
            </span>
            <span className="story-sort-name">{element.name}</span>
            <span className="story-sort-buttons">
              <button
                aria-label={t("story:elements.moveUp", { name: element.name })}
                data-testid={`story-sort-up-${element.name}`}
                disabled={up === undefined}
                onClick={() => {
                  if (up !== undefined) onMove(element.id, up.id, false);
                }}
                type="button"
              >
                ↑
              </button>
              <button
                aria-label={t("story:elements.moveDown", {
                  name: element.name,
                })}
                data-testid={`story-sort-down-${element.name}`}
                disabled={down === undefined}
                onClick={() => {
                  if (down !== undefined) onMove(element.id, down.id, true);
                }}
                type="button"
              >
                ↓
              </button>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * How much of the cast has a voice, and the way to the next one that has not.
 *
 * A telling may hold a hundred characters, so the count is the one glance
 * that says whether any of them still needs a voice, and the press is the
 * walk to the first of them rather than a scroll through the cards.
 */
function VoiceSummary({ story }: { story: StoryDocument }) {
  const { t } = useTranslation();
  const characters = story.elements.filter(
    (element) => element.kind === "character",
  );
  const named = characters.filter((element) =>
    voiceNamed(element.voice),
  ).length;
  const first = characters.find((element) => !voiceNamed(element.voice));

  return (
    <p className="story-voice-summary">
      <button
        className="link"
        data-testid="story-voice-summary"
        disabled={first === undefined}
        onClick={() => {
          if (first === undefined) return;
          const escaped = first.name.replace(/["\\]/g, "\\$&");
          // The voice fields are folded away with the card's advanced row:
          // the walk opens the first one that still needs a voice rather than
          // landing on a closed card.
          const open = document.querySelector<HTMLButtonElement>(
            `[data-testid="story-element-advanced-${escaped}"]`,
          );
          if (open?.getAttribute("aria-expanded") === "false") open.click();
          const scroll = () =>
            document
              .querySelector(`[data-testid="story-voice-${escaped}"]`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          // A row that was just opened is drawn on the next turn.
          setTimeout(scroll, 0);
        }}
        type="button"
      >
        {t("story:elements.voiceNamed", {
          named,
          total: characters.length,
        })}
      </button>
    </p>
  );
}

/** The elements chosen by checkbox, taken out as one step of the history. */
function removeElements(story: StoryDocument, ids: Set<string>): void {
  const live = liveStory(story.id) ?? story;
  execute(i18n.t("story:history.removeElement"), [
    {
      type: "setStoryElements",
      storyId: story.id,
      elements: live.elements.filter((element) => !ids.has(element.id)),
    },
  ]);
}

/** The picture model of the chosen elements, set, or cleared to the room's. */
function setElementsModel(
  story: StoryDocument,
  ids: Set<string>,
  model: string | null,
): void {
  execute(
    i18n.t("story:history.elements"),
    [...ids].map((elementId) => ({
      type: "updateStoryElement" as const,
      storyId: story.id,
      elementId,
      patch: { imageModel: model },
    })),
  );
}
