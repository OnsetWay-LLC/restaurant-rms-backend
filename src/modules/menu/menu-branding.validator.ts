import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { ITEM_BUILDERS } from './menu-extras.helpers';

export type BrandingSettings = Record<string, unknown>;

type Json = Record<string, unknown>;

export const BRANDING_TEMPLATES = [
  'burger',
  'pizza',
  'cafe',
  'fine',
  'world',
  'levantine',
  'grill',
  'street',
  'healthy',
  'app',
  'pastel',
  'luxe',
  'split',
  'trifold',
  'editorial',
] as const;

const BRAND_MARKS = ['both', 'logo', 'name'];
const LOGO_PLACEMENTS = ['auto', 'center', 'start', 'banner'];
const COLOR_COUNTS = [2, 3, 4, 5];
const COLOR_ROLES = ['primary', 'accent', 'background', 'surface', 'text'];
const REQUIRED_COLORS: Record<number, string[]> = {
  2: ['primary', 'background'],
  3: ['primary', 'accent', 'background'],
  4: ['primary', 'accent', 'background', 'text'],
  5: ['primary', 'accent', 'background', 'surface', 'text'],
};
const FONTS = [
  'playfair',
  'dm-serif',
  'lora',
  'poppins',
  'montserrat',
  'bebas',
  'nunito',
  'plex',
  'script',
];
const FONT_ROLES = ['brand', 'section', 'item', 'price', 'body', 'accent'];
const CATEGORY_STYLES = ['title', 'title_image'];
const SHARED_BOOLEANS = [
  'show_images',
  'show_descriptions',
  'show_prices',
  'show_calories',
  'show_allergens',
  'show_badges',
];
const INTRO_STYLES = [
  'ring',
  'curtain',
  'plate',
  'steam',
  'sketch',
  'burst',
  'spotlight',
  'bounce',
  'spin',
  'flip',
  'zoom',
  'elastic',
  'stamp',
  'heartbeat',
  'shine',
  'typewriter',
  'letters',
  'neon',
  'wipe',
  'shutter',
  'orbit',
  'liquid',
  'ripple',
];
const ENTRANCES = [
  'rise',
  'fade',
  'zoom',
  'slide',
  'flip',
  'blur',
  'drop',
  'swing',
  'pop',
  'alternate',
  'tilt',
  'unfold',
  'rotate',
  'none',
];
const CART_EFFECTS = [
  'arc',
  'drop',
  'showcase',
  'comet',
  'hops',
  'whirl',
  'confetti',
  'tray',
];
const PAGE_SIZES = ['a4', 'a5', 'letter'];
const SOCIAL_KEYS = [
  'instagram',
  'facebook',
  'tiktok',
  'x',
  'snapchat',
  'youtube',
];
const SHOW_KEYS = [
  'phone',
  'whatsapp',
  'email',
  'website',
  'address',
  ...SOCIAL_KEYS,
];
const IMAGE_MODES = ['auto', 'own'];
const LOOK: Record<string, string[]> = {
  hero: [
    'wave',
    'board',
    'app',
    'cinema',
    'soft',
    'curve',
    'promo',
    'minimal',
    'mosaic',
    'ornament',
  ],
  nav: ['chips', 'underline', 'icons', 'tiles'],
  heading: [
    'ribbon',
    'caps',
    'bold',
    'serif',
    'script',
    'rules',
    'banner',
    'ornament',
  ],
  card: [
    'zigzag',
    'board',
    'grid',
    'list',
    'feature',
    'circle',
    'text',
    'path',
    'float',
  ],
  edge: ['none', 'wave', 'torn', 'curve'],
  pattern: ['none', 'doodles', 'dots', 'arabesque', 'grain'],
  corners: ['sharp', 'soft', 'round'],
  density: ['cozy', 'compact'],
  print: ['editorial', 'split', 'app', 'luxe', 'pastel', 'trifold'],
};

