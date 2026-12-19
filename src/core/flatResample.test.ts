import { describe, expect, it } from 'vitest';
import { packRgba, type Rgba } from './color.ts';
import type { RgbaImage } from './image.ts';
import { pixelateImage, type PixelateOptions } from './pixelate.ts';

const RED = 0xff0000ff;
const BLUE = 0x0000ffff;
const PURPLE = 0x800080ff;
const LIGHT = 0xdcdcdcff;
const DARK = 0x282828ff;
const MID = 0x828282ff;

/** A `width`×`height` image colored by `colorAt`. */
function image(width: number, height: number, colorAt: (x: number, y: number) => Rgba): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = colorAt(x, y);
      data.set([color >>> 24, (color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

function options(changes: Partial<PixelateOptions>): PixelateOptions {
  return {
    width: 1,
    height: 1,
    sampling: 'flat',
    colors: null,
    colorCount: 16,
    dither: 'none',
    ditherStrength: 1,
    flatness: 0.5,
    detail: 0.5,
    outline: 'off',
    ...changes,
  };
}

function colorsOf({ pixels, colors }: { pixels: Uint8Array; colors: Rgba[] }): Rgba[] {
  return Array.from(pixels, (index) => (index === 0 ? 0 : colors[index - 1]));
}

/** Pixels with none of their 8 neighbors the same. */
function isolated({ width, height, pixels }: { width: number; height: number; pixels: Uint8Array }): number {
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let alone = true;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if ((dx || dy) && x + dx >= 0 && y + dy >= 0 && x + dx < width && y + dy < height) {
            if (pixels[(y + dy) * width + x + dx] === pixels[y * width + x]) alone = false;
          }
        }
      }
      if (alone) count++;
    }
  }
  return count;
}

/** Deterministic noise in [-1, 1). */
function noise(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 30 - 1;
}

describe('flat sampling', () => {
  it('gives edges the color covering most of each pixel, not an in-between one', () => {
    // The second pixel's cell: one third red, two thirds blue, which averages to purple.
    const source = image(6, 3, (x) => (x < 4 ? RED : BLUE));
    const colors = [RED, BLUE, PURPLE];
    expect(colorsOf(pixelateImage(source, options({ width: 2, colors, sampling: 'average' })))).toEqual([RED, PURPLE]);
    expect(colorsOf(pixelateImage(source, options({ width: 2, colors })))).toEqual([RED, BLUE]);
  });

  it('evens out noise into flat areas', () => {
    // Gray halfway between two palette colors, with noise: the averages fall either side.
    const random = noise(7);
    const source = image(80, 80, () => {
      const v = Math.round(128 + random() * 40);
      return packRgba(v, v, v);
    });
    const colors = [0x646464ff, 0x9c9c9cff];
    const average = pixelateImage(source, options({ width: 20, height: 20, colors, sampling: 'average' }));
    const flat = pixelateImage(source, options({ width: 20, height: 20, colors }));
    expect(isolated(average)).toBeGreaterThan(10);
    expect(isolated(flat)).toBe(0);
  });

  it('keeps thin lines with detail, which coverage alone would lose', () => {
    // A dark line a sixth of a cell wide across a light area.
    const source = image(60, 60, (_, y) => (y === 26 || y === 27 ? DARK : LIGHT));
    const colors = [DARK, MID, LIGHT];
    const row = (detail: number) =>
      colorsOf(pixelateImage(source, options({ width: 5, height: 5, colors, detail }))).slice(10, 15);
    expect(row(0)).toEqual(Array(5).fill(LIGHT));
    expect(row(0.5)).toEqual(Array(5).fill(DARK));
  });

  it('keeps a feature in a color the palette only roughly has, among many close colors', () => {
    // A band covering most of a row of pixels, far from every color of a palette crowded with greens.
    const green = (t: number) => packRgba(107 + t * 62, 122 + t * 58, 58 + t * 48);
    const source = image(60, 60, (x, y) => (y >= 24 && y < 34 ? packRgba(42, 32, 24) : green(x / 59)));
    const olive = packRgba(76, 78, 44);
    const colors = [...Array.from({ length: 12 }, (_, i) => green(i / 11)), olive];
    const row = colorsOf(pixelateImage(source, options({ width: 5, height: 5, colors }))).slice(10, 15);
    expect(row).toEqual(Array(5).fill(olive));
  });

  it('moves generated colors to the areas they stand for', () => {
    // Cells straddle the edge, so the averages (and colors generated from them) blend.
    const source = image(35, 10, (x) => (x < 17 ? RED : BLUE));
    const average = pixelateImage(source, options({ width: 5, height: 2, colorCount: 2, sampling: 'average' }));
    expect(average.colors).not.toEqual([BLUE, RED]);
    const flat = pixelateImage(source, options({ width: 5, height: 2, colorCount: 2 }));
    expect(flat.colors).toEqual([BLUE, RED]);
    // The middle cell is 3/7 red.
    expect(colorsOf(flat).slice(0, 5)).toEqual([RED, RED, BLUE, BLUE, BLUE]);
  });

  it('keeps given colors as they are, all of them', () => {
    const source = image(35, 10, (x) => (x < 17 ? RED : BLUE));
    const colors = [0xe00000ff, 0x0000e0ff, PURPLE];
    expect(pixelateImage(source, options({ width: 5, height: 2, colors })).colors).toEqual(colors);
  });

  it('is never dithered', () => {
    const random = noise(3);
    const source = image(40, 30, () => packRgba(random() * 128 + 128, random() * 128 + 128, 90));
    const plain = pixelateImage(source, options({ width: 10, height: 6, colorCount: 4 }));
    for (const dither of ['ordered', 'diffusion'] as const) {
      expect(pixelateImage(source, options({ width: 10, height: 6, colorCount: 4, dither }))).toEqual(plain);
    }
  });

  it('makes what lies off the image transparent', () => {
    const source = image(4, 4, () => RED);
    const result = pixelateImage(source, options({ width: 2, region: { x: -4, y: 0, width: 8, height: 4 } }));
    expect(colorsOf(result)).toEqual([0, RED]);
  });

  it('keeps an opaque shape where it covers most of a pixel, against transparency', () => {
    // A bar covering seven tenths of two rows of pixels, on a clear background,
    // in noisy colors: their votes split, but together they cover more.
    const random = noise(11);
    const source = image(30, 50, (_, y) => (y >= 13 && y < 27 ? packRgba(200 + random() * 50, 60 + random() * 40, 40) : 0));
    const result = pixelateImage(source, options({ width: 3, height: 5, colorCount: 4 }));
    const opaqueRows = [0, 1, 2, 3, 4].filter((y) => result.pixels.slice(y * 3, y * 3 + 3).every((index) => index !== 0));
    expect(opaqueRows).toEqual([1, 2]);
    expect(result.pixels.filter((index, i) => index !== 0 && (i < 3 || i >= 9)).length).toBe(0);
  });
});
