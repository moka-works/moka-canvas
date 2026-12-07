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
import { projectsApi, runsApi } from "../../api";
import type { GenerationSpec, RunRecord } from "../../shared/domain";
import {
  buildGenerationMokaFile,
  generationNodeIds,
} from "../../shared/domain/fixtures";
import { PromptPanel } from "./components/PromptPanel";
import { gridConstraint, withGridConstraint } from "./interactions/localRework";
import { useAppStore } from "./stores/appStore";
import { useEditorStore } from "./stores/editorStore";
import { useHistoryStore } from "./stores/historyStore";
import { useProjectStore } from "./stores/projectStore";
import { useRunStore } from "./stores/runStore";

const ids = generationNodeIds();

/** A run record as the server would answer a start with. */
function run(): RunRecord {
  return {
    id: "run-1",
    projectId: ids.project,
    canvasId: ids.canvas,
    requestedNodeIds: [ids.image],
    status: "running",
    executorKey: "provider",
    graphHash: "graph",
    parameters: {},
    steps: [{ nodeId: ids.image, status: "running" }],
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** The generation spec the document holds for the image card. */
function spec(): GenerationSpec | undefined {
  const moka = useProjectStore.getState().moka;
  const node = moka?.canvas[0].nodes.find((entry) => entry.id === ids.image);
  return (node?.data as { generation?: GenerationSpec }).generation;
}

beforeEach(() => {
  useProjectStore.getState().hydrate({
    root: "/tmp/grid",
    moka: buildGenerationMokaFile(),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useHistoryStore.getState().clear();
  useRunStore.setState({ runs: [], starting: false, error: null });
  useAppStore.setState({ toasts: [] });
  useEditorStore.setState({
    selection: { nodeIds: [ids.image], edgeIds: [] },
    promptPanel: { nodeId: ids.image, focus: false },
    gridChoices: {},
    pictureTool: null,
  });
  // The editor's own autosave would answer a command batch; nothing here is
  // about what the server does with it.
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(
    async (revision) => ({
      revision: revision + 1,
      updatedAt: "2026-01-01T00:00:02.000Z",
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
});

async function openPanel() {
  render(<PromptPanel />);
  return screen.findByTestId("prompt-panel");
}

describe("asking a picture card for a grid", () => {
  it("adds the one constraint sentence and runs once", async () => {
    const start = vi.spyOn(runsApi, "start").mockResolvedValue(run());
    const panel = await openPanel();
    const before = spec()!.prompt;

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "2 × 2" }));
    });

    expect(spec()?.prompt).toBe(withGridConstraint(before, 2, 2));
    expect(spec()?.prompt).toContain(gridConstraint(2, 2));
    // One ordinary run of this one card: no planning call, no second ask.
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(ids.canvas, [ids.image], undefined);
    expect(useEditorStore.getState().gridChoices[ids.image]).toEqual({
      rows: 2,
      cols: 2,
    });
  });

  it("offers the same sentence again when pressed twice", async () => {
    vi.spyOn(runsApi, "start").mockResolvedValue(run());
    const panel = await openPanel();
    const before = spec()!.prompt;

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "3 × 3" }));
    });
    const once = spec()!.prompt;
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "3 × 3" }));
    });

    expect(once).toBe(withGridConstraint(before, 3, 3));
    expect(spec()?.prompt).toBe(once);
  });
});