const TOP_KEYS = [
  'template',
  'brand_mark',
  'logo_placement',
  'logo_scale',
  'color_count',
  'colors',
  'fonts',
  'digital',
  'print',
  'contact',
  'texts',
  'images',
  'look',
];
const DIGITAL_KEYS = [
  ...SHARED_BOOLEANS,
  'category_style',
  'intro_animation',
  'intro_style',
  'entrance',
  'cart_effect',
  'builder',
  'builders',
  'builder_branches',
  'ordering_enabled',
];
const PRINT_KEYS = [
  ...SHARED_BOOLEANS,
  'category_style',
  'page_size',
  'include_qr',
];
const CONTACT_KEYS = [
  'phone',
  'whatsapp',
  'email',
  'website',
  'address',
  'social',
  'show',
];

const PHONE = /^\+\d{7,15}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MONEY = /^\d{1,10}(\.\d{1,4})?$/;
const MAX_BUILDER_KEYS = 1000;
const MAX_KEY_LENGTH = 100;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/*
 * 400 in the usual ValidationPipe shape (message list), plus `field`.
 */
function badRequest(field: string, message: string): never {
  throw new BadRequestException({
    statusCode: 400,
    message: [message],
    error: 'Bad Request',
    field,
  });
}

function unprocessable(
  code: string,
  message: string,
  extra: Record<string, unknown>,
): never {
  throw new UnprocessableEntityException({
    statusCode: 422,
    code,
    message,
    ...extra,
  });
}

function path(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function object(value: unknown, field: string): Json {
  if (!isObject(value)) badRequest(field, `${field} must be an object`);

  return value;
}

function rejectUnknown(value: Json, allowed: string[], parent: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      badRequest(
        path(parent, key),
        `property ${path(parent, key)} should not exist`,
      );
    }
  }
}

function oneOf(
  value: unknown,
  list: readonly (string | number)[],
  field: string,
): void {
  if (!list.includes(value as string | number)) {
    badRequest(
      field,
      `${field} must be one of the following values: ${list.join(', ')}`,
    );
  }
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean')
    badRequest(field, `${field} must be a boolean value`);

  return value;
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 500) return false;
  if (!value.startsWith('https://') || /\s/.test(value)) return false;

  try {
    return new URL(value).hostname !== '';
  } catch {
    return false;
  }
}

/*
 * { language: text } in the menu languages only, each text up to
 * `maxLength` characters.
 */
function languageMap(
  value: unknown,
  field: string,
  maxLength: number,
  languages: string[],
): Record<string, string> {
  const source = object(value, field);
  const result: Record<string, string> = {};

  for (const [language, text] of Object.entries(source)) {
    if (!languages.includes(language)) {
      unprocessable(
        'LANGUAGE_NOT_ENABLED',
        `Language "${language}" is not one of the menu languages.`,
        { field, language, menu_languages: languages },
      );
    }

    if (typeof text !== 'string') {
      badRequest(
        `${field}.${language}`,
        `${field}.${language} must be a string`,
      );
    }

    if (Array.from(text).length > maxLength) {
      unprocessable(
        'TEXT_TOO_LONG',
        `${field}.${language} is longer than ${maxLength} characters.`,
        { field, language, max_length: maxLength },
      );
    }

    result[language] = text;
  }

  return result;
}

function validateColors(value: unknown, count: number): Json {
  const source = object(value, 'colors');
  const required = REQUIRED_COLORS[count];
  const result: Json = {};

  rejectUnknown(source, COLOR_ROLES, 'colors');

  for (const role of COLOR_ROLES) {
    const color = source[role];
    const field = `colors.${role}`;

    if (color === undefined || color === null) {
      if (required.includes(role)) {
        unprocessable(
          'INVALID_COLOR',
          `${field} is required for ${count} colors.`,
          {
            field,
          },
        );
      }

      if (color === null) result[role] = null;
      continue;
    }

    if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) {
      unprocessable('INVALID_COLOR', `${field} must be a #RRGGBB color.`, {
        field,
      });
    }

    result[role] = color.toUpperCase();
  }

  return result;
}

