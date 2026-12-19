# Pixgrind tasks

> Develop, check and build Pixgrind, the browser pixel art editor

Every command runs from the repository root through pnpm, which this repo
pins in package.json (never npm or yarn). Run `yio install` first on a fresh
clone. Scripts run in bash: on Windows that should be Git Bash, since WSL's
bash doesn't see the Windows pnpm and node.

## install

> Install dependencies with pnpm

```bash
pnpm install
```

## dev

> Start the Vite dev server (http://localhost:5173, or --port)

In dev builds the editor is exposed as `window.pixgrind` for automation.

**FLAGS**
- PORT
  - flags: `-p --port`
  - default: 5173
  - description: Port to serve on (the next free one if taken)

```bash
pnpm dev --port "$PORT"
```

## check

> Everything a change must pass before it's done: typecheck, build, test

Stops at the first step that fails. UI changes also need a look in the
browser (see "Verifying in the browser" in AGENTS.md).

```bash
set -e
pnpm typecheck
pnpm build
pnpm test
```

## typecheck

> Type-check the app, then the command line (src/cli)

```bash
pnpm typecheck
```

## build

> Type-check the app and build it to dist/

This build is root-relative, for `yio preview` and local use.

```bash
pnpm build
```

### embed

> Build rooted at /pixgrind/, as grindshell.com serves it

The website repo runs this itself (as `pnpm build:embed`) and copies dist/
into its own tree; see PROTOTYPES.md there.

```bash
pnpm build:embed
```

## preview

> Serve the production build in dist/ (run `yio build` first)

```bash
pnpm preview
```

## test [...FILTERS]

> Run the unit tests once, or only files matching FILTERS. --watch reruns on change

Filters match test file paths, as vitest's own do:

    yio test png flatResample
    yio test src/core --watch

**FLAGS**
- WATCH
  - flags: `-w --watch`
  - type: boolean
  - description: Keep running and rerun tests when files change

```bash
if $WATCH; then
  pnpm test:watch "${FILTERS[@]}"
else
  pnpm test "${FILTERS[@]}"
fi
```

## pixelate [...INPUTS]

> Pixelate PNGs (files or folders) into indexed PNGs in --out

The Pixelate dialog's pipeline over PNG files: each input, or each PNG
directly in an input folder, is written as an 8-bit indexed PNG of the same
name to the out folder. Flags left out take the dialog's defaults. Relative
paths are from the repository root.

    yio pixelate --out out/ refs/ --width 32 --height 32 --colors 8
    yio pixelate -o out/ hero.png --sampling flat --palette pico8.hex

**FLAGS**
- OUT
  - flags: `-o --out`
  - required: true
  - description: Folder for the results (made if missing; never a source's folder)
- WIDTH
  - flags: `--width`
  - description: Result width, 1-1024 (64)
- HEIGHT
  - flags: `--height`
  - description: Result height, 1-1024 (64)
- SAMPLING
  - flags: `-s --sampling`
  - description: average, dominant, flat or nearest (average)
- FLATNESS
  - flags: `--flatness`
  - description: Flat sampling: how much areas even out, 0-100 percent (50)
- DETAIL
  - flags: `--detail`
  - description: Flat sampling: how much thin details are kept, 0-100 percent (50)
- COLORS
  - flags: `-c --colors`
  - description: Colors to generate from each image (16)
- PALETTE
  - flags: `--palette`
  - description: A .hex, .gpl or .pal palette to use instead of generating colors
- DITHER
  - flags: `-d --dither`
  - description: none, ordered or diffusion (none; ignored by dominant and flat sampling)
- STRENGTH
  - flags: `--strength`
  - description: Dithering strength, 0-100 percent (50)
- OUTLINE
  - flags: `--outline`
  - description: Thin the outline where it came out 2 pixels thick: auto, or a color such as #1a1c2c (off)
- OUTLINE_DETAIL
  - flags: `--outline-detail`
  - description: With --outline: pieces of outline this many pixels across or fewer, such as eyes, keep their shape, 1-16 (3)

```bash
args=(--out "$OUT")
for flag in width height sampling flatness detail colors palette dither strength outline outline-detail; do
  var=${flag^^}
  var=${var//-/_}
  if [ -n "${!var}" ]; then
    args+=("--$flag" "${!var}")
  fi
done
node src/cli/pixelate.ts "${args[@]}" "${INPUTS[@]}"
```
