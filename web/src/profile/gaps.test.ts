import assert from 'node:assert/strict';
import test from 'node:test';
import { fillGaps, findGridGaps, type SizedBlock } from './gaps.ts';
import { MOCK_SNAPSHOT_LIST } from './mocks.ts';

function blk(id: string, w: 1 | 2 | 4, h: 1 | 2 = 1): SizedBlock {
  return { id, size: { w, h } };
}

test('findGridGaps handles empty and trailing space without false positives', () => {
  assert.equal(findGridGaps([], 4).totalGapCells, 0);
  assert.equal(findGridGaps([blk('a', 2, 1)], 4).totalGapCells, 0);
  assert.equal(findGridGaps([blk('a', 2, 1), blk('b', 2, 1)], 4).totalGapCells, 0);
  assert.equal(findGridGaps([blk('a', 2, 1), blk('b', 2, 1)], 2).totalGapCells, 0);
});

test('findGridGaps detects desktop (4-column) gaps left by grid-auto-flow: row', () => {
  // Row 0: a(0..1), b(2), GAP at (0,3) because c(w=2) wraps to row 1.
  const report = findGridGaps([blk('a', 2, 1), blk('b', 1, 1), blk('c', 2, 1)], 4);
  assert.equal(report.totalGapCells, 1);
  assert.deepEqual(report.gaps, [{ row: 0, col: 3, w: 1, h: 1 }]);
  assert.deepEqual(
    report.placements.map((p) => [p.blockId, p.row, p.col, p.w, p.h]),
    [
      ['a', 0, 0, 2, 1],
      ['b', 0, 2, 1, 1],
      ['c', 1, 0, 2, 1],
    ],
  );
});

test('findGridGaps detects multi-row gaps caused by tall blocks before wide blocks', () => {
  // a(1x2) at (0..1, 0), b(1x1) at (0,1), c(4x1) must jump to row 2.
  // Gaps: (0,2..3) span 2, and (1,1..3) span 3 -> 5 total gap cells.
  const report = findGridGaps([blk('a', 1, 2), blk('b', 1, 1), blk('c', 4, 1)], 4);
  assert.equal(report.totalGapCells, 5);
  assert.deepEqual(report.gaps, [
    { row: 0, col: 2, w: 2, h: 1 },
    { row: 1, col: 1, w: 3, h: 1 },
  ]);
});

test('findGridGaps detects tablet (2-column) gaps and clamps w=4 to 2 columns', () => {
  // Tablet: a(1x1) at (0,0), b(w=4 -> 2x1) wraps to row 1 leaving (0,1) empty, c(1x1) at (2,0).
  const report = findGridGaps([blk('a', 1, 1), blk('b', 4, 1), blk('c', 1, 1)], 2);
  assert.equal(report.totalGapCells, 1);
  assert.deepEqual(report.gaps, [{ row: 0, col: 1, w: 1, h: 1 }]);
  assert.equal(report.placements[1]?.w, 2);
});

test('fillGaps closes desktop gaps by pulling later fitting blocks up', () => {
  const input = [blk('id', 2, 1), blk('bio', 1, 1), blk('hero', 4, 2), blk('links', 1, 1)];
  const snapshotCopy = structuredClone(input);

  const result = fillGaps(input);
  assert.deepEqual(input, snapshotCopy, 'fillGaps must not mutate input');
  assert.equal(result.changed, true);
  assert.equal(result.before.desktop.totalGapCells, 1);
  assert.equal(result.after.desktop.totalGapCells, 0);
  assert.deepEqual(
    result.blocks.map((b) => b.id),
    ['id', 'bio', 'links', 'hero'],
  );

  // Idempotent on second call.
  const second = fillGaps(result.blocks);
  assert.equal(second.changed, false);
  assert.deepEqual(second.blocks, result.blocks);
});

test('fillGaps closes tablet gaps when doing so adds no desktop gaps', () => {
  // Desktop: a(0,0), b(0,1..2), c(0,3) -> 0 desktop gaps.
  // Tablet:  a(0,0), GAP(0,1), b(1,0..1), c(2,0) -> 1 tablet gap.
  // Reordering to [a, c, b] gives 0 desktop gaps AND 0 tablet gaps.
  const input = [blk('a', 1, 1), blk('b', 2, 1), blk('c', 1, 1)];
  const result = fillGaps(input);

  assert.equal(result.changed, true);
  assert.equal(result.before.desktop.totalGapCells, 0);
  assert.equal(result.before.tablet.totalGapCells, 1);
  assert.equal(result.after.desktop.totalGapCells, 0);
  assert.equal(result.after.tablet.totalGapCells, 0);
  assert.deepEqual(
    result.blocks.map((b) => b.id),
    ['a', 'c', 'b'],
  );
});

test('fillGaps never increases desktop gaps in order to close a tablet gap', () => {
  // Desktop: a(1x1)@(0,0), b(2x1)@(0,1..2), c(1x2)@(0..1,3), d(2x1)@(1,0..1), e(1x1)@(1,2) -> 0 desktop gaps.
  // Tablet has a gap at (0,1) after a(1x1) because b(2x1) wraps.
  // Regardless of any tablet attempt, desktop gaps must stay at 0.
  const input = [blk('a', 1, 1), blk('b', 2, 1), blk('c', 1, 2), blk('d', 2, 1), blk('e', 1, 1)];
  const result = fillGaps(input);
  assert.equal(result.before.desktop.totalGapCells, 0);
  assert.equal(result.after.desktop.totalGapCells, 0);
  assert.equal(result.blocks.length, input.length);
  assert.deepEqual([...result.blocks.map((b) => b.id)].sort(), [...input.map((b) => b.id)].sort());
});

test('all four starter template mock profiles have zero desktop and tablet gaps', () => {
  for (const snapshot of MOCK_SNAPSHOT_LIST) {
    const desktop = findGridGaps(snapshot.doc.blocks, 4);
    const tablet = findGridGaps(snapshot.doc.blocks, 2);
    assert.equal(
      desktop.totalGapCells,
      0,
      `${snapshot.username} should have 0 desktop gaps, got ${JSON.stringify(desktop.gaps)}`,
    );
    assert.equal(
      tablet.totalGapCells,
      0,
      `${snapshot.username} should have 0 tablet gaps, got ${JSON.stringify(tablet.gaps)}`,
    );
  }
});
