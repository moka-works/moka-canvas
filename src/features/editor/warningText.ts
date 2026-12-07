import { i18n } from "../../shared/i18n";

/**
 * The words the planner and the projection put beside work they could not do.
 *
 * Those halves of the server answer in their own English — they also feed the
 * assistant and the command line, where a warning is read whole — so the canvas
 * translates the sentences it knows at the moment they are shown, and leaves
 * anything it does not recognise as it came. A warning is never dropped.
 */

type Params = Record<string, unknown>;

interface Rule {
  match: RegExp;
  key: string;
  params?: (match: RegExpExecArray) => Params;
}

const groups = (match: RegExpExecArray): Params => ({
  ...(match.groups ?? {}),
});

const counted = (match: RegExpExecArray): Params => ({
  ...(match.groups ?? {}),
  count: Number(match.groups?.count ?? 0),
});

const RULES: Rule[] = [
  {
    match: /^no elements are on file for this chapter$/,
    key: "editor:warningText.noElements",
  },
  {
    match:
      /^(?<name>.+) has no main picture yet; draw it before its turn-around$/,
    key: "editor:warningText.noMainForTurnaround",
    params: groups,
  },
  {
    match: /^(?<name>.+) has no main picture yet; draw it before this frame$/,
    key: "editor:warningText.noMainForFrame",
    params: groups,
  },
  {
    match: /^(?<act>.+) is a bridge whose previous act has no clip yet$/,
    key: "editor:warningText.bridgePrev",
    params: groups,
  },
  {
    match: /^(?<act>.+) is a bridge whose next act has no clip yet$/,
    key: "editor:warningText.bridgeNext",
    params: groups,
  },
  {
    match: /^(?<act>.+) has no shots to film$/,
    key: "editor:warningText.noShots",
    params: groups,
  },
  {
    match:
      /^(?<act>.+) cannot open on the act before it; its clip begins on its own frames$/,
    key: "editor:warningText.cannotOpen",
    params: groups,
  },
  {
    match:
      /^(?<title>.+) is (?<seconds>[\d.]+) s; (?<model>.+) reads a voice recording only in clips of (?<limit>[\d.]+) s or less, so the reference voices were left out$/,
    key: "editor:warningText.referenceAudioTooLong",
    params: groups,
  },
  {
    match:
      /^(?<title>.+) is filmed by (?<model>.+), whose converter takes no voice recordings; its speakers' recordings were left out$/,
    key: "editor:warningText.referenceAudioUnsupported",
    params: groups,
  },
  {
    match:
      /^(?<title>.+) is filmed by (?<model>.+), whose converter takes no voice recordings; its speaker's recording was left out$/,
    key: "editor:warningText.referenceAudioUnsupportedOne",
    params: groups,
  },
  {
    match: /^(?<title>.+) has no picture yet; draw it before filming it$/,
    key: "editor:warningText.keyframeNoPicture",
    params: groups,
  },
  {
    match:
      /^(?<chapter>.+) shot \u201c(?<shot>.+)\u201d has no picture yet; draw it before filming the act$/,
    key: "editor:warningText.actShotNoPicture",
    params: groups,
  },
  {
    match:
      /^line \u201c(?<text>.+)\u201d has no id yet; its take will be filed under a new one$/i,
    key: "editor:warningText.lineNoId",
    params: groups,
  },
  {
    match:
      /^shot \u201c(?<shot>.+)\u201d names \u201c(?<name>.+)\u201d, which is not in the cast$/i,
    key: "editor:warningText.castMissing",
    params: groups,
  },
  {
    match:
      /^the shot names (?<count>\d+) pictures; only the first (?<limit>\d+) travel$/,
    key: "editor:warningText.castLimit",
    params: counted,
  },
  {
    match:
      /^transition act "(?<act>.+)" was not projected; transition cards arrive with C15$/,
    key: "editor:warningText.transitionNotProjected",
    params: groups,
  },
  {
    match:
      /^(?<act>.+) has (?<count>\d+) current clip files; (?<planned>\d+) newly planned pieces beyond the current take were not projected$/,
    key: "editor:warningText.clipFilesExtra",
    params: counted,
  },
  {
    match: /^line "(?<text>.+)" has no stable id and was not projected$/i,
    key: "editor:warningText.lineNoStableId",
    params: groups,
  },
  {
    match: /^production card "(?<title>.+)" becomes draft: (?<reason>.+)$/,
    key: "editor:warningText.cardDraft",
    params: (match) => ({
      title: match.groups?.title ?? "",
      reason: warningText(match.groups?.reason ?? ""),
    }),
  },
  {
    match:
      /^act group for "(?<act>.+)" was not created: stable group id (?<id>.+) belongs to another card$/,
    key: "editor:warningText.groupIdTaken",
    params: groups,
  },
  {
    match:
      /^production card (?<node>.+) was left in group (?<group>.+) instead of act group (?<id>.+)$/,
    key: "editor:warningText.cardWrongGroup",
    params: groups,
  },
  {
    match: /^(?<title>.+): (?<message>.+); current asset was left empty$/,
    key: "editor:warningText.assetLeftEmpty",
    params: groups,
  },
  {
    match:
      /^(?<title>.+) has unsupported input role (?<role>.+) for (?<kind>.+); no edge was created$/,
    key: "editor:warningText.unsupportedInputRole",
    params: groups,
  },
  {
    match: /^(?<title>.+) input: (?<message>.+); no edge was created$/,
    key: "editor:warningText.inputNoEdge",
    params: groups,
  },
  {
    match:
      /^(?<title>.+) input asset (?<asset>.+) has no media card; no edge was created$/,
    key: "editor:warningText.assetNoMediaCard",
    params: groups,
  },
  {
    match:
      /^could not wire asset (?<asset>.+) to (?<node>.+): (?<message>.+) \((?<code>.+)\)$/,
    key: "editor:warningText.wireFailed",
    params: groups,
  },
  {
    match: /^target media kind changed$/,
    key: "editor:warningText.draftKindChanged",
  },
  {
    match: /^duplicate production; (?<id>.+) is the earliest card$/,
    key: "editor:warningText.draftDuplicateEarliest",
    params: groups,
  },
  { match: /^duplicate production$/, key: "editor:warningText.draftDuplicate" },
  {
    match: /^take part is no longer in the current projection$/,
    key: "editor:warningText.draftTakeGone",
  },
  {
    match: /^story target no longer exists in this scope$/,
    key: "editor:warningText.draftTargetGone",
  },
  {
    match:
      /^Adopting into (?<key>.+) evicts oldest take\(s\) (?<evicted>.+) to keep at most (?<max>\d+) takes$/,
    key: "editor:warningText.adoptEvicts",
    params: groups,
  },
  {
    match:
      /^Settling the waiting drawings lets go of (?<count>\d+) oldest take\(s\) to keep at most (?<max>\d+) takes$/,
    key: "editor:warningText.settleEvicts",
    params: counted,
  },
  {
    match:
      /^Card (?<card>.+) made (?<count>\d+) drawings at once; the story waits on the first (?<kept>\d+) and the rest stay candidates on the canvas$/,
    key: "editor:warningText.cardDrawings",
    params: counted,
  },
  {
    match:
      /^Archiving into (?<key>.+) lets go of the oldest take to keep at most (?<max>\d+) takes$/,
    key: "editor:warningText.archiveEvicts",
    params: groups,
  },
  {
    match:
      /^The card carries no prompt, so the repaint has only the stretch itself to go on\.$/,
    key: "editor:warningText.repaintNoPrompt",
  },
  {
    match:
      /^This model cannot be asked for a length, so the repainted stretch may come back longer or shorter than the one it replaces; a splice refuses that unless retime is asked for\.$/,
    key: "editor:warningText.repaintNoLength",
  },
  {
    match:
      /^The repainted stretch keeps its own sound, so the film's original audio is not carried over it\.$/,
    key: "editor:warningText.repaintOwnSound",
  },
];

/** One warning as the interface reads it, or the words it came with. */
export function warningText(raw: string): string {
  const text = raw.trim();
  if (text === "") return raw;
  for (const rule of RULES) {
    const match = rule.match.exec(text);
    if (match === null) continue;
    return i18n.t(rule.key, rule.params ? rule.params(match) : groups(match));
  }
  return raw;
}
