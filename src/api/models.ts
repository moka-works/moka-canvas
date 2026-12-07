import type { Capability, ModelScene, StoryAspect } from "../shared/domain";
import { http } from "./client";

/**
 * What may be disclosed about a stored credential. The server never sends
 * anything else, so there is no plaintext here to leak into state or a log.
 */
export interface ApiKeyView {
  set: boolean;
  masked: string | null;
  /** When the credential was last replaced; null when none is stored. */
  rotatedAt?: string | null;
}

/**
 * One scenario's own model name and address, under a configuration.
 *
 * A provider that names a different model — or serves it at a different
 * address — per scenario is configured this way; a scenario is answered by at
 * most one sub-model, so which one answers is never a guess. The scenarios the
 * configuration's own model answers are its `scenes`.
 */
export interface SubModel {
  /** The model name the provider knows for these scenarios. */
  model: string;
  /** The address these scenarios are served at; absent inherits the main URL. */
  url?: string | null;
  /** The scenarios this sub-model answers for. */
  scenes: ModelScene[];
}

/**
 * One model, configured on its own: a category, a protocol from the list that
 * category offers, the complete endpoint URL, the model name the provider
 * knows, and a display name. There is no provider grouping.
 */
/** The values a model may carry for its protocol's declared parameters. */
export type ModelParamValue = boolean | number | string;
export type ModelParams = Record<string, ModelParamValue>;

export interface ModelView {
  id: string;
  category: Capability;
  /**
   * The protocol's wire name, which is the id of the converter directory that
   * serves it — a name read from disk rather than a union this build knows,
   * so a converter added later is one a stored model can speak.
   */
  protocol: string;
  /** The full endpoint address requests are sent to — not a base URL. */
  url: string;
  /** The model name the provider knows, sent in the body where one travels. */
  model: string;
  displayName: string;
  /**
   * The longest one clip this model films, when the deployment knows it. Absent
   * or null leaves the app's own ceiling standing in for it; a telling filmed
   * in pieces is cut to this length.
   */
  maxVideoSeconds?: number | null;
  /** How hard a text model is asked to think before it answers. */
  reasoningEffort?: string | null;
  /** The most a text model may write back in one answer. */
  maxTokens?: number | null;
  /** How freely a text model may depart from its likeliest answer. */
  temperature?: number | null;
  /** Values for the protocol's declared parameters, when the model sets any. */
  params?: ModelParams;
  /**
   * The scenarios this configuration's own model answers, where the deployment
   * routes them. Empty claims nothing: with no sub-models either, the model
   * answers every request.
   */
  scenes?: ModelScene[];
  /** Per-scenario models, where the configuration routes them. */
  subModels?: SubModel[];
  enabled: boolean;
  apiKey: ApiKeyView;
}

/**
 * The default model of each capability, by model configuration id.
 *
 * One per capability, plainly: a score's model is a music model as a
 * read-aloud's is a speech one, and neither answers for the other.
 */
export type ModelDefaults = Record<Capability, string | null>;

export interface ImagePreferences {
  size: string;
  quality: string;
  background: string;
  count: number;
}

export interface VideoPreferences {
  seconds: number;
  resolution: string;
  generateAudio: boolean;
  watermark: boolean;
  mode: string;
  ratio: string;
}

/** What a read-aloud ask is shaped by. */
export interface SpeechPreferences {
  voice: string;
  format: string;
  speed: number;
  instructions: string;
  sampleRate: number;
  volume: number;
  rate: number;
  pitch: number;
}

/**
 * What a score's ask is shaped by. Less than a voice's: what a score is about
 * belongs to the ask itself, and these say only what shape the answer takes.
 */
export interface MusicPreferences {
  format: string;
  watermark: boolean;
}

/**
 * What the story room sends to a model in one ask, in characters: a window of
 * a manuscript being split, or a batch of chapters being read for their cast.
 */
export interface StoryPreferences {
  splitChars: number;
  /** Optional while reading a configuration written before story defaults existed. */
  totalDurationMs?: number;
  chapterMs?: number;
  aspect?: StoryAspect;
  genre?: string;
  style?: string;
}

/** Global generation defaults; a node's own parameters override these. */
export interface GenerationPreferences {
  systemPrompt: string;
  reasoningEffort: string;
  image: ImagePreferences;
  video: VideoPreferences;
  speech: SpeechPreferences;
  music: MusicPreferences;
  story: StoryPreferences;
}

/**
 * Where the master key protecting the stored credentials lives. `unset` means
 * no credential has ever been stored, so no key was needed yet.
 */
export type SecretStorageTier = "keyring" | "file" | "env" | "unset";

/** The tiers a deployment can switch between: file always, keyring where the runtime has one. */
export type SecretStorageChoice = "keyring" | "file";

