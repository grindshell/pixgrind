import { blue, colorDistance, green, red, type Rgba } from './color.ts';
import type { IndexedImage, RgbaImage } from './image.ts';

/*
 * Outline thinning, a post-process for pixelated images. A source outline
 * thinner than a cell comes out 1 pixel thick where it falls inside a cell,
 * but 2 where it straddles two: doubled, unevenly. This finds the outline's
 * color and thins its doubled parts back to 1 pixel, as pixel art draws them.
 *
 * - Only pixels in a doubled part are removed: in a 2×2 block of outline
 *   pixels, or the corner of an L that a diagonal step would do instead
 *   (so lines come out pixel perfect). Outlines that are already thin keep
 *   their shape.
 * - Removing them keeps the outline's topology: a removed pixel must be
 *   simple (8-connected outline, 4-connected rest), so lines never break and
 *   areas they separate never merge. Line ends never go, so lines keep their
 *   length, and neither do pixels a straight line needs (the middle of a T).
 * - What stays put: dark areas in the outline's color (pixels in a 3×3 block
 *   of it), the silhouette (outline pixels touching the outside: transparency,
 *   or a background color filling most of the image's border), small details
 *   (pieces 3×3 or smaller, such as eyes, even touching a line at a corner;
 *   a larger size can be given for images drawn at more detail), and square
 *   corners. Silhouette
 *   pixels filling the inside corner between two straight lines (fillets) go
 *   to the outside, first.
 * - Of a doubled pair, the pixel whose cell the outline covered less goes
 *   first, judged from the cells' averages (the guide), smoothed along the
 *   line so straight lines don't zigzag. Without a guide, the top and left
 *   pixels go first.
 * - A removed pixel takes the color of most of its neighbors across the line.
 */

/** The 8 neighbors clockwise from the top: N, NE, E, SE, S, SW, W, NW. Bit `k` of a neighborhood is neighbor `k`. */
const RING = [
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
] as const;

/**
 * Per neighborhood (8 bits, `RING` order): bit 0 set when the center is
 * simple, its removal changing no 8-connected component of the outline and
 * no 4-connected component of the rest; the neighbor count above that.
 */
const NEIGHBORHOODS = neighborhoodTable();

function neighborhoodTable(): Uint8Array {
  const table = new Uint8Array(256);
  for (let bits = 0; bits < 256; bits++) {
    const on = (k: number) => (bits >> k) & 1;
    let neighbors = 0;
    for (let k = 0; k < 8; k++) neighbors += on(k);
    // Components among the ring alone (the center gone): the outline's 8-connected, the rest's 4-connected.
    const parent = Array.from({ length: 8 }, (_, k) => k);
    const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
    for (let i = 0; i < 8; i++) {
      for (let j = i + 1; j < 8; j++) {
        if (on(i) !== on(j)) continue;
        const dx = Math.abs(RING[i][0] - RING[j][0]);
        const dy = Math.abs(RING[i][1] - RING[j][1]);
        const touching = on(i) ? dx <= 1 && dy <= 1 : dx + dy === 1;
        if (touching) parent[find(i)] = find(j);
      }
    }
    const outline = new Set<number>();
    const rest = new Set<number>();
    for (let k = 0; k < 8; k++) {
      if (on(k)) outline.add(find(k));
      // Only the rest's parts that touch the center's sides join through it.
      else if (k % 2 === 0) rest.add(find(k));
    }
    table[bits] = (neighbors << 1) | (outline.size === 1 && rest.size === 1 ? 1 : 0);
  }
  return table;
}

const isSimple = (bits: number) => (NEIGHBORHOODS[bits] & 1) === 1;
const neighborCount = (bits: number) => NEIGHBORHOODS[bits] >> 1;

/**
 * Per neighborhood, 1 when the center is in a straight line (outline on two
 * opposite sides) that no parallel line beside it carries on, so removing it
 * would notch the line (the middle of a T, say).
 */
const STRAIGHT = Uint8Array.from({ length: 256 }, (_, bits) => {
  const all = (...ks: number[]) => ks.every((k) => (bits >> k) & 1);
  const vertical = all(0, 4) && !all(1, 2, 3) && !all(5, 6, 7);
  const horizontal = all(2, 6) && !all(7, 0, 1) && !all(3, 4, 5);
  return vertical || horizontal ? 1 : 0;
});

