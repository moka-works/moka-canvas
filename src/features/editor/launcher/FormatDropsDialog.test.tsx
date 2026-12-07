// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FormatDropReport } from "../../../api/projects";
import { FormatDropsDialog } from "./FormatDropsDialog";

afterEach(cleanup);

const report: FormatDropReport = {
  droppedNodes: 1,
  droppedEdges: 1,
  droppedFields: 2,
  issues: [
    {
      kind: "field",
      canvasId: "canvas-1",
      nodeId: "node-1",
      field: "story",
      reason: "invalidField",
    },
  ],
};

describe("the old canvas format report", () => {
  it("lists the dropped part with its original reason and stays until continued", () => {
    const onClose = vi.fn();
    render(<FormatDropsDialog onClose={onClose} report={report} />);

    expect(screen.getByTestId("format-drops-dialog")).toBeTruthy();
    expect(screen.getByText("node-1")).toBeTruthy();
    expect(screen.getByText("invalidField")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("can return to the launcher before the sanitized document is shown", () => {
    const onCancel = vi.fn();
    render(
      <FormatDropsDialog
        onCancel={onCancel}
        onClose={() => {}}
        report={report}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to launcher" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
