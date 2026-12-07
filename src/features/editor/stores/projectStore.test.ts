import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildGoldenMokaFile,
  goldenNodeIds,
} from "../../../shared/domain/fixtures";
import {
  HISTORY_LIMIT,
  type GenerationSpec,
  type MokaFile,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { execute, historyBoundary, redo, undo } from "../commands/execute";
import { useAppStore } from "./appStore";
import { useHistoryStore, isBoundary } from "./historyStore";
import { useProjectStore } from "./projectStore";

function hydrate(moka?: MokaFile) {
  const document = moka ?? buildGoldenMokaFile();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-test",
    moka: document,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  return document;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the open-time format report", () => {
  it("keeps the report available for review until the project is closed", () => {
    const document = buildGoldenMokaFile();
    const report = {
      droppedNodes: 1,
      droppedEdges: 0,
      droppedFields: 1,
      issues: [
        {
          kind: "node" as const,
          canvasId: document.canvas[0].id,
          nodeId: "old-node",
          reason: "unknown node kind",
        },
      ],
    };
    useProjectStore.getState().hydrate({
      root: "/tmp/moka-test",
      moka: document,
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
      formatReport: report,
    });

    expect(useProjectStore.getState().formatReport).toEqual(report);
    useProjectStore.getState().close();
    expect(useProjectStore.getState().formatReport.issues).toEqual([]);
  });
});

