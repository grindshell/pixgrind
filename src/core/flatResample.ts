import { alpha, blue, green, packRgba, red, type Rgba } from './color.ts';
import type { RgbaImage } from './image.ts';
import { ALPHA_THRESHOLD, paletteSpread, type ColorMatcher } from './quantize.ts';
import { axisCover, checkSize, wholeImage, type AxisCover, type SourceRegion } from './resample.ts';

/*
 * Flat sampling: a second pass over a first pixelation (cells averaged, then
 * matched to the nearest colors) that compares it with the original image,
 * for the flat colors and clean edges of hand-made pixel art.
 *
 * - Each pixel takes the color that stands for the most of its cell, rather
 *   than the one nearest the cell's average, so edges get no in-between
 *   colors.
 * - Source pixels unlike the first pass around them count for more (the range
 *   kernel of Weber et al.'s detail-preserving downscaling, 2016), so thin
 *   lines and small highlights can still win their cells.
 * - Pixels pay for differing from neighbors whose first-pass colors are alike
 *   (a contrast-sensitive Potts term, minimized by iterated conditional
 *   modes from each pixel's own best color), so noise inside an area evens
 *   out while real edges stay put.
 * - Generated colors then move to the middle of the source pixels they stand
 *   for, and the pixels are chosen again.
 *
 * Colors still come from the averages, so a thin detail keeps its own color
 * only when the palette has one near it.
 *
 * Distances are `colorDistance`'s (redmean), divided by 9 so they read as a
 * squared difference per channel, as `paletteSpread` measures palette gaps.
 */

export interface FlatSettings {
  /** 0–1: how strongly pixels even out with neighbors that looked alike in the first pass. */
  flatness: number;
  /** 0–1: how much source pixels unlike their surroundings count, keeping thin lines and small details. */
  detail: number;
}

/** The first pass, at the result's size, over the same region. */
export interface FirstPass {
  /** The image averaged (`averageResample`). */
  averaged: RgbaImage;
  /** Its pixels' nearest colors (`quantizeImage`, undithered): 0 for transparent, else 1-based. */
  pixels: Uint8Array;
  /** Matches to the colors; `matcher.colors` are the colors. */
  matcher: ColorMatcher;
}

/** A source pixel this far from a color, in palette gaps, no longer counts as that color at all. */
const REACH = 1.5;
/**
 * An opaque pixel taken as transparent, or the reverse, costs this many times
 * the most a color mismatch does: enough that how much of a cell is opaque
 * decides whether it is, even when no color fits its pixels well.
 */
const ALPHA_MISS = 4;
/**
 * Source pixels out of every candidate color's reach count for none of them
 * while they make up less than the first share of a cell's opaque pixels,
 * and fully for their nearest from the second, in between in between.
 */
const FAR_SHARES = [0.25, 0.75] as const;
/** Neighbors whose first-pass colors differ by about this many palette gaps pull on each other much less. */
const CONTRAST = 1;
/** The smallest palette gap assumed, for palettes of one color or very close ones. */
const MIN_GAP = 8;
/**
 * At flatness 1, a pixel unlike all 8 of its neighbors, which all looked
 * like it in the first pass, pays this many times what a color standing for
 * none of its cell costs. Neighbors that looked different pull less (see
 * `pulls`), so details that stand out survive.
 */
const MAX_SMOOTHING = 2;
/** The power deviations are raised to at detail 1. */
const MAX_DETAIL = 2;
/** Added to deviations, so source pixels just like their surroundings still count. */
const DETAIL_FLOOR = 1e-3;
/** Choosing pixels and moving generated colors, this many times over. */
const ROUNDS = 3;
/** Sweeps over the pixels per round at most; they usually settle in a few, and later sweeps visit few pixels. */
const SWEEPS = 20;

const NEIGHBORS = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
] as const;

/**
 * Flat pixels for `first`'s size over `image` (or `region` of it), in
 * `first.matcher.colors`. With `refine` (for generated colors) the colors
 * move too, and come back without duplicates, sorted dark to light as
 * `generatePalette` sorts them; otherwise they're returned unchanged. Never
 * dithered.
 */
