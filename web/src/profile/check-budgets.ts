import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  MAX_PRICE_SCRIPT_GZIP_BYTES,
  buildPriceScript,
  type BuiltPriceScript,
} from './build-assets.ts';
import type { Snapshot } from './doc.ts';
import { MOCK_SNAPSHOT_LIST } from './mocks.ts';
import { MAX_PATTERN_BYTES, MAX_PATTERN_SHAPES, renderPattern } from './pattern.ts';
import { renderProfile } from './render.ts';
import { validateSnapshot } from './validate.ts';

export const MAX_PAGE_GZIP_BYTES = 30 * 1024; // 30 KB gzip HTML + CSS (§3)
export const MAX_TEMPLATE_FONT_FAMILIES = 2; // 2 families per template page (§3)

export interface PageBudgetMeasurement {
  readonly username: string;
  readonly isArtist: boolean;
  readonly htmlRawBytes: number;
  readonly htmlGzipBytes: number;
  readonly cssRawBytes: number;
  readonly styleTagCount: number;
  readonly inlineStyleAttrCount: number;
  readonly scriptTagCount: number;
  readonly hasDenseGrid: boolean;
  readonly hasBackdropFilter: boolean;
  readonly usedFonts: readonly string[];
  readonly patternShapes?: number;
  readonly patternBytes?: number;
}

export interface BudgetCheckOptions {
  readonly maxPageGzipBytes?: number;
  readonly maxPriceScriptGzipBytes?: number;
  readonly maxFontFamilies?: number;
  readonly priceScript?: BuiltPriceScript;
}

export interface BudgetCheckReport {
  readonly ok: boolean;
  readonly priceScript: BuiltPriceScript;
  readonly pages: readonly PageBudgetMeasurement[];
  readonly failures: readonly string[];
}

