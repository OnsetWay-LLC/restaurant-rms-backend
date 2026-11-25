export type BrandingStatus = 'draft' | 'published';

/*
 * Where a stored image sits on the row (the `variant` of the logo:
 * light = logo_path, dark = logo_dark_path).
 */
export type BrandingImageSlot = 'logo_path' | 'logo_dark_path' | 'cover_path';

export const BRANDING_IMAGE_SLOTS: BrandingImageSlot[] = [
  'logo_path',
  'logo_dark_path',
  'cover_path',
];

export interface BrandingRow {
  id: string;
  status: BrandingStatus;
  version: number;
  settings: Record<string, unknown>;
  logo_path: string | null;
  logo_dark_path: string | null;
  cover_path: string | null;
  updated_by: string | null;
  updated_by_name: string | null;
  updated_at: Date;
  published_by: string | null;
  published_by_name: string | null;
  published_at: Date | null;
}

/*
 * One version in the API: the settings as the frontend sent them, plus
 * the server fields.
 */
export type BrandingView = Record<string, unknown> & {
  version: number;
  status: BrandingStatus;
  logo_url: string | null;
  logo_dark_url: string | null;
  cover_url: string | null;
  updated_at: Date;
  updated_by_name: string | null;
  published_at: Date | null;
  published_by_name: string | null;
};

export interface BrandingResponse {
  menu_languages: string[];
  published: BrandingView | null;
  draft: BrandingView | null;
}