/** The neighbors are one unbroken run around the ring, of at most `length`. */
function oneRun(bits: number, length: number): boolean {
  if (bits === 0 || bits === 255 || neighborCount(bits) > length) return false;
  let starts = 0;
  for (let k = 0; k < 8; k++) if ((bits >> k) & 1 && !((bits >> ((k + 7) % 8)) & 1)) starts++;
  return starts === 1;
}

/** A color filling at least this share of the image's border is a background, around a figure. */
const BACKGROUND_SHARE = 0.75;

/**
 * Which labels are the outside, around a figure: transparency, and a
 * background color (see `BACKGROUND_SHARE`).
 */
export function outsideLabels(image: IndexedImage): Uint8Array {
  const { width, height, pixels } = image;
  const outside = new Uint8Array(256);
  outside[0] = 1;
  const counts = new Uint32Array(256);
  let border = 0;
  for (let y = 0; y < height; y++) {
    const step = y === 0 || y === height - 1 ? 1 : Math.max(1, width - 1);
    for (let x = 0; x < width; x += step) {
      counts[pixels[y * width + x]]++;
      border++;
    }
  }
  let background = 1;
  for (let label = 2; label < 256; label++) if (counts[label] > counts[background]) background = label;
  if (counts[background] >= BACKGROUND_SHARE * border) outside[background] = 1;
  return outside;
}

/** Each pixel is in a 3×3 block of pixels with its own value (a label, or whether it's outline). */
function inSolidBlock({ width, height, pixels }: IndexedImage): Uint8Array {
  const solid = new Uint8Array(width * height);
  // How far each pixel's label runs to the right, then which 3×3 blocks are whole.
  const run = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = width - 1; x >= 0; x--) {
      const p = y * width + x;
      run[p] = x < width - 1 && pixels[p + 1] === pixels[p] ? Math.min(3, run[p + 1] + 1) : 1;
    }
  }
  for (let y = 0; y + 2 < height; y++) {
    for (let x = 0; x + 2 < width; x++) {
      const p = y * width + x;
      const label = pixels[p];
      if (run[p] < 3 || pixels[p + width] !== label || run[p + width] < 3 || pixels[p + 2 * width] !== label || run[p + 2 * width] < 3) continue;
      for (let dy = 0; dy < 3; dy++) solid.fill(1, p + dy * width, p + dy * width + 3);
    }
  }
  return solid;
}

/** Brightness, 0–255, for telling which of two colors is darker. */
function lightness(color: Rgba): number {
  return 0.2126 * red(color) + 0.7152 * green(color) + 0.0722 * blue(color);
}

/** An outline is this much darker, on average, than the colors it borders inside the figure. */
const MIN_CONTRAST = 24;
/** The outline's color has at least this share of the silhouette's pixels. */
const MIN_SILHOUETTE_SHARE = 0.25;
/** At most this many candidate outlines are checked whole (each a pass over the image). */
const MAX_CANDIDATES = 8;

/**
 * The label of the image's outline color, or 0 when it seems to have none:
 * the color the silhouette's edge is mostly drawn in, if it runs as lines
 * there (not as solid areas) and is darker than what it borders inside.
 * Colors next to indistinguishable from it count as it (`outlineLabels`),
 * as when thinning. Without an outside to have a silhouette against
 * (transparency or a background, see `outsideLabels`), as in a tile or a
 * scene, there's none.
 */
