import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  projectsApi,
  runsApi,
  type CanvasRunDigest,
  type ModelsView,
} from "../../../api";
import { buildGoldenMokaFile } from "../../../shared/domain/fixtures";
import { useModelStore } from "../../settings/modelStore";
import { useProjectStore } from "./projectStore";
import {
  currentRunDigest,
  currentRunDigests,
  digestUnanswered,
  useRunDigestStore,
} from "./runDigestStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function answer(
  documentRevision: number,
  modelsRevision: number,
  digest: string,
): CanvasRunDigest {
  const moka = useProjectStore.getState().moka!;
  return {
    canvasId: moka.canvas[0].id,
    documentRevision,
    modelsRevision,
    digests: { [moka.canvas[0].nodes[0].id]: digest },
  };
}

describe("runDigestStore revision safety", () => {
  beforeEach(() => {
    useProjectStore.getState().hydrate({
      root: "/tmp/digest",
      moka: buildGoldenMokaFile(),
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    });
    useModelStore.setState({ view: { revision: 7 } as ModelsView });
  });

  afterEach(() => {
    useRunDigestStore.getState().reset();
    useProjectStore.getState().close();
    useModelStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("adopts only a response matching both live revisions", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      answer(revision, 7, "fnv1a64:aaaaaaaaaaaaaaaa"),
    );
    const nodeId = useProjectStore.getState().moka!.canvas[0].nodes[0].id;

    await expect(
      useRunDigestStore
        .getState()
        .load(useProjectStore.getState().moka!.canvas[0].id),
    ).resolves.toBe(true);
    expect(
      currentRunDigest(useProjectStore.getState().moka!.canvas[0].id, nodeId),
    ).toBe("fnv1a64:aaaaaaaaaaaaaaaa");
  });

  it("drops a document response that an edit made old while in flight", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const pending = deferred<CanvasRunDigest>();
    vi.spyOn(runsApi, "digest").mockReturnValue(pending.promise);
    const canvasId = useProjectStore.getState().moka!.canvas[0].id;
    const loading = useRunDigestStore.getState().load(canvasId);
    await Promise.resolve();

    useProjectStore
      .getState()
      .setRevision(revision + 1, "2026-01-02T00:00:00Z");
    pending.resolve(answer(revision, 7, "fnv1a64:bbbbbbbbbbbbbbbb"));

    await expect(loading).resolves.toBe(false);
    expect(useRunDigestStore.getState().entries[canvasId]).toBeUndefined();
  });

  it("drops a model response from an older models revision", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const pending = deferred<CanvasRunDigest>();
    vi.spyOn(runsApi, "digest").mockReturnValue(pending.promise);
    const canvasId = useProjectStore.getState().moka!.canvas[0].id;
    const loading = useRunDigestStore.getState().load(canvasId);
    await Promise.resolve();

    useModelStore.setState({ view: { revision: 8 } as ModelsView });
    pending.resolve(answer(revision, 7, "fnv1a64:cccccccccccccccc"));

    await expect(loading).resolves.toBe(false);
    expect(useRunDigestStore.getState().entries[canvasId]).toBeUndefined();
  });

  it("keeps the newer response when two reads finish out of order", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const first = deferred<CanvasRunDigest>();
    const second = deferred<CanvasRunDigest>();
    vi.spyOn(runsApi, "digest")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const canvasId = useProjectStore.getState().moka!.canvas[0].id;
    const nodeId = useProjectStore.getState().moka!.canvas[0].nodes[0].id;

    const older = useRunDigestStore.getState().load(canvasId);
    await Promise.resolve();
    const newer = useRunDigestStore.getState().load(canvasId);
    await Promise.resolve();
    second.resolve(answer(revision, 7, "fnv1a64:dddddddddddddddd"));
    await expect(newer).resolves.toBe(true);
    first.resolve(answer(revision, 7, "fnv1a64:eeeeeeeeeeeeeeee"));
    await expect(older).resolves.toBe(false);

    expect(currentRunDigest(canvasId, nodeId)).toBe("fnv1a64:dddddddddddddddd");
  });

  it("drops an answer naming a canvas this project does not hold", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const nodeId = useProjectStore.getState().moka!.canvas[0].nodes[0].id;
    vi.spyOn(runsApi, "digest").mockResolvedValue({
      ...answer(revision, 7, "fnv1a64:ffffffffffffffff"),
      canvasId: "another-canvas",
    });

    await expect(
      useRunDigestStore
        .getState()
        .load(useProjectStore.getState().moka!.canvas[0].id),
    ).resolves.toBe(false);
    expect(
      currentRunDigests(useProjectStore.getState().moka!.canvas[0].id),
    ).toBe(undefined);
    expect(
      currentRunDigest(useProjectStore.getState().moka!.canvas[0].id, nodeId),
    ).toBeUndefined();
  });

  it("forgets what it held and keeps the reason when a read fails", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const canvasId = useProjectStore.getState().moka!.canvas[0].id;
    const digest = vi.spyOn(runsApi, "digest");
    digest.mockResolvedValueOnce(
      answer(revision, 7, "fnv1a64:aaaaaaaaaaaaaaaa"),
    );
    await expect(useRunDigestStore.getState().load(canvasId)).resolves.toBe(
      true,
    );

    digest.mockRejectedValueOnce(
      new ApiError({
        code: "VALIDATION_FAILED",
        message: "The model behind this node cannot be resolved",
        status: 422,
        details: { modelId: "painter" },
      }),
    );
    await expect(useRunDigestStore.getState().load(canvasId)).resolves.toBe(
      false,
    );

    // No answer means no claim of freshness, and the reason is kept whole.
    expect(currentRunDigests(canvasId)).toBeUndefined();
    expect(useRunDigestStore.getState().errors[canvasId]).toContain(
      "The model behind this node cannot be resolved",
    );
    expect(useRunDigestStore.getState().errors[canvasId]).toContain("painter");
    expect(useRunDigestStore.getState().loading[canvasId]).toBe(false);
  });

  it("invalidate drops the answer rather than leaving an old one readable", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const canvasId = useProjectStore.getState().moka!.canvas[0].id;
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      answer(revision, 7, "fnv1a64:aaaaaaaaaaaaaaaa"),
    );
    await expect(useRunDigestStore.getState().load(canvasId)).resolves.toBe(
      true,
    );
    expect(currentRunDigests(canvasId)).toBeDefined();

    useRunDigestStore.getState().invalidate(canvasId);
    expect(currentRunDigests(canvasId)).toBeUndefined();
  });

  it("does not ask for a document whose edits have not landed", async () => {
    const moka = useProjectStore.getState().moka!;
    const canvasId = moka.canvas[0].id;
    const node = moka.canvas[0].nodes[0];
    vi.spyOn(projectsApi, "applyCommands").mockRejectedValue(
      new Error("the server is not answering"),
    );
    const digest = vi.spyOn(runsApi, "digest");
    useProjectStore.getState().applyLocal([
      {
        type: "moveNodes",
        canvasId,
        positions: { [node.id]: { x: node.bounds.x + 40, y: node.bounds.y } },
      },
    ]);

    await expect(useRunDigestStore.getState().load(canvasId)).resolves.toBe(
      false,
    );
    expect(digest).not.toHaveBeenCalled();
    expect(currentRunDigests(canvasId)).toBeUndefined();
  });

  it("tells a card the answer left out apart from one it never received", async () => {
    const revision = useProjectStore.getState().moka!.metadata.revision;
    const canvasId = useProjectStore.getState().moka!.canvas[0].id;
    const answered = useProjectStore.getState().moka!.canvas[0].nodes[0].id;
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      answer(revision, 7, "fnv1a64:aaaaaaaaaaaaaaaa"),
    );

    // No answer at all: nothing is known, and nothing is claimed.
    expect(digestUnanswered(canvasId, answered)).toBe(false);
    await expect(useRunDigestStore.getState().load(canvasId)).resolves.toBe(
      true,
    );
    expect(digestUnanswered(canvasId, answered)).toBe(false);
    // The canvas answered and said nothing about this card, which is a
    // different thing from the card being unchanged.
    expect(digestUnanswered(canvasId, "another-card")).toBe(true);
  });
});
