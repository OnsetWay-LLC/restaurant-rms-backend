export const WALLET_ASSET_KINDS = ['logo', 'icon', 'strip'] as const;

/* 1 MB is plenty for a pass image */
export const MAX_ASSET_BYTES = 1024 * 1024;

export const ASSET_FOLDER = 'geo/wallet';

export interface AssetRule {
  /* what Apple recommends (pixels), shown to the owner */
  recommended: string;
  min_width: number;
  max_width: number;
  /* width / height must be inside this range */
  min_ratio: number;
  max_ratio: number;
  /* required for the pass to look right */
  required: boolean;
}

export const ASSET_RULES: Record<
  (typeof WALLET_ASSET_KINDS)[number],
  AssetRule
> = {
  /* the small square icon (lock screen, notifications) */
  icon: {
    recommended: '87x87 (square)',
    min_width: 58,
    max_width: 1024,
    min_ratio: 1,
    max_ratio: 1,
    required: true,
  },
  /* the logo at the top left of the pass */
  logo: {
    recommended: '320x100 (up to 160x50 points)',
    min_width: 120,
    max_width: 1200,
    min_ratio: 1,
    max_ratio: 8,
    required: true,
  },
  /* the banner behind the offer text (coupon passes) */
  strip: {
    recommended: '750x288',
    min_width: 375,
    max_width: 2250,
    min_ratio: 2,
    max_ratio: 5,
    required: false,
  },
};

/* why a pass was voided (stored in mkt_geo_passes.void_reason) */
export const VOID_REASONS = {
  ADMIN: 'admin',
  OFFER_INACTIVE: 'offer_inactive',
  CONSENT_WITHDRAWN: 'consent_withdrawn',
  ERASED: 'erased',
  BRANCH_INACTIVE: 'branch_inactive',
} as const;
