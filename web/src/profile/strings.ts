export type Locale = 'en' | 'fr';

export interface ProfileStrings {
  brandName: string;
  barHome: string;
  barReport: string;
  barMakeYourOwn: string;
  skipToContent: string;
  artistPageLink: string;
  nftsDefaultTitle: string;
  nftsEmpty: string;
  nftAnimatedBadge: string;
  nftOpenOriginal: string;
  tokensDefaultTitle: string;
  tokensEmpty: string;
  tokenSupporterSince: (monthLabel: string) => string;
  tokenAmountLabel: (amount: number) => string;
  bioHeading: string;
  linksHeading: string;
  linksEmpty: string;
  tradeHeading: string;
  tradeNextTokenLabel: string;
  tradeLoadingPrice: string;
  tradePriceUnavailable: string;
  tradeFeeIncluded: string;
  tradeBuy: string;
  tradeSell: string;
  supportersHeading: string;
  supportersEmpty: string;
  supportersSince: (monthLabel: string) => string;
  notFoundTitle: string;
  notFoundHeading: string;
  notFoundBody: string;
  notFoundHome: string;
  ogDefaultDescription: (username: string) => string;
  pageTitleSuffix: string;
  months: readonly [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
}

export const STRINGS: Record<Locale, ProfileStrings> = {
  en: {
    brandName: 'MTL Minted',
    barHome: 'MTL Minted',
    barReport: 'Report',
    barMakeYourOwn: 'Make your own',
    skipToContent: 'Skip to profile content',
    artistPageLink: 'Artist page',
    nftsDefaultTitle: 'Collection',
    nftsEmpty: 'No collectibles selected yet.',
    nftAnimatedBadge: 'Animated',
    nftOpenOriginal: 'Open original',
    tokensDefaultTitle: 'Artist tokens',
    tokensEmpty: 'No artist tokens shown yet.',
    tokenSupporterSince: (monthLabel) => `Supporter since ${monthLabel}`,
    tokenAmountLabel: (amount) => `${amount} ${amount === 1 ? 'token' : 'tokens'}`,
    bioHeading: 'About',
    linksHeading: 'Links',
    linksEmpty: 'No links added yet.',
    tradeHeading: 'Artist token',
    tradeNextTokenLabel: 'Next token (fee included)',
    tradeLoadingPrice: 'Loading live price…',
    tradePriceUnavailable: 'Price unavailable',
    tradeFeeIncluded: 'Includes trading fee',
    tradeBuy: 'Buy',
    tradeSell: 'Sell',
    supportersHeading: 'Supporters',
    supportersEmpty: 'No public supporters yet.',
    supportersSince: (monthLabel) => `Since ${monthLabel}`,
    notFoundTitle: 'Profile not found — MTL Minted',
    notFoundHeading: 'Profile not found',
    notFoundBody: 'This profile does not exist or is set to private.',
    notFoundHome: 'Back to MTL Minted',
    ogDefaultDescription: (username) => `@${username} on MTL Minted`,
    pageTitleSuffix: 'MTL Minted',
    months: [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ],
  },
  fr: {
    brandName: 'MTL Minted',
    barHome: 'MTL Minted',
    barReport: 'Signaler',
    barMakeYourOwn: 'Créer le vôtre',
    skipToContent: 'Aller au contenu du profil',
    artistPageLink: 'Page artiste',
    nftsDefaultTitle: 'Collection',
    nftsEmpty: 'Aucun objet de collection sélectionné.',
    nftAnimatedBadge: 'Animé',
    nftOpenOriginal: 'Ouvrir l’original',
    tokensDefaultTitle: 'Jetons d’artistes',
    tokensEmpty: 'Aucun jeton d’artiste affiché.',
    tokenSupporterSince: (monthLabel) => `Soutien depuis ${monthLabel}`,
    tokenAmountLabel: (amount) => `${amount} ${amount === 1 ? 'jeton' : 'jetons'}`,
    bioHeading: 'À propos',
    linksHeading: 'Liens',
    linksEmpty: 'Aucun lien ajouté.',
    tradeHeading: 'Jeton d’artiste',
    tradeNextTokenLabel: 'Prochain jeton (frais inclus)',
    tradeLoadingPrice: 'Chargement du prix…',
    tradePriceUnavailable: 'Prix indisponible',
    tradeFeeIncluded: 'Frais de transaction inclus',
    tradeBuy: 'Acheter',
    tradeSell: 'Vendre',
    supportersHeading: 'Soutiens',
    supportersEmpty: 'Aucun soutien public pour le moment.',
    supportersSince: (monthLabel) => `Depuis ${monthLabel}`,
    notFoundTitle: 'Profil introuvable — MTL Minted',
    notFoundHeading: 'Profil introuvable',
    notFoundBody: 'Ce profil n’existe pas ou est privé.',
    notFoundHome: 'Retour à MTL Minted',
    ogDefaultDescription: (username) => `@${username} sur MTL Minted`,
    pageTitleSuffix: 'MTL Minted',
    months: [
      'janvier',
      'février',
      'mars',
      'avril',
      'mai',
      'juin',
      'juillet',
      'août',
      'septembre',
      'octobre',
      'novembre',
      'décembre',
    ],
  },
};

export function getStrings(locale: Locale = 'en'): ProfileStrings {
  return STRINGS[locale];
}

/**
 * Formats a YYYY-MM month string into a localized month + year string.
 * Falls back safely to the raw input if malformed.
 */
export function formatYearMonth(yearMonth: string, locale: Locale = 'en'): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(yearMonth);
  if (!match) {
    return yearMonth;
  }
  const year = match[1];
  const monthIndex = Number(match[2]) - 1;
  const monthName = STRINGS[locale].months[monthIndex];
  if (!monthName) {
    return yearMonth;
  }
  return `${monthName} ${year}`;
}
