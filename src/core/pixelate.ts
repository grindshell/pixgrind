import type { Rgba } from './color.ts';
import type { IndexedImage, RgbaImage } from './image.ts';
import { flatResample } from './flatResample.ts';
import { findOutline, nearestLabel, outlineLabels, outsideLabels, thinOutline } from './outline.ts';
import { checkDocumentSize } from './pixelDocument.ts';
import { ALPHA_THRESHOLD, colorMatcher, generatePalette, quantizeImage, type ColorMatcher, type Dither } from './quantize.ts';
import { averageResample, dominantResample, nearestResample, type SourceRegion } from './resample.ts';

/*
 * Pixelating: turning an image (typically a large photo) into pixel art, a
 * small grid of pixels in a few colors. Resample to the size, choose or
 * generate the colors, then map pixels to them, dithered or not. Then,
 * optionally, thin the outline where it came out doubled.
 */

/** How each pixel samples its cell of the source image. */
export type Sampling =
  /** The cell's colors averaged: smooth, best for photos. */
  | 'average'
  /** The palette color covering the most of the cell: crisp edges and no blended colors. Never dithered. */
  | 'dominant'
  /**
   * The averages, then each pixel the color standing for the most of its
   * cell, evened out with alike neighbors and keeping thin details (see
   * `flatResample`): flat areas and clean edges. Never dithered.
   */
  | 'flat'
  /** The source pixel at the cell's center: sharp but noisy. Shrinks enlarged pixel art back exactly. */
  | 'nearest';

export interface PixelateOptions {
  width: number;
  height: number;
  /** The part of the source to pixelate (see `SourceRegion`); all of it when absent. */
  region?: SourceRegion;
  sampling: Sampling;
  /** The colors to use, or null to generate `colorCount` from the image (see `generatePalette`). */
  colors: readonly Rgba[] | null;
  colorCount: number;
  dither: Dither;
  /** 0–1. */
  ditherStrength: number;
  /** For flat sampling (see `FlatSettings`), 0–1. */
  flatness: number;
  /** For flat sampling (see `FlatSettings`), 0–1. */
  detail: number;
  /** Which outline to thin to 1 pixel where it came out doubled (see `OutlineChoice`). */
  outline: OutlineChoice;
  /**
   * Pieces of the outline this small or smaller, across and down, keep their
   * shape when it's thinned: details such as eyes. `DETAIL_SIZE` (3) when
   * absent; more for images drawn at more detail.
   */
  outlineDetail?: number;
}

/**
 * Outlines thinned after pixelating (see `thinOutline`): `off`; `auto`, the
 * one `findOutline` finds, if any; or a color, the result's color nearest it
 * among those its pixels use.
 */
export type OutlineChoice = 'off' | 'auto' | Rgba;

/** A pixelated image: indices into `colors`. Generated colors include only those used. */
export interface PixelatedImage extends IndexedImage {
  colors: Rgba[];
  /** The color of the outline thinned, when one was. */
  outline?: Rgba;
}

/** Pixelates one source image with any options. */
export type Pixelator = (options: PixelateOptions) => PixelatedImage;

/**
 * A pixelator for `source` that keeps each step's result while its inputs
 * stay the same, so a live preview redoes only what an option change
 * affects: changing the dithering, say, doesn't resample the photo again.
 */
export function createPixelator(source: RgbaImage): Pixelator {
  let sampled: { key: string; image: RgbaImage } | null = null;
  let generated: { key: string; colors: Rgba[] } | null = null;
  let pixelated: { key: string; image: PixelatedImage } | null = null;
  /** The averages for thinning outlines after center-pixel sampling. */
  let averaged: { key: string; image: RgbaImage } | null = null;

  return (options) => {
    const { width, height, sampling } = options;
    checkDocumentSize(width, height);
    const region = options.region ?? { x: 0, y: 0, width: source.width, height: source.height };
    // Dominant and flat sampling compare with source pixels, but generate colors from the averages.
    const sampleKey = [width, height, region.x, region.y, region.width, region.height, sampling === 'nearest'].join();
    const resampled = () => {
      const resample = sampling === 'nearest' ? nearestResample : averageResample;
      if (sampled?.key !== sampleKey) sampled = { key: sampleKey, image: resample(source, width, height, region) };
      return sampled.image;
    };

    // Everything but the outline, which only changes the last step. Given colors and a count are told
    // apart by name: black alone (0x000000ff) is 255 too.
    const { colors: given, colorCount, dither, ditherStrength, flatness, detail } = options;
    const colorsSource = given ? `given ${given.join(' ')}` : `generated ${colorCount}`;
    const key = [sampleKey, sampling, colorsSource, dither, ditherStrength, flatness, detail].join('|');
    if (pixelated?.key !== key) {
      let colors: readonly Rgba[];
      if (given) {
        colors = given;
      } else {
        const colorsKey = `${sampleKey} ${colorCount}`;
        if (generated?.key !== colorsKey) generated = { key: colorsKey, colors: generatePalette(resampled(), colorCount) };
        colors = generated.colors;
      }
      pixelated = { key, image: pixelateWith(source, options, region, colors, resampled) };
    }

    let image = pixelated.image;
    const outline =
      options.outline === 'off' || image.colors.length === 0
        ? 0
        : options.outline === 'auto'
          ? findOutline(image, image.colors)
          : nearestLabel(image, image.colors, options.outline);
    if (outline !== 0) {
      // The averages say which pixel of a doubled pair the outline covered more of.
      let guide: RgbaImage;
      if (sampling !== 'nearest') {
        guide = resampled();
      } else {
        if (averaged?.key !== sampleKey) averaged = { key: sampleKey, image: averageResample(source, width, height, region) };
        guide = averaged.image;
      }
      const pixels = thinOutline(image, outline, image.colors, guide, options.outlineDetail);
      image = { ...image, pixels, outline: image.colors[mainOutlineLabel(image, pixels, outline) - 1] };
    }
    return given ? image : usedColorsOnly(image);
  };
}

