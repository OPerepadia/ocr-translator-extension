import { describe, expect, it } from "vitest";
import { distanceToView, imagesInReach, nextImageIndex } from "./page-image-queue";

const view = { width: 1000, height: 800 };
const at = (x: number, y: number) => ({ x, y, width: 200, height: 200 });

describe("distanceToView", () => {
  it("is zero for a rect that overlaps the view", () => {
    expect(distanceToView(at(-100, 700), view)).toBe(0);
  });

  it("measures from the nearest edge", () => {
    expect(distanceToView(at(0, 1000), view)).toBe(200);
    expect(distanceToView(at(0, -500), view)).toBe(300);
    expect(distanceToView(at(1300, 1200), view)).toBe(500);
  });
});

describe("nextImageIndex", () => {
  it("picks an image on screen before one below it", () => {
    const images = [
      { rect: at(0, 2000), priority: 0, order: 1 },
      { rect: at(0, 300), priority: 0, order: 2 },
    ];
    expect(nextImageIndex(images, view)).toBe(1);
  });

  it("picks the nearer image, above or below", () => {
    const images = [
      { rect: at(0, 1400), priority: 0, order: 1 },
      { rect: at(0, -300), priority: 0, order: 2 },
    ];
    expect(nextImageIndex(images, view)).toBe(1);
  });

  it("picks an image the user asked about first", () => {
    const images = [
      { rect: at(0, 100), priority: 0, order: 1 },
      { rect: at(0, 5000), priority: 1, order: 2 },
    ];
    expect(nextImageIndex(images, view)).toBe(1);
  });

  it("picks the image found first among equals", () => {
    const images = [
      { rect: at(500, 100), priority: 0, order: 2 },
      { rect: at(0, 100), priority: 0, order: 1 },
    ];
    expect(nextImageIndex(images, view)).toBe(1);
  });

  it("picks the image the view shows most before a sliver above it", () => {
    const images = [
      { rect: at(0, -180), priority: 0, order: 1 },
      { rect: at(0, 300), priority: 0, order: 2 },
      { rect: at(0, 700), priority: 0, order: 3 },
    ];
    expect(nextImageIndex(images, view)).toBe(1);
  });

  it("counts an image that fills the view as fully shown", () => {
    const images = [
      { rect: at(0, 0), priority: 0, order: 1 },
      { rect: { x: 0, y: -500, width: 600, height: 3000 }, priority: 0, order: 2 },
    ];
    // Both are fully shown, so the one found first wins.
    expect(nextImageIndex(images, view)).toBe(0);
  });

  it("returns -1 without images", () => {
    expect(nextImageIndex([], view)).toBe(-1);
  });
});

describe("imagesInReach", () => {
  const image = (y: number, order: number, priority = 0) => ({
    rect: at(0, y),
    priority,
    order,
  });

  it("keeps images on screen and the nearest ones off screen", () => {
    const images = [
      image(100, 1),
      image(500, 2),
      image(1000, 3),
      image(-400, 4),
      image(3000, 5),
      image(5000, 6),
    ];
    expect([...imagesInReach(images, view, 2)].sort()).toEqual([0, 1, 2, 3]);
  });

  it("breaks ties by the order found", () => {
    const images = [image(1000, 2), image(-400, 1)];
    expect([...imagesInReach(images, view, 1)]).toEqual([1]);
  });

  it("keeps an image the user asked about", () => {
    const images = [image(1000, 1), image(9000, 2, 1)];
    expect([...imagesInReach(images, view, 0)]).toEqual([1]);
  });
});
