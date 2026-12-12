import type { Hex, PatternColorKey, PatternRecipe, Theme } from './doc.ts';

export const MAX_PATTERN_SHAPES = 400;
export const MAX_PATTERN_BYTES = 30 * 1024;

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SLUG_RE =
  /^waves-s(\d{1,10})-d(\d{1,3})-sc(\d{2,3})-w(\d{1,2})-bg([0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)-c([0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?(?:_[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?){0,3})$/;

const encoder = new TextEncoder();

export interface PatternResult {
  readonly svg: string;
  readonly shapeCount: number;
  readonly byteLength: number;
  readonly effectiveDensity: number;
}

export interface DecodedPatternSlug {
  readonly recipe: PatternRecipe;
  readonly bgHex: Hex;
  readonly paletteHexes: readonly Hex[];
}

function assertHex(value: string): Hex {
  if (!HEX_COLOR_RE.test(value)) {
    throw new Error(`Invalid hex color for pattern: ${value}`);
  }
  return value.toLowerCase();
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fmt(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function buildWavesSvg(
  seed: number,
  density: number,
  scale: number,
  weight: number,
  bgHex: Hex,
  palette: readonly Hex[],
): { svg: string; shapeCount: number } {
  const width = 1200;
  const height = 800;
  const rng = mulberry32(seed);

  // Background rect counts as 1 shape; reserve the remaining slots for ribbons + strokes.
  const clampedDensity = clamp(Math.round(density), 1, 100);
  const clampedScale = clamp(scale, 0.5, 3);
  const clampedWeight = clamp(weight, 0.5, 8);

  // Map density 1..100 to 6..84 layered wave paths (plus subtle ribbon fills),
  // staying comfortably within 400 shapes and 30 KB.
  const lineCount = Math.min(
    MAX_PATTERN_SHAPES - 1,
    Math.max(6, Math.round(6 + clampedDensity * 0.78)),
  );
  const ribbonEvery = lineCount >= 24 ? 6 : 4;
  const segments = clampedDensity > 65 ? 8 : 10;
  const stepX = width / segments;

  const shapes: string[] = [`<rect width="${width}" height="${height}" fill="${bgHex}"/>`];

  const baseFreq = (Math.PI * 2 * (1.2 + clampedScale * 0.9)) / width;
  const harmonicFreq = baseFreq * (1.85 + rng() * 0.7);
  const baseAmp = (18 + clampedScale * 22) * (1 - clampedDensity * 0.0025);

  for (let i = 0; i < lineCount && shapes.length < MAX_PATTERN_SHAPES; i += 1) {
    const t = lineCount === 1 ? 0.5 : i / (lineCount - 1);
    const yCenter = -40 + t * (height + 80);
    const phase1 = rng() * Math.PI * 2 + i * 0.27;
    const phase2 = rng() * Math.PI * 2 + i * 0.41;
    const amp1 = baseAmp * (0.65 + rng() * 0.7);
    const amp2 = baseAmp * (0.2 + rng() * 0.35);
    const color = palette[i % palette.length]!;
    const strokeWidth = clampedWeight * (0.7 + (i % 4) * 0.18);
    const opacity = clamp(0.14 + (i % 5) * 0.055, 0.12, 0.45);

    const points: Array<{ x: number; y: number }> = [];
    for (let s = 0; s <= segments; s += 1) {
      const x = s * stepX;
      const y =
        yCenter +
        Math.sin(x * baseFreq + phase1) * amp1 +
        Math.cos(x * harmonicFreq + phase2) * amp2;
      points.push({ x, y });
    }

    let d = `M${fmt(points[0]!.x)} ${fmt(points[0]!.y)}`;
    for (let s = 1; s < points.length; s += 1) {
      const prev = points[s - 1]!;
      const curr = points[s]!;
      const midX = (prev.x + curr.x) / 2;
      const midY = (prev.y + curr.y) / 2;
      if (s === 1) {
        d += `Q${fmt(prev.x)} ${fmt(prev.y)} ${fmt(midX)} ${fmt(midY)}`;
      } else {
        d += `T${fmt(midX)} ${fmt(midY)}`;
      }
    }
    const last = points[points.length - 1]!;
    d += `T${fmt(last.x)} ${fmt(last.y)}`;

    if (i % ribbonEvery === 0 && shapes.length + 2 <= MAX_PATTERN_SHAPES) {
      const ribbonDepth = Math.max(24, height / Math.max(8, lineCount * 0.55));
      const ribbonD = `${d}L${width} ${fmt(last.y + ribbonDepth)}L0 ${fmt(points[0]!.y + ribbonDepth)}Z`;
      shapes.push(`<path d="${ribbonD}" fill="${color}" fill-opacity="0.06"/>`);
    }

    shapes.push(
      `<path d="${d}" fill="none" stroke="${color}" stroke-width="${fmt(strokeWidth)}" stroke-opacity="${fmt(opacity)}" stroke-linecap="round"/>`,
    );
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid slice">` +
    shapes.join('') +
    `</svg>`;

  return { svg, shapeCount: shapes.length };
}

export function renderPatternFromPalette(
  recipe: Pick<PatternRecipe, 'pattern' | 'seed' | 'density' | 'scale' | 'weight'>,
  bgHex: Hex,
  paletteHexes: readonly Hex[],
): PatternResult {
  if (recipe.pattern !== 'waves') {
    throw new Error(`Unsupported pattern: ${String(recipe.pattern)}`);
  }
  const safeBg = assertHex(bgHex);
  const safePalette = paletteHexes.map(assertHex);
  if (safePalette.length === 0) {
    throw new Error('Pattern palette must contain at least one color');
  }

  let effectiveDensity = clamp(Math.round(recipe.density), 1, 100);
  while (effectiveDensity >= 1) {
    const built = buildWavesSvg(
      recipe.seed,
      effectiveDensity,
      recipe.scale,
      recipe.weight,
      safeBg,
      safePalette,
    );
    const byteLength = encoder.encode(built.svg).length;
    if (built.shapeCount <= MAX_PATTERN_SHAPES && byteLength <= MAX_PATTERN_BYTES) {
      return {
        svg: built.svg,
        shapeCount: built.shapeCount,
        byteLength,
        effectiveDensity,
      };
    }
    effectiveDensity = Math.max(1, Math.floor(effectiveDensity * 0.8) - 1);
    if (effectiveDensity === 1) {
      const minimal = buildWavesSvg(
        recipe.seed,
        1,
        recipe.scale,
        recipe.weight,
        safeBg,
        safePalette,
      );
      return {
        svg: minimal.svg,
        shapeCount: minimal.shapeCount,
        byteLength: encoder.encode(minimal.svg).length,
        effectiveDensity: 1,
      };
    }
  }

  throw new Error('Unreachable pattern budget guard');
}

export function renderPattern(recipe: PatternRecipe, colors: Theme['colors']): PatternResult {
  const palette = recipe.colors.map((key: PatternColorKey) => colors[key]);
  return renderPatternFromPalette(recipe, colors.page, palette);
}

/**
 * Encodes a pattern recipe + resolved theme colors into a canonical immutable
 * `/pattern/<slug>.svg` URL path containing only URL- and CSS-safe characters.
 */
export function encodePatternPath(recipe: PatternRecipe, colors: Theme['colors']): string {
  const seed = Math.max(0, Math.min(2_147_483_647, Math.round(recipe.seed)));
  const density = clamp(Math.round(recipe.density), 1, 100);
  const scale100 = Math.round(clamp(recipe.scale, 0.5, 3) * 100);
  const weight10 = Math.round(clamp(recipe.weight, 0.5, 8) * 10);
  const bg = assertHex(colors.page).slice(1);
  const palette = recipe.colors
    .slice(0, 4)
    .map((key) => assertHex(colors[key]).slice(1))
    .join('_');

  return `/pattern/waves-s${seed}-d${density}-sc${scale100}-w${weight10}-bg${bg}-c${palette}.svg`;
}

/**
 * Parses a `/pattern/<slug>.svg` slug (with or without leading `/pattern/` or
 * trailing `.svg`) back into validated recipe parameters and hex colors.
 */
export function decodePatternSlug(rawPathOrSlug: string): DecodedPatternSlug | null {
  let slug = rawPathOrSlug.trim();
  if (slug.startsWith('/pattern/')) {
    slug = slug.slice('/pattern/'.length);
  }
  if (slug.endsWith('.svg')) {
    slug = slug.slice(0, -'.svg'.length);
  }
  const match = SLUG_RE.exec(slug);
  if (!match) {
    return null;
  }

  const seed = Number(match[1]);
  const density = Number(match[2]);
  const scale = Number(match[3]) / 100;
  const weight = Number(match[4]) / 10;
  const bgHex = `#${match[5]!.toLowerCase()}`;
  const paletteHexes = match[6]!.split('_').map((c) => `#${c.toLowerCase()}`);

  if (
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed > 2_147_483_647 ||
    !Number.isInteger(density) ||
    density < 1 ||
    density > 100 ||
    scale < 0.5 ||
    scale > 3 ||
    weight < 0.5 ||
    weight > 8 ||
    paletteHexes.length < 1 ||
    paletteHexes.length > 4
  ) {
    return null;
  }

  const colorKeys: PatternColorKey[] = ['accent', 'text', 'muted', 'border'];
  return {
    recipe: {
      pattern: 'waves',
      seed,
      density,
      scale,
      weight,
      colors: colorKeys.slice(0, paletteHexes.length),
    },
    bgHex,
    paletteHexes,
  };
}
