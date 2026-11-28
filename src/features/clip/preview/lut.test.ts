import { describe, expect, it } from "vitest";
import { parseCubeLut } from "./lut";

function cube(size: number, rows = size * size * size): string {
  const lines = [`TITLE "test"`, `LUT_3D_SIZE ${size}`];
  for (let index = 0; index < rows; index += 1) {
    const r = (index % size) / (size - 1 || 1);
    const g = (Math.floor(index / size) % size) / (size - 1 || 1);
    const b = Math.floor(index / (size * size)) / (size - 1 || 1);
    lines.push(`${r} ${g} ${b}`);
  }
  return lines.join("\n");
}

describe("reading a .cube LUT", () => {
  it("reads a 3D table with red running fastest", () => {
    const lut = parseCubeLut(cube(32))!;
    expect(lut.size).toBe(32);
    expect(lut.data).toHaveLength(32 * 32 * 32 * 3);
    expect(Array.from(lut.data.slice(0, 3))).toEqual([0, 0, 0]);
    const last = (32 * 32 * 32 - 1) * 3;
    expect(Array.from(lut.data.slice(last, last + 3))).toEqual([1, 1, 1]);
  });

  it("refuses a table size the renderer does not read", () => {
    expect(parseCubeLut(cube(17))).toBeNull();
  });

  it("refuses a table whose row count disagrees with its size", () => {
    expect(parseCubeLut(cube(32, 32 * 32 * 32 - 1))).toBeNull();
  });

  it("refuses a 1D curve", () => {
    expect(parseCubeLut("LUT_1D_SIZE 32\n0 0 0\n1 1 1")).toBeNull();
  });
});
