import type { AssetCategory, AssetId, ResourceEntry } from "../shared/domain";
import { http, withProject } from "./client";
import type { SaveResult } from "./projects";

/** Asset mutations persist server-side, so they echo the new revision. */
export interface AssetChange {
  entry: ResourceEntry;
  revision: number;
  updatedAt: string;
}

export interface UploadOptions {
  categoryHint?: AssetCategory;
  signal?: AbortSignal;
  onUploadProgress?: (fraction: number) => void;
}

/**
 * Result of filing a node's work. `created` is false when the call answered
 * with the entry an earlier filing of the same node had already made.
 */
export interface FiledAsset extends AssetChange {
  created: boolean;
}

/** What a sweep of unused files took, and what it left because in use. */
export interface ClearedAssets {
  removed: AssetId[];
  kept: AssetId[];
  revision: number;
  updatedAt: string;
}

/**
 * What a reader says about an asset, offered on its own.
 *
 * A part left out is a part left as it was, so a note written down cannot
 * quietly clear the words the asset is filed under.
 */
export interface AssetShelfEdit {
  tags?: string[];
  note?: string;
  favorite?: boolean;
  keyword?: string;
  /** What the file is called on the shelf; the bytes keep their own path. */
  name?: string;
}

/** What one manual tagging run wrote, and the words it read off the frames. */
export interface AutoTagResult {
  entry: ResourceEntry;
  tags: string[];
  summary: string;
  revision: number;
  updatedAt: string;
}