export function findOutline(image: IndexedImage, colors: readonly Rgba[]): number {
  const { width, height, pixels } = image;
  const outside = outsideLabels(image);
  const isOutside = (label: number) => outside[label] === 1 || label > colors.length;
  // Each color's pixels on the silhouette's edge (touching the outside).
  const edge = new Float64Array(256);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const label = pixels[y * width + x];
      if (isOutside(label)) continue;
      for (let k = 0; k < 8; k += 2) {
        const nx = x + RING[k][0];
        const ny = y + RING[k][1];
        if (nx >= 0 && ny >= 0 && nx < width && ny < height && isOutside(pixels[ny * width + nx])) {
          edge[label]++;
          break;
        }
      }
    }
  }
  let silhouette = 0;
  for (let label = 1; label < 256; label++) silhouette += edge[label];

  // Candidates: colors whose group has enough of the silhouette, most first (then most of it themselves).
  const groups: Uint8Array[] = [];
  const groupEdge = new Float64Array(256);
  const candidates: number[] = [];
  for (let label = 1; label <= colors.length; label++) {
    if (outside[label]) continue;
    groups[label] = outlineLabels(colors, label, outside);
    for (let m = 1; m <= colors.length; m++) if (groups[label][m]) groupEdge[label] += edge[m];
    if (edge[label] > 0 && groupEdge[label] >= MIN_SILHOUETTE_SHARE * silhouette) candidates.push(label);
  }
  candidates.sort((a, b) => groupEdge[b] - groupEdge[a] || edge[b] - edge[a] || a - b);

  const light = new Float64Array(256);
  colors.forEach((color, i) => (light[i + 1] = lightness(color)));
  const checked: Uint8Array[] = [];
  for (const label of candidates) {
    const members = groups[label];
    if (checked.some((group) => group.every((v, i) => v === members[i]))) continue;
    if (checked.push(members) > MAX_CANDIDATES) break;
    if (isOutline(image, members, isOutside, light, groupEdge[label])) return label;
  }
  return 0;
}

/**
 * Whether the colors in `members` (with `edgeCount` pixels on the
 * silhouette's edge) run as lines there, at least half of them outside 3×3
 * blocks of the group, and are on average `MIN_CONTRAST` darker than what
 * they border inside (colors outside the group and not the outside).
 */
function isOutline(
  image: IndexedImage,
  members: Uint8Array,
  isOutside: (label: number) => boolean,
  light: Float64Array,
  edgeCount: number,
): boolean {
  const { width, height, pixels } = image;
  const solid = inSolidBlock({ width, height, pixels: pixels.map((label) => members[label]) });
  let thinEdge = 0;
  let contrast = 0;
  let borders = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const label = pixels[p];
      if (!members[label]) continue;
      let touchesOutside = false;
      for (let k = 0; k < 8; k += 2) {
        const nx = x + RING[k][0];
        const ny = y + RING[k][1];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const other = pixels[ny * width + nx];
        if (members[other]) continue;
        if (isOutside(other)) {
          touchesOutside = true;
        } else {
          contrast += light[other] - light[label];
          borders++;
        }
      }
      if (touchesOutside && !solid[p]) thinEdge++;
    }
  }
  return thinEdge * 2 >= edgeCount && borders > 0 && contrast / borders >= MIN_CONTRAST;
}

/**
 * The label, of those the image's pixels use, whose color is nearest `color`
 * (see `colorDistance`; ties to the lower label), or 0 when nothing is
 * painted. Unused colors (a given palette's) have no pixels to thin.
 */
export function nearestLabel(image: IndexedImage, colors: readonly Rgba[], color: Rgba): number {
  const used = new Uint8Array(256);
  for (let i = 0; i < image.pixels.length; i++) used[image.pixels[i]] = 1;
  let best = 0;
  let bestDistance = Infinity;
  for (let label = 1; label <= colors.length; label++) {
    if (!used[label]) continue;
    const d = colorDistance(colors[label - 1], color);
    if (d < bestDistance) {
      best = label;
      bestDistance = d;
    }
  }
  return best;
}

/**
 * Pieces of outline this small or smaller, across and down, are details
 * (eyes, buttons) and keep their shape, unless `thinOutline` is given another
 * size: sprites drawn at twice the detail have eyes 4 or 5 pixels across.
 */
export const DETAIL_SIZE = 3;
/** The largest detail size offered: a piece of outline larger than this is no detail. */
export const MAX_DETAIL_SIZE = 16;
/** How far along the line, in pixels, each pixel's coverage is averaged with its side's. */
const SMOOTHING = 2;
/** Coverages are compared in steps this fine, so tiny differences don't decide against a steady order. */
const COVERAGE_STEPS = 256;