describe("command pipeline", () => {
  it("applies commands optimistically and records an undoable entry", () => {
    const moka = hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    const inverse = execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);

    const state = useProjectStore.getState();
    expect(state.moka?.canvas[0].name).toBe("Storyboard");
    expect(state.pending).toHaveLength(1);
    expect(inverse).toEqual([
      { type: "renameCanvas", canvasId, name: moka.canvas[0].name },
    ]);
    const { undoStack } = useHistoryStore.getState();
    expect(undoStack).toHaveLength(1);
    expect(isBoundary(undoStack[0])).toBe(false);
  });

  it("flushes pending commands with the current revision", async () => {
    const moka = hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    fetchMock.mockResolvedValue(
      jsonResponse(200, { revision: 4, updatedAt: "2026-01-01T00:00:02.000Z" }),
    );

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    await useProjectStore.getState().flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe("/api/v1/projects/current/commands");
    expect(JSON.parse(String(init?.body))).toEqual({
      expectedRevision: moka.metadata.revision,
      commands: [{ type: "renameCanvas", canvasId, name: "Storyboard" }],
    });

    const state = useProjectStore.getState();
    expect(state.pending).toHaveLength(0);
    expect(state.saveStatus).toBe("saved");
    expect(state.moka?.metadata.revision).toBe(4);
  });

  it("retries when a parallel generation only registered new assets", async () => {
    const moka = hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    const latest = structuredClone(moka);
    latest.metadata.revision += 1;
    latest.metadata.updatedAt = "2026-01-01T00:00:02.000Z";
    latest.resources.images.push({
      ...latest.resources.images[0],
      id: "asset-generated-in-parallel",
      name: "generated.png",
    });
    let saves = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/commands")) {
        saves += 1;
        if (saves === 1) {
          return jsonResponse(409, {
            code: "REVISION_CONFLICT",
            message: "Expected the old revision",
            status: 409,
          });
        }
        expect(JSON.parse(String(init?.body)).expectedRevision).toBe(
          latest.metadata.revision,
        );
        return jsonResponse(200, {
          revision: latest.metadata.revision + 1,
          updatedAt: "2026-01-01T00:00:03.000Z",
        });
      }
      return jsonResponse(200, {
        root: "/tmp/moka-test",
        moka: latest,
        selfCheck: { ok: true, issues: [] },
        selfCheckVerified: true,
      });
    });

    execute("Apply generated answer", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    await useProjectStore.getState().flush();

    const state = useProjectStore.getState();
    expect(saves).toBe(2);
    expect(state.saveStatus).toBe("saved");
    expect(state.pending).toEqual([]);
    expect(state.moka?.canvas[0].name).toBe("Storyboard");
    expect(state.moka?.metadata.revision).toBe(latest.metadata.revision + 1);
    expect(
      state.moka?.resources.images.some(
        (entry) => entry.id === "asset-generated-in-parallel",
      ),
    ).toBe(true);
  });

  it("shares one in-flight flush so concurrent saves cannot double-send", async () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    let resolveSave: (value: Response) => void = () => {};
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSave = resolve;
        }),
    );

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    // The autosave debounce and an explicit save race here; both callers
    // must resolve from a single request, never a duplicate second POST.
    const first = useProjectStore.getState().flush();
    const second = useProjectStore.getState().flush();
    resolveSave(
      jsonResponse(200, { revision: 4, updatedAt: "2026-01-01T00:00:02.000Z" }),
    );
    await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useProjectStore.getState().saveStatus).toBe("saved");
    expect(useProjectStore.getState().pending).toHaveLength(0);
  });

  it("freezes autosave on a revision conflict and rejects further edits", async () => {
    const moka = hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    const elsewhere = structuredClone(moka);
    elsewhere.metadata.revision += 1;
    elsewhere.canvas[0].name = "Changed in another window";
    fetchMock.mockImplementation(async (input) => {
      if (String(input).endsWith("/commands")) {
        return jsonResponse(409, {
          code: "REVISION_CONFLICT",
          message: "The project changed on disk",
          status: 409,
        });
      }
      return jsonResponse(200, {
        root: "/tmp/moka-test",
        moka: elsewhere,
        selfCheck: { ok: true, issues: [] },
        selfCheckVerified: true,
      });
    });

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    await useProjectStore.getState().flush();

    expect(useProjectStore.getState().saveStatus).toBe("conflicted");

    const result = execute("Rename again", [
      { type: "renameCanvas", canvasId, name: "Nope" },
    ]);
    expect(result).toBeNull();
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe("Storyboard");
    expect(useAppStore.getState().toasts).toHaveLength(1);
  });

  it("undo and redo re-apply inverse and forward commands", () => {
    const moka = hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    const original = moka.canvas[0].name;

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    expect(undo()).toBe(true);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe(original);
    expect(redo()).toBe(true);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe("Storyboard");

    // Undo and redo changes are persisted like any other edit.
    expect(useProjectStore.getState().pending).toHaveLength(3);
  });

  it("refuses to undo across a boundary", () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    historyBoundary("Switch canvas");

    expect(undo()).toBe(false);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe("Storyboard");
    expect(redo()).toBe(false);
  });

  it("caps history and keeps boundary markers while evicting old entries", () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;

    historyBoundary("Open project");
    for (let i = 0; i < HISTORY_LIMIT + 10; i += 1) {
      execute(`Rename ${i}`, [
        { type: "renameCanvas", canvasId, name: `Canvas ${i}` },
      ]);
    }

    const { undoStack } = useHistoryStore.getState();
    expect(undoStack.length).toBeLessThanOrEqual(HISTORY_LIMIT);
    expect(undoStack.some(isBoundary)).toBe(true);
  });
});

