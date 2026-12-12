import type { MarketPriceResponse, Snapshot } from './doc.ts';
import {
  GALLERY_TEMPLATE,
  POSTER_TEMPLATE,
  STAGE_TEMPLATE,
  WALL_TEMPLATE,
  createDocFromTemplate,
  type TemplateId,
} from './templates/index.ts';

// Valid Solana base58 sample asset IDs (44 chars, no 0/O/I/l).
export const MOCK_ASSETS = {
  vinylNight: 'Mt1ArtPress111111111111111111111111111111111',
  stLaurent: 'Mt1ArtPress222222222222222222222222222222222',
  mileEndLoop: 'Mt1ArtPress333333333333333333333333333333333',
  casaPoster: 'Mt1ArtPress444444444444444444444444444444444',
  metroEcho: 'Mt1ArtPress555555555555555555555555555555555',
} as const;

const MOCK_NFTS: Snapshot['nfts'] = {
  [MOCK_ASSETS.vinylNight]: {
    name: 'Midnight Vinyl Session #04',
    image: { path: 'media/mock-nft-1', w: 800, h: 800, widths: [400, 800] },
    animated: false,
    link: 'https://solscan.io/token/Mt1ArtPress111111111111111111111111111111111',
  },
  [MOCK_ASSETS.stLaurent]: {
    name: 'St-Laurent Neon Study',
    image: { path: 'media/mock-nft-2', w: 800, h: 800, widths: [400, 800] },
    animated: true,
    link: 'https://solscan.io/token/Mt1ArtPress222222222222222222222222222222222',
  },
  [MOCK_ASSETS.mileEndLoop]: {
    name: 'Mile End Tape Loop #12',
    image: { path: 'media/mock-nft-3', w: 800, h: 800, widths: [400, 800] },
    animated: false,
    link: 'https://solscan.io/token/Mt1ArtPress333333333333333333333333333333333',
  },
  [MOCK_ASSETS.casaPoster]: {
    name: 'Casa del Popolo Print',
    image: { path: 'media/mock-nft-4', w: 800, h: 800, widths: [400, 800] },
    animated: false,
    link: 'https://solscan.io/token/Mt1ArtPress444444444444444444444444444444444',
  },
  [MOCK_ASSETS.metroEcho]: {
    name: 'Green Line Echoes',
    image: { path: 'media/mock-nft-5', w: 800, h: 800, widths: [400, 800] },
    animated: false,
    link: 'https://solscan.io/token/Mt1ArtPress555555555555555555555555555555555',
  },
};

const MOCK_TOKENS: Snapshot['tokens'] = {
  KINJI: {
    name: 'Kinji00',
    avatar: { path: 'media/mock-artist-kinji', w: 400, h: 400, widths: [400] },
    amount: 14,
    since: '2025-11',
  },
  KAYTRA: {
    name: 'Kaytranada',
    avatar: { path: 'media/mock-artist-kaytra', w: 400, h: 400, widths: [400] },
    since: '2025-09',
  },
  BLUE: {
    name: 'Blue Lab',
    avatar: { path: 'media/mock-artist-blue', w: 400, h: 400, widths: [400] },
    amount: 6,
    since: '2026-02',
  },
};

export const MOCK_MARKETS: Readonly<Record<string, MarketPriceResponse>> = {
  KINJI: {
    symbol: 'KINJI',
    next_token_lamports: 15_000_000,
    next_token_total_lamports: 15_750_000,
  },
  KAYTRA: {
    symbol: 'KAYTRA',
    next_token_lamports: 24_000_000,
    next_token_total_lamports: 25_200_000,
  },
  LEAN: {
    symbol: 'LEAN',
    next_token_lamports: 12_000_000,
    next_token_total_lamports: 12_600_000,
  },
  TECCA: {
    symbol: 'TECCA',
    next_token_lamports: 18_500_000,
    next_token_total_lamports: 19_425_000,
  },
  BLUE: {
    symbol: 'BLUE',
    next_token_lamports: 9_000_000,
    next_token_total_lamports: 9_450_000,
  },
};

