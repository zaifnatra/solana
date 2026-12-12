import assert from 'node:assert/strict';
import test from 'node:test';
import type { PatternRecipe, Theme } from './doc.ts';
import {
  MAX_PATTERN_BYTES,
  MAX_PATTERN_SHAPES,
  decodePatternSlug,
  encodePatternPath,
  renderPattern,
  renderPatternFromPalette,
} from './pattern.ts';

const COLORS: Theme['colors'] = {
  page: '#17102a',
  surface: '#1d1536',
  text: '#fff8ee',
  muted: '#cbbce6',
  accent: '#ff5c38',
  border: '#ff5c38',
};

const RECIPE: PatternRecipe = {
  pattern: 'waves',
  seed: 202604,
  density: 42,
  scale: 1.35,
  weight: 2.5,
  colors: ['accent', 'muted', 'border'],
};

test('waves pattern is deterministic for identical inputs and varies with seed', () => {
  const a = renderPattern(RECIPE, COLORS);
  const b = renderPattern(RECIPE, COLORS);
  const c = renderPattern({ ...RECIPE, seed: 999999 }, COLORS);

  assert.equal(a.svg, b.svg);
  assert.equal(a.shapeCount, b.shapeCount);
  assert.equal(a.byteLength, b.byteLength);
  assert.notEqual(a.svg, c.svg);
  assert.ok(a.svg.startsWith('<svg '));
  assert.ok(a.svg.endsWith('</svg>'));
  assert.equal(/\sstyle\s*=/i.test(a.svg), false, 'pattern SVG must not emit style= attributes');
});

test('waves pattern stays within 400 shapes and 30 KB even at maximum density', () => {
  const extreme: PatternRecipe = {
    pattern: 'waves',
    seed: 2_147_483_647,
    density: 100,
    scale: 3,
    weight: 8,
    colors: ['accent', 'text', 'muted', 'border'],
  };
  const result = renderPattern(extreme, COLORS);

  assert.ok(
    result.shapeCount <= MAX_PATTERN_SHAPES,
    `Expected <= ${MAX_PATTERN_SHAPES} shapes, got ${result.shapeCount}`,
  );
  assert.ok(
    result.byteLength <= MAX_PATTERN_BYTES,
    `Expected <= ${MAX_PATTERN_BYTES} bytes, got ${result.byteLength}`,
  );
  assert.ok(result.shapeCount >= 2);
});

test('pattern URL path round-trips through decodePatternSlug to identical SVG', () => {
  const urlPath = encodePatternPath(RECIPE, COLORS);
  assert.match(urlPath, /^\/pattern\/[a-z0-9_-]+\.svg$/);

  const decoded = decodePatternSlug(urlPath);
  assert.ok(decoded, 'canonical slug must decode');

  const direct = renderPattern(RECIPE, COLORS);
  const viaSlug = renderPatternFromPalette(decoded.recipe, decoded.bgHex, decoded.paletteHexes);
  assert.equal(viaSlug.svg, direct.svg);
});

test('decodePatternSlug rejects invalid or unsafe slugs', () => {
  assert.equal(decodePatternSlug('/pattern/../etc/passwd.svg'), null);
  assert.equal(decodePatternSlug('/pattern/spiral-s1-d10-sc100-w10-bg000000-cffffff.svg'), null);
  assert.equal(decodePatternSlug('/pattern/waves-s1-d101-sc100-w10-bg000000-cffffff.svg'), null);
  assert.equal(decodePatternSlug('/pattern/waves-s1-d10-sc999-w10-bg000000-cffffff.svg'), null);
  assert.equal(decodePatternSlug('/pattern/waves-s1-d10-sc100-w10-bgzzzzzz-cffffff.svg'), null);
  assert.equal(decodePatternSlug(''), null);
});
