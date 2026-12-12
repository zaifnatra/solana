import { MAX_DOC_BYTES, MAX_NFTS, type Block, type ProfileDoc, type Snapshot } from './doc.ts';
import {
  validateProfileSchema,
  validateSnapshotSchema,
  type CompiledSchemaError,
} from './validate.compiled.mjs';

export type ValidationRule =
  | 'doc_too_large'
  | 'invalid_json'
  | 'schema'
  | 'duplicate_block_id'
  | 'missing_identity_block'
  | 'multiple_identity_blocks'
  | 'too_many_nfts'
  | 'artist_only_block'
  | 'unsafe_link_host'
  | 'hidden_token_in_snapshot'
  | 'hidden_amount_in_snapshot';

export interface ValidationError {
  readonly rule: ValidationRule;
  readonly path: string;
  readonly message: string;
}

export type ValidationResult =
  | { readonly valid: true; readonly errors: readonly [] }
  | { readonly valid: false; readonly errors: readonly ValidationError[] };

export interface ValidateProfileOptions {
  readonly isArtist?: boolean;
  readonly byteLength?: number;
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

function mapSchemaErrors(errors: CompiledSchemaError[] | null | undefined): ValidationError[] {
  if (!errors || errors.length === 0) {
    return [{ rule: 'schema', path: '/', message: 'Schema validation failed' }];
  }
  return errors.map((err) => ({
    rule: 'schema',
    path: err.instancePath || '/',
    message: err.message ? `${err.keyword}: ${err.message}` : err.keyword,
  }));
}

function hasUnsafeHostOrControlChars(rawUrl: string): boolean {
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local');
}

function checkExtraProfileRules(doc: ProfileDoc, isArtist: boolean): ValidationError[] {
  const errors: ValidationError[] = [];
  const seenIds = new Set<string>();
  let identityCount = 0;
  let totalNfts = 0;

  doc.blocks.forEach((block: Block, index: number) => {
    const blockPath = `/blocks/${index}`;

    if (seenIds.has(block.id)) {
      errors.push({
        rule: 'duplicate_block_id',
        path: `${blockPath}/id`,
        message: `Duplicate block id "${block.id}"`,
      });
    } else {
      seenIds.add(block.id);
    }

    if (block.type === 'identity') {
      identityCount += 1;
    } else if (block.type === 'nfts') {
      totalNfts += block.items.length;
    } else if (block.type === 'trade' || block.type === 'supporters') {
      if (!isArtist) {
        errors.push({
          rule: 'artist_only_block',
          path: `${blockPath}/type`,
          message: `Block type "${block.type}" is only allowed on artist profiles`,
        });
      }
    } else if (block.type === 'links') {
      block.items.forEach((item, linkIndex) => {
        if (hasUnsafeHostOrControlChars(item.url)) {
          errors.push({
            rule: 'unsafe_link_host',
            path: `${blockPath}/items/${linkIndex}/url`,
            message: `Link URL must use a public HTTPS host`,
          });
        }
      });
    }
  });

  if (identityCount === 0) {
    errors.push({
      rule: 'missing_identity_block',
      path: '/blocks',
      message: 'Profile must include exactly one identity block',
    });
  } else if (identityCount > 1) {
    errors.push({
      rule: 'multiple_identity_blocks',
      path: '/blocks',
      message: `Profile must include exactly one identity block, found ${identityCount}`,
    });
  }

  if (totalNfts > MAX_NFTS) {
    errors.push({
      rule: 'too_many_nfts',
      path: '/blocks',
      message: `Profile has ${totalNfts} NFTs across all blocks; maximum is ${MAX_NFTS}`,
    });
  }

  return errors;
}

export function validateProfile(
  input: unknown,
  options: ValidateProfileOptions = {},
): ValidationResult {
  const isArtist = options.isArtist ?? false;
  let parsed: unknown = input;
  let byteLength = options.byteLength;

  if (typeof input === 'string') {
    byteLength = byteLength ?? utf8ByteLength(input);
    if (byteLength > MAX_DOC_BYTES) {
      return {
        valid: false,
        errors: [
          {
            rule: 'doc_too_large',
            path: '/',
            message: `Profile document is ${byteLength} bytes; maximum is ${MAX_DOC_BYTES} bytes`,
          },
        ],
      };
    }
    try {
      parsed = JSON.parse(input);
    } catch (err) {
      return {
        valid: false,
        errors: [
          {
            rule: 'invalid_json',
            path: '/',
            message: err instanceof Error ? err.message : 'Invalid JSON',
          },
        ],
      };
    }
  } else if (byteLength === undefined) {
    try {
      const serialized = JSON.stringify(input);
      if (serialized !== undefined) {
        byteLength = utf8ByteLength(serialized);
      }
    } catch {
      // Schema validation below will report invalid structure.
    }
  }

  const errors: ValidationError[] = [];

  if (byteLength !== undefined && byteLength > MAX_DOC_BYTES) {
    errors.push({
      rule: 'doc_too_large',
      path: '/',
      message: `Profile document is ${byteLength} bytes; maximum is ${MAX_DOC_BYTES} bytes`,
    });
  }

  const schemaOk = validateProfileSchema(parsed);
  if (!schemaOk) {
    errors.push(...mapSchemaErrors(validateProfileSchema.errors));
    return { valid: false, errors };
  }

  errors.push(...checkExtraProfileRules(parsed as ProfileDoc, isArtist));

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, errors: [] };
}

export function validateSnapshot(input: unknown): ValidationResult {
  const schemaOk = validateSnapshotSchema(input);
  if (!schemaOk) {
    return { valid: false, errors: mapSchemaErrors(validateSnapshotSchema.errors) };
  }

  const snapshot = input as Snapshot;
  const errors: ValidationError[] = [];

  const docResult = validateProfile(snapshot.doc, {
    isArtist: Boolean(snapshot.identity.artistSymbol),
  });
  if (!docResult.valid) {
    for (const err of docResult.errors) {
      errors.push({
        rule: err.rule,
        path: err.path === '/' ? '/doc' : `/doc${err.path}`,
        message: err.message,
      });
    }
  }

  snapshot.doc.blocks.forEach((block, blockIndex) => {
    if (block.type !== 'tokens') {
      return;
    }
    block.items.forEach((item, itemIndex) => {
      if (item.hidden) {
        errors.push({
          rule: 'hidden_token_in_snapshot',
          path: `/doc/blocks/${blockIndex}/items/${itemIndex}/hidden`,
          message: `Hidden token "${item.market.symbol}" must be removed before publishing a snapshot`,
        });
      }
      const tokenData = snapshot.tokens[item.market.symbol];
      if (item.hideAmount && tokenData && tokenData.amount !== undefined) {
        errors.push({
          rule: 'hidden_amount_in_snapshot',
          path: `/tokens/${item.market.symbol}/amount`,
          message: `Hidden token amount for "${item.market.symbol}" must be omitted in a published snapshot`,
        });
      }
    });
  });

  for (const [assetId, nft] of Object.entries(snapshot.nfts)) {
    if (hasUnsafeHostOrControlChars(nft.link)) {
      errors.push({
        rule: 'unsafe_link_host',
        path: `/nfts/${assetId}/link`,
        message: 'NFT external link must use a public HTTPS host',
      });
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, errors: [] };
}