function buildGallerySnapshot(): Snapshot {
  const doc = createDocFromTemplate(GALLERY_TEMPLATE, {
    bioText:
      'Collecting **Montreal underground** pressings, cassette sleeves, and late-night club flyers.\nAlways listening for *warm basslines* and independent releases.',
    tokenSymbols: ['KINJI', 'KAYTRA', 'BLUE'],
  });
  for (const block of doc.blocks) {
    if (block.type === 'nfts') {
      block.title = 'Featured archive';
      block.items = [
        {
          id: MOCK_ASSETS.vinylNight,
          caption: 'Midnight Vinyl Session #04 — Plateau press',
          size: 2,
        },
        { id: MOCK_ASSETS.stLaurent, caption: 'St-Laurent Neon Study (animated loop)', size: 1 },
        { id: MOCK_ASSETS.mileEndLoop, caption: 'Mile End Tape Loop #12', size: 1 },
        { id: MOCK_ASSETS.casaPoster, caption: 'Casa del Popolo Print', size: 1 },
      ];
    } else if (block.type === 'tokens') {
      block.title = 'Artists I support';
      block.items = [
        { market: { kind: 'paper', symbol: 'KINJI' }, hidden: false, hideAmount: false },
        { market: { kind: 'paper', symbol: 'KAYTRA' }, hidden: false, hideAmount: true },
        { market: { kind: 'paper', symbol: 'BLUE' }, hidden: false, hideAmount: false },
      ];
    } else if (block.type === 'links') {
      block.items = [
        { label: 'Bandcamp shelf', url: 'https://bandcamp.com/camille_mtl' },
        { label: 'Monthly radio mix', url: 'https://soundcloud.com/camille_mtl' },
        { label: 'Concert photography', url: 'https://example.org/camille/photos' },
      ];
    }
  }

  return {
    format: 1,
    username: 'gallery',
    identity: {
      displayName: 'Camille Tremblay',
      avatar: { path: 'media/mock-avatar-user', w: 400, h: 400, widths: [400] },
    },
    doc,
    nfts: MOCK_NFTS,
    tokens: MOCK_TOKENS,
    og: {
      image: 'og/gallery.png',
      description: 'Collecting Montreal underground pressings, cassette sleeves, and club flyers.',
    },
    publishedAt: 1796500000,
    holdingsAt: 1796500000,
  };
}

function buildWallSnapshot(): Snapshot {
  const doc = createDocFromTemplate(WALL_TEMPLATE, {
    bioText:
      'Crate digger & beatmaker in **Rosemont**.\n*Hardware synths*, sharp corners, zero filler.',
    tokenSymbols: ['KINJI', 'KAYTRA', 'BLUE'],
  });
  for (const block of doc.blocks) {
    if (block.type === 'nfts') {
      block.title = 'Wall prints';
      block.items = [
        { id: MOCK_ASSETS.casaPoster, caption: 'Casa del Popolo Print', size: 2 },
        { id: MOCK_ASSETS.mileEndLoop, caption: 'Tape Loop #12', size: 1 },
        { id: MOCK_ASSETS.metroEcho, caption: 'Green Line Echoes', size: 1 },
        { id: MOCK_ASSETS.vinylNight, caption: 'Midnight Vinyl #04', size: 1 },
        { id: MOCK_ASSETS.stLaurent, caption: 'St-Laurent Neon', size: 1 },
      ];
    } else if (block.type === 'tokens') {
      block.title = 'Backed tokens';
      block.items = [
        { market: { kind: 'paper', symbol: 'KINJI' }, hidden: false, hideAmount: false },
        { market: { kind: 'paper', symbol: 'KAYTRA' }, hidden: false, hideAmount: true },
        { market: { kind: 'paper', symbol: 'BLUE' }, hidden: false, hideAmount: false },
      ];
    } else if (block.type === 'links') {
      block.items = [
        { label: 'Drum kit archive', url: 'https://example.org/rosemont-drums' },
        { label: 'Live sets', url: 'https://soundcloud.com/marc_wall' },
      ];
    }
  }

  return {
    format: 1,
    username: 'wall',
    identity: {
      displayName: 'Marc-Antoine Roy',
      avatar: { path: 'media/mock-artist-blue', w: 400, h: 400, widths: [400] },
    },
    doc,
    nfts: MOCK_NFTS,
    tokens: MOCK_TOKENS,
    og: {
      image: 'og/wall.png',
      description: 'Crate digger & beatmaker in Rosemont.',
    },
    publishedAt: 1796500100,
    holdingsAt: 1796500100,
  };
}

