import { describe, expect, it } from "vitest";
import { fromCornerPosition, toCornerPosition } from "./toolbar-drag";

const view = { width: 1000, height: 600 };
const size = { width: 300, height: 40 };

describe("toCornerPosition", () => {
  it("keeps a toolbar by the corner it is nearest to", () => {
    expect(toCornerPosition({ x: 650, y: 500, ...size }, view)).toEqual({
      right: true,
      bottom: true,
      x: 50,
      y: 60,
    });
    expect(toCornerPosition({ x: 20, y: 30, ...size }, view)).toEqual({
      right: false,
      bottom: false,
      x: 20,
      y: 30,
    });
  });

  it("measures a toolbar dragged past an edge from that edge", () => {
    expect(toCornerPosition({ x: -40, y: 580, ...size }, view)).toEqual({
      right: false,
      bottom: true,
      x: 0,
      y: 0,
    });
  });
});

describe("fromCornerPosition", () => {
  it("puts the toolbar back at the same place", () => {
    const rect = { x: 650, y: 500, ...size };
    expect(fromCornerPosition(toCornerPosition(rect, view), size, view, 8)).toEqual({
      x: 650,
      y: 500,
    });
  });

  it("stays by its corner in a smaller window", () => {
    const position = { right: true, bottom: true, x: 50, y: 60 };
    expect(fromCornerPosition(position, size, { width: 600, height: 400 }, 8)).toEqual({
      x: 250,
      y: 300,
    });
  });

  it("stays inside the window", () => {
    const position = { right: false, bottom: false, x: 900, y: 0 };
    expect(fromCornerPosition(position, size, view, 8)).toEqual({ x: 692, y: 8 });
    // A window narrower than the toolbar shows its start.
    expect(
      fromCornerPosition(position, size, { width: 200, height: 600 }, 8),
    ).toEqual({ x: 8, y: 8 });
  });
});
