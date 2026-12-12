import fontsManifest from './fonts.json' with { type: 'json' };

export const CURRENT_DOC_VERSION = 1 as const;
export const CURRENT_SNAPSHOT_FORMAT = 1 as const;

export const MAX_DOC_BYTES = 65_536;
export const MAX_BLOCKS = 24;
export const MAX_NFTS = 60;
export const MAX_LINKS = 12;
export const MAX_BIO_LENGTH = 1000;
export const MAX_SUPPORTERS_LIMIT = 24;

export type Hex = string;
export type AssetId = string;
export type SymbolCode = string;
export type YearMonth = string;

export type FontCategory = 'sans' | 'serif' | 'mono' | 'display' | 'handwriting';
export type FontWeight = 400 | 700;

export type FontId =
  | 'inter'
  | 'work-sans'
  | 'dm-sans'
  | 'space-grotesk'
  | 'manrope'
  | 'fraunces'
  | 'playfair-display'
  | 'lora'
  | 'eb-garamond'
  | 'jetbrains-mono'
  | 'ibm-plex-mono'
  | 'space-mono'
  | 'bebas-neue'
  | 'archivo-black'
  | 'syne'
  | 'unbounded'
  | 'abril-fatface'
  | 'caveat'
  | 'permanent-marker'
  | 'kalam';

export interface FontSpec {
  readonly id: FontId;
  readonly name: string;
  readonly category: FontCategory;
  readonly weights: readonly FontWeight[];
  readonly fallback: string;
}

export const CURATED_FONTS: readonly FontSpec[] = fontsManifest.fonts as readonly FontSpec[];

export const FONT_BY_ID: ReadonlyMap<FontId, FontSpec> = new Map(
  CURATED_FONTS.map((font) => [font.id, font]),
);

export const CURATED_FONT_IDS: readonly FontId[] = CURATED_FONTS.map((font) => font.id);

export interface ProfileDoc {
  version: 1;
  theme: Theme;
  background: Background;
  blocks: Block[];
}

export interface Theme {
  colors: {
    page: Hex;
    surface: Hex;
    text: Hex;
    muted: Hex;
    accent: Hex;
    border: Hex;
  };
  radius: {
    block: number;
    image: number;
    button: number;
  };
  border: {
    width: number;
    style: 'solid' | 'dashed' | 'double' | 'none';
  };
  font: {
    heading: FontId;
    body: FontId;
    scale: number;
  };
  spacing: {
    gap: number;
    padding: number;
  };
  shadow: 'none' | 'soft' | 'hard';
}

export interface GradientStop {
  color: Hex;
  at: number;
}

export type PatternColorKey = 'accent' | 'text' | 'muted' | 'border';

export interface PatternRecipe {
  pattern: 'waves';
  seed: number;
  density: number;
  scale: number;
  weight: number;
  colors: PatternColorKey[];
}

export type Background =
  | { type: 'solid'; color: Hex }
  | { type: 'gradient'; angle: number; stops: GradientStop[] }
  | { type: 'nft'; id: AssetId; fit: 'cover' | 'tile'; scrim: number }
  | { type: 'pattern'; recipe: PatternRecipe };

export interface BlockSize {
  w: 1 | 2 | 4;
  h: 1 | 2;
}

export interface WideBlockSize {
  w: 2 | 4;
  h: 1 | 2;
}

export interface BlockStyle {
  surface: Hex;
  text: Hex;
  accent: Hex;
  border: Hex;
  radius: number;
  borderWidth: number;
  headingFont: FontId;
  bodyFont: FontId;
  align: 'start' | 'center' | 'end';
}

export interface BlockBase {
  id: string;
  size: BlockSize;
  style?: Partial<BlockStyle>;
}

export interface NftRef {
  id: AssetId;
  caption?: string;
  size: 1 | 2;
}

export interface MarketRef {
  kind: 'paper';
  symbol: SymbolCode;
}

export interface TokenRef {
  market: MarketRef;
  hidden: boolean;
  hideAmount: boolean;
}

export interface LinkItem {
  label: string;
  url: string;
}

export interface IdentityBlock extends BlockBase {
  type: 'identity';
  avatarShape: 'circle' | 'square' | 'theme';
  showUsername: boolean;
}

export interface NftsBlock extends BlockBase {
  type: 'nfts';
  title?: string;
  view: 'grid' | 'hero' | 'row';
  items: NftRef[];
}

export interface TokensBlock extends BlockBase {
  type: 'tokens';
  title?: string;
  view: 'list' | 'cards';
  items: TokenRef[];
  newTokens: 'hide' | 'append';
}