export async function checkProfileBudgets(
  snapshots: readonly Snapshot[] = MOCK_SNAPSHOT_LIST,
  options: BudgetCheckOptions = {},
): Promise<BudgetCheckReport> {
  const maxPageGzipBytes = options.maxPageGzipBytes ?? MAX_PAGE_GZIP_BYTES;
  const maxPriceGzipBytes = options.maxPriceScriptGzipBytes ?? MAX_PRICE_SCRIPT_GZIP_BYTES;
  const maxFontFamilies = options.maxFontFamilies ?? MAX_TEMPLATE_FONT_FAMILIES;
  const priceScript = options.priceScript ?? (await buildPriceScript());

  const failures: string[] = [];
  const pages: PageBudgetMeasurement[] = [];

  if (priceScript.gzipBytes > maxPriceGzipBytes) {
    failures.push(
      `Price script ${priceScript.filename} is ${priceScript.gzipBytes} B gzip (limit ${maxPriceGzipBytes} B)`,
    );
  }

  for (const snapshot of snapshots) {
    const validation = validateSnapshot(snapshot);
    if (!validation.valid) {
      failures.push(
        `Snapshot "${snapshot.username}" failed validation: ${validation.errors.map((e) => e.message).join('; ')}`,
      );
      continue;
    }

    const rendered = renderProfile(snapshot, {
      filesOrigin: 'https://files.mtlminted.example',
      priceScriptPath: priceScript.filename,
    });

    const htmlRawBytes = Buffer.byteLength(rendered.html, 'utf8');
    const htmlGzipBytes = gzipSync(rendered.html, { level: 9 }).length;
    const cssRawBytes = Buffer.byteLength(rendered.css, 'utf8');
    const styleTagCount = (rendered.html.match(/<style\b/gi) ?? []).length;
    const inlineStyleAttrCount = (rendered.html.match(/\sstyle\s*=/gi) ?? []).length;
    const scriptTagCount = (rendered.html.match(/<script\b/gi) ?? []).length;
    const hasDenseGrid = /grid-auto-flow\s*:\s*[^;{}]*\bdense\b/i.test(rendered.css);
    const hasBackdropFilter = /backdrop-filter\s*:/i.test(rendered.css);

    let patternShapes: number | undefined;
    let patternBytes: number | undefined;
    if (snapshot.doc.background.type === 'pattern') {
      const pattern = renderPattern(snapshot.doc.background.recipe, snapshot.doc.theme.colors);
      patternShapes = pattern.shapeCount;
      patternBytes = pattern.byteLength;
      if (pattern.shapeCount > MAX_PATTERN_SHAPES) {
        failures.push(
          `${snapshot.username}: pattern has ${pattern.shapeCount} shapes (limit ${MAX_PATTERN_SHAPES})`,
        );
      }
      if (pattern.byteLength > MAX_PATTERN_BYTES) {
        failures.push(
          `${snapshot.username}: pattern is ${pattern.byteLength} B (limit ${MAX_PATTERN_BYTES} B)`,
        );
      }
    }

    pages.push({
      username: snapshot.username,
      isArtist: Boolean(snapshot.identity.artistSymbol),
      htmlRawBytes,
      htmlGzipBytes,
      cssRawBytes,
      styleTagCount,
      inlineStyleAttrCount,
      scriptTagCount,
      hasDenseGrid,
      hasBackdropFilter,
      usedFonts: rendered.usedFonts,
      patternShapes,
      patternBytes,
    });

    if (htmlGzipBytes > maxPageGzipBytes) {
      failures.push(
        `${snapshot.username}: HTML+CSS is ${htmlGzipBytes} B gzip (limit ${maxPageGzipBytes} B)`,
      );
    }
    if (styleTagCount !== 1) {
      failures.push(`${snapshot.username}: expected 1 <style> element, found ${styleTagCount}`);
    }
    if (inlineStyleAttrCount > 0) {
      failures.push(
        `${snapshot.username}: found ${inlineStyleAttrCount} inline style= attribute(s)`,
      );
    }
    if (!rendered.hasTradeBlock && scriptTagCount > 0) {
      failures.push(
        `${snapshot.username}: fan profile emitted ${scriptTagCount} <script> tag(s) (budget is 0 KB JS)`,
      );
    }
    if (rendered.hasTradeBlock && scriptTagCount !== 1) {
      failures.push(
        `${snapshot.username}: artist trade profile expected 1 <script> tag, found ${scriptTagCount}`,
      );
    }
    if (hasDenseGrid) {
      failures.push(`${snapshot.username}: CSS must never use grid-auto-flow: dense`);
    }
    if (hasBackdropFilter) {
      failures.push(`${snapshot.username}: CSS must not use backdrop-filter`);
    }
    if (rendered.usedFonts.length > maxFontFamilies) {
      failures.push(
        `${snapshot.username}: uses ${rendered.usedFonts.length} font families (limit ${maxFontFamilies})`,
      );
    }
  }

  return {
    ok: failures.length === 0,
    priceScript,
    pages,
    failures,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await checkProfileBudgets();
  console.log(
    `Price script: ${report.priceScript.filename} — ${report.priceScript.rawBytes} B raw, ${report.priceScript.gzipBytes} B gzip (limit ${MAX_PRICE_SCRIPT_GZIP_BYTES} B)`,
  );
  for (const page of report.pages) {
    const patternNote =
      page.patternShapes !== undefined
        ? `, pattern=${page.patternShapes} shapes / ${page.patternBytes} B`
        : '';
    console.log(
      `  /u/${page.username} (${page.isArtist ? 'artist' : 'fan'}): ${page.htmlRawBytes} B raw, ${page.htmlGzipBytes} B gzip (limit ${MAX_PAGE_GZIP_BYTES} B), scripts=${page.scriptTagCount}, fonts=[${page.usedFonts.join(', ')}]${patternNote}`,
    );
  }
  if (!report.ok) {
    console.error('Budget check FAILED:');
    for (const failure of report.failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }
  console.log('All profile page budgets PASSED.');
}
