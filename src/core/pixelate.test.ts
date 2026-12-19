import { describe, expect, it } from 'vitest';
import { packRgba, type Rgba } from './color.ts';
import type { RgbaImage } from './image.ts';
import { countUsedColors, createPixelator, pixelateImage, usedColorsOnly, type PixelateOptions } from './pixelate.ts';

const RED = 0xff0000ff;
const GREEN = 0x00ff00ff;
const BLUE = 0x0000ffff;
const CLEAR = 0;

/** `rows` of colors, each pixel enlarged to `scale`×`scale`. */
function enlarged(rows: Rgba[][], scale: number): RgbaImage {
  const width = rows[0].length * scale;
  const height = rows.length * scale;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = rows[Math.floor(y / scale)][Math.floor(x / scale)];
      data.set([color >>> 24, (color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

const SPRITE = [
  [RED, GREEN, CLEAR],
  [BLUE, RED, RED],
];

function options(changes: Partial<PixelateOptions> = {}): PixelateOptions {
  return {
    width: 3,
    height: 2,
    sampling: 'average',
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

/** The colors of the pixels, by name. */
function colorsOf({ pixels, colors }: { pixels: Uint8Array; colors: Rgba[] }): Rgba[] {
  return Array.from(pixels, (index) => (index === 0 ? CLEAR : colors[index - 1]));
}

describe('pixelateImage', () => {
  it('shrinks enlarged pixel art back exactly, in any sampling', () => {
    for (const sampling of ['average', 'dominant', 'flat', 'nearest'] as const) {
      const result = pixelateImage(enlarged(SPRITE, 5), options({ sampling }));
      expect([result.width, result.height]).toEqual([3, 2]);
      expect(colorsOf(result), sampling).toEqual(SPRITE.flat());
    }
  });

  it('generates only colors it uses, dark to light', () => {
    const result = pixelateImage(enlarged(SPRITE, 2), options());
    expect(result.colors).toEqual([BLUE, RED, GREEN]);
  });

  it('maps to given colors, keeping all of them', () => {
    const colors = [0x000000ff, 0xc00000ff, 0xffffffff];
    const result = pixelateImage(enlarged(SPRITE, 2), options({ colors }));
    expect(result.colors).toEqual(colors);
    // Green and blue are nearest black; red, the dark red.
    expect(Array.from(result.pixels)).toEqual([2, 1, 0, 1, 2, 2]);
  });

  it('votes with given colors when sampling the dominant color', () => {
    // Each 2×2 cell: three pixels near blue and one red, which averages to purple.
    const source = enlarged([[0x1010e0ff, 0x1010e0ff], [0x1010e0ff, RED]], 1);
    const purple = 0x800080ff;
    const colors = [BLUE, RED, purple];
    expect(Array.from(pixelateImage(source, options({ width: 1, height: 1, colors, sampling: 'dominant' })).pixels)).toEqual([1]);
    expect(Array.from(pixelateImage(source, options({ width: 1, height: 1, colors, sampling: 'average' })).pixels)).toEqual([3]);
  });

  it('keeps thin opaque parts when sampling the dominant color, however their colors split', () => {
    // Four shades, each a generated color: the bottom row of cells holds one each.
    const shades = [0x804020ff, 0x904828ff, 0xa05030ff, 0xb05838ff];
    let state = 9;
    const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    // Cells of 10×10. Across the top row, a bar 7 pixels tall in random shades: no shade covers
    // as much of a cell as the 3 transparent rows below the bar.
    const rows = Array.from({ length: 20 }, (_, y) =>
      Array.from({ length: 40 }, (_, x) => (y < 7 ? shades[Math.floor(random() * 4)] : y < 10 ? CLEAR : shades[Math.floor(x / 10)])),
    );
    const result = pixelateImage(enlarged(rows, 1), options({ width: 4, height: 2, sampling: 'dominant' }));
    const [top, bottom] = [colorsOf(result).slice(0, 4), colorsOf(result).slice(4)];
    for (const color of top) expect(shades).toContain(color);
    expect(bottom).toEqual(shades);
  });

  it('gives an empty palette for an image with nothing opaque enough', () => {
    const result = pixelateImage(enlarged([[packRgba(255, 0, 0, 20)]], 2), options({ width: 1, height: 1 }));
    expect(result.colors).toEqual([]);
    expect(Array.from(result.pixels)).toEqual([0]);
  });

  it('thins an outline that came out doubled, keeping the pixels it covered more of', () => {
    const [dark, skin] = [0x1a1c2cff, 0xf4c8a0ff];
    // A 12×12 sprite in cells of 5: transparent around a dark ring, skin inside, crossed by a dark
    // line 7 pixels thick across rows 22–28, 3 of them in the 5th row of cells and 4 in the 6th.
    const rows = Array.from({ length: 60 }, (_, y) =>
      Array.from({ length: 60 }, (_, x) => {
        if (x < 5 || y < 5 || x >= 55 || y >= 55) return CLEAR;
        if (x < 10 || y < 10 || x >= 50 || y >= 50) return dark;
        return y >= 22 && y <= 28 ? dark : skin;
      }),
    );
    const source = enlarged(rows, 1);
    const base = options({ width: 12, height: 12, sampling: 'dominant', colors: [dark, skin] });
    const row = (result: { pixels: Uint8Array; colors: Rgba[] }, y: number) => colorsOf(result).slice(y * 12 + 2, y * 12 + 10);
    const doubled = pixelateImage(source, base);
    expect([row(doubled, 4), row(doubled, 5)]).toEqual([Array(8).fill(dark), Array(8).fill(dark)]);
    expect(doubled.outline).toBeUndefined();
    for (const outline of ['auto', 0x000000ff] as const) {
      const thinned = pixelateImage(source, { ...base, outline });
      expect(thinned.outline, String(outline)).toBe(dark);
      expect([row(thinned, 4), row(thinned, 5)], String(outline)).toEqual([Array(8).fill(skin), Array(8).fill(dark)]);
      // Only those pixels changed.
      expect(colorsOf(thinned).filter((color, i) => color !== colorsOf(doubled)[i])).toHaveLength(8);
    }
  });

  it('keeps the row of a stroke it covered more of when the same fill goes around its ends', () => {
    const [dark, skin] = [0x1a1c2cff, 0xf4c8a0ff];
    // A dark stroke across rows 20–27 inside the ring, short of it at both ends: all of the 5th row
    // of cells, 60% of the 6th; then the same down 2 pixels: 60% of the 5th, all of the 6th.
    const sprite = (top: number) =>
      enlarged(
        Array.from({ length: 60 }, (_, y) =>
          Array.from({ length: 60 }, (_, x) => {
            if (x < 5 || y < 5 || x >= 55 || y >= 55) return CLEAR;
            if (x < 10 || y < 10 || x >= 50 || y >= 50) return dark;
            return x >= 15 && x <= 44 && y >= top && y <= top + 7 ? dark : skin;
          }),
        ),
        1,
      );
    const settings = options({ width: 12, height: 12, sampling: 'dominant', colors: [dark, skin], outline: 'auto' });
    const row = (result: { pixels: Uint8Array; colors: Rgba[] }, y: number) => colorsOf(result).slice(y * 12 + 3, y * 12 + 9);
    const covered = pixelateImage(sprite(20), settings);
    expect([row(covered, 4), row(covered, 5)]).toEqual([Array(6).fill(dark), Array(6).fill(skin)]);
    const lower = pixelateImage(sprite(22), settings);
    expect([row(lower, 4), row(lower, 5)]).toEqual([Array(6).fill(skin), Array(6).fill(dark)]);
  });

  it('thins the color nearest the one asked for among those the image uses', () => {
    const [black, blue, peach] = [0x000000ff, 0x1d2b53ff, 0xffccaaff];
    // A doubled dark blue stroke on peach, mapped to a palette whose black goes unused.
    const rows = Array.from({ length: 60 }, (_, y) =>
      Array.from({ length: 60 }, (_, x) => (x < 5 || y < 5 || x >= 55 || y >= 55 ? CLEAR : x < 10 || y < 10 || x >= 50 || y >= 50 || (y >= 22 && y <= 28) ? blue : peach)),
    );
    const result = pixelateImage(enlarged(rows, 1), options({ width: 12, height: 12, sampling: 'dominant', colors: [black, blue, peach], outline: black }));
    expect(result.colors).toEqual([black, blue, peach]);
    expect(result.outline).toBe(blue);
    expect(colorsOf(result).slice(4 * 12 + 2, 4 * 12 + 10)).toEqual(Array(8).fill(peach));
    // With nothing painted, there's nothing to thin.
    const empty = pixelateImage(enlarged([[CLEAR, CLEAR]], 4), options({ width: 2, height: 1, colors: [black, blue], outline: black }));
    expect(empty.outline).toBeUndefined();
    expect(Array.from(empty.pixels)).toEqual([0, 0]);
  });

  it('keeps pieces of outline as large as asked when thinning it', () => {
    const [dark, skin, white] = [0x1a1c2cff, 0xf4c8a0ff, 0xffffffff];
    // A face with an eye 4 across and 5 down, enlarged, so sampling gives it back exactly.
    const face = ['.########.', '.#aaaaaa#.', '.#aa##aa#.', '.#aa#w#a#.', '.#a####a#.', '.#a####a#.', '.#aa##aa#.', '.#aaaaaa#.', '.########.'];
    const rows = face.map((row) => [...row].map((c) => ({ '.': CLEAR, '#': dark, a: skin, w: white })[c] as Rgba));
    const settings = options({ width: 10, height: 9, sampling: 'dominant', colors: [dark, skin, white], outline: 'auto' });
    const pixelate = createPixelator(enlarged(rows, 5));
    expect(colorsOf(pixelate(settings))).not.toEqual(rows.flat());
    expect(colorsOf(pixelate({ ...settings, outlineDetail: 5 }))).toEqual(rows.flat());
  });

  it('reports the remaining outline shade when the picked shade disappears against a similar background', () => {
    const [background, outer, inner, fill] = [0x1c1e2eff, 0x1a1c2cff, 0x191b2bff, 0xf4c8a0ff];
    const rows = Array.from({ length: 10 }, (_, y) =>
      Array.from({ length: 10 }, (_, x) => {
        const edge = Math.min(x, y, 9 - x, 9 - y);
        return edge === 0 ? background : edge === 1 ? outer : edge === 2 ? inner : fill;
      }),
    );
    const pixelate = createPixelator(enlarged(rows, 5));
    for (const outline of ['auto', inner] as const) {
      const result = pixelate(options({ width: 10, height: 10, sampling: 'dominant', outline }));
      expect(result.outline).toBe(outer);
      expect(colorsOf(result)).toEqual(rows.flat().map((c) => (c === inner ? fill : c)));
    }
  });

  it('refuses sizes a document can’t have', () => {
    const source = enlarged(SPRITE, 1);
    expect(() => pixelateImage(source, options({ width: 0 }))).toThrow(RangeError);
    expect(() => pixelateImage(source, options({ width: 2000 }))).toThrow(/too large/);
  });
});

describe('createPixelator', () => {
  it('gives the same results as pixelating afresh as the options change', () => {
    let state = 4;
    const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const source: RgbaImage = {
      width: 40,
      height: 30,
      data: Uint8ClampedArray.from({ length: 40 * 30 * 4 }, (_, i) => (i % 4 === 3 ? 255 : random() * 256)),
    };
    const pixelate = createPixelator(source);
    const steps: Partial<PixelateOptions>[] = [
      { width: 8, height: 6 },
      { width: 8, height: 6, dither: 'ordered' },
      { width: 8, height: 6, dither: 'diffusion', colorCount: 4 },
      { width: 10, height: 6, dither: 'diffusion', colorCount: 4 },
      { width: 10, height: 6, sampling: 'dominant', colorCount: 4 },
      { width: 10, height: 6, sampling: 'nearest', colors: [0x000000ff, 0xffffffff] },
      { width: 10, height: 6, sampling: 'flat', colorCount: 4 },
      { width: 10, height: 6, sampling: 'flat', colorCount: 4, flatness: 1, detail: 0 },
      { width: 10, height: 6, sampling: 'flat', colors: [0x000000ff, 0x808080ff, 0xffffffff] },
      { width: 10, height: 6, sampling: 'flat', colors: [0x000000ff, 0x808080ff, 0xffffffff], outline: 0x000000ff },
      { width: 10, height: 6, sampling: 'flat', colors: [0x000000ff, 0x808080ff, 0xffffffff], outline: 'auto' },
      { width: 10, height: 6, sampling: 'nearest', colorCount: 4, outline: 0x000000ff },
      { width: 10, height: 6, sampling: 'nearest', colorCount: 4, outline: 0x000000ff, outlineDetail: 6 },
      // 255 colors to generate, and black alone (0x000000ff, which is 255 too), both ways.
      { width: 8, height: 6, colorCount: 255 },
      { width: 8, height: 6, colors: [0x000000ff] },
      { width: 8, height: 6, colorCount: 255 },
      { width: 8, height: 6 },
    ];
    for (const step of steps) {
      expect(pixelate(options(step)), JSON.stringify(step)).toEqual(pixelateImage(source, options(step)));
    }
  });
});

describe('usedColorsOnly', () => {
  it('drops unused colors and renumbers pixels to match', () => {
    const image = { width: 3, height: 1, colors: [RED, GREEN, BLUE], pixels: Uint8Array.of(3, 0, 1) };
    const used = usedColorsOnly(image);
    expect(used.colors).toEqual([RED, BLUE]);
    expect(Array.from(used.pixels)).toEqual([2, 0, 1]);
    expect(countUsedColors(image)).toBe(2);
    const all = { ...image, pixels: Uint8Array.of(3, 2, 1) };
    expect(usedColorsOnly(all)).toBe(all);
  });
});