describe("reading the stored document back in", () => {
  const opened = (moka: MokaFile) => ({
    root: "/tmp/moka-test",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });

  it("completes asks the server sent without their empty fields", async () => {
    const stored = buildGoldenMokaFile();
    const node = stored.canvas[0].nodes.find(
      (entry) => entry.id === goldenNodeIds().image,
    )!;
    (node.data as { generation?: Record<string, unknown> }).generation = {
      capability: "image",
      mode: "generate",
      model: "painter",
      prompt: "A lantern.",
      inputMode: "upstream",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    useProjectStore.getState().hydrate(opened(stored));

    const held = useProjectStore
      .getState()
      .moka?.canvas[0].nodes.find(
        (entry) => entry.id === goldenNodeIds().image,
      );
    const generation = (held?.data as { generation?: GenerationSpec })
      .generation;
    expect(generation?.params).toEqual({});
    expect(generation?.referenceNodeIds).toEqual([]);
  });

  it("lands what is waiting before the stored document replaces it", async () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/commands")) {
        return jsonResponse(200, {
          revision: 9,
          updatedAt: "2026-01-01T00:00:03.000Z",
        });
      }
      const stored = buildGoldenMokaFile();
      stored.canvas[0].name = "Storyboard";
      stored.metadata.revision = 9;
      return jsonResponse(200, opened(stored));
    });

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    const adopted = await useProjectStore.getState().reload();

    // The waiting rename went out first: were the stored document read over
    // it, the reader's change would be gone without their asking.
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/v1/projects/current/commands",
      "/api/v1/projects/current",
    ]);
    expect(adopted).toBe(true);
    const state = useProjectStore.getState();
    expect(state.pending).toHaveLength(0);
    expect(state.moka?.canvas[0].name).toBe("Storyboard");
    expect(state.moka?.metadata.revision).toBe(9);
  });

  it("keeps the held document when waiting work cannot land", async () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    fetchMock.mockResolvedValue(
      jsonResponse(500, {
        code: "INTERNAL",
        message: "io error: disk full",
        status: 500,
      }),
    );

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    const adopted = await useProjectStore.getState().reload();

    expect(adopted).toBe(false);
    const state = useProjectStore.getState();
    expect(state.pending).toHaveLength(1);
    expect(state.moka?.canvas[0].name).toBe("Storyboard");
    // The document that was not read in was not even asked for.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a change made while the document was being read", async () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/current")) {
        // The reader types in the moment the read is on its way back.
        execute("Rename during read", [
          { type: "renameCanvas", canvasId, name: "Later" },
        ]);
        return jsonResponse(200, opened(buildGoldenMokaFile()));
      }
      return jsonResponse(200, {
        revision: 3,
        updatedAt: "2026-01-01T00:00:03.000Z",
      });
    });

    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    const adopted = await useProjectStore.getState().reload();

    expect(adopted).toBe(false);
    const state = useProjectStore.getState();
    expect(state.pending).toHaveLength(1);
    expect(state.moka?.canvas[0].name).toBe("Later");
  });

  it("does not let an older concurrent read replace a newer one", async () => {
    hydrate();
    const older = buildGoldenMokaFile();
    older.metadata.revision = 7;
    older.canvas[0].name = "Older response";
    const newer = buildGoldenMokaFile();
    newer.metadata.revision = 8;
    newer.canvas[0].name = "Newer response";
    let reads = 0;
    let releaseOlder: () => void = () => {};
    fetchMock.mockImplementation((input) => {
      expect(String(input).endsWith("/current")).toBe(true);
      reads += 1;
      if (reads === 1) {
        return new Promise<Response>((resolve) => {
          releaseOlder = () => resolve(jsonResponse(200, opened(older)));
        });
      }
      return Promise.resolve(jsonResponse(200, opened(newer)));
    });

    const first = useProjectStore.getState().reload();
    const second = useProjectStore.getState().reload();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBeGreaterThan(0);
    releaseOlder();
    await Promise.all([first, second]);

    expect(reads).toBe(2);
    expect(useProjectStore.getState().moka?.metadata.revision).toBe(8);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe(
      "Newer response",
    );
  });

  it("takes the stored document when the reader gives their changes up", async () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    fetchMock.mockResolvedValueOnce(
      jsonResponse(409, {
        code: "REVISION_CONFLICT",
        message: "The project changed on disk",
        status: 409,
      }),
    );
    execute("Rename canvas", [
      { type: "renameCanvas", canvasId, name: "Storyboard" },
    ]);
    await useProjectStore.getState().flush();
    expect(useProjectStore.getState().saveStatus).toBe("conflicted");

    const stored = buildGoldenMokaFile();
    stored.metadata.revision = 7;
    fetchMock.mockResolvedValueOnce(jsonResponse(200, opened(stored)));
    const adopted = await useProjectStore
      .getState()
      .reload({ discardPending: true });

    // The way out of a conflict: the change the server will never take is
    // given up, which is what the reader pressed the button to do.
    expect(adopted).toBe(true);
    const state = useProjectStore.getState();
    expect(state.pending).toHaveLength(0);
    expect(state.saveStatus).toBe("saved");
    expect(state.moka?.metadata.revision).toBe(7);
    expect(state.moka?.canvas[0].name).toBe(stored.canvas[0].name);
  });
});

