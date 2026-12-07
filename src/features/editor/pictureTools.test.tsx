// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import App from "../../App";
import {
  buildGoldenMokaFile,
  goldenNodeIds,
} from "../../shared/domain/fixtures";
import { MAX_OPERATED_PIXELS, type SelfCheckReport } from "../../shared/domain";
import { currentUiPrefs, resetUiPrefs } from "../../shared/prefs/prefsData";
import { useAppStore } from "./stores/appStore";
import { useEditorStore } from "./stores/editorStore";
import { useHistoryStore } from "./stores/historyStore";
import { useProjectStore } from "./stores/projectStore";
import { BAR_ENTRIES, useToolPrefs } from "./stores/toolPrefs";

const CONFIG = {
  productName: "Moka Canvas",
  maxUploadBytes: 104857600,
  allowedMediaTypes: ["image/png"],
  limits: {
    maxNodesPerCanvas: 500,
    maxEdgesPerCanvas: 800,
    maxCanvasesPerProject: 12,
    maxPackageBytes: 536870912,
    maxPackageEntries: 20000,
  },
  capabilities: { mode: "web", executors: ["noop"], assetCategories: [] },
};

const RECENTS = [
  {
    id: "recent-1",
    name: "Golden Fixture",
    path: "/tmp/golden",
    lastOpened: "2026-01-01T00:00:00.000Z",
  },
];

/** Every ask the dialog sent, so a test can read back what was really asked. */
const asks: {
  canvasId: string;
  nodeId: string;
  tool: string;
  params: Record<string, unknown>;
}[] = [];

/** Every adoption the guard was asked for, by the card and the slot named. */
const adoptions: {
  canvasId: string;
  nodeIds: string[];
  resultSlotId?: string;
}[] = [];

/** Whether the local route answers, or refuses with the words below. */
let refusing = false;

const fetchMock = vi.fn<typeof fetch>();

/**
 * What the local route answers with: one candidate per piece, beside the
 * result the card shows and never in place of it, each carrying the picture it
 * was made from and the parameters it was made with.
 */
function reportFor(ask: (typeof asks)[number]) {
  const pieces =
    ask.tool === "split"
      ? Number(ask.params.rows) * Number(ask.params.cols)
      : 1;
  const entries = Array.from({ length: pieces }, (_, index) => ({
    id: `made-${index + 1}`,
    name: pieces === 1 ? "lake-cut.png" : `lake-piece-${index + 1}.png`,
    path: `assets/images/made-${index + 1}.png`,
    mime: "image/png",
    bytes: 512,
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  }));
  return {
    slots: entries.map((entry, index) => ({
      id: index === 0 ? "result" : `result-${index + 1}`,
      status: "succeeded",
      assetId: entry.id,
      isPrimary: false,
      runId: "local-run",
      digest: "local-digest",
      source: {
        kind: "local",
        tool: ask.tool,
        params: ask.params,
        fromAssetId: goldenNodeIds().assetImage,
      },
    })),
    entries,
    revision: 4,
    updatedAt: "2026-01-01T00:00:02.000Z",
  };
}

function route(selfCheck: SelfCheckReport) {
  return (url: string, init?: RequestInit): Response => {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (url === "/api/v1/config") return json(CONFIG);
    if (url === "/api/health") return json({ status: "ok" });
    if (url === "/api/v1/recent-projects") return json(RECENTS);
    if (url === "/api/v1/projects/open") {
      return json({
        root: "/tmp/golden",
        moka: buildGoldenMokaFile(),
        selfCheck,
      });
    }
    if (url === "/api/v1/projects/current/commands") {
      return json({ revision: 4, updatedAt: "2026-01-01T00:00:02.000Z" });
    }
    if (
      url === "/api/v1/projects/current/canvas/local_result" &&
      init?.method === "POST"
    ) {
      const ask = JSON.parse(String(init.body)) as (typeof asks)[number];
      asks.push(ask);
      if (refusing) {
        return json(
          {
            code: "RESULT_SLOT_LIMIT",
            message:
              "A division into 5 by 5 makes 25 pieces, and a card lists at most 24 results; divide it into fewer pieces",
            status: 400,
            details: { nodeId: ask.nodeId, canvasId: ask.canvasId },
          },
          400,
        );
      }
      return json(reportFor(ask), 201);
    }
    if (url === "/api/v1/agent/tools/canvas.adopt_story") {
      const body = JSON.parse(String(init?.body)) as {
        input: { canvasId: string; nodeIds: string[]; resultSlotId?: string };
      };
      adoptions.push(body.input);
      return json({
        ok: true,
        tool: "canvas.adopt_story",
        version: 1,
        kind: "command",
        summary: "Adopted",
        data: {},
        commands: [],
        assetsAdded: [],
        assetsUpdated: [],
        assetsRemoved: [],
        baseRevision: 4,
        revision: 4,
        updatedAt: "2026-01-01T00:00:02.000Z",
        warnings: [],
        reload: false,
      });
    }
    return json({ code: "NOT_FOUND", message: url, status: 404 }, 404);
  };
}

