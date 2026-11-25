import type { MessageChannel } from '../marketing/marketing.constants';

export const APP = 'app';

/* the API prefix set in main.ts; relative download links carry it */
export const API_PREFIX = '/api/v1';

export const GEO_PURPOSES = [
  'data_processing',
  'marketing_sms',
  'marketing_whatsapp',
  'marketing_email',
  'marketing_push',
  'location_offers',
  'wallet_pass',
] as const;
export type GeoPurpose = (typeof GEO_PURPOSES)[number];

/* the marketing purpose of each message channel */
export const CHANNEL_PURPOSE: Record<MessageChannel, GeoPurpose> = {
  sms: 'marketing_sms',
  whatsapp: 'marketing_whatsapp',
  email: 'marketing_email',
  push: 'marketing_push',
};

export const PURPOSE_CHANNEL: Partial<Record<GeoPurpose, MessageChannel>> = {
  marketing_sms: 'sms',
  marketing_whatsapp: 'whatsapp',
  marketing_email: 'email',
  marketing_push: 'push',
};

export const OFFER_CHANNELS = ['inline', 'wallet', 'whatsapp', 'sms'] as const;
export type OfferChannel = (typeof OFFER_CHANNELS)[number];

/* the paid, server-side channels a geo offer can go out on */
export const PAID_CHANNELS = ['whatsapp', 'sms'] as const;
export type PaidChannel = (typeof PAID_CHANNELS)[number];

export const PING_RESULTS = [
  'offer',
  'throttled',
  'low_accuracy',
  'outside_radius',
  'quiet_hours',
  'no_offer',
  'cooldown',
  'daily_cap',
] as const;
export type PingResult = (typeof PING_RESULTS)[number];

export const GEO_TOKEN_PREFIX = 'geo_';
export const TOKEN_SHAPE = /^geo_[A-Za-z0-9_-]{20,60}$/;

/* extra opt-out words on top of marketing's STOP_KEYWORDS */
export const EXTRA_STOP_WORDS = ['stopall', 'end', 'quit', 'توقف', 'وقف'];
export const STOP_ALL_WORDS = [
  'stop all',
  'stopall',
  'الغاء الكل',
  'إلغاء الكل',
  'ايقاف الكل',
  'إيقاف الكل',
];

export const SOURCES = ['qr_scan', 'pwa', 'staff'] as const;
export type SubscriberSource = (typeof SOURCES)[number];