/**
 * The image with its outline (pixels labeled `outline`) thinned to 1 pixel
 * where it's doubled (see the top of this file). `guide`, the cells'
 * averages at the image's size, says which pixel of a doubled pair the
 * outline covered more of; that one stays. Pieces of outline `detailSize`
 * or smaller across and down keep their shape (see `keepDetails`). Returns
 * new pixels.
 */
export function thinOutline(
  image: IndexedImage,
  outline: number,
  colors: readonly Rgba[],
  guide: RgbaImage | null = null,
  detailSize = DETAIL_SIZE,
): Uint8Array {
  const { width, height } = image;
  const count = width * height;
  const labels = image.pixels.slice();
  if (outline === 0) return labels;
  const outside = outsideLabels(image);
  // An explicit choice wins even when that label fills the border.
  outside[outline] = 0;
  const members = outlineLabels(colors, outline, outside);
  const mask = new Uint8Array(count);
  for (let p = 0; p < count; p++) mask[p] = members[labels[p]];

  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height;
  const at = (x: number, y: number) => (inside(x, y) ? mask[y * width + x] : 0);
  const neighborhood = (p: number) => {
    const x = p % width;
    const y = (p - x) / width;
    let bits = 0;
    for (let k = 0; k < 8; k++) bits |= at(x + RING[k][0], y + RING[k][1]) << k;
    return bits;
  };

  // What may go: doubled pixels, nothing else can.
  const isOutside = (x: number, y: number) => inside(x, y) && outside[labels[y * width + x]] === 1;
  const solid = inSolidBlock({ width, height, pixels: mask });
  const removable = new Uint8Array(count);
  const fillets = new Uint8Array(count);
  for (let p = 0; p < count; p++) {
    if (!mask[p] || solid[p]) continue;
    const x = p % width;
    const y = (p - x) / width;
    const bits = neighborhood(p);
    // The silhouette stays (pixels touching the outside or the image's edge), but for fillets.
    let edge = false;
    for (let k = 0; k < 8; k += 2) if (!inside(x + RING[k][0], y + RING[k][1]) || isOutside(x + RING[k][0], y + RING[k][1])) edge = true;
    if (edge) {
      if (fillet(x, y, at, isOutside)) removable[p] = fillets[p] = 1;
      continue;
    }
    removable[p] = doubled(bits) ? 1 : 0;
  }
  keepDetails(mask, width, height, removable, detailSize);

  // How much of each pixel's cell the outline covered, smoothed along its side of the line.
  const side = sidesOf(labels, mask, width, height);
  const coverage = guide ? coverages(guide, mask, side.color, colors[outline - 1], colors) : null;
  const keys = new Float64Array(count);
  for (let p = 0; p < count; p++) {
    if (!removable[p]) continue;
    // Fillets go first, so the lines they sit between stay straight.
    if (fillets[p]) keys[p] = -1;
    else if (coverage) keys[p] = Math.round(smoothed(coverage, removable, side, p, width, height) * COVERAGE_STEPS);
  }
  keepEnds(mask, removable, keys, width, height, neighborhood);

  // Weakest first, then top to bottom and left to right.
  const queue = new PixelQueue(keys);
  for (let p = 0; p < count; p++) if (removable[p]) queue.push(p);
  const votes = new Uint16Array(256);
  /** Fillets found as others go, removed before anything else. */
  const fresh: number[] = [];
  const tryRemove = (p: number) => {
    if (!mask[p] || !removable[p]) return;
    const x = p % width;
    const y = (p - x) / width;
    // An earlier fillet may have taken away one of this one's lines.
    if (fillets[p] && !fillet(x, y, at, isOutside)) {
      removable[p] = 0;
      return;
    }
    const bits = neighborhood(p);
    // Ends stay, so lines keep their length; and so do straight lines nothing beside them carries on, and square corners.
    if (neighborCount(bits) <= 1 || !isSimple(bits) || STRAIGHT[bits] || squareCorner(x, y, bits, at)) return;
    mask[p] = 0;
    labels[p] = fillFor(p, labels, mask, width, votes, guide, colors);
    for (let k = 0; k < 8; k++) {
      const nx = x + RING[k][0];
      const ny = y + RING[k][1];
      const q = ny * width + nx;
      if (!inside(nx, ny) || !mask[q]) continue;
      if (fillets[p] && k % 2 === 0) {
        // Its sides now touch the outside: the silhouette, which stays, unless that made a fillet.
        if (fillet(nx, ny, at, isOutside)) {
          removable[q] = fillets[q] = 1;
          fresh.push(q);
        } else {
          removable[q] = 0;
        }
      } else if (removable[q]) {
        // It may have become removable.
        queue.push(q);
      }
    }
    // So may a square corner whose arm this ended (`squareCorner` looks 2 pixels along them).
    for (let k = 0; k < 8; k += 2) {
      const nx = x + 2 * RING[k][0];
      const ny = y + 2 * RING[k][1];
      const q = ny * width + nx;
      if (inside(nx, ny) && mask[q] && removable[q]) queue.push(q);
    }
  };
  for (let p = queue.pop(); p >= 0; p = queue.pop()) {
    tryRemove(p);
    while (fresh.length > 0) tryRemove(fresh.pop() as number);
  }
  return labels;
}