describe("asset registry integration", () => {
  const entry = {
    id: "asset-1",
    name: "clip.png",
    path: "assets/images/clip.png",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("folds uploads and removals into the registry with the new revision", () => {
    hydrate();

    useProjectStore
      .getState()
      .integrateAssetEntry(entry, { revision: 4, updatedAt: entry.updatedAt });
    let state = useProjectStore.getState();
    expect(state.moka?.resources.images.map((item) => item.id)).toContain(
      "asset-1",
    );
    expect(state.moka?.metadata.revision).toBe(4);

    useProjectStore
      .getState()
      .removeAssetEntry("asset-1", { revision: 5, updatedAt: entry.updatedAt });
    state = useProjectStore.getState();
    expect(state.moka?.resources.images.map((item) => item.id)).not.toContain(
      "asset-1",
    );
    expect(state.moka?.metadata.revision).toBe(5);
  });
});

describe("project creation", () => {
  it("asks for the first canvas under the name the interface speaks", async () => {
    await i18n.changeLanguage("zh");
    try {
      const opened = buildGoldenMokaFile();
      opened.canvas[0].name = "画布 1";
      fetchMock.mockResolvedValue(
        jsonResponse(201, {
          root: "/tmp/moka-test",
          moka: opened,
          selfCheck: { ok: true, issues: [] },
          selfCheckVerified: true,
        }),
      );

      await useProjectStore.getState().create("/tmp/projects", "Spoken");

      const [path, init] = fetchMock.mock.calls[0];
      expect(path).toBe("/api/v1/projects");
      expect(JSON.parse(String(init?.body))).toEqual({
        directory: "/tmp/projects",
        name: "Spoken",
        firstCanvasName: "画布 1",
        useSubdirectory: false,
      });
      expect(useProjectStore.getState().moka?.canvas[0].name).toBe("画布 1");
    } finally {
      // The catalogue is shared with the cases after this one.
      await i18n.changeLanguage("en");
    }
  });

  it("carries the consent a folder that already holds something was given", async () => {
    const opened = buildGoldenMokaFile();
    fetchMock.mockResolvedValue(
      jsonResponse(201, {
        root: "/tmp/projects/nested",
        moka: opened,
        selfCheck: { ok: true, issues: [] },
        selfCheckVerified: true,
      }),
    );

    await useProjectStore.getState().create("/tmp/projects", "Nested", true);

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(String(init?.body)).useSubdirectory).toBe(true);
  });
});

