import { describe, expect, it } from 'vitest';
import { blue, green, red, type Rgba } from './color.ts';
import type { IndexedImage, RgbaImage } from './image.ts';
import { findOutline, outlineLabels, outsideLabels, thinOutline } from './outline.ts';

const DARK = 0x1a1c2cff;
const SKIN = 0xf4d6a0ff;
const GREEN = 0x5a9a40ff;
const WHITE = 0xffffffff;
/** Next to indistinguishable from `DARK`. */
const DARK_TOO = 0x1c1e2eff;
/** Labels by character: `.` transparent, `#` the outline, then fills. */
const KEYS = '.#abw%';
const COLORS = [DARK, SKIN, GREEN, WHITE, DARK_TOO];

function image(rows: string[]): IndexedImage {
  const width = rows[0].length;
  return { width, height: rows.length, pixels: Uint8Array.from(rows.join(''), (c) => KEYS.indexOf(c)) };
}

function show({ width, pixels }: { width: number; pixels: Uint8Array }): string[] {
  return Array.from({ length: pixels.length / width }, (_, y) => Array.from(pixels.subarray(y * width, (y + 1) * width), (label) => KEYS[label]).join(''));
}

function thinned(rows: string[], guide: RgbaImage | null = null, detailSize?: number): string[] {
  const source = image(rows);
  return show({ width: source.width, pixels: thinOutline(source, 1, COLORS, guide, detailSize) });
}

/** sRGB → linear light, and back. */
const linear = (v: number) => ((v / 255) <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const srgb = (c: number) => Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255);

/** `share` of `a` mixed with `b` in linear light, as `averageResample` mixes a cell's pixels. */
function mix(a: Rgba, b: Rgba, share: number): [number, number, number] {
  return [red, green, blue].map((channel) => srgb(share * linear(channel(a)) + (1 - share) * linear(channel(b)))) as [number, number, number];
}

/**
 * A guide (the cells' averages) from rows like the image's, where `A` and
 * `B` are cells half outline and half `a` or `b`.
 */
function guideOf(rows: string[]): RgbaImage {
  const width = rows[0].length;
  const data = new Uint8ClampedArray(width * rows.length * 4);
  [...rows.join('')].forEach((c, i) => {
    if (c === '.') return;
    const rgb = c === 'A' ? mix(DARK, SKIN, 0.5) : c === 'B' ? mix(DARK, GREEN, 0.5) : mix(COLORS[KEYS.indexOf(c) - 1], DARK, 1);
    data.set([...rgb, 255], i * 4);
  });
  return { width, height: rows.length, data };
}