/**
 * The outline's label, or when thinning took all of its pixels (an outline
 * split between two next to identical colors), the outline color with the
 * most pixels left.
 */
function mainOutlineLabel(image: PixelatedImage, pixels: Uint8Array, outline: number): number {
  const counts = new Uint32Array(256);
  for (let i = 0; i < pixels.length; i++) counts[pixels[i]]++;
  if (counts[outline] > 0) return outline;
  const members = outlineLabels(image.colors, outline, outsideLabels(image));
  let best = outline;
  for (let label = 1; label < 256; label++) if (members[label] && counts[label] > counts[best]) best = label;
  return best;
}

/** Steps 1 and 3: the pixels in `colors` (all of them; flat sampling may move generated ones). */
function pixelateWith(
  source: RgbaImage,
  options: PixelateOptions,
  region: SourceRegion,
  colors: readonly Rgba[],
  resampled: () => RgbaImage,
): PixelatedImage {
  const { width, height, sampling } = options;
  // Only when no pixel is opaque enough to have a color.
  if (colors.length === 0) return { width, height, colors: [], pixels: new Uint8Array(width * height) };

  const match = matcherFor(colors);
  if (sampling === 'flat') {
    const averaged = resampled();
    const first = { averaged, pixels: quantizeImage(averaged, match), matcher: match };
    // Generated colors move to fit the flat areas; given ones stay as they are.
    return { width, height, ...flatResample(source, first, options, !options.colors, region) };
  }
  const pixels =
    sampling === 'dominant'
      ? dominantResample(
          source,
          width,
          height,
          (o) => {
            const { data } = source;
            return data[o + 3] < ALPHA_THRESHOLD ? 0 : match.nearest(data[o], data[o + 1], data[o + 2]);
          },
          region,
        )
      : quantizeImage(resampled(), match, options.dither, options.ditherStrength);
  return { width, height, colors: [...colors], pixels };
}

/**
 * The last matcher made, shared by every pixelator: its 16 MB answer table
 * is costly to make, and the dialog and the command line usually keep one
 * palette across images. Only one is kept, so palettes don't pile up.
 */
let lastMatcher: { key: string; matcher: ColorMatcher } | null = null;

function matcherFor(colors: readonly Rgba[]): ColorMatcher {
  const key = colors.join();
  if (lastMatcher?.key !== key) lastMatcher = { key, matcher: colorMatcher(colors) };
  return lastMatcher.matcher;
}

/** Pixelates an image once. For repeated runs on one image, keep a `createPixelator`. */
export function pixelateImage(source: RgbaImage, options: PixelateOptions): PixelatedImage {
  return createPixelator(source)(options);
}

/** The image with the colors no pixel uses dropped, and its pixels renumbered to match. Same order otherwise. */
export function usedColorsOnly(image: PixelatedImage): PixelatedImage {
  const used = new Uint8Array(256);
  for (let i = 0; i < image.pixels.length; i++) used[image.pixels[i]] = 1;
  const mapping = new Uint8Array(256);
  const colors: Rgba[] = [];
  image.colors.forEach((color, i) => {
    if (used[i + 1]) {
      colors.push(color);
      mapping[i + 1] = colors.length;
    }
  });
  if (colors.length === image.colors.length) return image;
  return { ...image, colors, pixels: image.pixels.map((index) => mapping[index]) };
}

/** How many of the image's colors its pixels use. */
export function countUsedColors(image: IndexedImage): number {
  const used = new Uint8Array(256);
  for (let i = 0; i < image.pixels.length; i++) used[image.pixels[i]] = 1;
  let count = 0;
  for (let i = 1; i < 256; i++) count += used[i];
  return count;
}
