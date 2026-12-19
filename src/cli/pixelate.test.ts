import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { packRgba } from '../core/color.ts';
import { decodePng, encodeIndexedPng } from '../io/png.ts';

const CLI = fileURLToPath(new URL('./pixelate.ts', import.meta.url));

function run(...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

describe('pixelate command', () => {
  let dir = '';
  let source = '';

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pixgrind-cli-'));
    source = join(dir, 'split.png');
    // 8×8: the top two rows transparent, then red on the left and blue on the right.
    const pixels = Uint8Array.from({ length: 64 }, (_, i) => (i < 16 ? 0 : i % 8 < 4 ? 1 : 2));
    const colors = [packRgba(255, 0, 0), packRgba(0, 0, 255)];
    writeFileSync(source, await encodeIndexedPng({ width: 8, height: 8, pixels }, colors));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('pixelates a folder of PNGs to indexed PNGs of the same names', async () => {
    const out = join(dir, 'out');
    const result = run('--out', out, '--width', '4', '--height', '4', '--colors', '2', dir);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    // Generated colors are sorted dark to light.
    expect(result.stdout).toContain('split.png  8×8 → 4×4  #0000ff #ff0000');
    const { width, height, data } = await decodePng(readFileSync(join(out, 'split.png')), 1 << 20);
    expect([width, height]).toEqual([4, 4]);
    const at = (x: number, y: number) => [...data.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)];
    expect(at(0, 0)).toEqual([0, 0, 0, 0]);
    expect(at(0, 1)).toEqual([255, 0, 0, 255]);
    expect(at(3, 3)).toEqual([0, 0, 255, 255]);
  });

  it('thins outlines that came out doubled, when asked', async () => {
    // As in the pipeline's test: a dark ring around skin, crossed by a dark line that comes out doubled at 12×12.
    const sprite = join(dir, 'sprite');
    mkdirSync(sprite);
    const pixels = Uint8Array.from({ length: 60 * 60 }, (_, i) => {
      const [x, y] = [i % 60, Math.floor(i / 60)];
      if (x < 5 || y < 5 || x >= 55 || y >= 55) return 0;
      return x < 10 || y < 10 || x >= 50 || y >= 50 || (y >= 22 && y <= 28) ? 1 : 2;
    });
    writeFileSync(join(sprite, 'ring.png'), await encodeIndexedPng({ width: 60, height: 60, pixels }, [0x1a1c2cff, 0xf4c8a0ff]));
    const out = join(dir, 'out');
    const darkAt = async (y: number) => {
      const { data } = await decodePng(readFileSync(join(out, 'ring.png')), 1 << 20);
      return data[(y * 12 + 5) * 4] === 0x1a;
    };
    const palette = join(dir, 'ring.hex');
    writeFileSync(palette, '1a1c2c\nf4c8a0\n');
    const common = ['--out', out, '--width', '12', '--height', '12', '--sampling', 'dominant', '--palette', palette];
    expect(run(...common, sprite).stdout).not.toContain('outline');
    expect([await darkAt(4), await darkAt(5)]).toEqual([true, true]);
    const result = run(...common, '--outline', 'auto', sprite);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('outline #1a1c2c');
    expect([await darkAt(4), await darkAt(5)]).toEqual([false, true]);
    // A source without an outline says so: an opaque one has no silhouette for one.
    const tile = join(dir, 'tile.png');
    writeFileSync(tile, await encodeIndexedPng({ width: 8, height: 8, pixels: new Uint8Array(64).fill(1) }, [0x1a1c2cff]));
    expect(run('--out', out, '--width', '4', '--height', '4', '--outline', 'auto', tile).stderr).toContain('tile.png: no outline found');
  });

  it('keeps pieces of outline as large as asked when thinning it', async () => {
    // A face with an eye 4 across and 5 down, enlarged 5 times, so sampling gives it back exactly.
    const face = ['.########.', '.#aaaaaa#.', '.#aa##aa#.', '.#aa#w#a#.', '.#a####a#.', '.#a####a#.', '.#aa##aa#.', '.#aaaaaa#.', '.########.'];
    const pixels = Uint8Array.from({ length: 50 * 45 }, (_, i) => '.#aw'.indexOf(face[Math.floor(i / 50 / 5)][Math.floor((i % 50) / 5)]));
    const eye = join(dir, 'eye');
    mkdirSync(eye);
    writeFileSync(join(eye, 'face.png'), await encodeIndexedPng({ width: 50, height: 45, pixels }, [0x1a1c2cff, 0xf4c8a0ff, 0xffffffff]));
    const out = join(dir, 'out');
    const darks = async (...options: string[]) => {
      expect(run('--out', out, '--width', '10', '--height', '9', '--sampling', 'dominant', '--colors', '3', '--outline', 'auto', ...options, eye).stderr).toBe('');
      const { data } = await decodePng(readFileSync(join(out, 'face.png')), 1 << 20);
      return Array.from({ length: 90 }, (_, i) => data[i * 4] === 0x1a).filter(Boolean).length;
    };
    const drawn = face.join('').split('#').length - 1;
    expect(await darks()).toBeLessThan(drawn);
    expect(await darks('--outline-detail', '5')).toBe(drawn);
  });

  it('refuses to write over its sources, before writing anything', () => {
    const before = readFileSync(source);
    const result = run('--out', dir, source);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('would overwrite its source');
    expect(readFileSync(source)).toEqual(before);
  });

  it('refuses invalid options', () => {
    const out = join(dir, 'out');
    expect(run('--out', out, '--sampling', 'bicubic', source).stderr).toContain('--sampling must be one of');
    const result = run('--out', out, '--colors', '0', source);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--colors must be a whole number from 1 to 255');
    const outline = run('--out', out, '--outline', 'dark', source);
    expect(outline.status).toBe(2);
    expect(outline.stderr).toContain('--outline must be auto, off or a color');
    expect(run('--out', out, '--outline', 'auto', '--outline-detail', '0', source).stderr).toContain('--outline-detail must be a whole number from 1 to 16');
    // Without an outline to thin, a detail size does nothing, and says so.
    expect(run('--out', out, '--outline-detail', '5', source).stderr).toContain('--outline-detail is ignored');
  });
});