function validateFonts(value: unknown): Json {
  const source = object(value, 'fonts');
  const result: Json = {};

  rejectUnknown(source, ['digital', 'print'], 'fonts');

  for (const medium of ['digital', 'print']) {
    const field = `fonts.${medium}`;
    const set = object(source[medium], field);
    const fonts: Json = {};

    rejectUnknown(set, ['unified', ...FONT_ROLES], field);

    if (set.unified !== undefined) {
      fonts.unified = boolean(set.unified, `${field}.unified`);
    }

    for (const role of FONT_ROLES) {
      const font = set[role];

      if (typeof font !== 'string' || !FONTS.includes(font)) {
        unprocessable(
          'INVALID_FONT',
          `${field}.${role} is not an allowed font.`,
          {
            field: `${field}.${role}`,
            allowed: FONTS,
          },
        );
      }

      fonts[role] = font;
    }

    result[medium] = fonts;
  }

  return result;
}

function sharedSection(source: Json, field: string, result: Json): void {
  for (const key of SHARED_BOOLEANS) {
    if (source[key] !== undefined) {
      result[key] = boolean(source[key], `${field}.${key}`);
    }
  }

  if (source.category_style !== undefined) {
    oneOf(source.category_style, CATEGORY_STYLES, `${field}.category_style`);
    result.category_style = source.category_style;
  }
}

/*
 * builders: { <dish type>: { offered: [keys], prices: {key: "0.5000"},
 * limits: {group: {min, max}} } }. The component keys are defined by
 * the frontend and are not checked.
 */
function validateBuilders(value: unknown): Json {
  const field = 'digital.builders';
  const source = object(value, field);
  const result: Json = {};

  for (const [type, raw] of Object.entries(source)) {
    const typeField = `${field}.${type}`;

    oneOf(type, ITEM_BUILDERS, typeField);

    const entry = object(raw, typeField);
    const clean: Json = {};

    rejectUnknown(entry, ['offered', 'prices', 'limits'], typeField);

    if (entry.offered !== undefined) {
      if (
        !Array.isArray(entry.offered) ||
        entry.offered.length > MAX_BUILDER_KEYS ||
        !(entry.offered as unknown[]).every(
          (key) => typeof key === 'string' && key.length <= MAX_KEY_LENGTH,
        )
      ) {
        badRequest(
          `${typeField}.offered`,
          `${typeField}.offered must be a list of text keys`,
        );
      }

      clean.offered = entry.offered as unknown[];
    }

    if (entry.prices !== undefined) {
      const prices = object(entry.prices, `${typeField}.prices`);
      const keys = Object.keys(prices);

      if (keys.length > MAX_BUILDER_KEYS) {
        badRequest(
          `${typeField}.prices`,
          `${typeField}.prices has too many keys`,
        );
      }

      for (const key of keys) {
        const price = prices[key];

        if (
          key.length > MAX_KEY_LENGTH ||
          typeof price !== 'string' ||
          !MONEY.test(price)
        ) {
          badRequest(
            `${typeField}.prices.${key}`,
            `${typeField}.prices.${key} must be a price text such as "0.5000"`,
          );
        }
      }

      clean.prices = prices;
    }

    if (entry.limits !== undefined) {
      const limits = object(entry.limits, `${typeField}.limits`);
      const keys = Object.keys(limits);

      if (keys.length > MAX_BUILDER_KEYS) {
        badRequest(
          `${typeField}.limits`,
          `${typeField}.limits has too many keys`,
        );
      }

      for (const key of keys) {
        const limitField = `${typeField}.limits.${key}`;
        const limit = object(limits[key], limitField);

        rejectUnknown(limit, ['min', 'max'], limitField);

        const { min, max } = limit;

        if (
          key.length > MAX_KEY_LENGTH ||
          !Number.isInteger(min) ||
          !Number.isInteger(max) ||
          (min as number) < 0 ||
          (max as number) < (min as number)
        ) {
          badRequest(
            limitField,
            `${limitField} must be { min, max } whole numbers with 0 <= min <= max`,
          );
        }
      }

      clean.limits = limits;
    }

    result[type] = clean;
  }

  return result;
}