export interface ModelsView {
  version: number;
  revision: number;
  models: ModelView[];
  defaults: ModelDefaults;
  preferences: GenerationPreferences;
  secretStorage: SecretStorageTier;
  /** The tiers this runtime can offer for the master key. */
  secretStorageOptions?: SecretStorageChoice[];
  /** The tier a new master key would be created in. */
  secretStoragePref?: SecretStorageChoice;
}

/** How an import treats the configuration this machine already has. */
export type SettingsImportMode = "merge" | "replace";

export interface SettingsExportRequest {
  destination: string;
  /** Whether stored credentials travel, sealed under `passphrase`. */
  includeKeys: boolean;
  passphrase?: string;
}

export interface SettingsExportReport {
  destination: string;
  bytes: number;
  models: number;
  keys: number;
}

/** One model, as a preview lists what it found. */
export interface SettingsModelSummary {
  id: string;
  displayName: string;
  category: Capability;
}

/** Where an import reads its document from. Exactly one field is used. */
export interface SettingsSource {
  /** A desktop's chosen file. The web runtime sends `text` instead. */
  path?: string;
  /** The file's own text, for a browser that cannot name a server path. */
  text?: string;
}

export interface SettingsPreview {
  /** SHA-256 of the exact bytes; an import sends it back. */
  digest: string;
  /** The configuration revision the preview read. */
  revision: number;
  format: string;
  version: number;
  appVersion: string;
  exportedAt: string;
  models: number;
  added: number;
  conflicts: SettingsModelSummary[];
  /** Models here that the file does not name; replace would drop them. */
  localOnly: SettingsModelSummary[];
  byCategory: Partial<Record<Capability, number>>;
  /** How many credentials the file carries, encrypted. */
  secrets: number;
}

export interface SettingsPreviewRequest extends SettingsSource {
  mode: SettingsImportMode;
}

export interface SettingsImportRequest extends SettingsSource {
  mode: SettingsImportMode;
  includeKeys: boolean;
  passphrase?: string;
  expectedDigest: string;
  expectedRevision?: number | null;
}

export interface SettingsImportReport {
  added: number;
  replaced: number;
  removed: number;
  keysStored: number;
  keysRemoved: number;
  /** Set when the configuration was written but the credentials were not. */
  keyFailure: string | null;
}

export interface SettingsImportResult {
  view: ModelsView;
  report: SettingsImportReport;
}

export interface ModelDraft {
  id: string;
  category: Capability;
  protocol: string;
  url: string;
  model: string;
  displayName: string;
  /** A video model's own clip ceiling; null or omitted means none is kept. */
  maxVideoSeconds?: number | null;
  /**
   * A text model's own sampling settings; omitted leaves the choice to the
   * global preferences or the provider.
   */
  reasoningEffort?: string | null;
  maxTokens?: number | null;
  temperature?: number | null;
  /** Values for the protocol's declared parameters; omitted sets none. */
  params?: ModelParams;
  /**
   * The scenarios the configuration's own model answers; omitted claims
   * nothing, which beside no sub-models leaves it answering everything.
   */
  scenes?: ModelScene[];
  /** Per-scenario models; omitted leaves the one model answering everything. */
  subModels?: SubModel[];
  enabled: boolean;
  expectedRevision?: number | null;
  /**
   * Omit or leave blank to keep the stored credential. Clearing one is a
   * separate call, so an unrelated edit cannot cost a working key.
   */
  apiKey?: string | null;
  /**
   * The configuration a new one copies its credential from: the client never
   * sees a stored key, so a copy names where to take it from. Honoured on a
   * creation only — an edit keeps the key it has.
   */
  copyKeyFrom?: string | null;
}

export interface DefaultsPatch {
  text?: string | null;
  image?: string | null;
  speech?: string | null;
  music?: string | null;
  video?: string | null;
  asr?: string | null;
  expectedRevision?: number | null;
}

/** The order one category's models are arranged in, as a whole list. */
export interface ReorderModelsRequest {
  category: Capability;
  ids: string[];
  expectedRevision?: number | null;
}

/** A group is replaced whole; a field left out keeps its stored value. */
export interface PreferencesPatch {
  systemPrompt?: string;
  reasoningEffort?: string;
  image?: ImagePreferences;
  video?: VideoPreferences;
  speech?: SpeechPreferences;
  music?: MusicPreferences;
  story?: StoryPreferences;
  expectedRevision?: number | null;
}

function modelPath(id: string, suffix = ""): string {
  return `/api/v1/models/${encodeURIComponent(id)}${suffix}`;
}

/** One switch a protocol declares for a model configuration to set. */
export interface ProtocolParameter {
  key: string;
  type: "boolean" | "integer" | "number" | "text";
  /** The name it goes by per language; the key stands in when none is given. */
  label?: Record<string, string>;
  /** One line about what it does, per language. */
  hint?: Record<string, string>;
  /** What the model sends when the configuration says nothing. */
  default?: ModelParamValue;
}