function buildPosterSnapshot(): Snapshot {
  const doc = createDocFromTemplate(POSTER_TEMPLATE, {
    bioText:
      'Curating **night-shift electronics** and bilingual club nights across Montreal.\nEvery flyer on this page came from a room with *real subwoofers*.',
    tokenSymbols: ['KINJI', 'KAYTRA', 'BLUE'],
  });
  for (const block of doc.blocks) {
    if (block.type === 'nfts') {
      block.title = 'Poster strip';
      block.items = [
        { id: MOCK_ASSETS.stLaurent, caption: 'St-Laurent Neon Study', size: 1 },
        { id: MOCK_ASSETS.vinylNight, caption: 'Midnight Vinyl Session', size: 1 },
        { id: MOCK_ASSETS.metroEcho, caption: 'Green Line Echoes', size: 1 },
        { id: MOCK_ASSETS.casaPoster, caption: 'Casa del Popolo Print', size: 1 },
      ];
    } else if (block.type === 'tokens') {
      block.title = 'On rotation';
      block.items = [
        { market: { kind: 'paper', symbol: 'KINJI' }, hidden: false, hideAmount: false },
        { market: { kind: 'paper', symbol: 'KAYTRA' }, hidden: false, hideAmount: true },
        { market: { kind: 'paper', symbol: 'BLUE' }, hidden: false, hideAmount: false },
      ];
    } else if (block.type === 'links') {
      block.items = [
        { label: 'Upcoming shows', url: 'https://ra.co/promoters/mtl-nightshift' },
        { label: 'Resident radio', url: 'https://n10.as/shows/nadia' },
        { label: 'Press kit', url: 'https://example.org/nadia-press' },
      ];
    }
  }

  return {
    format: 1,
    username: 'poster',
    identity: {
      displayName: 'Nadia Bélanger',
      avatar: { path: 'media/mock-artist-kaytra', w: 400, h: 400, widths: [400] },
    },
    doc,
    nfts: MOCK_NFTS,
    tokens: MOCK_TOKENS,
    og: {
      image: 'og/poster.png',
      description: 'Curating night-shift electronics and bilingual club nights across Montreal.',
    },
    publishedAt: 1796500200,
    holdingsAt: 1796500200,
  };
}

function buildStageSnapshot(): Snapshot {
  const doc = createDocFromTemplate(STAGE_TEMPLATE, {
    isArtist: true,
    bioText:
      'Producer and vocalist recording out of **Mile End**.\nNew EP *Nocturne 514* streaming everywhere — back the artist token to join early listening sessions.',
    tokenSymbols: ['KAYTRA', 'BLUE'],
  });
  for (const block of doc.blocks) {
    if (block.type === 'nfts') {
      block.title = 'Visual editions';
      block.items = [
        { id: MOCK_ASSETS.vinylNight, caption: 'Nocturne 514 Sleeve', size: 1 },
        { id: MOCK_ASSETS.stLaurent, caption: 'Tour Visual Loop', size: 1 },
        { id: MOCK_ASSETS.mileEndLoop, caption: 'Studio Polaroid #12', size: 1 },
      ];
    } else if (block.type === 'tokens') {
      block.title = 'Artists I collect';
      block.items = [
        { market: { kind: 'paper', symbol: 'KAYTRA' }, hidden: false, hideAmount: true },
        { market: { kind: 'paper', symbol: 'BLUE' }, hidden: false, hideAmount: false },
      ];
    } else if (block.type === 'links') {
      block.items = [
        { label: 'Stream Nocturne 514', url: 'https://open.spotify.com/artist/kinji00' },
        { label: 'Vinyl & merch', url: 'https://kinji00.bandcamp.com' },
        { label: 'Montreal release show', url: 'https://example.org/kinji-tickets' },
      ];
    }
  }

  return {
    format: 1,
    username: 'stage',
    identity: {
      displayName: 'Kinji00',
      avatar: { path: 'media/mock-artist-kinji', w: 400, h: 400, widths: [400] },
      artistSymbol: 'KINJI',
    },
    doc,
    nfts: MOCK_NFTS,
    tokens: MOCK_TOKENS,
    supporters: [
      {
        username: 'zoe_l',
        displayName: 'Zoé Lavoie',
        since: '2026-01',
      },
      {
        username: 'amara_v',
        displayName: 'Amara',
        avatar: { path: 'media/mock-avatar-user', w: 400, h: 400, widths: [400] },
        since: '2025-10',
      },
      {
        username: 'gallery',
        displayName: 'Camille Tremblay',
        avatar: { path: 'media/mock-avatar-user', w: 400, h: 400, widths: [400] },
        since: '2025-11',
      },
      {
        username: 'alex_mtl',
        displayName: 'Alex Côté',
        since: '2025-11',
      },
      {
        username: 'wall',
        displayName: 'Marc-Antoine Roy',
        avatar: { path: 'media/mock-artist-blue', w: 400, h: 400, widths: [400] },
        since: '2026-01',
      },
    ],
    og: {
      image: 'og/stage.png',
      description: 'Kinji00 — Producer and vocalist recording out of Mile End.',
    },
    publishedAt: 1796500300,
    holdingsAt: 1796500300,
  };
}

export const MOCK_SNAPSHOTS: Readonly<Record<TemplateId, Snapshot>> = {
  gallery: buildGallerySnapshot(),
  wall: buildWallSnapshot(),
  poster: buildPosterSnapshot(),
  stage: buildStageSnapshot(),
};

export const MOCK_SNAPSHOT_LIST: readonly Snapshot[] = [
  MOCK_SNAPSHOTS.gallery,
  MOCK_SNAPSHOTS.wall,
  MOCK_SNAPSHOTS.poster,
  MOCK_SNAPSHOTS.stage,
];
