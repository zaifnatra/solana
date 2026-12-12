export interface Media {
  path: string;
  w: number;
  h: number;
  widths: number[];
}

export interface PatternRecipe {
  pattern: 'waves';
  seed: number;
  density: number;
  scale: number;
  weight: number;
  colors: ('accent' | 'text' | 'muted' | 'border')[];
}

export interface BlockStyle {
  surface?: string;
  text?: string;
  accent?: string;
  border?: string;
  radius?: number;
  borderWidth?: number;
  headingFont?: string;
  bodyFont?: string;
  align?: 'start' | 'center' | 'end';
}

export interface BlockBase {
  id: string;
  size: { w: 1 | 2 | 4; h: 1 | 2 };
  style?: BlockStyle;
}

export type Block = BlockBase &
  (
    | { type: 'identity'; avatarShape: 'circle' | 'square' | 'theme'; showUsername: boolean }
    | {
        type: 'nfts';
        title?: string;
        view: 'grid' | 'hero' | 'row';
        items: { id: string; caption?: string; size: 1 | 2 }[];
      }
    | {
        type: 'tokens';
        title?: string;
        view: 'list' | 'cards';
        items: { market: { kind: 'paper'; symbol: string }; hidden: boolean; hideAmount: boolean }[];
        newTokens: 'hide' | 'append';
      }
    | { type: 'bio'; text: string }
    | { type: 'links'; items: { label: string; url: string }[] }
    | { type: 'trade' }
    | { type: 'supporters'; limit: number }
  );

export interface ProfileDoc {
  version: 1;
  theme: {
    colors: {
      page: string;
      surface: string;
      text: string;
      muted: string;
      accent: string;
      border: string;
    };
    radius: { block: number; image: number; button: number };
    border: { width: number; style: 'solid' | 'dashed' | 'double' | 'none' };
    font: { heading: string; body: string; scale: number };
    spacing: { gap: number; padding: number };
    shadow: 'none' | 'soft' | 'hard';
  };
  background:
    | { type: 'solid'; color: string }
    | { type: 'gradient'; angle: number; stops: { color: string; at: number }[] }
    | { type: 'pattern'; recipe: PatternRecipe };
  blocks: Block[];
}

export interface Snapshot {
  format: 1;
  username: string;
  etag: string;
  identity: { displayName: string; avatar?: Media; artistSymbol?: string };
  doc: ProfileDoc;
  nfts: Record<string, { name: string; image: Media; animated: boolean; link: string }>;
  tokens: Record<
    string,
    { name: string; avatar?: Media; amount?: number; since: string }
  >;
  supporters?: { username: string; displayName: string; avatar?: Media; since: string }[];
  og: { image: string; description: string };
  publishedAt: number;
  holdingsAt: number;
}