function validateDigital(value: unknown): Json {
  const source = object(value, 'digital');
  const result: Json = {};

  rejectUnknown(source, DIGITAL_KEYS, 'digital');
  sharedSection(source, 'digital', result);

  for (const key of ['intro_animation', 'builder', 'ordering_enabled']) {
    if (source[key] !== undefined) {
      result[key] = boolean(source[key], `digital.${key}`);
    }
  }

  for (const [key, list] of [
    ['intro_style', INTRO_STYLES],
    ['entrance', ENTRANCES],
    ['cart_effect', CART_EFFECTS],
  ] as [string, string[]][]) {
    if (source[key] !== undefined) {
      oneOf(source[key], list, `digital.${key}`);
      result[key] = source[key];
    }
  }

  if (source.builders !== undefined) {
    result.builders = validateBuilders(source.builders);
  }

  /* E1: null / absent = every branch; a list = only those branches (their existence is checked by the service) */
  if (source.builder_branches !== undefined) {
    const list = source.builder_branches;

    if (list === null) {
      result.builder_branches = null;
    } else {
      const uuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

      if (
        !Array.isArray(list) ||
        list.length > 500 ||
        !list.every((x) => typeof x === 'string' && uuid.test(x))
      ) {
        badRequest(
          'digital.builder_branches',
          'digital.builder_branches must be null or a list of branch ids',
        );
      }

      if (new Set(list).size !== list.length) {
        unprocessable('BRANCH_NOT_FOUND', 'Duplicate branch id.', {
          field: 'digital.builder_branches',
        });
      }

      result.builder_branches = list;
    }
  }

  return result;
}

function validatePrint(value: unknown): Json {
  const source = object(value, 'print');
  const result: Json = {};

  rejectUnknown(source, PRINT_KEYS, 'print');
  sharedSection(source, 'print', result);

  if (source.page_size !== undefined) {
    oneOf(source.page_size, PAGE_SIZES, 'print.page_size');
    result.page_size = source.page_size;
  }

  if (source.include_qr !== undefined) {
    result.include_qr = boolean(source.include_qr, 'print.include_qr');
  }

  return result;
}

function validateContact(value: unknown, languages: string[]): Json {
  const source = object(value, 'contact');
  const result: Json = {};

  rejectUnknown(source, CONTACT_KEYS, 'contact');

  for (const key of ['phone', 'whatsapp']) {
    const phone = source[key];

    if (phone === undefined) continue;

    if (phone !== null && (typeof phone !== 'string' || !PHONE.test(phone))) {
      unprocessable(
        'INVALID_PHONE',
        `contact.${key} must look like +962791112233.`,
        {
          field: `contact.${key}`,
        },
      );
    }

    result[key] = phone;
  }

  if (source.email !== undefined) {
    const email = source.email;

    if (
      email !== null &&
      (typeof email !== 'string' || email.length > 254 || !EMAIL.test(email))
    ) {
      unprocessable('INVALID_EMAIL', 'contact.email is not a valid email.', {
        field: 'contact.email',
      });
    }

    result.email = email;
  }

  if (source.website !== undefined) {
    if (source.website !== null && !isHttpsUrl(source.website)) {
      unprocessable(
        'INVALID_URL',
        'contact.website must start with https://.',
        {
          field: 'contact.website',
        },
      );
    }

    result.website = source.website;
  }

  if (source.address !== undefined) {
    result.address = languageMap(
      source.address,
      'contact.address',
      300,
      languages,
    );
  }

  if (source.social !== undefined) {
    const social = object(source.social, 'contact.social');
    const clean: Json = {};

    rejectUnknown(social, SOCIAL_KEYS, 'contact.social');

    for (const key of SOCIAL_KEYS) {
      const link = social[key];

      if (link === undefined) continue;

      if (link !== null && !isHttpsUrl(link)) {
        unprocessable(
          'INVALID_URL',
          `contact.social.${key} must start with https://.`,
          {
            field: `contact.social.${key}`,
          },
        );
      }

      clean[key] = link;
    }

    result.social = clean;
  }

  if (source.show !== undefined) {
    const show = object(source.show, 'contact.show');
    const clean: Json = {};

    rejectUnknown(show, SHOW_KEYS, 'contact.show');

    for (const key of SHOW_KEYS) {
      if (show[key] === undefined) continue;

      const field = `contact.show.${key}`;
      const flags = object(show[key], field);

      rejectUnknown(flags, ['digital', 'print'], field);
      clean[key] = {
        digital: boolean(flags.digital, `${field}.digital`),
        print: boolean(flags.print, `${field}.print`),
      };
    }

    result.show = clean;
  }

  return result;
}