export interface BioBlock extends BlockBase {
  type: 'bio';
  text: string;
}

export interface LinksBlock extends BlockBase {
  type: 'links';
  items: LinkItem[];
}

export interface TradeBlock {
  id: string;
  type: 'trade';
  size: WideBlockSize;
  style?: Partial<BlockStyle>;
}

export interface SupportersBlock {
  id: string;
  type: 'supporters';
  size: WideBlockSize;
  style?: Partial<BlockStyle>;
  limit: number;
}

export type Block =
  | IdentityBlock
  | NftsBlock
  | TokensBlock
  | BioBlock
  | LinksBlock
  | TradeBlock
  | SupportersBlock;

export type BlockType = Block['type'];

export interface Media {
  path: string;
  w: number;
  h: number;
  widths: number[];
}

export interface SnapshotIdentity {
  displayName: string;
  avatar?: Media;
  artistSymbol?: SymbolCode;
}

export interface SnapshotNft {
  name: string;
  image: Media;
  animated: boolean;
  link: string;
}

export interface SnapshotToken {
  name: string;
  avatar?: Media;
  amount?: number;
  since: YearMonth;
}

export interface SnapshotSupporter {
  username: string;
  displayName: string;
  avatar?: Media;
  since: YearMonth;
}

export interface SnapshotOg {
  image: string;
  description: string;
}

export interface Snapshot {
  format: 1;
  username: string;
  identity: SnapshotIdentity;
  doc: ProfileDoc;
  nfts: Record<AssetId, SnapshotNft>;
  tokens: Record<SymbolCode, SnapshotToken>;
  supporters?: SnapshotSupporter[];
  og: SnapshotOg;
  publishedAt: number;
  holdingsAt: number;
}

export interface MarketPriceResponse {
  symbol: SymbolCode;
  next_token_lamports: number;
  next_token_total_lamports: number;
}

export type DocMigration = (doc: Record<string, unknown>) => Record<string, unknown>;

export interface MigrateDocOptions {
  targetVersion?: number;
  migrations?: ReadonlyMap<number, DocMigration>;
}

export interface MigrateDocResult {
  doc: ProfileDoc;
  migrated: boolean;
  fromVersion: number;
  toVersion: number;
}

/**
 * Built-in format-version migrations (from version N to version N + 1).
 * Format v1 is the initial version, so no migrations are registered yet.
 */
export const DOC_MIGRATIONS: ReadonlyMap<number, DocMigration> = new Map();

export class UnsupportedDocVersionError extends Error {
  readonly foundVersion: unknown;
  readonly targetVersion: number;

  constructor(message: string, foundVersion: unknown, targetVersion: number) {
    super(message);
    this.name = 'UnsupportedDocVersionError';
    this.foundVersion = foundVersion;
    this.targetVersion = targetVersion;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Runs sequential format-version migrations (e.g. v1 -> v2 -> ...) on a raw
 * profile document without mutating the caller's object.
 */
export function migrateProfileDoc(
  input: unknown,
  options: MigrateDocOptions = {},
): MigrateDocResult {
  const targetVersion = options.targetVersion ?? CURRENT_DOC_VERSION;
  const registry = options.migrations ?? DOC_MIGRATIONS;

  if (!isPlainRecord(input)) {
    throw new UnsupportedDocVersionError(
      'Profile document must be a JSON object',
      undefined,
      targetVersion,
    );
  }

  const rawVersion = input.version;
  if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion < 1) {
    throw new UnsupportedDocVersionError(
      `Invalid profile document version: ${String(rawVersion)}`,
      rawVersion,
      targetVersion,
    );
  }

  if (rawVersion > targetVersion) {
    throw new UnsupportedDocVersionError(
      `Profile document version ${rawVersion} is newer than supported version ${targetVersion}`,
      rawVersion,
      targetVersion,
    );
  }

  let current = structuredClone(input);
  let version = rawVersion;

  while (version < targetVersion) {
    const step = registry.get(version);
    if (!step) {
      throw new UnsupportedDocVersionError(
        `No migration registered from version ${version} to ${version + 1}`,
        version,
        targetVersion,
      );
    }
    const next = step(current);
    if (!isPlainRecord(next) || next.version !== version + 1) {
      throw new UnsupportedDocVersionError(
        `Migration from version ${version} did not produce version ${version + 1}`,
        isPlainRecord(next) ? next.version : undefined,
        targetVersion,
      );
    }
    current = next;
    version += 1;
  }

  return {
    doc: current as unknown as ProfileDoc,
    migrated: rawVersion !== version,
    fromVersion: rawVersion,
    toVersion: version,
  };
}