export function flatResample(
  image: RgbaImage,
  first: FirstPass,
  settings: FlatSettings,
  refine: boolean,
  region: SourceRegion = wholeImage(image),
): { pixels: Uint8Array; colors: Rgba[] } {
  const { width, height } = first.averaged;
  checkSize(width, height, region);
  const count = width * height;
  const columns = axisCover(image.width, width, region.x, region.width);
  const rows = axisCover(image.height, height, region.y, region.height);
  const source = image.data;
  let colors: Rgba[] = [...first.matcher.colors];

  const gap = Math.max(MIN_GAP, paletteSpread(colors));
  const reach = (REACH * gap) ** 2;
  const miss = ALPHA_MISS * reach;
  const beta = (MAX_SMOOTHING * settings.flatness * reach) / NEIGHBORS.length;
  const lambda = MAX_DETAIL * settings.detail;
  const epsilon = 1e-9 * reach;

  const guide = blurred(first.averaged).data;
  const weighing: Weighing = { guide, detail: lambda === 0 ? null : detailWeights(lambda), kept: null };
  weighing.kept = keptWeights(image, columns, rows, weighing);

  // Each pixel chooses among transparency and, around it, the first pass's
  // colors and the colors most of each cell's source pixels are nearest.
  const top = topVotes(image, columns, rows, first.matcher, weighing);
  const { starts, labels: candidates } = candidateSets(width, height, first.pixels, top);

  // Per label: its color and alpha's part of the distance (as in `colorMatcher`).
  const pr = new Float64Array(256);
  const pg = new Float64Array(256);
  const pb = new Float64Array(256);
  const pa = new Float64Array(256);
  const setColors = () =>
    colors.forEach((color, i) => {
      pr[i + 1] = red(color);
      pg[i + 1] = green(color);
      pb[i + 1] = blue(color);
      pa[i + 1] = (255 - alpha(color)) ** 2 / 3;
    });

  /**
   * What each candidate costs each pixel: how much of its cell (weighted) it
   * fails to stand for. A source pixel costs a color its distance, up to
   * `reach`, so an edge's two sides count for their own colors rather than a
   * blend, and stray pixels far from every color (texture, noise) have no
   * say. But where such pixels make up most of a cell, they're a feature in
   * a color the palette only roughly has (a dark line among many close
   * greens): then they're taken as halfway in reach of their nearest
   * candidate, so they count for it (see `FAR_SHARES`). Transparency is
   * every pixel's first candidate, and costs the same for every opaque one,
   * so it's added up apart.
   */
  const costs = new Float64Array(candidates.length);
  /** The far pixels' costs, so taken. */
  const rescued = new Float64Array(candidates.length);
  const totals = new Float64Array(count);
  const clear = new Float64Array(count);
  const far = new Float64Array(count);
  const misfits = new Float64Array(256);
  const { detail, kept } = weighing;
  const measure = () => {
    costs.fill(0);
    rescued.fill(0);
    totals.fill(0);
    clear.fill(0);
    far.fill(0);
    // Each output pixel's cell, a row of cells at a time, as in `averageResample`.
    let n = 0;
    for (let y = 0; y < height; y++) {
      for (let k = rows.starts[y], sy = rows.first[y]; k < rows.starts[y + 1]; k++, sy++) {
        const wy = rows.weights[k];
        const row = sy * image.width;
        for (let x = 0; x < width; x++) {
          const p = y * width + x;
          const from = starts[p] + 1;
          const to = starts[p + 1];
          for (let j = columns.starts[x], sx = columns.first[x]; j < columns.starts[x + 1]; j++, sx++, n++) {
            const o = (row + sx) * 4;
            const w = kept ? kept[n] : weightOf(source, o, p, columns.weights[j] * wy, weighing);
            totals[p] += w;
            if (source[o + 3] < ALPHA_THRESHOLD) {
              clear[p] += w;
              continue;
            }
            const r = source[o];
            const g = source[o + 1];
            const b = source[o + 2];
            let nearest = Infinity;
            for (let i = from; i < to; i++) {
              const c = candidates[i];
              const d = distance(r, g, b, pr[c], pg[c], pb[c]) + pa[c];
              misfits[i - from] = d;
              if (d < nearest) nearest = d;
            }
            if (nearest <= reach) {
              for (let i = from; i < to; i++) costs[i] += w * Math.min(reach, misfits[i - from]);
              continue;
            }
            // Out of every candidate's reach: as if halfway in the nearest's.
            far[p] += w;
            const shift = nearest - reach / 2;
            for (let i = from; i < to; i++) rescued[i] += w * Math.min(reach, misfits[i - from] - shift);
          }
        }
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        // The part of the cell off the image is transparent.
        const off = 1 - rows.covered[y] * columns.covered[x];
        if (off > 1e-9) {
          const w = detail ? off * detail[weightIndex(guide[p * 4 + 3] / 255)] : off;
          totals[p] += w;
          clear[p] += w;
        }
        const opaque = totals[p] - clear[p];
        // How much the far pixels count for their nearest colors: by their share of the opaque ones.
        const share = opaque > 0 ? far[p] / opaque : 0;
        const rescue = Math.min(1, Math.max(0, (share - FAR_SHARES[0]) / (FAR_SHARES[1] - FAR_SHARES[0])));
        costs[starts[p]] = opaque * miss;
        for (let i = starts[p] + 1; i < starts[p + 1]; i++) {
          costs[i] += clear[p] * miss + rescue * rescued[i] + (1 - rescue) * far[p] * reach;
        }
        for (let i = starts[p]; i < starts[p + 1]; i++) costs[i] /= totals[p];
      }
    }
  };

  const pixels = first.pixels.slice();
  const pull = pulls(first.averaged, gap);
  const offsets = NEIGHBORS.map(([dx, dy]) => dy * width + dx);
  /**
   * Starts each pixel at the candidate standing for the most of its cell,
   * ties going to its first-pass color. Evening out then starts from there:
   * from the first pass, a thin line its pixels missed could only appear all
   * at once, which settling one pixel at a time never does.
   */
  const choose = () => {
    for (let p = 0; p < count; p++) {
      let best = -1;
      for (let i = starts[p]; i < starts[p + 1]; i++) if (candidates[i] === pixels[p]) best = i;
      for (let i = starts[p]; i < starts[p + 1]; i++) if (costs[i] < costs[best] - epsilon) best = i;
      pixels[p] = candidates[best];
    }
  };

  const counts = new Float64Array(256);
  let active = new Uint8Array(count);
  let next = new Uint8Array(count);
  /**
   * Moves each pixel to its cheapest candidate, given its neighbors, until
   * none moves. Ties keep the current one. After the first sweep, only pixels
   * whose neighbors (or selves) moved are visited again.
   */
  const settle = () => {
    active.fill(1);
    for (let sweep = 0; sweep < SWEEPS; sweep++) {
      let changed = 0;
      next.fill(0);
      for (let p = 0; p < count; p++) {
        if (active[p] === 0) continue;
        // Neighbors off the result have no pull, so their offsets are never read.
        let n = 0;
        for (let e = 0; e < 8; e++) {
          const w = pull[p * 8 + e];
          if (w === 0) continue;
          counts[pixels[p + offsets[e]]] += w;
          n += w;
        }
        const current = pixels[p];
        let best = current;
        let bestCost = Infinity;
        for (let i = starts[p]; i < starts[p + 1]; i++) {
          if (candidates[i] === current) bestCost = costs[i] + beta * (n - counts[current]);
        }
        for (let i = starts[p]; i < starts[p + 1]; i++) {
          const c = candidates[i];
          const cost = costs[i] + beta * (n - counts[c]);
          if (cost < bestCost - epsilon) {
            best = c;
            bestCost = cost;
          }
        }
        for (let e = 0; e < 8; e++) if (pull[p * 8 + e] !== 0) counts[pixels[p + offsets[e]]] = 0;
        if (best !== current) {
          pixels[p] = best;
          changed++;
          // Pulls go both ways, so these are the pixels whose costs it changed.
          next[p] = 1;
          for (let e = 0; e < 8; e++) if (pull[p * 8 + e] !== 0) next[p + offsets[e]] = 1;
        }
      }
      if (changed === 0) break;
      [active, next] = [next, active];
    }
  };

  /**
   * Moves each color to the average of the source pixels it stands for: in
   * its pixels' cells, those within reach and nearer it than the cell's other
   * candidates (so the other side of an edge doesn't pull it back to a blend).
   */
  const refineColors = () => {
    const sums = new Float64Array(colors.length * 4);
    for (let y = 0; y < height; y++) {
      for (let k = rows.starts[y], sy = rows.first[y]; k < rows.starts[y + 1]; k++, sy++) {
        const wy = rows.weights[k];
        const row = sy * image.width;
        for (let x = 0; x < width; x++) {
          const p = y * width + x;
          const c = pixels[p];
          if (c === 0) continue;
          const s = (c - 1) * 4;
          for (let j = columns.starts[x], sx = columns.first[x]; j < columns.starts[x + 1]; j++, sx++) {
            const o = (row + sx) * 4;
            if (source[o + 3] < ALPHA_THRESHOLD) continue;
            const r = source[o];
            const g = source[o + 1];
            const b = source[o + 2];
            const own = distance(r, g, b, pr[c], pg[c], pb[c]) + pa[c];
            if (own >= reach) continue;
            let nearest = true;
            for (let i = starts[p] + 1; i < starts[p + 1] && nearest; i++) {
              const other = candidates[i];
              if (other !== c && distance(r, g, b, pr[other], pg[other], pb[other]) + pa[other] < own) nearest = false;
            }
            if (!nearest) continue;
            const cover = columns.weights[j] * wy;
            sums[s] += source[o] * cover;
            sums[s + 1] += source[o + 1] * cover;
            sums[s + 2] += source[o + 2] * cover;
            sums[s + 3] += cover;
          }
        }
      }
    }
    colors = colors.map((color, i) => meanOr(sums, i, color));
  };

  const rounds = refine ? ROUNDS : 1;
  for (let round = 0; ; round++) {
    setColors();
    measure();
    if (round === 0) choose();
    settle();
    if (round === rounds - 1) break;
    refineColors();
  }
  return refine ? darkToLight(pixels, colors) : { pixels, colors };
}