/**
 * Colors this close to the outline's (in levels per channel, about) are
 * outline too: sampling can split one in two. Split outlines in generated
 * palettes are at most 3 levels apart; neighbors in a ramp of shades, which
 * mustn't merge into one, 10 or more.
 */
const SAME_OUTLINE = 6;

/** The chosen label and its near matches, excluding any match that serves as the background. */
export function outlineLabels(colors: readonly Rgba[], outline: number, outside?: Uint8Array): Uint8Array {
  const members = new Uint8Array(256);
  if (outline === 0) return members;
  const color = colors[outline - 1];
  colors.forEach((c, i) => {
    if (!outside?.[i + 1] && colorDistance(c, color) <= 9 * SAME_OUTLINE ** 2) members[i + 1] = 1;
  });
  members[outline] = 1;
  return members;
}

/**
 * A silhouette pixel filling the inside corner where two straight lines of
 * outline meet (a ladder's rung and rail), the outside on its two other
 * sides: it doubles both lines there, so it goes to the outside.
 */
function fillet(
  x: number,
  y: number,
  at: (x: number, y: number) => number,
  isOutside: (x: number, y: number) => boolean,
): boolean {
  for (let k = 0; k < 8; k += 2) {
    const [ax, ay] = RING[k];
    const [bx, by] = RING[(k + 2) % 8];
    if (!isOutside(x + ax, y + ay) || !isOutside(x + bx, y + by) || !isOutside(x + ax + bx, y + ay + by)) continue;
    // The lines: one running past the far side from b, along a; the other past the far side from a, along b.
    let lines = true;
    for (let j = -1; j <= 2 && lines; j++) {
      lines = at(x - bx + j * ax, y - by + j * ay) === 1 && at(x - ax + j * bx, y - ay + j * by) === 1;
    }
    if (lines) return true;
  }
  return false;
}

/** In a 2×2 block of outline, or the corner of an L whose diagonal is open: a doubled pixel. */
function doubled(bits: number): boolean {
  for (let k = 0; k < 8; k += 2) {
    const a = (bits >> k) & 1;
    const diagonal = (bits >> (k + 1)) & 1;
    const b = (bits >> ((k + 2) % 8)) & 1;
    if (a && b && diagonal) return true;
  }
  // An L: exactly two sides, at a right angle, the diagonal between them open.
  const sides = [0, 2, 4, 6].filter((k) => (bits >> k) & 1);
  return sides.length === 2 && (sides[1] - sides[0]) % 4 !== 0 && !((bits >> (sides[0] === 0 && sides[1] === 6 ? 7 : sides[0] + 1)) & 1);
}

/**
 * A right-angle corner of thin lines (open inside and out) with arms of at
 * least 2 both ways: drawn square on purpose.
 */
function squareCorner(x: number, y: number, bits: number, at: (x: number, y: number) => number): boolean {
  for (let k = 0; k < 8; k += 2) {
    const [ax, ay] = RING[k];
    const [bx, by] = RING[(k + 2) % 8];
    const opposite = (k + 4) % 8;
    const open = !((bits >> opposite) & 1) && !((bits >> ((k + 6) % 8)) & 1) && !((bits >> ((k + 5) % 8)) & 1) && !((bits >> (k + 1)) & 1);
    if (open && (bits >> k) & 1 && (bits >> ((k + 2) % 8)) & 1 && at(x + 2 * ax, y + 2 * ay) && at(x + 2 * bx, y + 2 * by)) return true;
  }
  return false;
}