/** 8-connected pieces of outline and 4-connected pieces of everything else. */
function pieces({ width, pixels }: { width: number; pixels: Uint8Array }, outline: Uint8Array): [number, number] {
  const height = pixels.length / width;
  const count = (inSet: (p: number) => boolean, steps: number[][]) => {
    const seen = new Uint8Array(pixels.length);
    let n = 0;
    for (let start = 0; start < pixels.length; start++) {
      if (seen[start] || !inSet(start)) continue;
      n++;
      seen[start] = 1;
      const stack = [start];
      while (stack.length > 0) {
        const p = stack.pop() as number;
        const x = p % width;
        const y = (p - x) / width;
        for (const [dx, dy] of steps) {
          const q = (y + dy) * width + x + dx;
          if (x + dx < 0 || y + dy < 0 || x + dx >= width || y + dy >= height || seen[q] || !inSet(q)) continue;
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    return n;
  };
  const sides = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const all = [...sides, [1, 1], [1, -1], [-1, 1], [-1, -1]];
  return [count((p) => outline[pixels[p]] === 1, all), count((p) => outline[pixels[p]] === 0, sides)];
}

describe('findOutline', () => {
  const SPRITE = [
    '............',
    '...######...',
    '..#aaaaaa#..',
    '.#aabbbbaa#.',
    '.#aab##baa#.',
    '.#aabbbbaa#.',
    '..#aaaaaa#..',
    '...######...',
    '............',
  ];

  it('finds the dark color the silhouette is drawn in', () => {
    expect(findOutline(image(SPRITE), COLORS)).toBe(1);
  });

  it('finds it against a plain background too', () => {
    expect(findOutline(image(SPRITE.map((row) => row.replaceAll('.', 'w'))), COLORS)).toBe(1);
    expect(outsideLabels(image(SPRITE.map((row) => row.replaceAll('.', 'w'))))[KEYS.indexOf('w')]).toBe(1);
  });

  it('keeps a nearly identical background separate when finding and thinning a doubled outline', () => {
    // % and # would normally count as one outline, but % fills the border.
    const ring = [
      '%%%%%%%%',
      '%######%',
      '%######%',
      '%##aa##%',
      '%##aa##%',
      '%######%',
      '%######%',
      '%%%%%%%%',
    ];
    expect(findOutline(image(ring), COLORS)).toBe(1);
    expect(thinned(ring)).toEqual([
      '%%%%%%%%',
      '%######%',
      '%#aaaa#%',
      '%#aaaa#%',
      '%#aaaa#%',
      '%#aaaa#%',
      '%######%',
      '%%%%%%%%',
    ]);
  });

  it('finds none in a figure without one', () => {
    expect(findOutline(image(SPRITE.map((row) => row.replaceAll('#', 'a'))), COLORS)).toBe(0);
  });

  it('finds none when the dark color is a solid area rather than lines', () => {
    const blob = [
      '............',
      '..########..',
      '.##########.',
      '.####aa####.',
      '.####aa####.',
      '.##########.',
      '..########..',
      '............',
    ];
    expect(findOutline(image(blob), COLORS)).toBe(0);
  });

  it('finds none without an outside, as in a tile', () => {
    const tile = ['aaa#bbb#aaa#', 'aaa#bbb#aaa#', '############', 'bbb#aaa#bbb#', 'bbb#aaa#bbb#', '############'];
    expect(findOutline(image(tile), COLORS)).toBe(0);
  });
});

describe('outlineLabels', () => {
  it('counts colors next to indistinguishable from the outline as outline', () => {
    const members = outlineLabels(COLORS, 1);
    expect([...members.subarray(0, 6)]).toEqual([0, 1, 0, 0, 0, 1]);
    // But not the next shade in a ramp, about 10 levels away.
    expect([...outlineLabels([DARK, 0x24282fff], 1).subarray(0, 3)]).toEqual([0, 1, 0]);
  });

  it('finds an outline split between next to indistinguishable colors, as it thins them', () => {
    // A ring drawn 2 thick, its outer row in one dark and its inner row in the other: the outer
    // dark borders only the inner one inside, and the inner one never touches the outside.
    const ring = [
      '..........',
      '.########.',
      '.#%%%%%%#.',
      '.#%wwww%#.',
      '.#%wwww%#.',
      '.#%wwww%#.',
      '.#%wwww%#.',
      '.#%%%%%%#.',
      '.########.',
      '..........',
    ];
    expect(findOutline(image(ring), COLORS)).toBe(1);
    expect(thinned(ring)).toEqual([
      '..........',
      '.########.',
      '.#wwwwww#.',
      '.#wwwwww#.',
      '.#wwwwww#.',
      '.#wwwwww#.',
      '.#wwwwww#.',
      '.#wwwwww#.',
      '.########.',
      '..........',
    ]);
  });
});

describe('thinOutline', () => {
  const LINE = [
    'aaaaaaaaaaaa',
    'aaaaaaaaaaaa',
    'a##########a',
    'b##########b',
    'bbbbbbbbbbbb',
    'bbbbbbbbbbbb',
  ];

  it('keeps the pixel of a doubled pair the outline covered more of', () => {
    const top = guideOf(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'a##########a', 'bBBBBBBBBBBb', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb']);
    expect(thinned(LINE, top)).toEqual([
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'a##########a',
      'bbbbbbbbbbbb',
      'bbbbbbbbbbbb',
      'bbbbbbbbbbbb',
    ]);
    const bottom = guideOf(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aAAAAAAAAAAa', 'b##########b', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb']);
    expect(thinned(LINE, bottom)).toEqual([
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'b##########b',
      'bbbbbbbbbbbb',
      'bbbbbbbbbbbb',
    ]);
  });

  it('tells the two sides of a stroke apart when the same fill goes around its ends', () => {
    const stroke = ['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aa########aa', 'aa########aa', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb'];
    const top = guideOf(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aa########aa', 'aaAAAAAAAAaa', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb']);
    expect(thinned(stroke, top)).toEqual([
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'aa########aa',
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'bbbbbbbbbbbb',
      'bbbbbbbbbbbb',
    ]);
    const bottom = guideOf(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aaAAAAAAAAaa', 'aa########aa', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb']);
    expect(thinned(stroke, bottom)).toEqual([
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'aaaaaaaaaaaa',
      'aa########aa',
      'aaaaaaaaaaaa',
      'bbbbbbbbbbbb',
      'bbbbbbbbbbbb',
    ]);
  });

  it('removes the top and left of a pair first without a guide', () => {
    expect(thinned(LINE)).toEqual(['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'b##########b', 'bbbbbbbbbbbb', 'bbbbbbbbbbbb']);
  });

  it('keeps the silhouette, thinning from inside', () => {
    const square = [
      '..........',
      '.########.',
      '.########.',
      '.##aaaa##.',
      '.##aaaa##.',
      '.##aaaa##.',
      '.##aaaa##.',
      '.########.',
      '.########.',
      '..........',
    ];
    expect(thinned(square)).toEqual([
      '..........',
      '.########.',
      '.#aaaaaa#.',
      '.#aaaaaa#.',
      '.#aaaaaa#.',
      '.#aaaaaa#.',
      '.#aaaaaa#.',
      '.#aaaaaa#.',
      '.########.',
      '..........',
    ]);
  });

  it('leaves thin lines, dark areas, small details and square corners as they are', () => {
    const sprite = [
      '................',
      '.##############.',
      '.#aaaaaaaaaaaa#.',
      '.#a##aaa###aaa#.',
      '.#a##aaa###aaa#.',
      '.#aaaaaa###aaa#.',
      '.#aaaaaaaaaaaa#.',
      '.#aa######aaaa#.',
      '.#aa#bbbb#aaaa#.',
      '.#aa######aaaa#.',
      '.#aaaaaaaaaaaa#.',
      '.##############.',
      '................',
    ];
    expect(thinned(sprite)).toEqual(sprite);
  });

  it('keeps dots that touch a line at one corner, but not the ends of lines', () => {
    // An eye at a doubled brow's corner keeps its shape; the brow is thinned.
    expect(thinned(['aaaaaaaaaaaa', 'aa##aaaaaaaa', 'aa##aaaaaaaa', 'aaaa#######a', 'bbbb#######b', 'bbbbbbbbbbbb'])).toEqual([
      'aaaaaaaaaaaa',
      'aa##aaaaaaaa',
      'aa##aaaaaaaa',
      'aaaa#aaaaaaa',
      'bbbbb######b',
      'bbbbbbbbbbbb',
    ]);
    // A thick diagonal line's last step, the line carrying on past its corner, is thinned with the rest.
    expect(thinned(['aaaaaaaaaa', 'a##aaaaaaa', 'b##aaaaaaa', 'bbb##aaaaa', 'bbb##aaaaa', 'bbbbb##aaa', 'bbbbb##aaa', 'bbbbbbbaaa'])).toEqual([
      'aaaaaaaaaa',
      'aaaaaaaaaa',
      'b##aaaaaaa',
      'bbb#aaaaaa',
      'bbbb#aaaaa',
      'bbbbb#aaaa',
      'bbbbbb#aaa',
      'bbbbbbbaaa',
    ]);
  });

  it('keeps details as large as it is told to', () => {
    // An eye 4 across and 5 down, as sprites drawn at twice the detail have: too large for a detail
    // at first, so it's thinned like a doubled line, hollow, and its glint spreads.
    const face = [
      '..........',
      '.########.',
      '.#aaaaaa#.',
      '.#aa##aa#.',
      '.#aa#w#a#.',
      '.#a####a#.',
      '.#a####a#.',
      '.#aa##aa#.',
      '.#aaaaaa#.',
      '.########.',
      '..........',
    ];
    const hollow = [
      '..........',
      '.########.',
      '.#aaaaaa#.',
      '.#aaa#aa#.',
      '.#aa#w#a#.',
      '.#aa#w#a#.',
      '.#aa###a#.',
      '.#aaaaaa#.',
      '.#aaaaaa#.',
      '.########.',
      '..........',
    ];
    expect(thinned(face)).toEqual(hollow);
    expect(thinned(face, null, 4)).toEqual(hollow);
    expect(thinned(face, null, 5)).toEqual(face);
  });

  it('rechecks square corners whose arms were cut short, so a second run changes nothing', () => {
    // The corner at the top left of the hook is square until the pixel below its arm goes.
    const hook = ['##########', '#aaaaaaaa#', '#a###aaaa#', '#a#aaaaaa#', '#a##aaaaa#', '#aa#aaaaa#', '#aaaaaaaa#', '##########'];
    const once = thinned(hook);
    expect(once).toEqual(['##########', '#aaaaaaaa#', '#aa##aaaa#', '#a#aaaaaa#', '#aa#aaaaa#', '#aa#aaaaa#', '#aaaaaaaa#', '##########']);
    expect(thinned(once)).toEqual(once);
  });

  it('makes staircases pixel perfect, keeping their ends', () => {
    const stairs = ['aaaaaaaa', 'a##aaaaa', 'bb##aaaa', 'bbb##aaa', 'bbbb##aa', 'bbbbbbaa'];
    expect(thinned(stairs)).toEqual(['aaaaaaaa', 'a#aaaaaa', 'bb#aaaaa', 'bbb#aaaa', 'bbbb##aa', 'bbbbbbaa']);
  });

  it('keeps lines straight where others meet them, sending fillets in the corners outside', () => {
    // A ladder's rung between its rails: the rung's outline is doubled against the rails, and its top
    // corners are filled in. The rails' outlines are whole; the rung's ends cover half their cells.
    const ladder = [
      '.#ab#......#ab#.',
      '.#ab#......#ab#.',
      '.#ab##....##ab#.',
      '.#ab########ab#.',
      '.#ab##aaaa##ab#.',
      '.#ab##bbbb##ab#.',
      '.#ab########ab#.',
      '.#ab#......#ab#.',
    ];
    const guide = guideOf([
      '.#ab#......#ab#.',
      '.#ab#......#ab#.',
      '.#ab##....##ab#.',
      '.#ab########ab#.',
      '.#ab#AaaaaA#ab#.',
      '.#ab#BbbbbB#ab#.',
      '.#ab########ab#.',
      '.#ab#......#ab#.',
    ]);
    expect(thinned(ladder, guide)).toEqual([
      '.#ab#......#ab#.',
      '.#ab#......#ab#.',
      '.#ab#......#ab#.',
      '.#ab########ab#.',
      '.#ab#aaaaaa#ab#.',
      '.#ab#bbbbbb#ab#.',
      '.#ab########ab#.',
      '.#ab#......#ab#.',
    ]);
  });

  it('thins outlines split between next to indistinguishable colors', () => {
    expect(thinned(['aaaaaaaa', 'a######a', 'b%%%%%%b', 'bbbbbbbb'])).toEqual(['aaaaaaaa', 'aaaaaaaa', 'b%%%%%%b', 'bbbbbbbb']);
  });

  it('never treats the outline as the outside, even when it fills the border', () => {
    const framed = ['########', '#aaaaaa#', '#a##aaa#', '#a##aaa#', '#aaaaaa#', '########'];
    expect(outsideLabels(image(framed))[1]).toBe(1);
    expect(thinned(framed)).toEqual(framed);
  });

  it('keeps the pieces of outline and of the rest, changes only outline pixels, and leaves nothing to thin again', () => {
    let state = 11;
    const random = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const outline = outlineLabels(COLORS, 1);
    for (let run = 0; run < 150; run++) {
      const width = 8 + Math.floor(random() * 24);
      const height = 8 + Math.floor(random() * 24);
      const pixels = new Uint8Array(width * height);
      // Rectangles of any label, and rings of outline 2 thick.
      for (let k = 0; k < 12; k++) {
        const label = Math.floor(random() * 4);
        const [x0, y0] = [Math.floor(random() * width), Math.floor(random() * height)];
        const [w, h] = [1 + Math.floor(random() * 10), 1 + Math.floor(random() * 10)];
        const ring = random() < 0.5;
        for (let y = y0; y < Math.min(height, y0 + h); y++) {
          for (let x = x0; x < Math.min(width, x0 + w); x++) {
            const edge = Math.min(x - x0, y - y0, x0 + w - 1 - x, y0 + h - 1 - y) < 2;
            if (!ring) pixels[y * width + x] = label;
            else if (edge) pixels[y * width + x] = 1;
          }
        }
      }
      const guide =
        random() < 0.5
          ? null
          : { width, height, data: Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i % 4 === 3 ? 255 : random() * 256)) };
      const source = { width, height, pixels };
      const result = { width, height, pixels: thinOutline(source, 1, COLORS, guide) };
      expect(pieces(result, outline), `run ${run}`).toEqual(pieces(source, outline));
      for (let p = 0; p < pixels.length; p++) {
        if (result.pixels[p] === pixels[p]) continue;
        expect(outline[pixels[p]], `run ${run} pixel ${p}`).toBe(1);
        // Each removed pixel takes the color of a side neighbor that isn't outline.
        const x = p % width;
        const y = (p - x) / width;
        const neighbors = [
          [x - 1, y],
          [x + 1, y],
          [x, y - 1],
          [x, y + 1],
        ].filter(([nx, ny]) => nx >= 0 && ny >= 0 && nx < width && ny < height);
        expect(neighbors.map(([nx, ny]) => result.pixels[ny * width + nx]), `run ${run} pixel ${p}`).toContain(result.pixels[p]);
        expect(outline[result.pixels[p]]).toBe(0);
      }
      expect(show({ width, pixels: thinOutline(result, 1, COLORS, null) }), `run ${run}`).toEqual(show(result));
    }
  });
});
