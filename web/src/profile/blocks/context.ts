import type { Snapshot } from '../doc.ts';
import type { Locale, ProfileStrings } from '../strings.ts';

export interface BlockRenderContext {
  readonly snapshot: Snapshot;
  readonly filesOrigin: string;
  readonly locale: Locale;
  readonly strings: ProfileStrings;
  readonly eagerMedia: boolean;
}
