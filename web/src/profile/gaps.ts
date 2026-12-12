import type { Block, BlockSize } from './doc.ts';

export type GridColumns = 2 | 4;

export interface SizedBlock {
  readonly id: string;
  readonly size: { readonly w: number; readonly h: number };
}

export interface GridPlacement {
  readonly blockId: string;
  readonly index: number;
  readonly row: number;
  readonly col: number;
  readonly w: number;
  readonly h: number;
}

export interface GridGap {
  readonly row: number;
  readonly col: number;
  readonly w: number;
  readonly h: 1;
}

export interface GridLayoutReport {
  readonly columns: GridColumns;
  readonly rowCount: number;
  readonly placements: readonly GridPlacement[];
  readonly gaps: readonly GridGap[];
  readonly totalGapCells: number;
}

export interface FillGapsResult<T extends SizedBlock> {
  readonly blocks: readonly T[];
  readonly changed: boolean;
  readonly before: {
    readonly desktop: GridLayoutReport;
    readonly tablet: GridLayoutReport;
  };
  readonly after: {
    readonly desktop: GridLayoutReport;
    readonly tablet: GridLayoutReport;
  };
}

function effectiveWidth(size: { readonly w: number }, columns: GridColumns): number {
  return columns === 2 ? Math.min(size.w, 2) : Math.min(size.w, 4);
}

function ensureRows(grid: boolean[][], rowCount: number, columns: GridColumns): void {
  while (grid.length < rowCount) {
    grid.push(Array.from({ length: columns }, () => false));
  }
}

function canPlaceAt(
  grid: boolean[][],
  row: number,
  col: number,
  w: number,
  h: number,
  columns: GridColumns,
): boolean {
  if (col < 0 || col + w > columns) {
    return false;
  }
  ensureRows(grid, row + h, columns);
  for (let r = row; r < row + h; r += 1) {
    const rowCells = grid[r]!;
    for (let c = col; c < col + w; c += 1) {
      if (rowCells[c]) {
        return false;
      }
    }
  }
  return true;
}

function markOccupied(
  grid: boolean[][],
  row: number,
  col: number,
  w: number,
  h: number,
  columns: GridColumns,
): void {
  ensureRows(grid, row + h, columns);
  for (let r = row; r < row + h; r += 1) {
    const rowCells = grid[r]!;
    for (let c = col; c < col + w; c += 1) {
      rowCells[c] = true;
    }
  }
}

function findNextSlot(
  grid: boolean[][],
  startRow: number,
  startCol: number,
  w: number,
  h: number,
  columns: GridColumns,
): { row: number; col: number } {
  let row = startRow;
  let col = startCol;
  for (;;) {
    if (col + w <= columns && canPlaceAt(grid, row, col, w, h, columns)) {
      return { row, col };
    }
    col += 1;
    if (col + w > columns) {
      row += 1;
      col = 0;
    }
  }
}

/**
 * Simulates CSS Grid `grid-auto-flow: row` (never `dense`) at 4 (desktop) or
 * 2 (tablet) columns, returning every block placement and every interior gap
 * left behind before the final placed block.
 */
export function findGridGaps(
  blocks: readonly SizedBlock[],
  columns: GridColumns,
): GridLayoutReport {
  const grid: boolean[][] = [];
  const placements: GridPlacement[] = [];

  let cursorRow = 0;
  let cursorCol = 0;
  let maxRow = 0;

  blocks.forEach((block, index) => {
    const w = effectiveWidth(block.size, columns);
    const h = Math.max(1, Math.min(2, Math.round(block.size.h)));
    const slot = findNextSlot(grid, cursorRow, cursorCol, w, h, columns);
    markOccupied(grid, slot.row, slot.col, w, h, columns);
    placements.push({
      blockId: block.id,
      index,
      row: slot.row,
      col: slot.col,
      w,
      h,
    });
    maxRow = Math.max(maxRow, slot.row + h);
    cursorRow = slot.row;
    cursorCol = slot.col + w;
    if (cursorCol >= columns) {
      cursorRow += 1;
      cursorCol = 0;
    }
  });

  if (placements.length === 0) {
    return { columns, rowCount: 0, placements: [], gaps: [], totalGapCells: 0 };
  }

  // An empty cell (r, c) is an interior gap if any block starts strictly after
  // (r, c) in row-major reading order. Trailing empty space after the final
  // block's start on the last row is not a gap.
  const lastPlacement = placements[placements.length - 1]!;
  const gaps: GridGap[] = [];
  let totalGapCells = 0;

  for (let r = 0; r < maxRow; r += 1) {
    const rowCells = grid[r]!;
    let c = 0;
    while (c < columns) {
      const isBeforeEnd =
        r < lastPlacement.row || (r === lastPlacement.row && c < lastPlacement.col);
      if (!rowCells[c] && isBeforeEnd) {
        const startCol = c;
        while (
          c < columns &&
          !rowCells[c] &&
          (r < lastPlacement.row || (r === lastPlacement.row && c < lastPlacement.col))
        ) {
          c += 1;
        }
        const span = c - startCol;
        gaps.push({ row: r, col: startCol, w: span, h: 1 });
        totalGapCells += span;
      } else {
        c += 1;
      }
    }
  }

  return {
    columns,
    rowCount: maxRow,
    placements,
    gaps,
    totalGapCells,
  };
}