/** The average color in `sums` (red, green, blue, weight) at entry `i`, with `color`'s alpha; `color` when nothing's there. */
function meanOr(sums: Float64Array, i: number, color: Rgba): Rgba {
  const t = sums[i * 4 + 3];
  if (t === 0) return color;
  return packRgba(Math.round(sums[i * 4] / t), Math.round(sums[i * 4 + 1] / t), Math.round(sums[i * 4 + 2] / t), alpha(color));
}

/** `colorDistance` without alpha, divided by 9: about the squared difference per channel. */
function distance(r: number, g: number, b: number, r2: number, g2: number, b2: number): number {
  const redMean = (r + r2) / 2;
  const dr = r - r2;
  const dg = g - g2;
  const db = b - b2;
  return ((2 + redMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - redMean) / 256) * db * db) / 9;
}

/** Steps per unit of deviation in `detailWeights`: as fine as `DETAIL_FLOOR`. */
const DETAIL_STEPS = 1000;
/** Deviations reach a little over 1 (`distance` can exceed 255²). */
const MAX_DEVIATION = 1.2;

/** `(deviation + DETAIL_FLOOR) ** lambda` by `weightIndex(deviation)`, so the hot loops need no `**`. */
function detailWeights(lambda: number): Float64Array {
  return Float64Array.from({ length: Math.ceil(MAX_DEVIATION * DETAIL_STEPS) + 1 }, (_, i) => (i / DETAIL_STEPS + DETAIL_FLOOR) ** lambda);
}

