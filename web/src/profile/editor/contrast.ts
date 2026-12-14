import type { Block, Hex, ProfileDoc, Theme } from '../doc.ts';
import { contrastRatio, pickAccessibleText } from '../theme.ts';

export const MIN_TEXT_CONTRAST = 4.5;

export interface ContrastCheck {
  readonly ok: boolean;
  readonly ratio: number;
  readonly fg: Hex;
  readonly bg: Hex;
  readonly backdrop: Hex;
  readonly suggestedFg: Hex;
}

export interface ThemeContrastReport {
  readonly text: ContrastCheck;
  readonly muted: ContrastCheck;
  readonly hasWarning: boolean;
}

export interface BlockContrastIssue {
  readonly blockId: string;
  readonly blockType: Block['type'];
  readonly check: ContrastCheck;
}

export interface ContrastSummary {
  readonly theme: ThemeContrastReport;
  readonly blockIssues: readonly BlockContrastIssue[];
  readonly totalIssues: number;
}

export function evaluateContrast(fg: Hex, bg: Hex, backdrop: Hex): ContrastCheck {
  const ratio = contrastRatio(fg, bg, backdrop);
  return {
    ok: ratio >= MIN_TEXT_CONTRAST,
    ratio,
    fg,
    bg,
    backdrop,
    suggestedFg: pickAccessibleText(bg, backdrop),
  };
}

export function checkThemeContrast(theme: Theme): ThemeContrastReport {
  const text = evaluateContrast(theme.colors.text, theme.colors.surface, theme.colors.page);
  const muted = evaluateContrast(theme.colors.muted, theme.colors.surface, theme.colors.page);
  return {
    text,
    muted,
    hasWarning: !text.ok || !muted.ok,
  };
}

/**
 * Picks a muted-feeling accessible hex over `surface` composited on `backdrop`
 * that still clears WCAG AA (4.5:1). Falls back to `pickAccessibleText` when
 * a softer muted shade cannot clear 4.5:1.
 */
export function pickAccessibleMuted(surface: Hex, backdrop: Hex): Hex {
  const primary = pickAccessibleText(surface, backdrop);
  const softCandidate: Hex = primary === '#ffffff' ? '#b8bfd0' : '#4a4f5e';
  if (contrastRatio(softCandidate, surface, backdrop) >= MIN_TEXT_CONTRAST) {
    return softCandidate;
  }
  return primary;
}

/**
 * Checks readability of a single block. Trade blocks always auto-enforce >= 4.5:1
 * in CSS (§6) so they never emit a manual readability warning.
 */
export function checkBlockContrast(block: Block, theme: Theme): ContrastCheck | null {
  if (block.type === 'trade') {
    return null;
  }
  const effectiveSurface = block.style?.surface ?? theme.colors.surface;
  const effectiveText = block.style?.text ?? theme.colors.text;
  return evaluateContrast(effectiveText, effectiveSurface, theme.colors.page);
}

export function findAllContrastIssues(doc: ProfileDoc): ContrastSummary {
  const themeReport = checkThemeContrast(doc.theme);
  const blockIssues: BlockContrastIssue[] = [];

  for (const block of doc.blocks) {
    // Only report block-level issues when the block has its own surface/text
    // override, or when theme contrast is okay (avoids repeating theme warnings
    // on every unmodified block).
    const hasRelevantOverride = Boolean(block.style?.surface || block.style?.text);
    if (!hasRelevantOverride) {
      continue;
    }
    const check = checkBlockContrast(block, doc.theme);
    if (check && !check.ok) {
      blockIssues.push({
        blockId: block.id,
        blockType: block.type,
        check,
      });
    }
  }

  const themeIssueCount = (themeReport.text.ok ? 0 : 1) + (themeReport.muted.ok ? 0 : 1);
  return {
    theme: themeReport,
    blockIssues,
    totalIssues: themeIssueCount + blockIssues.length,
  };
}

export function formatContrastRatio(ratio: number): string {
  return `${(Math.floor(ratio * 10) / 10).toFixed(1)}:1`;
}
