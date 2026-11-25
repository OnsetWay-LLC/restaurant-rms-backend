export const APP = 'app';

export const CHANNELS = ['sms', 'whatsapp', 'email', 'push'] as const;
export type MessageChannel = (typeof CHANNELS)[number];

export const LOCALES = ['ar', 'en'] as const;
export type MessageLocale = (typeof LOCALES)[number];

export const MESSAGE_CLASSES = ['marketing', 'transactional'] as const;
export type MessageClass = (typeof MESSAGE_CLASSES)[number];

export const AUDIENCE_TYPES = [
  'segment',
  'occasion',
  'filter',
  'loyalty_expiry',
  'all_consented',
] as const;
export type AudienceType = (typeof AUDIENCE_TYPES)[number];

export const TRIGGER_TYPES = [
  'birthday',
  'anniversary',
  'first_order',
  'lapsed',
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const CONSENT_SOURCES = [
  'pos',
  'web',
  'app',
  'paper',
  'staff',
  'import',
  'unsubscribe_link',
  'inbound_keyword',
  'customer_request',
] as const;

export const SUPPRESSION_REASONS = [
  'unsubscribed',
  'manual',
  'complaint',
  'bounce',
  'import',
  'legal',
] as const;

/* variables a template may use */
export const TEMPLATE_VARIABLES = [
  'customer_name',
  'first_name',
  'restaurant_name',
  'coupon_code',
  'unsubscribe_url',
  'link_url',
  'occasion_label',
] as const;

/* messages in these states are finished: nothing more will be sent */
export const FINAL_MESSAGE_STATUSES = [
  'sent',
  'delivered',
  'failed',
  'invalid_destination',
  'suppressed_no_consent',
  'suppressed_blocklist',
  'suppressed_frequency_cap',
  'control_holdout',
  'cancelled',
  'cancelled_exit_condition',
] as const;

/* a message in one of these states reached the provider */
export const SENT_STATUSES = ['sent', 'delivered'] as const;

/* Arabic and English unsubscribe keywords answered by SMS / WhatsApp */
export const STOP_KEYWORDS = [
  'stop',
  'unsubscribe',
  'cancel',
  'الغاء',
  'إلغاء',
  'ايقاف',
  'إيقاف',
];