beforeEach(() => {
  asks.length = 0;
  adoptions.length = 0;
  refusing = false;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ revision: 9, updatedAt: "2026-01-02" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
  resetUiPrefs();
  useToolPrefs.setState({
    shown: [...BAR_ENTRIES],
    cropRatio: null,
    grid: null,
  });
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
  useEditorStore.setState({
    selection: { nodeIds: [], edgeIds: [] },
    pictureTool: null,
    gridChoices: {},
    announcement: "",
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openGolden(
  selfCheck: SelfCheckReport = { ok: true, issues: [] },
) {
  fetchMock.mockImplementation((input, init) =>
    Promise.resolve(route(selfCheck)(String(input), init as RequestInit)),
  );
  render(<App />);
  fireEvent.click(await screen.findByText("Golden Fixture"));
  fireEvent.click(await screen.findByRole("button", { name: "Canvas" }));
  // A project with something wrong in it is stopped at a gate first, and the
  // editor is only reached by going through it.
  if (!selfCheck.ok) {
    await screen.findByRole("alertdialog");
    fireEvent.click(
      screen.getByRole("button", { name: "Open with missing assets" }),
    );
  }
  await screen.findByTestId("canvas-tab-Canvas 1");
}

async function selectPicture() {
  const ids = goldenNodeIds();
  await openGolden();
  act(() => {
    useEditorStore
      .getState()
      .setSelection({ nodeIds: [ids.image], edgeIds: [] });
  });
  // The bar was seen missing the instant after this on a loaded machine, so it
  // is waited for rather than read the same turn: what the tests are about is
  // the bar that arrives with the selection, not its exact commit.
  await screen.findByTestId("node-action-bar");
}

/**
 * Tells the dialog how big the picture is.
 *
 * A browser knows this from the file; nothing here is loading one, so the two
 * numbers are put where the dialog reads them and the load is announced.
 */
async function showPicture(dialog: HTMLElement, width: number, height: number) {
  const picture = dialog.querySelector("img");
  if (!picture) throw new Error("the dialog is not showing a picture");
  Object.defineProperty(picture, "naturalWidth", {
    value: width,
    configurable: true,
  });
  Object.defineProperty(picture, "naturalHeight", {
    value: height,
    configurable: true,
  });
  await act(async () => {
    fireEvent.load(picture);
  });
}

function openTool(label: string): HTMLElement {
  const bar = screen.getByTestId("node-action-bar");
  fireEvent.click(within(bar).getByRole("button", { name: label }));
  return screen.getByTestId("picture-tool-dialog");
}

function confirmOn(dialog: HTMLElement) {
  return within(dialog).getByRole("button", {
    name: /^(Crop|Split|Resample|Tilt)$/,
  });
}

describe("the tools offered on a picture node", () => {
  it("offers them on a picture and on nothing else", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    const bar = screen.getByTestId("node-action-bar");
    expect(bar.getAttribute("aria-label")).toBe(
      "Picture tools for Reference image",
    );
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Crop", "Split", "Resample", "Tilt", "Repaint", "Describe"]);

    act(() => {
      useEditorStore
        .getState()
        .setSelection({ nodeIds: [ids.text], edgeIds: [] });
    });
    expect(screen.queryByTestId("node-action-bar")).toBeNull();

    act(() => {
      useEditorStore
        .getState()
        .setSelection({ nodeIds: [ids.image, ids.text], edgeIds: [] });
    });
    expect(screen.queryByTestId("node-action-bar")).toBeNull();
  });

  it("says why a picture cannot be worked on instead of offering", async () => {
    const ids = goldenNodeIds();
    await openGolden({
      ok: false,
      issues: [
        {
          assetId: ids.assetImage,
          name: "lake.png",
          expectedPath: "assets/images/lake-00000000.png",
          reason: "missing",
          referencingNodes: [
            {
              canvasId: ids.canvasMain,
              nodeId: ids.image,
              title: "Reference image",
            },
          ],
        },
      ],
    });
    act(() => {
      useEditorStore
        .getState()
        .setSelection({ nodeIds: [ids.image], edgeIds: [] });
    });
    const bar = screen.getByTestId("node-action-bar");
    expect(bar.textContent).toContain(
      "The file is not in the project any more",
    );
    expect(within(bar).queryAllByRole("button")).toHaveLength(0);
  });

  it("offers only what the reader left switched on", async () => {
    await selectPicture();
    act(() => {
      useToolPrefs.getState().toggleShown("tilt");
      useToolPrefs.getState().toggleShown("resize");
    });
    const bar = screen.getByTestId("node-action-bar");
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Crop", "Split", "Repaint", "Describe"]);
    // Kept here rather than in the document: a bar somebody tidied stays tidied
    // without the tidying travelling with the project.
    expect(currentUiPrefs().pictureTools.shown).toEqual([
      "crop",
      "split",
      "repaint",
      "describe",
    ]);
  });
});

describe("asking a tool what to do", () => {
  it("measures a cut in the picture's own pixels", async () => {
    await selectPicture();
    const dialog = openTool("Crop");
    expect(within(dialog).getByRole("heading").textContent).toBe(
      "Crop — lake.png",
    );
    await showPicture(dialog, 64, 64);
    expect(dialog.textContent).toContain("64 × 64 pixels");
    expect(dialog.textContent).toContain(
      "not in the size the node is drawn at",
    );

    // The region offered is the largest of the proportion showing, already
    // written out, rather than four empty fields to guess into.
    fireEvent.click(
      within(dialog).getByRole("button", { name: "An exact region" }),
    );
    expect(
      within(dialog).getByRole("textbox", { name: "How far in" }),
    ).toHaveProperty("value", "0");
    expect(
      within(dialog).getByRole("textbox", { name: "How wide" }),
    ).toHaveProperty("value", "64");
    expect(
      within(dialog).getByRole("textbox", { name: "How tall" }),
    ).toHaveProperty("value", "64");
  });

  it("refuses a region that does not fit the picture", async () => {
    await selectPicture();
    const dialog = openTool("Crop");
    await showPicture(dialog, 64, 64);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "An exact region" }),
    );
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "How wide" }),
      {
        target: { value: "100" },
      },
    );
    expect(dialog.textContent).toContain(
      "A region is four whole numbers inside the picture, which is 64 by 64",
    );
    expect(confirmOn(dialog)).toHaveProperty("disabled", true);

    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "How wide" }),
      {
        target: { value: "" },
      },
    );
    expect(confirmOn(dialog)).toHaveProperty("disabled", true);
  });

  it("refuses a picture too big to work on", async () => {
    await selectPicture();
    const dialog = openTool("Crop");
    await showPicture(dialog, 7000, 7000);
    expect(dialog.textContent).toContain(MAX_OPERATED_PIXELS.toLocaleString());
    expect(dialog.textContent).toContain("make it smaller first");
    expect(confirmOn(dialog)).toHaveProperty("disabled", true);
  });

  it("refuses a turn that has not been turned, and takes one that has", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    const dialog = openTool("Tilt");
    expect(dialog.textContent).toContain("Nothing to turn yet");
    expect(confirmOn(dialog)).toHaveProperty("disabled", true);

    await showPicture(dialog, 64, 64);
    fireEvent.change(within(dialog).getByRole("slider", { name: "Turn" }), {
      target: { value: "12" },
    });
    expect(dialog.textContent).not.toContain("Nothing to turn yet");
    expect(confirmOn(dialog)).toHaveProperty("disabled", false);

    await act(async () => {
      fireEvent.submit(dialog);
    });
    expect(asks).toEqual([
      {
        canvasId: ids.canvasMain,
        nodeId: ids.image,
        tool: "tilt",
        params: { yaw: 12, pitch: 0 },
      },
    ]);
  });

  it("closes on Escape and leaves the node alone", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    const dialog = openTool("Split");
    expect(dialog.textContent).toContain("Divides the picture into pieces");
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => {});
    expect(screen.queryByTestId("picture-tool-dialog")).toBeNull();
    expect(useProjectStore.getState().moka!.canvas[0].nodes).toHaveLength(4);
    expect(useEditorStore.getState().selection.nodeIds).toEqual([ids.image]);
  });
});