function greedyFillForColumns<T extends SizedBlock>(
  blocks: readonly T[],
  columns: GridColumns,
  acceptCandidate?: (candidateOrder: readonly T[]) => boolean,
): T[] {
  const remaining = [...blocks];
  const ordered: T[] = [];
  const grid: boolean[][] = [];
  let cursorRow = 0;
  let cursorCol = 0;

  while (remaining.length > 0) {
    const natural = remaining[0]!;
    const naturalW = effectiveWidth(natural.size, columns);
    const naturalH = Math.max(1, Math.min(2, Math.round(natural.size.h)));
    const naturalSlot = findNextSlot(grid, cursorRow, cursorCol, naturalW, naturalH, columns);

    let chosenIndex = 0;
    let chosenSlot = naturalSlot;

    // Only look ahead when placing the next block leaves an earlier empty slot.
    const naturalSkipped =
      naturalSlot.row > cursorRow || (naturalSlot.row === cursorRow && naturalSlot.col > cursorCol);

    if (naturalSkipped) {
      for (let i = 1; i < remaining.length; i += 1) {
        const candidate = remaining[i]!;
        const candW = effectiveWidth(candidate.size, columns);
        const candH = Math.max(1, Math.min(2, Math.round(candidate.size.h)));
        const candSlot = findNextSlot(grid, cursorRow, cursorCol, candW, candH, columns);
        const strictlyEarlier =
          candSlot.row < chosenSlot.row ||
          (candSlot.row === chosenSlot.row && candSlot.col < chosenSlot.col);
        if (!strictlyEarlier) {
          continue;
        }
        if (acceptCandidate) {
          const rest = remaining.filter((_, idx) => idx !== i);
          const fullOrder = [...ordered, candidate, ...rest];
          if (!acceptCandidate(fullOrder)) {
            continue;
          }
        }
        chosenIndex = i;
        chosenSlot = candSlot;
        if (chosenSlot.row === cursorRow && chosenSlot.col === cursorCol) {
          break;
        }
      }
    }

    const picked = remaining.splice(chosenIndex, 1)[0]!;
    const pickedW = effectiveWidth(picked.size, columns);
    const pickedH = Math.max(1, Math.min(2, Math.round(picked.size.h)));
    markOccupied(grid, chosenSlot.row, chosenSlot.col, pickedW, pickedH, columns);
    ordered.push(picked);
    cursorRow = chosenSlot.row;
    cursorCol = chosenSlot.col + pickedW;
    if (cursorCol >= columns) {
      cursorRow += 1;
      cursorCol = 0;
    }
  }

  return ordered;
}

function sameBlockOrder<T extends SizedBlock>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id) return false;
  }
  return true;
}

/**
 * Reorders `blocks` directly to close gaps left by `grid-auto-flow: row`:
 * 1. Fills desktop (4-column) gaps first by pulling the earliest fitting later block up.
 * 2. Fills tablet (2-column) gaps where doing so adds no desktop gaps (§7).
 * Pure function; never mutates the input array or drops any block.
 */
export function fillGaps<T extends SizedBlock = Block>(blocks: readonly T[]): FillGapsResult<T> {
  const beforeDesktop = findGridGaps(blocks, 4);
  const beforeTablet = findGridGaps(blocks, 2);

  // Step 1: Fill desktop gaps first.
  let current: T[] = [...blocks];
  if (beforeDesktop.totalGapCells > 0) {
    const desktopCandidate = greedyFillForColumns(current, 4);
    const desktopAfter = findGridGaps(desktopCandidate, 4);
    if (desktopAfter.totalGapCells < beforeDesktop.totalGapCells) {
      current = desktopCandidate;
    }
  }

  // Step 2: Fill tablet gaps without adding any desktop gaps.
  const desktopBaseline = findGridGaps(current, 4).totalGapCells;
  const tabletBeforeStep2 = findGridGaps(current, 2).totalGapCells;
  if (tabletBeforeStep2 > 0) {
    const tabletCandidate = greedyFillForColumns(current, 2, (candidateOrder) => {
      return findGridGaps(candidateOrder, 4).totalGapCells <= desktopBaseline;
    });
    const candDesktop = findGridGaps(tabletCandidate, 4).totalGapCells;
    const candTablet = findGridGaps(tabletCandidate, 2).totalGapCells;
    if (candDesktop <= desktopBaseline && candTablet < tabletBeforeStep2) {
      current = tabletCandidate;
    }
  }

  const afterDesktop = findGridGaps(current, 4);
  const afterTablet = findGridGaps(current, 2);

  return {
    blocks: current,
    changed: !sameBlockOrder(blocks, current),
    before: { desktop: beforeDesktop, tablet: beforeTablet },
    after: { desktop: afterDesktop, tablet: afterTablet },
  };
}

export type { BlockSize };