/**
 * One protocol entry from the converter registry. The capability it serves
 * is the key its group hangs under, not a field of its own.
 */
export interface ProtocolEntry {
  script: string;
  /** What the converter calls itself, in English. */
  displayName: string;
  /** What it calls itself in other languages, keyed by language tag. */
  labels?: Record<string, string>;
  urlExample: string;
  /** Where it sits among the protocols of its capability, ascending. */
  order?: number;
  /** Where its credential travels, as the document declared it. */
  auth?: { header: string; scheme: string };
  /**
   * What it declares about itself beyond speaking its wire shape, for
   * whichever part of the program knows that feature — a mask of its own, for
   * instance.
   */
  features?: Record<string, boolean | number>;
  /**
   * The protocol switches a model configuration may set, in the order a form
   * draws them.
   */
  parameters?: ProtocolParameter[];
  /**
   * The model's own contract for a prompt, where the protocol declares one.
   *
   * `guide` is the contract's words rather than a filename: the server reads
   * the file beside the converter, so a client never has to know where the
   * converters are kept. `checks` names the parts of the contract a client can
   * verify without understanding the model.
   */
  promptRewrite?: {
    guide: string;
    checks?: Record<string, unknown>;
    version: number;
  };
}

/** The registry's protocols: capability → protocol id → entry. */
export type ProtocolGroups = Record<string, Record<string, ProtocolEntry>>;

export interface ProtocolsResponse {
  protocols: ProtocolGroups;
}

/** Model / configuration API helpers. */
export const modelsApi = {
  list(signal?: AbortSignal): Promise<ModelsView> {
    return http.request<ModelsView>("/api/v1/models", { signal });
  },

  /** Every write answers with the whole view, so one call resyncs the store. */
  upsert(draft: ModelDraft): Promise<ModelsView> {
    return http.request<ModelsView>("/api/v1/models", {
      method: "PUT",
      body: draft,
    });
  },

  remove(id: string, revision?: number): Promise<ModelsView> {
    const query = revision === undefined ? "" : `?revision=${revision}`;
    return http.request<ModelsView>(`${modelPath(id)}${query}`, {
      method: "DELETE",
    });
  },

  /**
   * Arranges one category's models. The stored order is what every picker
   * offers, so this is the same order a reader sees everywhere else.
   */
  reorder(request: ReorderModelsRequest): Promise<ModelsView> {
    return http.request<ModelsView>("/api/v1/models/order", {
      method: "PUT",
      body: request,
    });
  },

  setKey(id: string, apiKey: string | null): Promise<ModelsView> {
    return http.request<ModelsView>(modelPath(id, "/key"), {
      method: "POST",
      body: { apiKey },
    });
  },

  setDefaults(patch: DefaultsPatch): Promise<ModelsView> {
    return http.request<ModelsView>("/api/v1/models/defaults", {
      method: "PATCH",
      body: patch,
    });
  },

  setPreferences(patch: PreferencesPatch): Promise<ModelsView> {
    return http.request<ModelsView>("/api/v1/models/preferences", {
      method: "PATCH",
      body: patch,
    });
  },

  /**
   * Moves the master key protecting every stored credential to another
   * tier. The key itself does not change, so stored keys keep working.
   */
  setSecretStorage(storage: SecretStorageChoice): Promise<ModelsView> {
    return http.request<ModelsView>("/api/v1/system/secret-storage", {
      method: "PUT",
      body: { storage },
    });
  },

  /** Returns the available converter protocols from the server. */
  fetchProtocols(): Promise<ProtocolsResponse> {
    return http.request<ProtocolsResponse>("/api/v1/converter/protocols");
  },

  /**
   * Writes every model configuration, the capability defaults, and the
   * generation preferences where a save dialog said. Credentials travel only
   * when asked for, sealed under the passphrase in the same request.
   */
  exportSettings(
    request: SettingsExportRequest,
  ): Promise<SettingsExportReport> {
    return http.request<SettingsExportReport>("/api/v1/models/export", {
      method: "POST",
      body: request,
    });
  },

  /** Validates a configuration file and describes what importing it would do. */
  previewSettingsImport(
    request: SettingsPreviewRequest,
  ): Promise<SettingsPreview> {
    return http.request<SettingsPreview>("/api/v1/models/import/preview", {
      method: "POST",
      body: request,
    });
  },

  /** Applies a previewed configuration file. */
  importSettings(
    request: SettingsImportRequest,
  ): Promise<SettingsImportResult> {
    return http.request<SettingsImportResult>("/api/v1/models/import", {
      method: "POST",
      body: request,
    });
  },
};