describe("what a tool files on the card it was asked about", () => {
  it("files a cut as a candidate of the card and leaves the picture alone", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    const dialog = openTool("Crop");
    await showPicture(dialog, 64, 64);
    fireEvent.click(within(dialog).getByRole("button", { name: "16:9" }));

    await act(async () => {
      fireEvent.submit(dialog);
    });

    expect(asks).toEqual([
      {
        canvasId: ids.canvasMain,
        nodeId: ids.image,
        tool: "crop",
        params: { ratio: "16:9" },
      },
    ]);

    const canvas = useProjectStore.getState().moka!.canvas[0];
    // No card was added: the tool was asked about this one, so what it made is
    // another candidate for this one.
    expect(canvas.nodes).toHaveLength(4);
    const card = canvas.nodes.find((node) => node.id === ids.image)!;
    const slots = (card.data as { resultSlots?: unknown[] }).resultSlots ?? [];
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({
      assetId: "made-1",
      isPrimary: false,
      source: {
        kind: "local",
        tool: "crop",
        params: { ratio: "16:9" },
        fromAssetId: ids.assetImage,
      },
    });
    // The picture the card shows is the picture it was given.
    expect((card.data as { assetId?: string }).assetId).toBe(ids.assetImage);
    expect(
      useProjectStore.getState().moka!.resources.images.map((e) => e.id),
    ).toEqual([ids.assetImage, "made-1"]);

    // The dialog stays open on what it filed, each candidate with what made it.
    const filed = within(dialog).getByTestId("local-candidates");
    expect(filed.textContent).toContain("lake-cut.png");
    expect(filed.textContent).toContain("Made by Crop");
    expect(filed.textContent).toContain("from lake.png");

    // One step of history for the filing, and nothing queued to be sent again.
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useProjectStore.getState().pending).toHaveLength(0);
  });

  it("files one candidate per piece of a division", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    const dialog = openTool("Split");
    await showPicture(dialog, 64, 64);
    fireEvent.click(within(dialog).getByRole("button", { name: "3 × 3" }));
    expect(dialog.textContent).toContain("9 pieces");

    await act(async () => {
      fireEvent.submit(dialog);
    });

    expect(asks).toEqual([
      {
        canvasId: ids.canvasMain,
        nodeId: ids.image,
        tool: "split",
        params: { rows: 3, cols: 3 },
      },
    ]);
    const card = useProjectStore
      .getState()
      .moka!.canvas[0].nodes.find((node) => node.id === ids.image)!;
    const slots =
      (card.data as { resultSlots?: { assetId?: string }[] }).resultSlots ?? [];
    expect(slots.map((slot) => slot.assetId)).toEqual([
      "made-1",
      "made-2",
      "made-3",
      "made-4",
      "made-5",
      "made-6",
      "made-7",
      "made-8",
      "made-9",
    ]);
    expect(within(dialog).getAllByTestId("local-candidate-adopt")).toHaveLength(
      9,
    );
    // And the division is what the dialog comes up with next time.
    expect(useToolPrefs.getState().grid).toEqual({ rows: 3, cols: 3 });
    // Nothing was adopted by filing: the story's take is the reader's to move.
    expect(adoptions).toEqual([]);
  });

  it("asks the guard for exactly the candidate the reader picked", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    const dialog = openTool("Split");
    await showPicture(dialog, 64, 64);
    fireEvent.click(within(dialog).getByRole("button", { name: "2 × 2" }));

    await act(async () => {
      fireEvent.submit(dialog);
    });

    const buttons = within(dialog).getAllByTestId("local-candidate-adopt");
    await act(async () => {
      fireEvent.click(buttons[2]);
    });

    expect(adoptions).toEqual([
      {
        canvasId: ids.canvasMain,
        nodeIds: [ids.image],
        resultSlotId: "result-3",
      },
    ]);
  });

  it("shows the server's whole reason when it refuses, and writes nothing", async () => {
    const ids = goldenNodeIds();
    await selectPicture();
    refusing = true;
    const dialog = openTool("Split");
    await showPicture(dialog, 64, 64);
    fireEvent.click(within(dialog).getByRole("button", { name: "2 × 2" }));

    await act(async () => {
      fireEvent.submit(dialog);
    });

    const said = within(dialog).getByTestId("picture-tool-refused");
    expect(said.textContent).toContain("a card lists at most 24 results");
    expect(said.textContent).toContain("nodeId");
    // The card is exactly as it was, and nothing was recorded to undo.
    const card = useProjectStore
      .getState()
      .moka!.canvas[0].nodes.find((node) => node.id === ids.image)!;
    expect(card.data).toEqual({ assetId: ids.assetImage });
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(within(dialog).queryByTestId("local-candidates")).toBeNull();
  });
});