describe("the file check behind the open", () => {
  const issue = {
    assetId: "asset-1",
    name: "still.png",
    expectedPath: "assets/images/still.png",
    reason: "changed" as const,
    referencingNodes: [],
  };

  const opened = (selfCheckVerified: boolean) => ({
    root: "/tmp/moka-test",
    moka: buildGoldenMokaFile(),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified,
  });

  it("follows a check that is not finished, and stops when it is", async () => {
    let asked = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/self-check")) {
        asked += 1;
        return jsonResponse(200, {
          report: { ok: true, issues: [] },
          verified: true,
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });

    useProjectStore.getState().hydrate(opened(false));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(1);
    expect(useProjectStore.getState().selfCheckVerified).toBe(true);

    // The answer said it was finished, so nothing more is asked.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toBe(1);
  });

  it("says a change the open had not named, once", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/self-check")) {
        return jsonResponse(200, {
          report: { ok: false, issues: [issue] },
          verified: false,
        });
      }
      throw new Error(`unexpected call: ${url}`);
    });

    useProjectStore.getState().hydrate(opened(false));
    await vi.advanceTimersByTimeAsync(0);

    const state = useProjectStore.getState();
    expect(state.selfCheck?.issues).toHaveLength(1);
    expect(state.saveStatus).toBe("saved");
    const toasts = useAppStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toContain("1 file changed on disk");

    // The same finding on the next poll is not said a second time.
    await vi.advanceTimersByTimeAsync(1500);
    expect(useAppStore.getState().toasts).toHaveLength(1);
  });

  it("drops an answer for a project that was put down meanwhile", async () => {
    let release: ((response: Response) => void) | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/self-check")) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return Promise.reject(new Error(`unexpected call: ${url}`));
    });

    useProjectStore.getState().hydrate(opened(false));
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toBeDefined();

    useProjectStore.getState().close();
    release?.(
      jsonResponse(200, {
        report: { ok: false, issues: [issue] },
        verified: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(useProjectStore.getState().selfCheck).toBeNull();
    expect(useAppStore.getState().toasts).toHaveLength(0);
  });

  it("asks nothing when the open was already finished", async () => {
    hydrate();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("agent adoption", () => {
  it("adopts server commands without queueing them, and records one undo step", () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    useProjectStore
      .getState()
      .adoptAgentCommands(
        [{ type: "renameCanvas", canvasId, name: "From the agent" }],
        9,
        "2026-10-21T09:00:00Z",
        "cs_1",
        "Rename canvas",
      );
    const state = useProjectStore.getState();
    expect(state.moka?.canvas[0].name).toBe("From the agent");
    expect(state.moka?.metadata.revision).toBe(9);
    expect(state.pending).toHaveLength(0);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);

    // The same change set arriving twice is the same work, not a second edit.
    useProjectStore
      .getState()
      .adoptAgentCommands(
        [{ type: "renameCanvas", canvasId, name: "From the agent" }],
        9,
        "2026-10-21T09:00:00Z",
        "cs_1",
        "Rename canvas",
      );
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it("undoes an adopted change through the ordinary pipeline", () => {
    hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    const before = useProjectStore.getState().moka?.canvas[0].name;
    useProjectStore
      .getState()
      .adoptAgentCommands(
        [{ type: "renameCanvas", canvasId, name: "From the agent" }],
        9,
        "2026-10-21T09:00:00Z",
        "cs_1",
        "Rename canvas",
      );
    expect(undo()).toBe(true);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe(before);
    expect(useProjectStore.getState().pending).toHaveLength(1);
  });

  it("adopts an agent command before edits made while writes were held", async () => {
    const moka = hydrate();
    const canvasId = goldenNodeIds().canvasMain;
    const original = moka.canvas[0].name;
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        revision: 10,
        updatedAt: "2026-10-21T09:00:01Z",
      }),
    );
    const release = await useProjectStore.getState().holdWrites();
    execute("Rename locally", [
      { type: "renameCanvas", canvasId, name: "Local edit" },
    ]);

    useProjectStore
      .getState()
      .adoptAgentCommands(
        [{ type: "renameCanvas", canvasId, name: "Agent edit" }],
        9,
        "2026-10-21T09:00:00Z",
        "cs_agent_first",
        "Rename with the agent",
      );

    expect(useProjectStore.getState().moka?.canvas[0].name).toBe("Local edit");
    expect(useProjectStore.getState().pending).toEqual([
      { type: "renameCanvas", canvasId, name: "Local edit" },
    ]);
    expect(undo()).toBe(true);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe("Agent edit");
    expect(undo()).toBe(true);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe(original);
    release();
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it("holds automatic saving until the lease is released", async () => {
    hydrate();
    const release = await useProjectStore.getState().holdWrites();
    expect(fetchMock).not.toHaveBeenCalled();
    execute("Rename canvas", [
      {
        type: "renameCanvas",
        canvasId: goldenNodeIds().canvasMain,
        name: "Held",
      },
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(
      jsonResponse(200, { revision: 7, updatedAt: "2026-10-21T09:00:00Z" }),
    );
  });
});