function weightIndex(deviation: number): number {
  return Math.min(Math.ceil(MAX_DEVIATION * DETAIL_STEPS), Math.round(deviation * DETAIL_STEPS));
}

/** How source pixels are weighed in their cells. */
interface Weighing {
  /** The first pass blurred: what each cell's surroundings look like. */
  guide: Uint8ClampedArray;
  /** `detailWeights`, or null when detail doesn't count. */
  detail: Float64Array | null;
  /** Each pair's `weightOf`, in the order cells are walked, when there are few enough to keep (see `keptWeights`). */
  kept: Float32Array | null;
}

/** At most this many weights (64 MB) are kept; past it they're worked out on every walk over the cells. */
const MAX_KEPT_WEIGHTS = 1 << 24;

/**
 * How much the source pixel at `o` counts in cell `p`, which it covers by
 * `cover`: more the more unlike the guide's color there it is (0 to about 1,
 * transparency included), when detail counts. Single precision, whether kept
 * or not, so results don't depend on which.
 */
function weightOf(source: Uint8ClampedArray, o: number, p: number, cover: number, { guide, detail }: Weighing): number {
  if (!detail) return cover;
  const g = p * 4;
  const da = (source[o + 3] - guide[g + 3]) / 255;
  const opaque = (source[o + 3] / 255) * (guide[g + 3] / 255);
  const dc = (distance(source[o], source[o + 1], source[o + 2], guide[g], guide[g + 1], guide[g + 2]) / (255 * 255)) * opaque;
  return Math.fround(cover * detail[weightIndex(Math.sqrt(da * da + dc))]);
}