export const assetsApi = {
  upload(file: File, options: UploadOptions = {}): Promise<AssetChange> {
    const formData = new FormData();
    if (options.categoryHint)
      formData.set("categoryHint", options.categoryHint);
    formData.set("file", file, file.name);
    return http.request<AssetChange>("/api/v1/projects/current/assets", {
      method: "POST",
      formData,
      signal: options.signal,
      onUploadProgress: options.onUploadProgress,
    });
  },

  replace(
    id: AssetId,
    file: File,
    options: UploadOptions = {},
  ): Promise<AssetChange> {
    const formData = new FormData();
    formData.set("file", file, file.name);
    return http.request<AssetChange>(
      `/api/v1/projects/current/assets/${id}/content`,
      { method: "PUT", formData, signal: options.signal },
    );
  },

  /**
   * Asks the server's ffmpeg to make an MP4 of a blocking reference.
   *
   * The answer is already filed under videos; a machine without ffmpeg
   * answers with FFMPEG_UNAVAILABLE and its own reason, which the caller
   * shows rather than pretending the WebM was the requested format.
   */
  transcode(file: File, options: UploadOptions = {}): Promise<AssetChange> {
    const formData = new FormData();
    formData.set("target", "mp4");
    formData.set("file", file, file.name);
    return http.request<AssetChange>(
      "/api/v1/projects/current/assets/transcode",
      {
        method: "POST",
        formData,
        signal: options.signal,
        onUploadProgress: options.onUploadProgress,
      },
    );
  },

  /**
   * Writes down what a reader says about an asset. Only the parts given are
   * touched, and the file underneath is left as it was — saying a picture is a
   * keeper costs nothing of the picture's.
   */
  patchShelf(id: AssetId, edit: AssetShelfEdit): Promise<AssetChange> {
    return http.request<AssetChange>(`/api/v1/projects/current/assets/${id}`, {
      method: "PATCH",
      body: edit,
    });
  },

  /**
   * Keeps a node's work to hand. A text node's words are written to the shelf
   * as they stand; anything that already holds a file just gets marked as kept,
   * and the file underneath is not read again.
   */
  fileNode(canvasId: string, nodeId: string): Promise<FiledAsset> {
    return http.request<FiledAsset>(
      "/api/v1/projects/current/assets/from-node",
      { method: "POST", body: { canvasId, nodeId } },
    );
  },

  remove(id: AssetId): Promise<SaveResult> {
    return http.request<SaveResult>(`/api/v1/projects/current/assets/${id}`, {
      method: "DELETE",
    });
  },

  /**
   * Sweeps the files a reader confirmed as unused, in one write.
   *
   * The ids are what the view showed, so the answer says what actually left:
   * the document still has the last word, and a file anything holds comes back
   * in `kept` rather than disappearing under a reference.
   */
  clearUnused(ids: AssetId[]): Promise<ClearedAssets> {
    return http.request<ClearedAssets>(
      "/api/v1/projects/current/assets/clear-unused",
      { method: "POST", body: { ids } },
    );
  },

  /**
   * Asks the visual model to label this file, on this press and nowhere else.
   *
   * The server reads a picture as itself and a film through its first and last
   * frames; the answer lands on the shelf as `auto:` tags beside the reader's
   * own. There is no background sweep, and the frames leave the machine only
   * because a person asked for this file.
   */
  async autoTag(
    id: AssetId,
    options: { language?: string; model?: string } = {},
  ): Promise<AutoTagResult> {
    const answer = await http.request<{
      data: { tags: string[]; summary: string };
      assetsUpdated: ResourceEntry[];
      revision: number;
      updatedAt: string;
    }>(`/api/v1/agent/tools/asset.auto_tag`, {
      method: "POST",
      body: {
        input: {
          assetId: id,
          ...(options.language === undefined
            ? {}
            : { language: options.language }),
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        actor: "ui",
        acknowledgeRisk: true,
      },
    });
    const entry = answer.assetsUpdated[0];
    if (entry === undefined) throw new Error("the tag tool wrote no asset");
    return {
      entry,
      tags: answer.data.tags,
      summary: answer.data.summary,
      revision: answer.revision,
      updatedAt: answer.updatedAt,
    };
  },

  /** Opens the asset file in the OS file manager. */
  reveal(id: AssetId): Promise<void> {
    return http.request<void>(`/api/v1/projects/current/assets/${id}/reveal`, {
      method: "POST",
    });
  },
};

/**
 * Same-origin streaming URL for an asset of the window's own project.
 *
 * A picture or a recording is fetched by the browser itself, which sends no
 * project header with it — so the URL names the project where the request
 * layer would otherwise have named it.
 */
export function assetUrl(id: AssetId): string {
  return withProject(`/api/v1/projects/current/assets/${id}`);
}

/**
 * The same file, drawn by the server at the width a list shows it.
 *
 * For the surfaces that draw a file small — a shelf row, a card, a reference
 * thumbnail — rather than the ones that show it as itself. A film is answered
 * with its own first frame, taken out of it where the project has not kept one
 * yet. The server clamps the width and answers with the file itself when it
 * cannot draw a picture, so a caller has nothing to check.
 */
/** The low-bitrate copy a preview reads; the file itself when none is made. */
/** Makes the low-bitrate copy a preview reads; safe to call again. */
export async function makeAssetProxy(
  id: AssetId,
): Promise<{ made: boolean; path: string }> {
  return http.request(`/api/v1/projects/current/assets/${id}/proxy`, {
    method: "POST",
  });
}

export function assetProxyUrl(id: AssetId): string {
  return `${assetUrl(id)}/proxy`;
}

export function assetThumbUrl(id: AssetId, width: number): string {
  return withProject(`/api/v1/projects/current/assets/${id}?w=${width}`);
}

/**
 * One end of a film, as a picture taken out of it.
 *
 * The first end is what a preview leads with; the last is what a bridge between
 * two acts is filmed from. Both are taken when the film is imported or made,
 * and this address is what a reader looks them up by. A machine without ffmpeg
 * answers with the reason it could not take one.
 */
export function assetFrameUrl(
  id: AssetId,
  edge: "first" | "last",
  width: number,
): string {
  return withProject(
    `/api/v1/projects/current/assets/${id}/frame?edge=${edge}&w=${width}`,
  );
}

/**
 * The sound of an asset on its own, for the player that only wants to hear it.
 *
 * A film's sound read from the film itself is a whole picture file streamed
 * for its sound; the server answers this with the sound alone in a small file
 * of its own where it can make one, and with the file itself where it cannot
 * — so a caller has nothing to check, and a voice reads the smallest thing
 * that plays.
 */
export function assetAudioUrl(id: AssetId): string {
  return withProject(`/api/v1/projects/current/assets/${id}/audio`);
}