function validateTexts(value: unknown, languages: string[]): Json {
  const source = object(value, 'texts');
  const result: Json = {};

  rejectUnknown(source, ['name', 'tagline', 'footer'], 'texts');

  for (const [key, max] of [
    ['name', 60],
    ['tagline', 120],
    ['footer', 300],
  ] as [string, number][]) {
    if (source[key] !== undefined) {
      result[key] = languageMap(source[key], `texts.${key}`, max, languages);
    }
  }

  return result;
}

function validateImages(value: unknown): Json {
  const source = object(value, 'images');
  const result: Json = {};

  rejectUnknown(source, ['sections', 'cover'], 'images');

  for (const key of ['sections', 'cover']) {
    if (source[key] !== undefined) {
      oneOf(source[key], IMAGE_MODES, `images.${key}`);
      result[key] = source[key];
    }
  }

  return result;
}

function validateLook(value: unknown): Json {
  const source = object(value, 'look');
  const result: Json = {};

  rejectUnknown(source, Object.keys(LOOK), 'look');

  for (const [key, list] of Object.entries(LOOK)) {
    if (source[key] !== undefined) {
      oneOf(source[key], list, `look.${key}`);
      result[key] = source[key];
    }
  }

  return result;
}

function required(source: Json, key: string): unknown {
  if (source[key] === undefined || source[key] === null) {
    badRequest(key, `${key} should not be empty`);
  }

  return source[key];
}

/*
 * Checks the body of PUT /menu/branding/draft and returns the settings
 * to store (colors upper-cased). The whole body is replaced each time.
 * 422 codes with `field` for the identity values, 400 (usual shape) for
 * values outside the lists elsewhere.
 */
export function validateBranding(
  body: unknown,
  languages: string[],
): BrandingSettings {
  const source = object(body, 'body');
  const result: BrandingSettings = {};

  rejectUnknown(source, TOP_KEYS, '');

  if (
    typeof source.template !== 'string' ||
    !(BRANDING_TEMPLATES as readonly string[]).includes(source.template)
  ) {
    unprocessable('INVALID_TEMPLATE', 'template is not an allowed template.', {
      field: 'template',
      allowed: BRANDING_TEMPLATES,
    });
  }

  result.template = source.template;

  if (source.brand_mark !== undefined) {
    oneOf(source.brand_mark, BRAND_MARKS, 'brand_mark');
    result.brand_mark = source.brand_mark;
  }

  if (source.logo_placement !== undefined) {
    oneOf(source.logo_placement, LOGO_PLACEMENTS, 'logo_placement');
    result.logo_placement = source.logo_placement;
  }

  if (source.logo_scale !== undefined) {
    const scale = source.logo_scale;

    if (
      typeof scale !== 'number' ||
      !Number.isFinite(scale) ||
      scale < 0.5 ||
      scale > 2
    ) {
      badRequest('logo_scale', 'logo_scale must be a number between 0.5 and 2');
    }

    result.logo_scale = scale;
  }

  const colorCount = required(source, 'color_count');

  oneOf(colorCount, COLOR_COUNTS, 'color_count');
  result.color_count = colorCount;
  result.colors = validateColors(
    required(source, 'colors'),
    colorCount as number,
  );
  result.fonts = validateFonts(required(source, 'fonts'));
  result.digital = validateDigital(required(source, 'digital'));
  result.print = validatePrint(required(source, 'print'));
  result.contact = validateContact(required(source, 'contact'), languages);
  result.texts = validateTexts(required(source, 'texts'), languages);
  result.images = validateImages(required(source, 'images'));

  if (source.look !== undefined) result.look = validateLook(source.look);

  return result;
}