/**
 * Every source pixel's `weightOf` in every cell it's in, in the order the
 * cells are walked (rows of cells, their source rows, their cells, the
 * cells' source columns), so walks after the first don't work them out
 * again. Null when detail doesn't count (the weights are just the covers) or
 * there are more than `MAX_KEPT_WEIGHTS`.
 */
function keptWeights(image: RgbaImage, columns: AxisCover, rows: AxisCover, weighing: Weighing): Float32Array | null {
  const pairs = columns.weights.length * rows.weights.length;
  if (!weighing.detail || pairs > MAX_KEPT_WEIGHTS) return null;
  const width = columns.first.length;
  const height = rows.first.length;
  const kept = new Float32Array(pairs);
  let n = 0;
  for (let y = 0; y < height; y++) {
    for (let k = rows.starts[y], sy = rows.first[y]; k < rows.starts[y + 1]; k++, sy++) {
      const wy = rows.weights[k];
      const row = sy * image.width;
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        for (let j = columns.starts[x], sx = columns.first[x]; j < columns.starts[x + 1]; j++, sx++, n++) {
          kept[n] = weightOf(image.data, (row + sx) * 4, p, columns.weights[j] * wy, weighing);
        }
      }
    }
  }
  return kept;
}

/**
 * Each cell's two colors with the most source pixels nearest them (by
 * `weightOf`), as pairs of labels: 0 where there's none, and ties to the
 * lower label. Transparent source pixels don't vote.
 */
function topVotes(image: RgbaImage, columns: AxisCover, rows: AxisCover, matcher: ColorMatcher, weighing: Weighing): Uint8Array {
  const width = columns.first.length;
  const height = rows.first.length;
  const top = new Uint8Array(width * height * 2);
  const data = image.data;
  // One row of cells at a time, as in `dominantResample`.
  const votes = new Float64Array(width * 256);
  const seen = new Uint8Array(width * 256);
  const seenCount = new Uint16Array(width);
  const { kept } = weighing;
  let n = 0;
  for (let y = 0; y < height; y++) {
    for (let k = rows.starts[y], sy = rows.first[y]; k < rows.starts[y + 1]; k++, sy++) {
      const wy = rows.weights[k];
      const row = sy * image.width;
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const cell = x * 256;
        for (let j = columns.starts[x], sx = columns.first[x]; j < columns.starts[x + 1]; j++, sx++, n++) {
          const o = (row + sx) * 4;
          if (data[o + 3] < ALPHA_THRESHOLD) continue;
          const index = matcher.nearest(data[o], data[o + 1], data[o + 2]);
          if (votes[cell + index] === 0) seen[cell + seenCount[x]++] = index;
          votes[cell + index] += kept ? kept[n] : weightOf(data, o, p, columns.weights[j] * wy, weighing);
        }
      }
    }
    for (let x = 0; x < width; x++) {
      const cell = x * 256;
      let best = 0;
      let bestVotes = 0;
      let second = 0;
      let secondVotes = 0;
      for (let m = 0; m < seenCount[x]; m++) {
        const index = seen[cell + m];
        const v = votes[cell + index];
        votes[cell + index] = 0;
        if (v > bestVotes || (v === bestVotes && index < best)) {
          second = best;
          secondVotes = bestVotes;
          best = index;
          bestVotes = v;
        } else if (v > secondVotes || (v === secondVotes && index < second)) {
          second = index;
          secondVotes = v;
        }
      }
      seenCount[x] = 0;
      const p = y * width + x;
      top[p * 2] = best;
      top[p * 2 + 1] = second;
    }
  }
  return top;
}

/**
 * What each pixel may become, ascending, from `starts[p]` to `starts[p + 1]`
 * in `labels`: transparency, and for itself and its 8 neighbors their
 * first-pass label and top two votes. That covers whatever its neighbors can
 * become, so it can always follow them, and the colors of thin details its
 * cell holds.
 */