/**
 * Leaves details as they are: pieces of outline no larger than `size`
 * across and down, on their own (8-connected), or dots (4-connected, with a
 * 2×2 block) touching the rest at one corner only, where it doesn't carry on
 * straight past them: an eye drawn next to a line of the face, not the end of
 * a line.
 */
function keepDetails(mask: Uint8Array, width: number, height: number, removable: Uint8Array, size: number): void {
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 1;
  /** Piece `id`, of `members`, is a dot (see above). */
  const dot = (members: number[], id: number) => {
    let block = false;
    let line = false;
    let [left, right, top, bottom] = [width, -1, height, -1];
    for (const p of members) {
      const x = p % width;
      const y = (p - x) / width;
      if (at(x + 1, y) && at(x, y + 1) && at(x + 1, y + 1)) block = true;
      for (let k = 1; k < 8; k += 2) {
        const [dx, dy] = RING[k];
        const [cx, cy] = [x + dx, y + dy];
        // What it touches at a corner (not this piece's, so not along a side).
        if (!at(cx, cy) || piece[cy * width + cx] === id) continue;
        [left, right, top, bottom] = [Math.min(left, cx), Math.max(right, cx), Math.min(top, cy), Math.max(bottom, cy)];
        if (at(cx + dx, cy + dy) && at(cx + 2 * dx, cy + 2 * dy)) line = true;
      }
    }
    return block && !line && right >= 0 && right - left <= 1 && bottom - top <= 1;
  };
  const piece = new Int32Array(mask.length);
  for (const sides of [false, true]) {
    const steps = sides ? [0, 2, 4, 6] : [0, 1, 2, 3, 4, 5, 6, 7];
    piece.fill(-1);
    const stack: number[] = [];
    const members: number[] = [];
    let id = 0;
    for (let start = 0; start < mask.length; start++, id++) {
      if (!mask[start] || piece[start] >= 0) continue;
      piece[start] = id;
      stack.push(start);
      members.length = 0;
      let [left, right, top, bottom] = [width, -1, height, -1];
      while (stack.length > 0) {
        const p = stack.pop() as number;
        members.push(p);
        const x = p % width;
        const y = (p - x) / width;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
        for (const k of steps) {
          const nx = x + RING[k][0];
          const ny = y + RING[k][1];
          const q = ny * width + nx;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height || !mask[q] || piece[q] >= 0) continue;
          piece[q] = id;
          stack.push(q);
        }
      }
      if (right - left >= size || bottom - top >= size) continue;
      if (sides && !dot(members, id)) continue;
      for (const p of members) removable[p] = 0;
    }
  }
}

/**
 * Keeps one pixel of each line end, so thinning doesn't wear lines down from
 * their ends. Ends, as first found: a pixel whose neighbors are one run of 1
 * or 2 (a thin line's end), or of 3 around a side (a bump on an edge); and
 * pixels side by side whose neighbors are runs of 3 around a corner (a
 * doubled line's end, both its pixels). Such a pixel alone is the corner of
 * a step in a doubled staircase, which the line carries on past. Of each
 * end, if none of it is kept already, the pixel the outline covered most
 * stays (ties: the last).
 */
function keepEnds(
  mask: Uint8Array,
  removable: Uint8Array,
  keys: Float64Array,
  width: number,
  height: number,
  neighborhood: (p: number) => number,
): void {
  // 2: an end on its own; 1: one when touching another.
  const end = new Uint8Array(mask.length);
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    const bits = neighborhood(p);
    if (oneRun(bits, 2) || (oneRun(bits, 3) && aroundSide(bits))) end[p] = 2;
    else if (oneRun(bits, 3)) end[p] = 1;
  }
  const seen = new Uint8Array(mask.length);
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!end[start] || seen[start]) continue;
    seen[start] = 1;
    stack.push(start);
    let kept = false;
    let best = -1;
    let size = 0;
    let alone = false;
    while (stack.length > 0) {
      const p = stack.pop() as number;
      size++;
      if (end[p] === 2) alone = true;
      if (!removable[p]) kept = true;
      else if (best < 0 || keys[p] > keys[best] || (keys[p] === keys[best] && p > best)) best = p;
      const x = p % width;
      const y = (p - x) / width;
      // Side by side: across a doubled line, not along a staircase.
      for (let k = 0; k < 8; k += 2) {
        const nx = x + RING[k][0];
        const ny = y + RING[k][1];
        const q = ny * width + nx;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height || !end[q] || seen[q]) continue;
        seen[q] = 1;
        stack.push(q);
      }
    }
    if (!kept && best >= 0 && (alone || size > 1)) removable[best] = 0;
  }
}

