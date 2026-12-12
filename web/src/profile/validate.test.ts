import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CURATED_FONTS,
  CURRENT_DOC_VERSION,
  UnsupportedDocVersionError,
  migrateProfileDoc,
  type DocMigration,
} from './doc.ts';
import { generateCompiledValidators } from './compile-validators.ts';
import { validateProfile, validateSnapshot } from './validate.ts';
import manifest from './fixtures/manifest.json' with { type: 'json' };
import profileSchema from './profile.schema.json' with { type: 'json' };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, 'fixtures');

test('fonts.json satisfies the 20-family / 36-file fonts contract', () => {
  assert.equal(CURATED_FONTS.length, 20);
  const totalFiles = CURATED_FONTS.reduce((sum, font) => sum + font.weights.length, 0);
  assert.equal(totalFiles, 36);

  const singleWeightIds = CURATED_FONTS.filter((f) => f.weights.length === 1)
    .map((f) => f.id)
    .sort();
  assert.deepEqual(singleWeightIds, [
    'abril-fatface',
    'archivo-black',
    'bebas-neue',
    'permanent-marker',
  ]);

  const schemaFontIds = profileSchema.$defs.FontId.enum;
  assert.deepEqual(
    CURATED_FONTS.map((f) => f.id),
    schemaFontIds,
    'profile.schema.json FontId enum must match fonts.json exactly',
  );
});

test('precompiled validator matches current schemas', async () => {
  const expected = await generateCompiledValidators();
  const actual = fs.readFileSync(path.join(__dirname, 'validate.compiled.mjs'), 'utf8');
  assert.equal(
    actual.replace(/\r\n/g, '\n'),
    expected.replace(/\r\n/g, '\n'),
    'validate.compiled.mjs is out of sync; run `npm run build:profile-validators`',
  );
});

for (const entry of manifest.profileFixtures) {
  test(`profile fixture: ${entry.id}`, () => {
    const raw = fs.readFileSync(path.join(fixturesDir, entry.file), 'utf8');
    const parsed: unknown = JSON.parse(raw);

    // Test both object and raw JSON string inputs.
    const resultFromObject = validateProfile(parsed, { isArtist: entry.isArtist });
    const resultFromString = validateProfile(raw, { isArtist: entry.isArtist });

    assert.equal(
      resultFromObject.valid,
      entry.valid,
      `${entry.id}: expected valid=${entry.valid}, got errors=${JSON.stringify(resultFromObject.errors)}`,
    );
    assert.equal(resultFromString.valid, entry.valid);

    if (!entry.valid && 'expectedRule' in entry && entry.expectedRule) {
      assert.ok(
        resultFromObject.errors.some((e) => e.rule === entry.expectedRule),
        `${entry.id}: expected rule "${entry.expectedRule}", got ${JSON.stringify(resultFromObject.errors)}`,
      );
    }
  });
}

for (const entry of manifest.snapshotFixtures) {
  test(`snapshot fixture: ${entry.id}`, () => {
    const raw = fs.readFileSync(path.join(fixturesDir, entry.file), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const result = validateSnapshot(parsed);

    assert.equal(
      result.valid,
      entry.valid,
      `${entry.id}: expected valid=${entry.valid}, got errors=${JSON.stringify(result.errors)}`,
    );

    if (!entry.valid && 'expectedRule' in entry && entry.expectedRule) {
      assert.ok(
        result.errors.some((e) => e.rule === entry.expectedRule),
        `${entry.id}: expected rule "${entry.expectedRule}", got ${JSON.stringify(result.errors)}`,
      );
    }
  });
}

test('validateProfile rejects unsafe .localhost and .local URLs', () => {
  const minimal = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, 'valid-fan-minimal.json'), 'utf8'),
  );
  minimal.blocks.push({
    id: 'links-local',
    type: 'links',
    size: { w: 2, h: 1 },
    items: [{ label: 'Local', url: 'https://app.localhost/admin' }],
  });
  const res = validateProfile(minimal, { isArtist: false });
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.rule === 'unsafe_link_host'));
});

test('migrateProfileDoc clones v1 without mutation and runs chained migrations', () => {
  const minimal = JSON.parse(
    fs.readFileSync(path.join(fixturesDir, 'valid-fan-minimal.json'), 'utf8'),
  );
  const res = migrateProfileDoc(minimal);
  assert.equal(res.migrated, false);
  assert.equal(res.fromVersion, CURRENT_DOC_VERSION);
  assert.equal(res.toVersion, CURRENT_DOC_VERSION);
  assert.notEqual(res.doc, minimal);
  assert.deepEqual(res.doc, minimal);

  // Simulate future v1 -> v2 -> v3 migration chain.
  const migrations = new Map<number, DocMigration>([
    [1, (d) => ({ ...d, version: 2, migratedStep1: true })],
    [2, (d) => ({ ...d, version: 3, migratedStep2: true })],
  ]);
  const upgraded = migrateProfileDoc(minimal, { targetVersion: 3, migrations });
  assert.equal(upgraded.migrated, true);
  assert.equal(upgraded.fromVersion, 1);
  assert.equal(upgraded.toVersion, 3);
  assert.equal((upgraded.doc as unknown as Record<string, unknown>).migratedStep1, true);
  assert.equal((upgraded.doc as unknown as Record<string, unknown>).migratedStep2, true);
  assert.equal(minimal.version, 1, 'input document must not be mutated');

  // Reject future versions cleanly.
  assert.throws(() => migrateProfileDoc({ ...minimal, version: 2 }), UnsupportedDocVersionError);
});