const SAMPLE_NFTS: Snapshot['nfts'] = {
  nft_01: {
    name: 'Saint-Laurent Nocturne #01',
    image: { path: 'media/sample-01', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft01',
  },
  nft_02: {
    name: 'Mile End Tape Loop #14',
    image: { path: 'media/sample-02', w: 1200, h: 1500, widths: [400, 800, 1600] },
    animated: true,
    link: 'https://solscan.io/token/SampleNft02',
  },
  nft_03: {
    name: 'Parc Jean-Drapeau Sunset',
    image: { path: 'media/sample-03', w: 1600, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft03',
  },
  nft_04: {
    name: 'Metro Berri-UQAM Study',
    image: { path: 'media/sample-04', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft04',
  },
  nft_05: {
    name: 'Plateau Modular Session',
    image: { path: 'media/sample-05', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft05',
  },
  nft_06: {
    name: 'Habitat 67 Brutalist Frame',
    image: { path: 'media/sample-06', w: 1600, h: 1000, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft06',
  },
  nft_07: {
    name: 'Vieux-Port Foghorn #07',
    image: { path: 'media/sample-07', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft07',
  },
  nft_08: {
    name: 'Hiver a Montreal (Edition 8/25)',
    image: { path: 'media/sample-08', w: 1200, h: 1500, widths: [400, 800, 1600] },
    animated: true,
    link: 'https://solscan.io/token/SampleNft08',
  },
  nft_09: {
    name: 'Synthese Analogique IV',
    image: { path: 'media/sample-09', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft09',
  },
  nft_10: {
    name: 'Bruit Blanc - Printemps',
    image: { path: 'media/sample-10', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft10',
  },
  nft_11: {
    name: 'Lachine Canal Reflection',
    image: { path: 'media/sample-11', w: 1600, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft11',
  },
  nft_12: {
    name: 'Nuit Blanche Archive #12',
    image: { path: 'media/sample-12', w: 1200, h: 1200, widths: [400, 800, 1600] },
    animated: false,
    link: 'https://solscan.io/token/SampleNft12',
  },
};

const SAMPLE_TOKENS: Snapshot['tokens'] = {
  KINJI: {
    name: 'Kinji',
    avatar: { path: 'media/artist-kinji', w: 720, h: 720, widths: [400] },
    amount: 42,
    since: '2026-03',
  },
  KAYTRA: {
    name: 'Kaytra',
    avatar: { path: 'media/artist-kaytra', w: 720, h: 720, widths: [400] },
    amount: 15,
    since: '2026-04',
  },
  LEAN: {
    name: 'Lean',
    avatar: { path: 'media/artist-lean', w: 720, h: 720, widths: [400] },
    since: '2026-06',
  },
  TECCA: {
    name: 'Tecca',
    avatar: { path: 'media/artist-tecca', w: 720, h: 720, widths: [400] },
    amount: 8,
    since: '2026-08',
  },
  BLUE: {
    name: 'Blue Sax',
    avatar: { path: 'media/artist-blue', w: 720, h: 720, widths: [400] },
    amount: 120,
    since: '2026-10',
  },
};

export const SAMPLE_SNAPSHOTS: Record<string, Snapshot> = {
  demo: {
    format: 1,
    username: 'demo',
    etag: 'phase0-demo-v1',
    identity: {
      displayName: 'Camille Tremblay',
      avatar: { path: 'media/avatar-demo', w: 320, h: 320, widths: [400] },
    },
    doc: {
      version: 1,
      theme: {
        colors: {
          page: '#0e0c14',
          surface: '#17131fef',
          text: '#f5f2eb',
          muted: '#b5aec4',
          accent: '#ff7a59',
          border: '#322b44',
        },
        radius: { block: 20, image: 12, button: 999 },
        border: { width: 1, style: 'solid' },
        font: { heading: 'space-grotesk', body: 'inter', scale: 1.0 },
        spacing: { gap: 16, padding: 20 },
        shadow: 'soft',
      },
      background: {
        type: 'pattern',
        recipe: {
          pattern: 'waves',
          seed: 42,
          density: 12,
          scale: 1.0,
          weight: 2,
          colors: ['accent', 'border'],
        },
      },
      blocks: [
        {
          id: 'identity-1',
          type: 'identity',
          size: { w: 2, h: 1 },
          avatarShape: 'circle',
          showUsername: true,
        },
        {
          id: 'bio-1',
          type: 'bio',
          size: { w: 2, h: 1 },
          text: 'Collectionneuse et curatrice independante a Montreal. **Musique locale**, art generatif et *editions numeriques*.\n\nToujours a la recherche des prochaines scenes independantes du Mile End et du Plateau.',
        },
        {
          id: 'nfts-1',
          type: 'nfts',
          title: 'Selected pieces',
          view: 'grid',
          size: { w: 4, h: 2 },
          items: [
            { id: 'nft_01', caption: 'Opening night edition', size: 2 },
            { id: 'nft_02', caption: 'Animated loop — click for original', size: 1 },
            { id: 'nft_03', size: 1 },
            { id: 'nft_04', size: 1 },
            { id: 'nft_05', caption: 'Live recording stem cover', size: 1 },
            { id: 'nft_06', size: 1 },
            { id: 'nft_07', size: 1 },
            { id: 'nft_08', caption: 'Winter archive', size: 1 },
          ],
        },
        {
          id: 'tokens-1',
          type: 'tokens',
          title: 'Artists I back',
          view: 'list',
          size: { w: 2, h: 1 },
          newTokens: 'hide',
          style: {
            surface: '#1d1729',
            accent: '#5ce1e6',
          },
          items: [
            { market: { kind: 'paper', symbol: 'KINJI' }, hidden: false, hideAmount: false },
            { market: { kind: 'paper', symbol: 'KAYTRA' }, hidden: false, hideAmount: false },
            { market: { kind: 'paper', symbol: 'LEAN' }, hidden: false, hideAmount: true },
            { market: { kind: 'paper', symbol: 'TECCA' }, hidden: false, hideAmount: false },
            { market: { kind: 'paper', symbol: 'BLUE' }, hidden: false, hideAmount: false },
          ],
        },
        {
          id: 'links-1',
          type: 'links',
          size: { w: 2, h: 1 },
          items: [
            { label: 'Curated Montreal playlist', url: 'https://bandcamp.com/mtlminted-demo' },
            { label: 'Gallery notes & essays', url: 'https://mtlminted.example/notes' },
            { label: 'SoundCloud archive', url: 'https://soundcloud.com/mtlminted-demo' },
            { label: 'Are.na visual research', url: 'https://are.na/mtlminted-demo' },
            { label: 'Festival calendar', url: 'https://mutek.org' },
            { label: 'Studio contact', url: 'https://mtlminted.example/contact' },
          ],
        },
        {
          id: 'nfts-2',
          type: 'nfts',
          title: 'Archive shelf',
          view: 'row',
          size: { w: 4, h: 1 },
          style: {
            radius: 12,
            border: '#493c66',
          },
          items: [
            { id: 'nft_09', size: 1 },
            { id: 'nft_10', size: 1 },
            { id: 'nft_11', size: 1 },
            { id: 'nft_12', size: 1 },
          ],
        },
      ],
    },
    nfts: SAMPLE_NFTS,
    tokens: SAMPLE_TOKENS,
    og: {
      image: 'https://files.mtlminted.example/og/sample-demo.png',
      description: 'Collectionneuse et curatrice independante a Montreal.',
    },
    publishedAt: 1797091200,
    holdingsAt: 1797091200,
  },
  'artist-demo': {
    format: 1,
    username: 'artist-demo',
    etag: 'phase0-artist-demo-v1',
    identity: {
      displayName: 'Kinji',
      avatar: { path: 'media/artist-kinji', w: 720, h: 720, widths: [400] },
      artistSymbol: 'KINJI',
    },
    doc: {
      version: 1,
      theme: {
        colors: {
          page: '#0c0f16',
          surface: '#151b28ee',
          text: '#f3f6fb',
          muted: '#9ea9bd',
          accent: '#f5b700',
          border: '#2c3750',
        },
        radius: { block: 16, image: 10, button: 12 },
        border: { width: 1, style: 'solid' },
        font: { heading: 'syne', body: 'dm-sans', scale: 1.0 },
        spacing: { gap: 16, padding: 20 },
        shadow: 'soft',
      },
      background: {
        type: 'gradient',
        angle: 135,
        stops: [
          { color: '#0c0f16', at: 0 },
          { color: '#1b1630', at: 55 },
          { color: '#0f202c', at: 100 },
        ],
      },
      blocks: [
        {
          id: 'identity-1',
          type: 'identity',
          size: { w: 2, h: 1 },
          avatarShape: 'theme',
          showUsername: true,
        },
        {
          id: 'trade-1',
          type: 'trade',
          size: { w: 2, h: 1 },
        },
        {
          id: 'supporters-1',
          type: 'supporters',
          size: { w: 2, h: 1 },
          limit: 8,
        },
        {
          id: 'bio-1',
          type: 'bio',
          size: { w: 2, h: 1 },
          text: 'Montreal rapper blending **bilingual energy** and late-night synths.\n\nNew sessions recorded live on Rue Saint-Denis.',
        },
        {
          id: 'nfts-1',
          type: 'nfts',
          title: 'Visuals & editions',
          view: 'grid',
          size: { w: 4, h: 1 },
          items: [
            { id: 'nft_01', size: 1 },
            { id: 'nft_02', size: 1 },
            { id: 'nft_05', size: 1 },
            { id: 'nft_08', size: 1 },
          ],
        },
        {
          id: 'links-1',
          type: 'links',
          size: { w: 4, h: 1 },
          items: [
            { label: 'Bandcamp releases', url: 'https://bandcamp.com/kinji-demo' },
            { label: 'Tour dates', url: 'https://mtlminted.example/kinji-tour' },
            { label: 'Press kit', url: 'https://mtlminted.example/kinji-press' },
          ],
        },
      ],
    },
    nfts: SAMPLE_NFTS,
    tokens: SAMPLE_TOKENS,
    supporters: [
      { username: 'camille_mtl', displayName: 'Camille Tremblay', since: '2026-03' },
      { username: 'gabriel_514', displayName: 'Gabriel Roy', since: '2026-03' },
      { username: 'amira_b', displayName: 'Amira Benali', since: '2026-04' },
      { username: 'leopold', displayName: 'Leopold Cote', since: '2026-05' },
      { username: 'noemie_art', displayName: 'Noemie Gagnon', since: '2026-06' },
      { username: 'tariq_sound', displayName: 'Tariq Mansour', since: '2026-07' },
      { username: 'sasha_k', displayName: 'Sasha Kovacs', since: '2026-09' },
      { username: 'yves_record', displayName: 'Yves Bouchard', since: '2026-11' },
    ],
    og: {
      image: 'https://files.mtlminted.example/og/sample-artist.png',
      description: 'Montreal rapper blending bilingual energy and late-night synths.',
    },
    publishedAt: 1797091200,
    holdingsAt: 1797091200,
  },
};