/** Neighbors that are a run of 3 centered on a side (not a corner): the center sits on an edge. */
function aroundSide(bits: number): boolean {
  for (let k = 0; k < 8; k += 2) if (bits === ((1 << k) | (1 << ((k + 1) % 8)) | (1 << ((k + 7) % 8)))) return true;
  return false;
}

/** Which side of the line each outline pixel lies on (see `sidesOf`). */
interface Sides {
  /** The region (4-connected, of pixels that aren't outline) most of its side neighbors are in, ties to the first; -1 where none. */
  region: Int32Array;
  /** That neighbor's label; 0 where none. */
  color: Uint8Array;
  /** Which way it faces: bits N 1, E 2, S 4, W 8 for side neighbors that aren't outline. */
  facing: Uint8Array;
}

function sidesOf(labels: Uint8Array, mask: Uint8Array, width: number, height: number): Sides {
  const regions = new Int32Array(labels.length).fill(-1);
  const stack: number[] = [];
  let next = 0;
  for (let start = 0; start < labels.length; start++) {
    if (mask[start] || regions[start] >= 0) continue;
    regions[start] = next;
    stack.push(start);
    while (stack.length > 0) {
      const p = stack.pop() as number;
      const x = p % width;
      for (const q of [p - width, p + width, x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1]) {
        if (q < 0 || q >= labels.length || mask[q] || regions[q] >= 0) continue;
        regions[q] = next;
        stack.push(q);
      }
    }
    next++;
  }
  const region = new Int32Array(labels.length).fill(-1);
  const color = new Uint8Array(labels.length);
  const facing = new Uint8Array(labels.length);
  for (let p = 0; p < labels.length; p++) {
    if (!mask[p]) continue;
    const x = p % width;
    const y = (p - x) / width;
    const near: number[] = [];
    if (y > 0) near.push(p - width);
    if (x < width - 1) near.push(p + 1);
    if (y < height - 1) near.push(p + width);
    if (x > 0) near.push(p - 1);
    if (y > 0 && !mask[p - width]) facing[p] |= 1;
    if (x < width - 1 && !mask[p + 1]) facing[p] |= 2;
    if (y < height - 1 && !mask[p + width]) facing[p] |= 4;
    if (x > 0 && !mask[p - 1]) facing[p] |= 8;
    let bestVotes = 0;
    for (const q of near) {
      if (mask[q]) continue;
      const votes = near.filter((r) => regions[r] === regions[q]).length;
      if (votes > bestVotes) {
        bestVotes = votes;
        region[p] = regions[q];
        color[p] = labels[q];
      }
    }
  }
  return { region, color, facing };
}