function candidateSets(width: number, height: number, start: Uint8Array, top: Uint8Array): { starts: Int32Array; labels: Uint8Array } {
  const count = width * height;
  const starts = new Int32Array(count + 1);
  const mark = new Int32Array(256).fill(-1);
  const scratch = new Uint8Array(256);
  let labels = new Uint8Array(count * 4);
  let length = 0;
  let n = 0;
  let p = 0;
  const add = (label: number) => {
    if (mark[label] === p) return;
    mark[label] = p;
    scratch[n++] = label;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      p = y * width + x;
      n = 0;
      add(0);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (x + dx < 0 || y + dy < 0 || x + dx >= width || y + dy >= height) continue;
          const q = p + dy * width + dx;
          add(start[q]);
          add(top[q * 2]);
          add(top[q * 2 + 1]);
        }
      }
      if (length + n > labels.length) {
        const grown = new Uint8Array(Math.max(labels.length * 2, length + n));
        grown.set(labels);
        labels = grown;
      }
      labels.set(scratch.subarray(0, n).sort(), length);
      starts[p] = length;
      length += n;
    }
  }
  starts[count] = length;
  return { starts, labels: labels.slice(0, length) };
}

/**
 * How much each pixel's 8 neighbors pull on it, 0–1, `p * 8 + e` for
 * neighbor `NEIGHBORS[e]`: by how alike their averages are, less with every
 * palette gap between them. Transparent neighbors pull only on transparent
 * pixels; neighbors off the image, not at all.
 */
function pulls(averaged: RgbaImage, gap: number): Float64Array {
  const { width, height, data } = averaged;
  const pull = new Float64Array(width * height * 8);
  const falloff = 2 * (CONTRAST * gap) ** 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      NEIGHBORS.forEach(([dx, dy], e) => {
        if (x + dx < 0 || y + dy < 0 || x + dx >= width || y + dy >= height) return;
        const a = p * 4;
        const b = (p + dy * width + dx) * 4;
        const clearA = data[a + 3] < ALPHA_THRESHOLD;
        const clearB = data[b + 3] < ALPHA_THRESHOLD;
        pull[p * 8 + e] =
          clearA || clearB
            ? clearA === clearB
              ? 1
              : 0
            : Math.exp(-distance(data[a], data[a + 1], data[a + 2], data[b], data[b + 1], data[b + 2]) / falloff);
      });
    }
  }
  return pull;
}

/** The image blurred by a 3×3 [1 2 1]² kernel, colors weighted by alpha: what each pixel's surroundings look like. */
function blurred(image: RgbaImage): RgbaImage {
  const { width, height, data } = image;
  const out = new Uint8ClampedArray(data.length);
  const kernel = [1, 2, 1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let total = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (x + dx < 0 || y + dy < 0 || x + dx >= width || y + dy >= height) continue;
          const w = kernel[dx + 1] * kernel[dy + 1];
          const o = ((y + dy) * width + x + dx) * 4;
          const wa = w * data[o + 3];
          r += data[o] * wa;
          g += data[o + 1] * wa;
          b += data[o + 2] * wa;
          a += wa;
          total += w;
        }
      }
      const o = (y * width + x) * 4;
      if (a > 0) {
        out[o] = r / a;
        out[o + 1] = g / a;
        out[o + 2] = b / a;
      }
      out[o + 3] = a / total;
    }
  }
  return { width, height, data: out };
}

/** The colors without duplicates, sorted dark to light (as `generatePalette` sorts them), and the pixels renumbered to match. */
function darkToLight(pixels: Uint8Array, colors: readonly Rgba[]): { pixels: Uint8Array; colors: Rgba[] } {
  const lightness = (c: Rgba) => 0.2126 * red(c) + 0.7152 * green(c) + 0.0722 * blue(c);
  const sorted = [...new Set(colors)].sort((a, b) => lightness(a) - lightness(b) || a - b);
  const index = new Map(sorted.map((color, i) => [color, i + 1]));
  const mapping = new Uint8Array(256);
  colors.forEach((color, i) => (mapping[i + 1] = index.get(color) ?? 0));
  return { pixels: pixels.map((label) => mapping[label]), colors: sorted };
}