/** sRGB channel value → linear light. */
const LINEAR = Float64Array.from({ length: 256 }, (_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

/**
 * How much of each outline pixel's cell the outline covered, 0–1: its
 * average taken as a mix of the outline's color and its side's, in linear
 * light (as `averageResample` mixes). 1 where it has no side, and 0.5 where
 * the two colors are alike.
 */
function coverages(guide: RgbaImage, mask: Uint8Array, side: Uint8Array, o: Rgba, colors: readonly Rgba[]): Float64Array {
  const coverage = new Float64Array(mask.length);
  const [or, og, ob] = [LINEAR[red(o)], LINEAR[green(o)], LINEAR[blue(o)]];
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    const s = side[p];
    if (s === 0 || s > colors.length) {
      coverage[p] = 1;
      continue;
    }
    const c = colors[s - 1];
    const [cr, cg, cb] = [LINEAR[red(c)], LINEAR[green(c)], LINEAR[blue(c)]];
    const g = p * 4;
    const [mr, mg, mb] = [LINEAR[guide.data[g]], LINEAR[guide.data[g + 1]], LINEAR[guide.data[g + 2]]];
    const span = (or - cr) ** 2 + (og - cg) ** 2 + (ob - cb) ** 2;
    coverage[p] = span < 1e-6 ? 0.5 : Math.min(1, Math.max(0, ((mr - cr) * (or - cr) + (mg - cg) * (og - cg) + (mb - cb) * (ob - cb)) / span));
  }
  return coverage;
}

/**
 * The pixel's coverage averaged with the removable outline pixels near it on
 * the same side of the line: next to the same region, in the same color,
 * facing the same way. (A stroke with open ends has the same region on both
 * sides; only which way they face tells its two rows apart.)
 */
function smoothed(
  coverage: Float64Array,
  removable: Uint8Array,
  side: Sides,
  p: number,
  width: number,
  height: number,
): number {
  const x = p % width;
  const y = (p - x) / width;
  let sum = 0;
  let n = 0;
  for (let dy = -SMOOTHING; dy <= SMOOTHING; dy++) {
    for (let dx = -SMOOTHING; dx <= SMOOTHING; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      const q = ny * width + nx;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height || !removable[q]) continue;
      if (side.region[q] !== side.region[p] || side.color[q] !== side.color[p] || !(side.facing[q] & side.facing[p])) continue;
      sum += coverage[q];
      n++;
    }
  }
  return n > 0 ? sum / n : coverage[p];
}

/**
 * The label a removed outline pixel takes: the one most of its side
 * neighbors (no longer outline) have; ties go to the one nearest the
 * guide's color there, else the lowest.
 */
function fillFor(
  p: number,
  labels: Uint8Array,
  mask: Uint8Array,
  width: number,
  votes: Uint16Array,
  guide: RgbaImage | null,
  colors: readonly Rgba[],
): number {
  // A removed pixel never lies on the image's edge (those stay), so all four sides exist.
  const sides = [p - width, p + 1, p + width, p - 1];
  for (const q of sides) if (!mask[q]) votes[labels[q]]++;
  let best = 0;
  let bestVotes = 0;
  let bestDistance = Infinity;
  for (const q of sides) {
    if (mask[q]) continue;
    const label = labels[q];
    const v = votes[label];
    const d = guide && label > 0 && label <= colors.length ? guideDistance(guide, p, colors[label - 1]) : label;
    if (v > bestVotes || (v === bestVotes && d < bestDistance)) {
      best = label;
      bestVotes = v;
      bestDistance = d;
    }
  }
  for (const q of sides) votes[labels[q]] = 0;
  return best;
}

function guideDistance(guide: RgbaImage, p: number, color: Rgba): number {
  const g = p * 4;
  return (guide.data[g] - red(color)) ** 2 + (guide.data[g + 1] - green(color)) ** 2 + (guide.data[g + 2] - blue(color)) ** 2;
}

/** A binary heap of pixels, least key first, ties to the lower pixel. A pixel may be in it more than once. */
class PixelQueue {
  private readonly keys: Float64Array;
  private heap = new Int32Array(64);
  private size = 0;

  constructor(keys: Float64Array) {
    this.keys = keys;
  }

  private less(a: number, b: number): boolean {
    return this.keys[a] < this.keys[b] || (this.keys[a] === this.keys[b] && a < b);
  }

  push(p: number): void {
    if (this.size === this.heap.length) {
      const grown = new Int32Array(this.heap.length * 2);
      grown.set(this.heap);
      this.heap = grown;
    }
    let i = this.size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(p, this.heap[parent])) break;
      this.heap[i] = this.heap[parent];
      i = parent;
    }
    this.heap[i] = p;
  }

  /** The least pixel, or -1 when empty. */
  pop(): number {
    if (this.size === 0) return -1;
    const top = this.heap[0];
    const last = this.heap[--this.size];
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= this.size) break;
      if (child + 1 < this.size && this.less(this.heap[child + 1], this.heap[child])) child++;
      if (!this.less(this.heap[child], last)) break;
      this.heap[i] = this.heap[child];
      i = child;
    }
    this.heap[i] = last;
    return top;
  }
}
